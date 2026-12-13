from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel

from backend.api import BackendContext, get_ctx
from backend.db.master_indexer import (
    build_library_database,
    read_local_meta_versions,
    run_dotabyss_check_meta,
    run_dotabyss_sync_meta,
)
from backend.pipeline.extract_2d import collect_ui_pack_targets


router = APIRouter()


class SyncRequest(BaseModel):
    sync_translations: bool = True
    force_online: bool = False
    force_meta_refresh: bool = True


class UserStateRequest(BaseModel):
    episode_uid: str
    is_favorite: bool | None = None
    is_read: bool | None = None
    last_part_index: int | None = None
    last_line_index: int | None = None


@router.get("/api/bootstrap")
def api_bootstrap(ctx: BackendContext = Depends(get_ctx)) -> dict[str, Any]:
    ctx.ensure_initialized()
    overview = ctx.store.get_overview(ui_pack_ready=ctx.scheduler.is_ui_pack_ready())
    return {
        "overview": overview,
        "settings": ctx.format_settings_response(),
        "active_jobs": ctx.scheduler.list_jobs(active_only=True),
    }


@router.post("/api/sync")
def api_sync(body: SyncRequest | None = None, ctx: BackendContext = Depends(get_ctx)) -> dict[str, Any]:
    req = body or SyncRequest()

    prev_episodes = 0
    prev_characters = 0
    if ctx.store.is_populated():
        try:
            prev_ov = ctx.store.get_overview(ui_pack_ready=ctx.scheduler.is_ui_pack_ready())
            prev_episodes = int(prev_ov.get("total_episodes") or 0)
            prev_characters = int(prev_ov.get("total_characters") or 0)
        except Exception:
            pass
    prev_versions = read_local_meta_versions(ctx.cfg, ctx.store)
    previous_asset_version = prev_versions.get("localAssetVersion")

    sync_cli_info: dict[str, Any] = {}
    meta_refreshed = True
    cli_error: str | None = None
    should_refresh_meta = (
        req.force_meta_refresh
        or req.force_online
        or not (ctx.cfg.meta_dir / "masterdata.msgpack").is_file()
    )
    if should_refresh_meta:
        try:
            sync_cli_info = run_dotabyss_sync_meta(ctx.cfg, force_online=req.force_online)
            if not sync_cli_info.get("ran_cli"):
                meta_refreshed = False
                cli_error = str(sync_cli_info.get("reason") or "DotAbyssClient not found")
            elif int(sync_cli_info.get("returncode", 0)) != 0:
                meta_refreshed = False
                raw_err = str(sync_cli_info.get("stderr") or sync_cli_info.get("stdout") or "").strip()
                cli_error = raw_err[-400:] if raw_err else f"DotAbyssClient sync-meta exited with code {sync_cli_info.get('returncode')}"
        except Exception as exc:
            meta_refreshed = False
            cli_error = str(exc)
            sync_cli_info = {"ran_cli": False, "error": cli_error}

        if not meta_refreshed and req.force_online and not (ctx.cfg.meta_dir / "masterdata.msgpack").is_file():
            raise HTTPException(status_code=502, detail=f"拉取远端主数据失败: {cli_error}")

    acc = ctx.scheduler.get_accessor(reload=True)
    stats = build_library_database(
        cfg=ctx.cfg,
        store=ctx.store,
        accessor=acc,
        sync_translations=req.sync_translations,
    )
    ctx.invalidate_translation_stats()
    overview = ctx.store.get_overview(ui_pack_ready=ctx.scheduler.is_ui_pack_ready())
    cur_versions = read_local_meta_versions(ctx.cfg, ctx.store)
    added_episodes = max(0, int(overview.get("total_episodes") or 0) - prev_episodes)
    added_characters = max(0, int(overview.get("total_characters") or 0) - prev_characters)

    if meta_refreshed:
        sse_msg = (
            f"MasterData 与汉化索引已同步（新增 {added_episodes} 话）"
            if added_episodes > 0
            else "MasterData 与汉化索引已同步"
        )
    else:
        sse_msg = f"远端主数据刷新失败（已使用本地缓存重建索引）: {cli_error}"
    ctx.sse.publish({"type": "meta_synced", "message": sse_msg})
    return {
        "ok": True,
        "meta_refreshed": meta_refreshed,
        "cli_error": cli_error,
        "stats": stats,
        "cli": sync_cli_info,
        "overview": overview,
        "added_episodes": added_episodes,
        "added_characters": added_characters,
        "previous_asset_version": previous_asset_version,
        "asset_version": cur_versions.get("localAssetVersion"),
        "master_version": cur_versions.get("localMasterVersion"),
    }


