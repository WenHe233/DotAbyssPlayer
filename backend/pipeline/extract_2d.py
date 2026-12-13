from __future__ import annotations

import json
import os
import queue
import re
import threading
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any, Callable

import UnityPy

from backend.pipeline.bundle_accessor import BundleAccessor
from backend.pipeline.extract_dot3d import (
    LazyUnityScope,
    _atomic_write_json,
    _color_rgba,
    _crc32_u32,
    _extract_prefab_scene,
    _f32,
    _parse_animation_clip_tt,
    _pptr_tuple,
    _save_image,
    find_key_case_insensitive,
    restore_untrimmed_sprite,
    safe_slug,
)


def _export_texture_or_sprite_from_env(
    env: Any,
    target_stem: str | None = None,
) -> tuple[Any, int, int, str] | None:
    """
    Pick the exact matching Texture2D/Sprite by stem (case-insensitive), or fallback to largest image in bundle.
    """
    want_low = (target_stem or "").lower()
    best: tuple[int, Any, int, int, str] | None = None

    for obj in env.objects:
        if obj.type.name not in ("Texture2D", "Sprite"):
            continue
        try:
            if obj.type.name == "Sprite":
                img, sp_m = restore_untrimmed_sprite(obj)
                name = str(sp_m.get("name") or "")
            else:
                d = obj.read()
                name = str(getattr(d, "m_Name", None) or getattr(d, "name", "") or "")
                img = d.image
            if img is None:
                continue
            w, h = int(img.width), int(img.height)
        except Exception:
            continue
        if want_low and name.lower() == want_low:
            # Prefer Texture2D when full image matches exact stem
            bonus = 10_000_000_000 if obj.type.name == "Texture2D" else 5_000_000_000
            score = bonus + w * h
        elif want_low and want_low in name.lower():
            score = 1_000_000_000 + w * h
        else:
            score = w * h
        if best is None or score > best[0]:
            best = (score, img, w, h, name)

    if best is None:
        return None
    return (best[1], best[2], best[3], best[4])


# ============================================================================
# 1. UI Hub Visual Pack Extractor (~50MB gallery/chapter/character thumbnails)
# ============================================================================


def collect_ui_pack_targets(accessor: BundleAccessor, shared_dir: Path) -> list[tuple[str, Path]]:
    """
    Return `(primary_key, output_png_path)` pairs for the 9 UI hub folders,
    strictly excluding 181MB `Stat/G` full-body textures.
    """
    ui_root = shared_dir / "ui"
    targets: list[tuple[str, Path]] = []

    def add_matching(keys: list[str], folder: str, exts: tuple[str, ...] = (".png",)) -> None:
        seen_names: set[str] = set()
        for k in keys:
            k_low = k.lower()
            if "/stat/" in k_low:
                continue
            if not k_low.endswith(exts):
                continue
            stem = k.rsplit("/", 1)[-1].rsplit(".", 1)[0]
            if stem.lower() == "sidebg_template":
                continue
            fname = f"{stem}.png"
            if fname.lower() in seen_names:
                continue
            seen_names.add(fname.lower())
            targets.append((k, ui_root / folder / fname))

    add_matching(
        accessor.find_keys(prefix="Assets/Project/LazyAssets/General/MainStory/Chapter/"),
        "chapters",
    )
    add_matching(
        accessor.find_keys(prefix="Assets/Project/LazyAssets/General/UI/BG/Side/TopBg/"),
        "side_bg",
        exts=(".png", ".prefab"),
    )
    add_matching(
        accessor.find_keys(prefix="Assets/Project/LazyAssets/General/Icon/BannerS/"),
        "banners",
    )
    add_matching(
        accessor.find_keys(prefix="Assets/Project/LazyAssets/General/Icon/Event/Logo/"),
        "event_logos",
    )
    # CharaIcon M & L (both R18-Only and General catalogs)
    chara_m_keys = accessor.find_keys(prefix="Assets/Project/LazyAssets/R18-Only/Icon/CharaIcon/M/") + accessor.find_keys(
        prefix="Assets/Project/LazyAssets/General/Icon/CharaIcon/M/"
    )
    add_matching(chara_m_keys, "chara_m")

    chara_l_keys = accessor.find_keys(prefix="Assets/Project/LazyAssets/R18-Only/Icon/CharaIcon/L/") + accessor.find_keys(
        prefix="Assets/Project/LazyAssets/General/Icon/CharaIcon/L/"
    )
    add_matching(chara_l_keys, "chara_l")

    add_matching(
        accessor.find_keys(prefix="Assets/Project/LazyAssets/R18-Only/Icon/Story/S/"),
        "story_s",
    )
    add_matching(
        accessor.find_keys(prefix="Assets/Project/LazyAssets/General/Icon/Emblem/"),
        "emblems",
    )
    add_matching(
        accessor.find_keys(prefix="Assets/Project/LazyAssets/General/Icon/Element/"),
        "elements",
    )
    return targets


