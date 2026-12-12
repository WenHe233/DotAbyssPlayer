from __future__ import annotations

import csv
import io
import json
from pathlib import Path
from typing import Any

import UnityPy

from backend.db.i18n_mapper import I18nMapper
from backend.pipeline.bundle_accessor import BundleAccessor


def decode_script_bytes(raw: bytes | memoryview | str) -> str:
    if isinstance(raw, str):
        return raw
    if isinstance(raw, memoryview):
        raw = raw.tobytes()
    for enc in ("utf-8-sig", "utf-8", "cp932", "shift_jis"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", errors="replace")


def find_novel_script_key(accessor: BundleAccessor, script_id: str) -> str | None:
    target_suffix = f"/{script_id}.txt"
    target_low = target_suffix.lower()
    for pfx in (
        "Assets/Project/LazyAssets/General/Novel/",
        "Assets/Project/LazyAssets/R18-Only/Novel/",
    ):
        for k in accessor.find_keys(prefix=pfx):
            if k.endswith(target_suffix) or k.lower().endswith(target_low):
                return k
    for k in accessor.find_keys(contains=script_id):
        if k.lower().endswith(target_low) and "/novel/" in k.lower():
            return k
    return None


def read_novel_text_from_accessor(accessor: BundleAccessor, script_id: str) -> str:
    pk = find_novel_script_key(accessor, script_id)
    if pk is None:
        raise KeyError(f"Novel script TextAsset not found in catalog: {script_id!r}")
    bundle_bytes = accessor.get_bundle_bytes_by_key(pk)
    if bundle_bytes is None:
        raise FileNotFoundError(f"Empty bundle bytes for novel script: {pk}")

    env = UnityPy.load(bundle_bytes)
    best_text = ""
    want_low = script_id.lower()
    for obj in env.objects:
        if obj.type.name != "TextAsset":
            continue
        data = obj.read()
        name = str(getattr(data, "m_Name", None) or getattr(data, "name", "") or "")
        raw_script = getattr(data, "m_Script", None)
        if raw_script is None:
            raw_script = getattr(data, "script", b"")
        if isinstance(raw_script, str):
            # UnityPy 1.25+ may expose m_Script as surrogateescape str; recover original UTF-8 bytes!
            try:
                raw_bytes = raw_script.encode("utf-8", "surrogateescape")
                txt = decode_script_bytes(raw_bytes)
            except Exception:
                txt = raw_script
        else:
            txt = decode_script_bytes(bytes(raw_script))

        if name.lower() == want_low or name.lower() == f"{want_low}.txt":
            return txt
        if not best_text:
            best_text = txt

    if not best_text:
        raise RuntimeError(f"No TextAsset script payload found in bundle for {script_id} ({pk})")
    return best_text


def compile_novel_csv(
    script_id: str,
    raw_text: str,
    part_index: int = 0,
    total_parts: int = 1,
    i18n: I18nMapper | None = None,
) -> tuple[dict[str, Any], list[tuple[int, str, str, str]]]:
    """
    Compile raw `.txt` CSV script into `CompiledScriptPayload` (matching `frontend/src/types/contracts.ts`)
    and return `(compiled_payload, fts_dialogue_tuples)`.
    """
    rows: list[dict[str, Any]] = []
    labels: dict[str, int] = {}
    reader = csv.reader(io.StringIO(raw_text))

    idx = 0
    for line_no, cells in enumerate(reader, start=1):
        if not cells or not any(c.strip() for c in cells):
            continue
        raw0 = cells[0].lstrip("\ufeff").strip()
        if not raw0 or raw0.startswith("//"):
            continue

        if raw0.startswith((":", "*")):
            lbl = raw0[1:].strip()
            row_item: dict[str, Any] = {
                "index": idx,
                "lineNo": line_no,
                "cmd": "label",
                "args": [raw0, *cells[1:]],
                "label": lbl,
            }
            if lbl:
                labels[lbl] = idx
                labels.setdefault(lbl.lower(), idx)
        else:
            cmd = raw0.lower()
            row_item = {
                "index": idx,
                "lineNo": line_no,
                "cmd": cmd,
                "args": [raw0, *cells[1:]],
            }
        rows.append(row_item)
        idx += 1

    translations = i18n.build_script_translation_payload(script_id, compiled_rows=rows) if i18n else None

    # Build FTS5 dialogue tuples: (row_index, speaker, text_ja, text_zh)
    fts_tuples: list[tuple[int, str, str, str]] = []
    t_lines = (translations or {}).get("lines") or {}
    for r in rows:
        cmd = r["cmd"]
        args = r["args"]
        spk_ja = ""
        txt_ja = ""
        if cmd in ("message", "l2dmessage") and len(args) >= 3:
            spk_ja = args[1].strip()
            txt_ja = args[2].strip()
        elif cmd in ("dotmessage", "asyncdotmessage") and len(args) >= 3:
            txt_ja = args[2].strip()
        elif cmd in ("messagetextcenter", "messagetextunder") and len(args) >= 2:
            txt_ja = args[1].strip()
        elif cmd == "select" and len(args) >= 3:
            txt_ja = args[2].strip()
        if txt_ja:
            tr = t_lines.get(str(r["index"])) or t_lines.get(txt_ja) or {}
            zh_combined = " ".join(
                x for x in (tr.get("text_zh_hans"), tr.get("text_zh_hant")) if isinstance(x, str) and x
            )
            spk_combined = " ".join(
                x for x in (spk_ja, tr.get("speaker_zh_hans"), tr.get("speaker_zh_hant")) if isinstance(x, str) and x
            )
            fts_tuples.append((r["index"], spk_combined, txt_ja, zh_combined))

    payload: dict[str, Any] = {
        "script_id": script_id,
        "part_index": part_index,
        "total_parts": total_parts,
        "rows": rows,
        "labels": labels,
        "translations": translations,
    }
    return payload, fts_tuples


def extract_and_compile_episode_scripts(
    accessor: BundleAccessor,
    stories_dir: Path,
    episode_uid: str,
    scripts: list[str],
    i18n: I18nMapper | None = None,
    force: bool = False,
) -> tuple[list[dict[str, Any]], dict[str, list[tuple[int, str, str, str]]]]:
    safe_uid = episode_uid.replace(":", "_")
    ep_dir = stories_dir / safe_uid
    ep_dir.mkdir(parents=True, exist_ok=True)

    parts_out: list[dict[str, Any]] = []
    fts_by_script: dict[str, list[tuple[int, str, str, str]]] = {}
    total_parts = len(scripts)

    for p_idx, sid in enumerate(scripts):
        compiled_path = ep_dir / f"{sid}.compiled.json"
        if not force and compiled_path.is_file():
            try:
                cached_doc = json.loads(compiled_path.read_text(encoding="utf-8"))
                cached_doc["part_index"] = p_idx
                cached_doc["total_parts"] = total_parts
                if i18n is not None:
                    cached_doc["translations"] = i18n.build_script_translation_payload(
                        sid, compiled_rows=cached_doc.get("rows")
                    )
                parts_out.append(cached_doc)
                continue
            except Exception:
                pass

        raw_txt = read_novel_text_from_accessor(accessor, sid)
        raw_save = ep_dir / f"{sid}.txt"
        raw_save.write_text(raw_txt, encoding="utf-8")

        compiled_doc, fts_rows = compile_novel_csv(
            script_id=sid,
            raw_text=raw_txt,
            part_index=p_idx,
            total_parts=total_parts,
            i18n=i18n,
        )
        tmp_p = compiled_path.with_suffix(".json.tmp")
        tmp_p.write_text(json.dumps(compiled_doc, ensure_ascii=False), encoding="utf-8")
        tmp_p.replace(compiled_path)

        parts_out.append(compiled_doc)
        fts_by_script[sid] = fts_rows

    return parts_out, fts_by_script