@router.get("/api/resources/status")
def api_resources_status(ctx: BackendContext = Depends(get_ctx)) -> dict[str, Any]:
    """Millisecond-level local resource download status overview across UI pack & 4 aggregated sections."""
    ctx.ensure_initialized()
    s = ctx.cfg.settings
    eff_sfw = bool(s.sfw_mode)
    eff_hide_ntr = bool(s.hide_ntr)

    # 1. UI Pack local status
    acc = None
    try:
        acc = ctx.scheduler.get_accessor()
    except Exception:
        acc = None

    ui_total = 0
    ui_extracted = 0
    if acc is not None:
        try:
            ui_targets = collect_ui_pack_targets(acc, ctx.cfg.shared_dir)
            ui_total = len(ui_targets)
            ui_extracted = sum(1 for _, p in ui_targets if p.is_file() and p.stat().st_size > 0)
        except Exception:
            ui_total = 0
            ui_extracted = 0
    ui_missing = max(0, ui_total - ui_extracted)
    ui_ready = bool(ctx.scheduler.is_ui_pack_ready() and ui_missing == 0)

    # 2. Single-query SQLite episode & 4-section disjoint aggregation (matches scheduler batch_download 1:1)
    where_parts: list[str] = []
    if eff_sfw:
        where_parts.append("is_r18 = 0 AND rating_type != 'R18Only'")
    if eff_hide_ntr:
        where_parts.append("is_ntr = 0")
    where_sql = f"WHERE {' AND '.join(where_parts)}" if where_parts else ""

    bucket_counts: dict[str, list[int]] = {
        "main": [0, 0],
        "event": [0, 0],
        "character": [0, 0],
        "r18": [0, 0],
    }
    uncached_scripts_list: list[list[str]] = []

    with ctx.store.connect() as conn:
        rows = conn.execute(
            f"""
            SELECT section, is_r18, is_cached, scripts_json
            FROM episodes
            {where_sql}
            """
        ).fetchall()
        for r in rows:
            sec = str(r["section"] or "")
            is_r18_flag = bool(r["is_r18"])
            is_cached_flag = bool(r["is_cached"])
            if is_r18_flag:
                bkey = "r18"
            elif sec in ("main", "prologue"):
                bkey = "main"
            elif sec in ("event", "side", "other"):
                bkey = "event"
            else:
                bkey = "character"
            bucket_counts[bkey][0] += 1
            if is_cached_flag:
                bucket_counts[bkey][1] += 1
            elif s.use_local_client:
                try:
                    import json as _json
                    s_list = _json.loads(r["scripts_json"] or "[]")
                    if isinstance(s_list, list) and s_list:
                        uncached_scripts_list.append([str(x) for x in s_list])
                except Exception:
                    pass

    section_defs = [
        ("main", "主线剧情"),
        ("event", "活动与支线"),
        ("character", "角色个人"),
    ]
    if not eff_sfw:
        section_defs.append(("r18", "R18 寝室回想"))

    sections_out: list[dict[str, Any]] = []
    ep_total = 0
    ep_cached = 0
    for sec_key, sec_label in section_defs:
        tot_s, cac_s = bucket_counts[sec_key]
        ep_total += tot_s
        ep_cached += cac_s
        sections_out.append(
            {
                "section": sec_key,
                "label": sec_label,
                "total": tot_s,
                "cached": cac_s,
                "missing": max(0, tot_s - cac_s),
            }
        )
    ep_missing = max(0, ep_total - ep_cached)

    # 3. Fast O(N) local L1 client importable episode count (no per-script catalog scan!)
    local_importable = 0
    if (
        acc is not None
        and s.use_local_client
        and uncached_scripts_list
        and acc.provider.caches_dir is not None
        and acc.provider.caches_dir.is_dir()
    ):
        novel_bid_by_stem: dict[str, int] = {}
        for pfx in (
            "Assets/Project/LazyAssets/General/Novel/",
            "Assets/Project/LazyAssets/R18-Only/Novel/",
        ):
            for k in acc.find_keys(prefix=pfx):
                if k.lower().endswith(".txt") and not k.lower().endswith(".atlas.txt"):
                    stem_low = k.rsplit("/", 1)[-1][:-4].lower()
                    bid = acc.keys.get(k)
                    if bid is not None and stem_low not in novel_bid_by_stem:
                        novel_bid_by_stem[stem_low] = bid

        l1_hit_cache: dict[int, bool] = {}

        def _is_bid_local(bid: int) -> bool:
            hit = l1_hit_cache.get(bid)
            if hit is not None:
                return hit
            rec = acc.get_bundle_record(bid)
            val = bool(rec is not None and acc.provider.is_cached_locally(rec) is not None)
            l1_hit_cache[bid] = val
            return val

        for sc_list in uncached_scripts_list:
            all_local = True
            for sid in sc_list:
                bid = novel_bid_by_stem.get(sid.lower())
                if bid is None or not _is_bid_local(bid):
                    all_local = False
                    break
            if all_local:
                local_importable += 1

    local_v = read_local_meta_versions(ctx.cfg, ctx.store)
    all_ready = bool(ep_total > 0 and ep_missing == 0 and ui_ready)

    return {
        "allReady": all_ready,
        "uiPack": {
            "ready": ui_ready,
            "extractedCount": ui_extracted,
            "totalCount": ui_total,
            "missingCount": ui_missing,
        },
        "episodes": {
            "total": ep_total,
            "cached": ep_cached,
            "missing": ep_missing,
        },
        "sections": sections_out,
        "localImportableCount": local_importable,
        "localAssetVersion": local_v.get("localAssetVersion"),
        "localMasterVersion": local_v.get("localMasterVersion"),
        "lastSyncedAt": local_v.get("lastSyncedAt"),
    }