UI_PACK_SCHEMA_VERSION = 2


def extract_ui_pack(
    accessor: BundleAccessor,
    shared_dir: Path,
    *,
    force: bool = False,
    limit: int = 0,
    progress_cb: Callable[[int, int, str], None] | None = None,
    cancel_check: Callable[[], bool] | None = None,
    yield_cb: Callable[[], None] | None = None,
    telemetry_cb: Callable[[dict[str, Any]], None] | None = None,
) -> dict[str, Any]:
    """
    Batch-extract UI hub cover banners, chapter cards, character M/L portraits, R18 Story_S thumbnails,
    union emblems, and element icons into `shared_dir/ui/{chapters,side_bg,banners,event_logos,chara_m,chara_l,story_s,emblems,elements}/`.
    Uses a Producer-Consumer pipeline overlapping concurrent L2 CAS prefetch with parallel UnityPy decoding & PNG encoding.
    """
    marker = shared_dir / "ui" / "pack_manifest.json"
    pack_schema_current = False
    if marker.is_file():
        try:
            prev_pack = json.loads(marker.read_text(encoding="utf-8"))
            pack_schema_current = prev_pack.get("schemaVersion") == UI_PACK_SCHEMA_VERSION
        except Exception:
            pack_schema_current = False
    eff_force = force or (limit <= 0 and not pack_schema_current)

    targets = collect_ui_pack_targets(accessor, shared_dir)
    if limit > 0:
        targets = targets[:limit]

    by_bundle: dict[int, list[tuple[str, Path]]] = defaultdict(list)
    skipped = 0
    for pk, out_path in targets:
        if not eff_force and out_path.is_file() and out_path.stat().st_size > 0:
            skipped += 1
            continue
        bid = accessor.keys.get(pk)
        if bid is not None:
            by_bundle[bid].append((pk, out_path))

    total_bundles = len(by_bundle)
    extracted = 0
    cancelled = False
    errors: list[dict[str, str]] = []

    if total_bundles > 0 and cancel_check is not None and cancel_check():
        cancelled = True
    elif total_bundles > 0:
        ready_q: queue.Queue[int | None] = queue.Queue()
        state_lock = threading.Lock()
        enqueued_bids: set[int] = set()
        dl_completed = 0
        dl_total = total_bundles
        dl_bytes = 0
        dl_cached = 0
        decode_done = 0
        decode_workers = min(4, max(2, os.cpu_count() or 2), total_bundles)

        def _emit_telemetry(phase: str, sample: str = "") -> None:
            if telemetry_cb is None:
                return
            with state_lock:
                snap = {
                    "phase": phase,
                    "download_completed": dl_completed,
                    "download_total": dl_total,
                    "bytes_downloaded": dl_bytes,
                    "cached_hits": dl_cached,
                    "decode_completed": decode_done,
                    "decode_total": total_bundles,
                    "extracted": extracted,
                    "sample": sample,
                }
            try:
                telemetry_cb(snap)
            except Exception:
                pass

        def _on_dl_progress(comp: int, tot: int, nbytes: int, cached_hits: int) -> None:
            nonlocal dl_completed, dl_total, dl_bytes, dl_cached
            with state_lock:
                dl_completed = comp
                dl_total = max(total_bundles, tot)
                dl_bytes = nbytes
                dl_cached = cached_hits
            _emit_telemetry("downloading" if comp < tot else "extracting")

        def _on_bid_ready(bid: int) -> None:
            with state_lock:
                if bid in by_bundle and bid not in enqueued_bids:
                    enqueued_bids.add(bid)
                    ready_q.put(bid)

        def _producer() -> None:
            nonlocal cancelled
            try:
                accessor.prefetch_bundles(
                    list(by_bundle.keys()),
                    include_deps=True,
                    cancel_check=cancel_check,
                    progress_cb=_on_dl_progress,
                    on_ready=_on_bid_ready,
                )
            finally:
                is_canc = bool(cancel_check is not None and cancel_check())
                if is_canc:
                    with state_lock:
                        cancelled = True
                else:
                    # Enqueue any bundles whose download failed so consumers report errors & advance counts cleanly
                    with state_lock:
                        remaining = [b for b in by_bundle.keys() if b not in enqueued_bids]
                        for b in remaining:
                            enqueued_bids.add(b)
                            ready_q.put(b)
                for _ in range(decode_workers):
                    ready_q.put(None)

        def _decode_one_bundle(bid: int, items: list[tuple[str, Path]]) -> tuple[int, dict[str, str] | None]:
            sample_name = items[0][1].name
            local_extracted = 0
            try:
                raw = accessor.get_bundle_bytes_by_id(bid)
                env = UnityPy.load(raw)
                named_objs: dict[str, tuple[str, Any]] = {}
                for obj in env.objects:
                    if obj.type.name in ("Texture2D", "Sprite"):
                        try:
                            if obj.type.name == "Texture2D":
                                d = obj.read()
                                nm = str(getattr(d, "m_Name", None) or getattr(d, "name", "") or "").lower()
                                if nm:
                                    named_objs[nm] = ("Texture2D", d)
                            else:
                                nm = str(obj.read_typetree().get("m_Name") or "").lower()
                                if nm and nm not in named_objs:
                                    named_objs[nm] = ("Sprite", obj)
                        except Exception:
                            continue

                for pk, out_path in items:
                    stem_low = out_path.stem.lower()
                    hit_pair = named_objs.get(stem_low)
                    if hit_pair is not None:
                        kind_h, obj_h = hit_pair
                        if kind_h == "Sprite":
                            scope_sp = LazyUnityScope(accessor, primary_key=pk, primary_bundle_id=bid)
                            sp_resolved = scope_sp.resolve_pptr({"m_FileID": 0, "m_PathID": obj_h.path_id}, obj_h) or obj_h
                            img, _ = restore_untrimmed_sprite(sp_resolved, scope=scope_sp)
                        else:
                            img = obj_h.image
                        if img is not None:
                            _save_image(img, out_path, fmt="PNG")
                            local_extracted += 1
                            continue
                    # Fallback for prefabs like SideBg_1022001.prefab (may hold external Texture2D/Sprite PPtr!)
                    if pk.lower().endswith(".prefab"):
                        scope = LazyUnityScope(accessor, primary_key=pk, primary_bundle_id=bid)
                        best_img = None
                        best_area = 0
                        for p_obj in scope.primary_objects:
                            if p_obj.type.name in ("Texture2D", "Sprite"):
                                try:
                                    im = (
                                        restore_untrimmed_sprite(p_obj, scope=scope)[0]
                                        if p_obj.type.name == "Sprite"
                                        else p_obj.read().image
                                    )
                                    if im and im.width * im.height > best_area:
                                        best_img, best_area = im, im.width * im.height
                                except Exception:
                                    pass
                            elif p_obj.type.name == "MonoBehaviour":
                                try:
                                    tt = p_obj.read_typetree()
                                except Exception:
                                    continue
                                for field_k in ("m_Sprite", "m_Texture"):
                                    if field_k in tt:
                                        ref = scope.resolve_pptr(tt[field_k], p_obj)
                                        if ref is not None and ref.type.name in ("Sprite", "Texture2D"):
                                            im = (
                                                restore_untrimmed_sprite(ref, scope=scope)[0]
                                                if ref.type.name == "Sprite"
                                                else ref.read().image
                                            )
                                            if im and im.width * im.height > best_area:
                                                best_img, best_area = im, im.width * im.height
                        if best_img is not None:
                            _save_image(best_img, out_path, fmt="PNG")
                            local_extracted += 1
                            continue
                    fallback = _export_texture_or_sprite_from_env(env, out_path.stem)
                    if fallback is not None:
                        _save_image(fallback[0], out_path, fmt="PNG")
                        local_extracted += 1
                return (local_extracted, None)
            except Exception as exc:
                return (local_extracted, {"bundle_id": str(bid), "item": sample_name, "error": repr(exc)})

        def _consumer() -> None:
            nonlocal extracted, decode_done, cancelled
            while True:
                bid = ready_q.get()
                if bid is None:
                    break
                if cancel_check is not None and cancel_check():
                    with state_lock:
                        cancelled = True
                    continue
                if yield_cb is not None:
                    yield_cb()
                    if cancel_check is not None and cancel_check():
                        with state_lock:
                            cancelled = True
                        continue
                items = by_bundle[bid]
                sample_name = items[0][1].name
                loc_ext, err_obj = _decode_one_bundle(bid, items)
                with state_lock:
                    extracted += loc_ext
                    if err_obj is not None:
                        errors.append(err_obj)
                    decode_done += 1
                    cur_done = decode_done
                if progress_cb is not None:
                    try:
                        progress_cb(cur_done, total_bundles, sample_name)
                    except Exception:
                        pass
                _emit_telemetry("extracting", sample_name)

        prod_thread = threading.Thread(target=_producer, name="ui-pack-producer", daemon=True)
        prod_thread.start()
        try:
            with ThreadPoolExecutor(max_workers=decode_workers, thread_name_prefix="ui-pack-decode") as dec_pool:
                futs = [dec_pool.submit(_consumer) for _ in range(decode_workers)]
                for f in futs:
                    f.result()
        finally:
            prod_thread.join(timeout=10.0)

    if not cancelled:
        try:
            extract_linework_ui(accessor, shared_dir, force=force)
        except Exception:
            pass

    summary = {
        "schemaVersion": UI_PACK_SCHEMA_VERSION,
        "totalTargets": len(targets),
        "extracted": extracted,
        "skippedCached": skipped,
        "cancelled": cancelled,
        "errorCount": len(errors),
        "errors": errors[:30],
    }
    if not cancelled:
        _atomic_write_json(marker, summary)
    return summary


