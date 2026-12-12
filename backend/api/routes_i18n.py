from __future__ import annotations

import json
from typing import Any

import httpx
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from backend.api import BackendContext, get_ctx
from backend.db.i18n_mapper import (
    I18nMapper,
    ensure_translations_downloaded,
    resolve_translation_zip_urls,
    validate_script_id,
)
from backend.db.master_indexer import build_library_database
from backend.pipeline.extract_novel import compile_novel_csv, read_novel_text_from_accessor


router = APIRouter()


class LlmTranslateRequest(BaseModel):
    script_id: str
    items: list[str] | None = None


class SyncTranslationsRequest(BaseModel):
    source: str | None = None
    repoUrl: str | None = None
    repo_url: str | None = None


def _find_compiled_rows_for_script(ctx: BackendContext, script_id: str) -> list[dict[str, Any]] | None:
    for cp in ctx.cfg.stories_dir.glob(f"*/{script_id}.compiled.json"):
        try:
            doc = json.loads(cp.read_text(encoding="utf-8"))
            return doc.get("rows")
        except Exception:
            continue
    return None


@router.post("/api/i18n/sync-translations")
def api_sync_translations(
    body: SyncTranslationsRequest | None = None,
    ctx: BackendContext = Depends(get_ctx),
) -> dict[str, Any]:
    s = ctx.cfg.settings
    target_source = s.translation_source
    target_repo_url = s.translation_repo_url
    patch: dict[str, Any] = {}
    if body is not None:
        if body.source is not None and body.source.strip():
            target_source = body.source.strip().lower()
            patch["translation_source"] = target_source
        rurl = body.repoUrl if body.repoUrl is not None else body.repo_url
        if rurl is not None:
            target_repo_url = rurl.strip()
            patch["translation_repo_url"] = target_repo_url

    # Validate target source & custom URL BEFORE downloading or persisting settings
    try:
        resolve_translation_zip_urls(source=target_source, repo_url=target_repo_url)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    try:
        ok = ensure_translations_downloaded(
            ctx.cfg.translations_dir,
            app_root=ctx.cfg.app_root,
            force_download=True,
            source=target_source,
            repo_url=target_repo_url,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    if not ok:
        raise HTTPException(
            status_code=502,
            detail=f"Failed to download translations from source '{target_source}' ({target_repo_url or 'preset'}).",
        )

    # Persist settings ONLY after download & extraction succeed
    if patch:
        ctx.cfg.update_settings(patch)

    ctx.invalidate_translation_stats()

    # Refresh SQLite episode / character / lore translations if DB is already populated
    if ctx.store.is_populated():
        try:
            acc = ctx.scheduler.get_accessor()
            build_library_database(cfg=ctx.cfg, store=ctx.store, accessor=acc, sync_translations=False)
        except Exception:
            pass

    stats = ctx.get_translation_stats(force_refresh=True)
    ctx.sse.publish({"type": "meta_synced", "message": f"汉化源已同步 ({stats['novelCount']} 话)"})
    return {
        "ok": True,
        "stats": stats,
        "settings": ctx.format_settings_response(),
    }


@router.get("/api/i18n/script/{script_id}")
def api_get_script_i18n(script_id: str, ctx: BackendContext = Depends(get_ctx)) -> dict[str, Any]:
    try:
        sid = validate_script_id(script_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    i18n = I18nMapper(ctx.cfg.translations_dir)
    rows = _find_compiled_rows_for_script(ctx, sid)
    return i18n.build_script_translation_payload(sid, compiled_rows=rows)


@router.post("/api/i18n/llm-translate")
def api_llm_translate_script(body: LlmTranslateRequest, ctx: BackendContext = Depends(get_ctx)) -> dict[str, Any]:
    try:
        sid = validate_script_id(body.script_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    s = ctx.cfg.settings
    i18n = I18nMapper(ctx.cfg.translations_dir)
    rows = _find_compiled_rows_for_script(ctx, sid)
    if rows is None:
        try:
            acc = ctx.scheduler.get_accessor()
            raw_txt = read_novel_text_from_accessor(acc, sid)
            compiled, _ = compile_novel_csv(sid, raw_txt, i18n=i18n)
            rows = compiled["rows"]
        except Exception:
            rows = None

    if not s.llm_api_base.strip() or not s.llm_api_key.strip():
        # Return existing human/cached translations gracefully when no LLM API key configured
        return i18n.build_script_translation_payload(sid, compiled_rows=rows)

    human_map, ai_map = i18n.load_raw_novel_dict(sid)
    missing: list[str] = []
    if body.items:
        missing = [t for t in body.items if t and t not in human_map and t not in ai_map]
    elif rows:
        for r in rows:
            cmd = r["cmd"]
            args = r["args"]
            msg = ""
            if cmd in ("message", "l2dmessage", "dotmessage", "asyncdotmessage") and len(args) >= 3:
                msg = args[2]
            elif cmd in ("messagetextcenter", "messagetextunder") and len(args) >= 2:
                msg = args[1]
            elif cmd == "select" and len(args) >= 3:
                msg = args[2]
            if msg and msg not in human_map and msg not in ai_map and msg not in missing:
                missing.append(msg)

    if not missing:
        return i18n.build_script_translation_payload(sid, compiled_rows=rows)

    endpoint = s.llm_api_base.rstrip("/")
    if not endpoint.endswith("/chat/completions"):
        endpoint = f"{endpoint}/chat/completions"

    lang_low = (s.language or "zh-CN").strip().lower().replace("_", "-")
    want_hant = lang_low in ("zh-tw", "zh-hk", "zh-hant")
    target_label = "繁体中文" if want_hant else "简体中文"
    native_lang = "zh-Hant" if want_hant else "zh-Hans"

    batch = missing[:60]
    prompt = (
        f"你是日系奇幻RPG《ドットアビス》剧情翻译员。请将下列 JSON 数组中的日文台词逐条翻译为自然流畅的{target_label}，"
        "严格保留原文中的 `<br>`、`<user>`、`<ruby=...>...</>`、`<size=...>`、`<color=...>` 控制标签，"
        f'直接返回 `{{ "日文原文": "{target_label}译文" }}` JSON 对象，不要输出任何额外说明：\n'
        + json.dumps(batch, ensure_ascii=False)
    )
    try:
        with httpx.Client(timeout=60.0) as cli:
            resp = cli.post(
                endpoint,
                headers={"Authorization": f"Bearer {s.llm_api_key.strip()}"},
                json={
                    "model": s.llm_model or "gpt-4o-mini",
                    "messages": [{"role": "user", "content": prompt}],
                    "temperature": 0.2,
                    "response_format": {"type": "json_object"},
                },
            )
            resp.raise_for_status()
            content = resp.json()["choices"][0]["message"]["content"]
            parsed = json.loads(content)
            if isinstance(parsed, dict):
                clean_pairs = {str(k): str(v) for k, v in parsed.items() if isinstance(v, str) and v.strip()}
                i18n.save_ai_novel_translations(sid, clean_pairs, native_lang=native_lang)
                ctx.invalidate_translation_stats()
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"LLM translation request failed: {exc}") from exc

    return i18n.build_script_translation_payload(sid, compiled_rows=rows)