@router.post("/api/resources/check-update")
def api_resources_check_update(ctx: BackendContext = Depends(get_ctx)) -> dict[str, Any]:
    """Quickly check remote game asset & MasterData versions via `DotAbyssClient check-meta` (~1s)."""
    ctx.ensure_initialized()
    local_v = read_local_meta_versions(ctx.cfg, ctx.store)
    local_asset = local_v.get("localAssetVersion")
    local_master = local_v.get("localMasterVersion")

    try:
        remote = run_dotabyss_check_meta(ctx.cfg)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"检查游戏资源更新失败: {exc}") from exc

    remote_asset = remote.get("assetVersion")
    remote_master = remote.get("masterVersion")
    is_maint = bool(remote.get("isMaintenance", False))
    checked_at = str(remote.get("checkedAt") or datetime.now(timezone.utc).isoformat())

    asset_changed = bool(remote_asset and (not local_asset or str(local_asset) != str(remote_asset)))
    master_changed = bool(remote_master and local_master and str(local_master) != str(remote_master))
    has_update = (not is_maint) and (asset_changed or master_changed)

    if is_maint:
        msg = "游戏服务器当前正在维护中，请稍后再试"
    elif has_update:
        parts_m: list[str] = []
        if asset_changed:
            parts_m.append(f"资源 {local_asset or '未同步'} → {remote_asset}")
        if master_changed:
            parts_m.append(f"主数据 {local_master} → {remote_master}")
        msg = f"发现游戏新版本（{'，'.join(parts_m)}）"
    else:
        msg = f"游戏资源已是最新（版本 {remote_asset or local_asset or '-'}）"

    return {
        "hasUpdate": has_update,
        "localAssetVersion": local_asset,
        "remoteAssetVersion": remote_asset,
        "localMasterVersion": local_master,
        "remoteMasterVersion": remote_master,
        "isMaintenance": is_maint,
        "checkedAt": checked_at,
        "message": msg,
        "translationStats": ctx.get_translation_stats(),
    }


@router.get("/api/library/overview")
def api_library_overview(ctx: BackendContext = Depends(get_ctx)) -> dict[str, Any]:
    ctx.ensure_initialized()
    return ctx.store.get_overview(ui_pack_ready=ctx.scheduler.is_ui_pack_ready())