LINEWORK_SCHEMA_VERSION = 2


def extract_linework_ui(
    accessor: BundleAccessor,
    shared_dir: Path,
    *,
    force: bool = False,
) -> dict[str, Any]:
    """
    Extract screen-space `NovelLineWork.prefab` (`UICanvas 1920x1080`) 6 radial speed-line presets
    (`BlackLight`, `BlackMiddle`, `BlackStrong`, `WhiteLight`, `WhiteMiddle`, `WhiteStrong`)
    to `shared_dir/ui/linework.json` (`/data/shared/ui/linework.json`).
    """
    out_json = shared_dir / "ui" / "linework.json"
    if not force and out_json.is_file():
        try:
            cached = json.loads(out_json.read_text(encoding="utf-8"))
            if cached.get("schemaVersion") == LINEWORK_SCHEMA_VERSION and len(cached.get("presets") or {}) >= 6:
                return cached
        except Exception:
            pass

    exact_key = "Assets/Project/LazyAssets/General/UI/SceneUI/NovelUI/Prefabs/NovelLineWork.prefab"
    pk = find_key_case_insensitive(
        accessor,
        exact_key,
        prefix="Assets/Project/LazyAssets/General/UI/SceneUI/NovelUI/Prefabs/",
        suffix="/novellinework.prefab",
    )
    presets: dict[str, dict[str, Any]] = {}
    if pk is not None:
        scope = LazyUnityScope(accessor, primary_key=pk)
        attr_map: dict[int, str] = {}
        base_defaults: dict[str, float] = {
            "_radialAngle": 600.0,
            "_radialScopIn": 0.8,
            "_radialScopOut": 1.25,
            "_radialSize": 1.0,
            "_radialSpeed": 10.0,
            "_radialWaveForm": 15.0,
        }
        for obj in scope.primary_objects:
            if obj.type.name == "MonoBehaviour":
                try:
                    mt = obj.read_typetree()
                except Exception:
                    continue
                for k, v in mt.items():
                    if k.startswith("m_"):
                        continue
                    attr_map[_crc32_u32(k)] = k
                    if k in base_defaults:
                        base_defaults[k] = _f32(v, base_defaults[k])

        for obj in scope.primary_objects:
            if obj.type.name != "AnimationClip":
                continue
            try:
                ctt = obj.read_typetree()
            except Exception:
                continue
            cname = str(ctt.get("m_Name") or "")
            m_lw = re.search(r"LineWork(Black|White)_(Light|Middle|Strong)", cname, flags=re.IGNORECASE)
            if not m_lw:
                continue
            color_tok = m_lw.group(1).capitalize()
            intensity_tok = m_lw.group(2).capitalize()
            preset_key = f"{color_tok}{intensity_tok}"
            parsed = _parse_animation_clip_tt(ctt, path_crc_map={0: ""}, extra_attr_crc_map=attr_map)
            vals: dict[str, float] = dict(base_defaults)
            rgba = [1.0, 1.0, 1.0, 0.8] if color_tok == "White" else [0.0, 0.0, 0.0, 1.0]
            if parsed:
                for trk in parsed.get("tracks") or []:
                    prop = str(trk.get("property") or "")
                    v0 = _f32((trk.get("keyframes") or [{}])[0].get("v"), 0.0)
                    raw_f = prop.removeprefix("MultiEffect.")
                    if raw_f in vals:
                        vals[raw_f] = v0
                    elif raw_f == "m_Color.r":
                        rgba[0] = v0
                    elif raw_f == "m_Color.g":
                        rgba[1] = v0
                    elif raw_f == "m_Color.b":
                        rgba[2] = v0
                    elif raw_f == "m_Color.a":
                        rgba[3] = v0
            presets[preset_key] = {
                "radialAngle": round(vals["_radialAngle"], 4),
                "radialScopIn": round(vals["_radialScopIn"], 4),
                "radialScopOut": round(vals["_radialScopOut"], 4),
                "radialSize": round(vals["_radialSize"], 4),
                "radialSpeed": round(vals["_radialSpeed"], 4),
                "radialWaveForm": round(vals["_radialWaveForm"], 4),
                "color": [round(c, 4) for c in rgba],
            }

    doc: dict[str, Any] = {
        "schemaVersion": LINEWORK_SCHEMA_VERSION,
        "url": "/data/shared/ui/linework.json",
        "presets": presets,
        **presets,
    }
    if presets:
        _atomic_write_json(out_json, doc)
    return doc


# ============================================================================
# 2. 2D Stage Assets: BG, SubImage (SetNativeSize!), EventStills, Transitions, 2D FX
# ============================================================================


def extract_bg(
    accessor: BundleAccessor,
    shared_dir: Path,
    bg_name: str,
    *,
    force: bool = False,
) -> str:
    """
    Extract `bg,abg11000a` (`General/UI/BG/Novel/{0}.png`) to `shared_dir/bg/<slug>.webp`
    and return `/data/shared/bg/<slug>.webp`.
    """
    clean = str(bg_name).strip().strip("/").removesuffix(".png")
    if clean.lower().startswith("ui/bg/novel/"):
        clean = clean[len("ui/bg/novel/") :]
    slug = safe_slug(clean).lower()
    out_path = shared_dir / "bg" / f"{slug}.webp"
    url = f"/data/shared/bg/{slug}.webp"
    if not force and out_path.is_file() and out_path.stat().st_size > 0:
        return url

    exact_key = f"Assets/Project/LazyAssets/General/UI/BG/Novel/{clean}.png"
    pk = find_key_case_insensitive(
        accessor,
        exact_key,
        prefix="Assets/Project/LazyAssets/General/UI/BG/Novel/",
        suffix=f"/{clean}.png",
    )
    if pk is None:
        # Fallback direct General/{clean}.png
        pk = find_key_case_insensitive(
            accessor,
            f"Assets/Project/LazyAssets/General/{clean}.png",
            prefix="Assets/Project/LazyAssets/General/",
            suffix=f"/{clean.rsplit('/', 1)[-1]}.png",
        )
    if pk is None:
        raise KeyError(f"2D BG not found in catalog: {bg_name!r}")

    raw = accessor.get_bundle_bytes_by_key(pk)
    if raw is None:
        raise KeyError(f"Empty bundle for 2D BG: {pk}")
    env = UnityPy.load(raw)
    hit = _export_texture_or_sprite_from_env(env, clean.rsplit("/", 1)[-1])
    if hit is None:
        raise RuntimeError(f"No Texture2D/Sprite found in BG bundle {pk}")
    _save_image(hit[0], out_path, fmt="WEBP", quality=93)
    return url