@router.get("/api/library/episodes")
def api_list_episodes(
    section: str | None = None,
    collection_id: str | None = None,
    sub_type: str | None = None,
    character_id: int | None = None,
    is_r18: bool | None = None,
    sfw_mode: bool | None = None,
    hide_ntr: bool | None = None,
    only_translated: bool = False,
    only_cached: bool = False,
    only_favorites: bool = False,
    q: str | None = None,
    limit: int = Query(default=1000, ge=1, le=2000),
    offset: int = Query(default=0, ge=0),
    ctx: BackendContext = Depends(get_ctx),
) -> dict[str, Any]:
    ctx.ensure_initialized()
    eff_sfw = ctx.cfg.settings.sfw_mode if sfw_mode is None else sfw_mode
    eff_hide_ntr = ctx.cfg.settings.hide_ntr if hide_ntr is None else hide_ntr
    items, total = ctx.store.query_episodes(
        section=section,
        collection_id=collection_id,
        sub_type=sub_type,
        character_id=character_id,
        is_r18=is_r18,
        sfw_mode=eff_sfw,
        hide_ntr=eff_hide_ntr,
        only_translated=only_translated,
        only_cached=only_cached,
        only_favorites=only_favorites,
        q=q,
        limit=limit,
        offset=offset,
    )
    return {"items": items, "total": total}


@router.get("/api/library/episodes/{episode_uid:path}")
def api_get_episode(episode_uid: str, ctx: BackendContext = Depends(get_ctx)) -> dict[str, Any]:
    ctx.ensure_initialized()
    ep = ctx.store.get_episode(episode_uid)
    if ep is None:
        raise HTTPException(status_code=404, detail=f"Episode not found: {episode_uid}")

    cached_bundle = ctx.scheduler.load_cached_episode_bundle(ep["episode_uid"], ep["scripts"])
    if cached_bundle is not None:
        manifest, parts = cached_bundle
        ep["is_cached"] = True
        ep["manifest"] = manifest
        ep["compiled_parts"] = parts
    else:
        ep["manifest"] = None
        ep["compiled_parts"] = None
    return ep


@router.get("/api/library/characters")
def api_list_characters(
    union_id: int | None = None,
    element_id: int | None = None,
    rarity: int | None = None,
    has_r18: bool = False,
    has_skin_story: bool = False,
    only_translated: bool = False,
    sfw_mode: bool | None = None,
    q: str | None = None,
    ctx: BackendContext = Depends(get_ctx),
) -> dict[str, Any]:
    ctx.ensure_initialized()
    eff_sfw = ctx.cfg.settings.sfw_mode if sfw_mode is None else sfw_mode
    items = ctx.store.query_characters(
        union_id=union_id,
        element_id=element_id,
        rarity=rarity,
        has_r18=has_r18,
        has_skin_story=has_skin_story,
        only_translated=only_translated,
        sfw_mode=eff_sfw,
        q=q,
    )
    return {"items": items, "total": len(items)}


@router.get("/api/library/characters/{character_id}")
def api_get_character(
    character_id: int,
    sfw_mode: bool | None = None,
    hide_ntr: bool | None = None,
    ctx: BackendContext = Depends(get_ctx),
) -> dict[str, Any]:
    ctx.ensure_initialized()
    eff_sfw = ctx.cfg.settings.sfw_mode if sfw_mode is None else sfw_mode
    eff_hide_ntr = ctx.cfg.settings.hide_ntr if hide_ntr is None else hide_ntr
    detail = ctx.store.get_character_detail(character_id, sfw_mode=eff_sfw, hide_ntr=eff_hide_ntr)
    if detail is None:
        raise HTTPException(status_code=404, detail=f"Character not found: {character_id}")
    return detail


@router.get("/api/library/lore")
def api_list_lore(
    category: str | None = None,
    q: str | None = None,
    ctx: BackendContext = Depends(get_ctx),
) -> dict[str, Any]:
    ctx.ensure_initialized()
    items = ctx.store.query_lore(category=category, q=q)
    return {"items": items, "total": len(items)}


@router.get("/api/library/search")
def api_search_library(
    q: str = "",
    sfw_mode: bool | None = None,
    hide_ntr: bool | None = None,
    limit: int = Query(default=60, ge=1, le=200),
    ctx: BackendContext = Depends(get_ctx),
) -> dict[str, Any]:
    ctx.ensure_initialized()
    eff_sfw = ctx.cfg.settings.sfw_mode if sfw_mode is None else sfw_mode
    eff_hide_ntr = ctx.cfg.settings.hide_ntr if hide_ntr is None else hide_ntr
    items = ctx.store.search_all(q=q, sfw_mode=eff_sfw, hide_ntr=eff_hide_ntr, limit=limit)
    return {"items": items, "total": len(items)}


@router.post("/api/library/user-state")
def api_save_user_state(body: UserStateRequest, ctx: BackendContext = Depends(get_ctx)) -> dict[str, Any]:
    ctx.ensure_initialized()
    return ctx.store.upsert_user_state(body.model_dump(exclude_none=True))