def extract_subimage(
    accessor: BundleAccessor,
    shared_dir: Path,
    subimage_path: str,
    *,
    force: bool = False,
) -> dict[str, Any]:
    """
    Extract `subimage,UI/BG/Novel/abg18200a,...` (`General/{0}.png`) to lossless PNG
    and persist exact native pixel `{url, width, height}` (`SubImageMeta`) so frontend
    can reproduce Unity `SubImageBase` `SetNativeSize()` + direct `localScale` multiplier!
    """
    clean = str(subimage_path).strip().strip("/").removesuffix(".png")
    slug = safe_slug(clean.replace("/", "__")).lower()
    out_png = shared_dir / "subimages" / f"{slug}.png"
    out_meta = shared_dir / "subimages" / f"{slug}.meta.json"
    url = f"/data/shared/subimages/{slug}.png"

    if not force and out_png.is_file() and out_meta.is_file():
        return json.loads(out_meta.read_text(encoding="utf-8"))

    exact_key = f"Assets/Project/LazyAssets/General/{clean}.png"
    pk = find_key_case_insensitive(
        accessor,
        exact_key,
        prefix="Assets/Project/LazyAssets/General/",
        suffix=f"/{clean.rsplit('/', 1)[-1]}.png",
    )
    if pk is None:
        # Also try UI/BG/Novel/{clean}.png shorthand
        pk = find_key_case_insensitive(
            accessor,
            f"Assets/Project/LazyAssets/General/UI/BG/Novel/{clean}.png",
            prefix="Assets/Project/LazyAssets/General/UI/BG/Novel/",
            suffix=f"/{clean}.png",
        )
    if pk is None:
        raise KeyError(f"SubImage not found in catalog: {subimage_path!r}")

    raw = accessor.get_bundle_bytes_by_key(pk)
    if raw is None:
        raise KeyError(f"Empty bundle for SubImage: {pk}")
    env = UnityPy.load(raw)
    hit = _export_texture_or_sprite_from_env(env, clean.rsplit("/", 1)[-1])
    if hit is None:
        raise RuntimeError(f"No Texture2D/Sprite found in SubImage bundle {pk}")

    img, w, h, _ = hit
    _save_image(img, out_png, fmt="PNG")
    meta = {"url": url, "width": w, "height": h}
    _atomic_write_json(out_meta, meta)
    return meta


STILL_SCHEMA_VERSION = 3


def extract_still(
    accessor: BundleAccessor,
    shared_dir: Path,
    still_id: str,
    *,
    force: bool = False,
) -> str:
    """
    Extract `stillload` multi-layer event CG prefab (`General/Novel/EventStills/Prefabs/{0}.prefab`)
    into `shared_dir/stills/<slug>/{still.json, layers/*.webp}`, matching `StillAssetJson`.
    """
    clean = str(still_id).strip().removesuffix(".prefab")
    slug = safe_slug(clean).lower()
    out_dir = shared_dir / "stills" / slug
    url_prefix = f"/data/shared/stills/{slug}"
    still_json_path = out_dir / "still.json"
    if not force and still_json_path.is_file():
        try:
            cached_doc = json.loads(still_json_path.read_text(encoding="utf-8"))
            if cached_doc.get("schemaVersion") == STILL_SCHEMA_VERSION and bool(cached_doc.get("layers")):
                return f"{url_prefix}/still.json"
        except Exception:
            pass

    exact_key = f"Assets/Project/LazyAssets/General/Novel/EventStills/Prefabs/{clean}.prefab"
    pk = find_key_case_insensitive(
        accessor,
        exact_key,
        prefix="Assets/Project/LazyAssets/General/Novel/EventStills/Prefabs/",
        suffix=f"/{clean}.prefab",
    )
    if pk is None:
        raise KeyError(f"EventStill prefab not found in catalog: {still_id!r}")

    scope = LazyUnityScope(accessor, primary_key=pk)
    layers_dir = out_dir / "layers"
    layers_dir.mkdir(parents=True, exist_ok=True)

    go_tt_by_id: dict[int, dict[str, Any]] = {}
    rect_by_go: dict[int, dict[str, Any]] = {}
    tr_to_go: dict[int, int] = {}
    father_by_tr: dict[int, int] = {}
    children_by_tr: dict[int, list[int]] = {}
    root_trs: list[int] = []
    img_comp_by_go: dict[int, tuple[Any, dict[str, Any]]] = {}

    for obj in scope.primary_objects:
        tname = obj.type.name
        if tname == "GameObject":
            go_tt_by_id[obj.path_id] = obj.read_typetree()
        elif tname in ("RectTransform", "Transform"):
            tt = obj.read_typetree()
            _, gid = _pptr_tuple(tt.get("m_GameObject"))
            tr_to_go[obj.path_id] = gid
            rect_by_go[gid] = tt
            _, fid = _pptr_tuple(tt.get("m_Father"))
            father_by_tr[obj.path_id] = fid
            if fid == 0:
                root_trs.append(obj.path_id)
            for ch in tt.get("m_Children") or []:
                _, cid = _pptr_tuple(ch)
                if cid:
                    children_by_tr.setdefault(obj.path_id, []).append(cid)
        elif tname in ("MonoBehaviour", "SpriteRenderer"):
            try:
                tt = obj.read_typetree()
            except Exception:
                continue
            if "m_Sprite" in tt or "m_Texture" in tt:
                _, gid = _pptr_tuple(tt.get("m_GameObject"))
                if gid:
                    img_comp_by_go[gid] = (obj, tt)

    layers: list[dict[str, Any]] = []
    layer_tr_by_name: dict[str, int] = {}
    unique_branch_trs: dict[str, int] = {}
    max_w, max_h = 1920, 1080
    used_fnames: set[str] = set()
    used_layer_names: set[str] = set()

    def local_is_active(tr_id: int) -> bool:
        gid = tr_to_go.get(tr_id, 0)
        return bool(go_tt_by_id.get(gid, {}).get("m_IsActive", 1))

    def is_unique_branch_node(tr_id: int) -> str | None:
        gid = tr_to_go.get(tr_id, 0)
        nm = str(go_tt_by_id.get(gid, {}).get("m_Name") or "")
        m_u = re.fullmatch(r"Unique0*(\d+)", nm, flags=re.IGNORECASE)
        if m_u:
            return str(int(m_u.group(1)))
        return None

    def walk_tr(
        tr_id: int,
        parent_x: float,
        parent_y: float,
        parent_active: bool,
        rel_prefix: str,
        is_root: bool = False,
    ) -> None:
        nonlocal max_w, max_h
        gid = tr_to_go.get(tr_id, 0)
        gtt = go_tt_by_id.get(gid, {})
        rtt = rect_by_go.get(gid, {})
        gname = str(gtt.get("m_Name") or f"layer_{gid}")
        loc_active = bool(gtt.get("m_IsActive", 1))
        effective_active = parent_active and loc_active

        # Root RectTransform may carry editor residual m_AnchoredPosition (e.g. StillIPrologue y=-540);
        # keep root centered at (0, 0) and accumulate offsets only on descendant nodes.
        if is_root:
            cur_x, cur_y = 0.0, 0.0
            cur_path = ""
        else:
            ap = rtt.get("m_AnchoredPosition") or rtt.get("m_LocalPosition") or {}
            cur_x = parent_x + _f32(ap.get("x"), 0.0)
            cur_y = parent_y + _f32(ap.get("y"), 0.0)
            cur_path = f"{rel_prefix}/{gname}" if rel_prefix else gname

        u_num = is_unique_branch_node(tr_id)
        if u_num is not None:
            unique_branch_trs[u_num] = tr_id

        if gid in img_comp_by_go:
            comp_obj, ctt = img_comp_by_go[gid]
            ref = scope.resolve_pptr(ctt.get("m_Sprite") or ctt.get("m_Texture"), comp_obj)
            if ref is not None and ref.type.name in ("Sprite", "Texture2D"):
                sp_meta: dict[str, Any] = {}
                try:
                    if ref.type.name == "Sprite":
                        im, sp_meta = restore_untrimmed_sprite(ref, scope=scope)
                    else:
                        im = ref.read().image
                except Exception:
                    im = None
                if im is not None:
                    base_slug = safe_slug(cur_path.replace("/", "_") or gname).lower()
                    fname = f"{base_slug}.webp"
                    idx_u = 2
                    while fname in used_fnames:
                        fname = f"{base_slug}_{idx_u}.webp"
                        idx_u += 1
                    used_fnames.add(fname)
                    _save_image(im, layers_dir / fname, fmt="WEBP", quality=94)

                    raw_lname = cur_path or gname
                    lname = raw_lname
                    idx_ln = 2
                    while lname in used_layer_names:
                        lname = f"{raw_lname}#{idx_ln}"
                        idx_ln += 1
                    used_layer_names.add(lname)

                    sd = rtt.get("m_SizeDelta") or {}
                    pv = rtt.get("m_Pivot") or {}
                    lw = int(round(_f32(sd.get("x"), float(im.width)))) or im.width
                    lh = int(round(_f32(sd.get("y"), float(im.height)))) or im.height
                    max_w = max(max_w, im.width)
                    max_h = max(max_h, im.height)
                    rgba = _color_rgba(ctt.get("m_Color"), (1.0, 1.0, 1.0, 1.0))
                    layers.append(
                        {
                            "name": lname,
                            "url": f"{url_prefix}/layers/{fname}",
                            "x": round(cur_x, 2),
                            "y": round(cur_y, 2),
                            "width": lw,
                            "height": lh,
                            "pivotX": round(_f32(pv.get("x"), sp_meta.get("pivotX", 0.5)), 4),
                            "pivotY": round(_f32(pv.get("y"), sp_meta.get("pivotY", 0.5)), 4),
                            "alpha": rgba[3],
                            "visible": effective_active,
                        }
                    )
                    layer_tr_by_name[lname] = tr_id

        for ch_tr in children_by_tr.get(tr_id) or []:
            walk_tr(ch_tr, cur_x, cur_y, effective_active, cur_path, is_root=False)

    for r_tr in root_trs:
        walk_tr(r_tr, 0.0, 0.0, True, "", is_root=True)

    def is_layer_visible_for_unique_state(layer_tr_id: int, target_unique_tr: int) -> bool:
        cur = layer_tr_id
        seen: set[int] = set()
        while cur and cur not in seen:
            seen.add(cur)
            if cur == target_unique_tr:
                # Activate the selected UniqueXX branch regardless of its default m_IsActive,
                # while still requiring all ancestors above UniqueXX to be active!
                pass
            elif is_unique_branch_node(cur) is not None:
                # Another UniqueYY sibling branch: must be turned off in this state!
                return False
            else:
                if not local_is_active(cur):
                    return False
            cur = father_by_tr.get(cur, 0)
        return True

    states: dict[str, list[str]] = {
        "0": [ly["name"] for ly in layers if ly.get("visible", True)],
    }
    if unique_branch_trs:
        for st_key, u_tr in sorted(unique_branch_trs.items(), key=lambda kv: int(kv[0])):
            states[st_key] = [
                ly["name"]
                for ly in layers
                if is_layer_visible_for_unique_state(layer_tr_by_name[ly["name"]], u_tr)
            ]
    else:
        for ly in layers:
            leaf = ly["name"].rsplit("/", 1)[-1]
            m = re.search(r"(\d+)$", leaf)
            if m:
                st_id = str(int(m.group(1)))
                base_common = [
                    x["name"]
                    for x in layers
                    if not re.search(r"\d+$", x["name"].rsplit("/", 1)[-1]) and x.get("visible", True)
                ]
                states.setdefault(st_id, base_common + [ly["name"]])

    doc: dict[str, Any] = {
        "schemaVersion": STILL_SCHEMA_VERSION,
        "id": clean,
        "width": max_w,
        "height": max_h,
        "layers": layers,
        "states": states,
    }
    _atomic_write_json(still_json_path, doc)
    return f"{url_prefix}/still.json"


def extract_transition(
    accessor: BundleAccessor,
    shared_dir: Path,
    rule_name: str,
    *,
    force: bool = False,
) -> str:
    """
    Extract `transitionfade` / `transitioncrossfade` grayscale rule texture
    (`General/Novel/Transition/Textures/{0}.png`) to `shared_dir/transitions/<slug>.png`.
    """
    clean = str(rule_name).strip().removesuffix(".png")
    slug = safe_slug(clean).lower()
    out_path = shared_dir / "transitions" / f"{slug}.png"
    url = f"/data/shared/transitions/{slug}.png"
    if not force and out_path.is_file() and out_path.stat().st_size > 0:
        return url

    exact_key = f"Assets/Project/LazyAssets/General/Novel/Transition/Textures/{clean}.png"
    pk = find_key_case_insensitive(
        accessor,
        exact_key,
        prefix="Assets/Project/LazyAssets/General/Novel/Transition/Textures/",
        suffix=f"/{clean}.png",
    )
    if pk is None:
        raise KeyError(f"Transition rule texture not found in catalog: {rule_name!r}")

    raw = accessor.get_bundle_bytes_by_key(pk)
    if raw is None:
        raise KeyError(f"Empty bundle for transition rule: {pk}")
    env = UnityPy.load(raw)
    hit = _export_texture_or_sprite_from_env(env, clean)
    if hit is None:
        raise RuntimeError(f"No Texture2D found in transition bundle {pk}")
    _save_image(hit[0], out_path, fmt="PNG")
    return url


def extract_effect2d(
    accessor: BundleAccessor,
    shared_dir: Path,
    effect_name: str,
    *,
    force: bool = False,
) -> str:
    """
    Extract 2D stage effect prefab (`General/Effects/Novel/{0}.prefab` or
    `General/Effects/Novel/PrefabCreate/{0}.prefab`) into `shared_dir/effects2d/<slug>/stage.json`.
    """
    clean = str(effect_name).strip().strip("/").removesuffix(".prefab")
    slug = safe_slug(clean.replace("/", "__")).lower()
    out_dir = shared_dir / "effects2d" / slug
    url_prefix = f"/data/shared/effects2d/{slug}"

    pk = find_key_case_insensitive(
        accessor,
        f"Assets/Project/LazyAssets/General/Effects/Novel/{clean}.prefab",
        prefix="Assets/Project/LazyAssets/General/Effects/Novel/",
        suffix=f"/{clean.rsplit('/', 1)[-1]}.prefab",
    )
    if pk is None:
        pk = find_key_case_insensitive(
            accessor,
            f"Assets/Project/LazyAssets/General/Effects/Novel/PrefabCreate/{clean}.prefab",
            prefix="Assets/Project/LazyAssets/General/Effects/Novel/PrefabCreate/",
            suffix=f"/{clean.rsplit('/', 1)[-1]}.prefab",
        )
    if pk is None:
        raise KeyError(f"2D Effect prefab not found in catalog: {effect_name!r}")

    _extract_prefab_scene(
        accessor=accessor,
        primary_key=pk,
        out_dir=out_dir,
        scene_id=clean,
        target_root_name=clean.rsplit("/", 1)[-1],
        url_prefix=url_prefix,
        force=force,
    )
    return f"{url_prefix}/stage.json"


def extract_2d_assets(
    accessor: BundleAccessor,
    shared_dir: Path,
    *,
    backgrounds: list[str] | None = None,
    subimages: list[str] | None = None,
    stills: list[str] | None = None,
    transitions: list[str] | None = None,
    effects2d: list[str] | None = None,
    force: bool = False,
) -> dict[str, Any]:
    """
    Batch 2D asset extractor returning URL maps aligned with `EpisodeAssetManifest`.
    """
    out: dict[str, Any] = {
        "backgrounds": {},
        "subimages": {},
        "stills": {},
        "transitions": {},
        "effects2d": {},
    }
    for bg in backgrounds or []:
        out["backgrounds"][bg] = extract_bg(accessor, shared_dir, bg, force=force)
    for sub in subimages or []:
        out["subimages"][sub] = extract_subimage(accessor, shared_dir, sub, force=force)
    for st in stills or []:
        out["stills"][st] = extract_still(accessor, shared_dir, st, force=force)
    for tr in transitions or []:
        out["transitions"][tr] = extract_transition(accessor, shared_dir, tr, force=force)
    for fx in effects2d or []:
        out["effects2d"][fx] = extract_effect2d(accessor, shared_dir, fx, force=force)
    if not (shared_dir / "ui" / "linework.json").is_file():
        try:
            extract_linework_ui(accessor, shared_dir, force=False)
        except Exception:
            pass
    return out
