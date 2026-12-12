from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

import UnityPy

from backend.pipeline.bundle_accessor import BundleAccessor
from backend.pipeline.extract_dot3d import (
    LazyUnityScope,
    _atomic_write_json,
    _crc32_u32,
    _f32,
    _parse_animation_clip_tt,
    _pptr_tuple,
    _save_image,
    find_key_case_insensitive,
    restore_untrimmed_sprite,
    safe_slug,
)


def _normalize_chara_id(raw: str) -> str:
    val = str(raw or "").strip().removesuffix(".prefab")
    if val.lower().startswith("charastand"):
        val = val[len("charastand") :]
    return val


def _normalize_face_key(go_name: str) -> str:
    clean = re.sub(r"^face[_-]?", "", (go_name or "").strip(), flags=re.IGNORECASE)
    clean = safe_slug(clean or go_name, "normal")
    return clean.upper()


def _resolve_charastand_key(accessor: BundleAccessor, chara_id: str) -> tuple[str, bool]:
    """
    Locate a CharaStand prefab across both `R18-Only/CharaStand` and `General/CharaStand`
    (`G`, `X`, `Sub` subfolders), returning `(primary_key, is_r18_variant)`.
    """
    cid = _normalize_chara_id(chara_id)
    is_x = cid.upper().endswith("X")

    candidates = [
        f"Assets/Project/LazyAssets/R18-Only/CharaStand/Novel/Prefabs/G/CharaStand{cid}.prefab",
        f"Assets/Project/LazyAssets/R18-Only/CharaStand/Novel/Prefabs/X/CharaStand{cid}.prefab",
        f"Assets/Project/LazyAssets/R18-Only/CharaStand/Novel/Prefabs/Sub/CharaStand{cid}.prefab",
        f"Assets/Project/LazyAssets/General/CharaStand/Novel/Prefabs/G/CharaStand{cid}.prefab",
        f"Assets/Project/LazyAssets/General/CharaStand/Novel/Prefabs/X/CharaStand{cid}.prefab",
        f"Assets/Project/LazyAssets/General/CharaStand/Novel/Prefabs/Sub/CharaStand{cid}.prefab",
    ]
    if not cid.upper().endswith(("G", "X")):
        candidates.extend(
            [
                f"Assets/Project/LazyAssets/R18-Only/CharaStand/Novel/Prefabs/G/CharaStand{cid}G.prefab",
                f"Assets/Project/LazyAssets/General/CharaStand/Novel/Prefabs/G/CharaStand{cid}G.prefab",
            ]
        )

    for cand in candidates:
        if accessor.has_key(cand):
            return (cand, "/X/" in cand or is_x)

    # Case-insensitive scan
    suffix_want = f"/charastand{cid.lower()}.prefab"
    for pfx in (
        "Assets/Project/LazyAssets/R18-Only/CharaStand/",
        "Assets/Project/LazyAssets/General/CharaStand/",
    ):
        for k in accessor.find_keys(prefix=pfx):
            if k.lower().endswith(suffix_want):
                return (k, "/x/" in k.lower() or is_x)

    raise KeyError(f"CharaStand prefab not found in catalog: {chara_id!r}")


def _extract_shared_poses(accessor: BundleAccessor, shared_dir: Path) -> dict[str, dict[str, Any]]:
    """
    Extract shared `General/Common/Novel/Animator/Pose00..03.anim` transform offsets once
    and cache at `shared_dir/charastands/_shared_poses_v2.json`.
    """
    cache_path = shared_dir / "charastands" / "_shared_poses_v2.json"
    if cache_path.is_file():
        try:
            return json.loads(cache_path.read_text(encoding="utf-8"))
        except Exception:
            pass

    poses: dict[str, dict[str, Any]] = {
        "0": {"offsetX": 0.0, "offsetY": 0.0, "scaleX": 1.0, "scaleY": 1.0, "rotateZ": 0.0},
        "POSE00": {"offsetX": 0.0, "offsetY": 0.0, "scaleX": 1.0, "scaleY": 1.0, "rotateZ": 0.0},
    }
    for idx in range(4):
        pk = f"Assets/Project/LazyAssets/General/Common/Novel/Animator/Pose0{idx}.anim"
        if not accessor.has_key(pk):
            continue
        try:
            raw = accessor.get_bundle_bytes_by_key(pk)
            if not raw:
                continue
            env = UnityPy.load(raw)
            for obj in env.objects:
                if obj.type.name != "AnimationClip":
                    continue
                tt = obj.read_typetree()
                if str(tt.get("m_Name") or "") != f"Pose0{idx}":
                    continue
                parsed = _parse_animation_clip_tt(tt, path_crc_map={0: ""})
                pose_entry: dict[str, Any] = {
                    "offsetX": 0.0,
                    "offsetY": 0.0,
                    "scaleX": 1.0,
                    "scaleY": 1.0,
                    "rotateZ": 0.0,
                }
                if parsed:
                    for trk in parsed.get("tracks", []):
                        prop = trk["property"]
                        val = trk["keyframes"][-1]["v"] if trk.get("keyframes") else 0.0
                        if prop.endswith("Position.x") or prop.endswith("anchoredPosition.x"):
                            pose_entry["offsetX"] = val
                        elif prop.endswith("Position.y") or prop.endswith("anchoredPosition.y"):
                            pose_entry["offsetY"] = val
                        elif prop.endswith("Scale.x"):
                            pose_entry["scaleX"] = val
                        elif prop.endswith("Scale.y"):
                            pose_entry["scaleY"] = val
                        elif prop.endswith("EulerAngles.z") or prop.endswith("EulerAnglesRaw.z"):
                            pose_entry["rotateZ"] = val
                poses[str(idx)] = pose_entry
                poses[f"POSE0{idx}"] = pose_entry
                break
        except Exception:
            continue

    _atomic_write_json(cache_path, poses)
    return poses


CHARASTAND_SCHEMA_VERSION = 6
EMOTION2D_SCHEMA_VERSION = 3

# CharaHeightPos.prefab ground-truth initial Y offset table (1920x1080 NormalCanvas space)
CHARA_HEIGHT_POS_TABLE: dict[int, float] = {
    0: 160.0,   # Tall
    1: 102.0,   # Mid
    2: 44.0,    # Short
    3: 210.0,   # TallPlus
    4: -126.0,  # Tiny
}


def extract_charastand(
    accessor: BundleAccessor,
    shared_dir: Path,
    chara_id: str,
    *,
    force: bool = False,
) -> str:
    """
    Extract a 2D `CharaStand` prefab (both `G`/`Sub` general and `X` R18 variants) to
    `shared_dir/charastands/<slug>/{manifest.json, body.webp, faces/*.webp, masks/*.webp, items/*.webp}`,
    conforming to `CharaStandManifest` in `frontend/src/types/contracts.ts`.
    """
    cid = _normalize_chara_id(chara_id)
    pk, is_r18 = _resolve_charastand_key(accessor, cid)
    # Use actual stem ID from resolved key (e.g. if caller passed '100201000' -> '100201000G')
    resolved_stem = pk.rsplit("/", 1)[-1].removesuffix(".prefab")
    resolved_id = _normalize_chara_id(resolved_stem)
    slug = safe_slug(resolved_id).lower()

    out_dir = shared_dir / "charastands" / slug
    url_prefix = f"/data/shared/charastands/{slug}"
    manifest_path = out_dir / "manifest.json"
    if not force and manifest_path.is_file():
        try:
            cached_doc = json.loads(manifest_path.read_text(encoding="utf-8"))
            has_visual_layers = bool(
                cached_doc.get("baseLayers")
                or cached_doc.get("faces")
                or cached_doc.get("backLayers")
                or cached_doc.get("frontLayers")
            )
            if cached_doc.get("schemaVersion") == CHARASTAND_SCHEMA_VERSION and has_visual_layers:
                return f"{url_prefix}/manifest.json"
        except Exception:
            pass

    scope = LazyUnityScope(accessor, primary_key=pk)
    out_dir.mkdir(parents=True, exist_ok=True)
    faces_dir = out_dir / "faces"
    masks_dir = out_dir / "masks"
    items_dir = out_dir / "items"
    faces_dir.mkdir(parents=True, exist_ok=True)

    go_name_by_id: dict[int, str] = {}
    go_active_by_id: dict[int, bool] = {}
    rect_by_tr_id: dict[int, dict[str, Any]] = {}
    tr_by_go_id: dict[int, int] = {}
    tr_to_go_id: dict[int, int] = {}
    father_by_tr_id: dict[int, int] = {}
    sprite_pptr_by_go: dict[int, tuple[Any, Any]] = {}
    height_type = 1  # Default Mid (+102.0)

    for obj in scope.primary_objects:
        tname = obj.type.name
        if tname == "GameObject":
            tt = obj.read_typetree()
            go_name_by_id[obj.path_id] = str(tt.get("m_Name") or f"GO_{obj.path_id}")
            go_active_by_id[obj.path_id] = bool(tt.get("m_IsActive", 1))
        elif tname in ("RectTransform", "Transform"):
            tt = obj.read_typetree()
            _, gid = _pptr_tuple(tt.get("m_GameObject"))
            _, fid = _pptr_tuple(tt.get("m_Father"))
            rect_by_tr_id[obj.path_id] = tt
            tr_by_go_id[gid] = obj.path_id
            tr_to_go_id[obj.path_id] = gid
            father_by_tr_id[obj.path_id] = fid
        elif tname in ("MonoBehaviour", "SpriteRenderer"):
            try:
                tt = obj.read_typetree()
            except Exception:
                continue
            if "_heightType" in tt:
                height_type = int(tt.get("_heightType") if tt.get("_heightType") is not None else 1)
            sp = tt.get("m_Sprite")
            if isinstance(sp, dict) and int(sp.get("m_PathID") or 0) != 0:
                _, gid = _pptr_tuple(tt.get("m_GameObject"))
                if gid:
                    sprite_pptr_by_go[gid] = (obj, sp)

    def world_xform_for_go(gid: int) -> tuple[float, float, float, float]:
        """
        Compute root-relative `(wx, wy, ws_x, ws_y)` in CharaStand 1920x1080 space,
        properly propagating parent `m_LocalScale` (e.g. `Body` scale = 0.75 -> `FaceContent` ap * 0.75).
        """
        cur = tr_by_go_id.get(gid, 0)
        chain: list[int] = []
        seen: set[int] = set()
        while cur and cur not in seen and cur in rect_by_tr_id:
            seen.add(cur)
            if father_by_tr_id.get(cur, 0) == 0:
                break
            chain.append(cur)
            cur = father_by_tr_id.get(cur, 0)
        chain.reverse()
        wx, wy = 0.0, 0.0
        ws_x, ws_y = 1.0, 1.0
        for tid in chain:
            rtt = rect_by_tr_id[tid]
            ap = rtt.get("m_AnchoredPosition") or rtt.get("m_LocalPosition") or {}
            sc = rtt.get("m_LocalScale") or {}
            wx += ws_x * _f32(ap.get("x"), 0.0)
            wy += ws_y * _f32(ap.get("y"), 0.0)
            ws_x *= _f32(sc.get("x"), 1.0)
            ws_y *= _f32(sc.get("y"), 1.0)
        return (round(wx, 4), round(wy, 4), round(ws_x, 5), round(ws_y, 5))

    def find_named_rect(want_name: str) -> dict[str, Any] | None:
        w_low = want_name.lower()
        for gid, gname in go_name_by_id.items():
            if gname.lower() == w_low:
                tr_id = tr_by_go_id.get(gid, 0)
                rtt = rect_by_tr_id.get(tr_id, {})
                sd = rtt.get("m_SizeDelta") or {}
                pv = rtt.get("m_Pivot") or {}
                wx, wy, ws_x, ws_y = world_xform_for_go(gid)
                raw_w = _f32(sd.get("x"), 0.0)
                raw_h = _f32(sd.get("y"), 0.0)
                return {
                    "x": wx,
                    "y": wy,
                    "width": round(raw_w * abs(ws_x), 4),
                    "height": round(raw_h * abs(ws_y), 4),
                    "rawWidth": round(raw_w, 3),
                    "rawHeight": round(raw_h, 3),
                    "scaleX": ws_x,
                    "scaleY": ws_y,
                    "pivotX": round(_f32(pv.get("x"), 0.5), 4),
                    "pivotY": round(_f32(pv.get("y"), 0.5), 4),
                }
        return None

    def ancestor_names(gid: int) -> list[str]:
        cur = tr_by_go_id.get(gid, 0)
        out_names: list[str] = []
        seen: set[int] = set()
        while cur and cur not in seen:
            seen.add(cur)
            g = tr_to_go_id.get(cur, 0)
            if g in go_name_by_id:
                out_names.append(go_name_by_id[g])
            cur = father_by_tr_id.get(cur, 0)
        return out_names

    canvas_w = 2048
    canvas_h = 2048
    pivot_x = 0.5
    pivot_y = 0.5
    body_scale = 1.0
    base_layers: list[dict[str, Any]] = []
    back_layers: list[dict[str, Any]] = []
    front_layers: list[dict[str, Any]] = []
    pose_layers: dict[str, list[dict[str, Any]]] = {
        "0": [],
        "POSE00": [],
        "1": [],
        "POSE01": [],
        "2": [],
        "POSE02": [],
        "3": [],
        "POSE03": [],
    }
    faces: dict[str, list[dict[str, Any]]] = {}
    blink_faces: dict[str, list[dict[str, Any]]] = {}
    masks: dict[str, list[dict[str, Any]]] = {}
    items: dict[str, list[dict[str, Any]]] = {}
    poses_dir = out_dir / "poses"
    back_dir = out_dir / "back"
    used_fnames: set[str] = set()

    def _dedup_fname(rel_folder: str, stem: str, ext: str = ".webp") -> str:
        base_s = safe_slug(stem or "layer").lower()
        cand = f"{base_s}{ext}"
        idx_d = 2
        while f"{rel_folder}/{cand}" in used_fnames:
            cand = f"{base_s}_{idx_d}{ext}"
            idx_d += 1
        used_fnames.add(f"{rel_folder}/{cand}")
        return cand

    def _is_chain_active(gid: int) -> bool:
        cur = tr_by_go_id.get(gid, 0)
        seen: set[int] = set()
        while cur and cur not in seen:
            seen.add(cur)
            g = tr_to_go_id.get(cur, 0)
            if not go_active_by_id.get(g, True):
                return False
            cur = father_by_tr_id.get(cur, 0)
        return True

    for gid, (comp_obj, sp_pptr) in sprite_pptr_by_go.items():
        gname = go_name_by_id.get(gid, "")
        if gname == "SilhouettePanel":
            continue
        sp_reader = scope.resolve_pptr(sp_pptr, comp_obj)
        if sp_reader is None or sp_reader.type.name != "Sprite":
            continue
        try:
            img, sp_meta = restore_untrimmed_sprite(sp_reader, scope=scope)
        except Exception:
            img = None
            sp_meta = {}
        if img is None:
            continue

        tr_id = tr_by_go_id.get(gid, 0)
        rtt = rect_by_tr_id.get(tr_id, {})
        sd = rtt.get("m_SizeDelta") or {}
        pv = rtt.get("m_Pivot") or {}
        layer_px = round(_f32(pv.get("x"), sp_meta.get("pivotX", 0.5)), 4)
        layer_py = round(_f32(pv.get("y"), sp_meta.get("pivotY", 0.5)), 4)
        wx, wy, ws_x, ws_y = world_xform_for_go(gid)
        anc_names = ancestor_names(gid)  # [self, parent, grandparent, ..., root]
        anc_low = [a.lower() for a in anc_names]

        def _make_layer(rel_url: str, w_val: float, h_val: float) -> dict[str, Any]:
            return {
                "url": f"{url_prefix}/{rel_url}",
                "x": wx,
                "y": wy,
                "width": round(w_val, 4),
                "height": round(h_val, 4),
                "rawWidth": img.width,
                "rawHeight": img.height,
                "scaleX": ws_x,
                "scaleY": ws_y,
                "pivotX": layer_px,
                "pivotY": layer_py,
            }

        pose_match = next((re.match(r"^pose0?(\d+)$", a, flags=re.IGNORECASE) for a in anc_names if re.match(r"^pose0?(\d+)$", a, flags=re.IGNORECASE)), None)

        if gname.lower() == "body":
            fname = "body.webp"
            _save_image(img, out_dir / fname, fmt="WEBP", quality=95)
            raw_bw = _f32(sd.get("x"), float(img.width)) or float(img.width)
            raw_bh = _f32(sd.get("y"), float(img.height)) or float(img.height)
            scaled_bw = round(raw_bw * abs(ws_x), 4)
            scaled_bh = round(raw_bh * abs(ws_y), 4)
            canvas_w = int(round(scaled_bw))
            canvas_h = int(round(scaled_bh))
            pivot_x = layer_px
            pivot_y = layer_py
            body_scale = round(abs(ws_y), 5)
            base_layers.append(_make_layer(fname, scaled_bw, scaled_bh))
        elif "frontcontent" in anc_low or pose_match is not None:
            poses_dir.mkdir(parents=True, exist_ok=True)
            p_num = int(pose_match.group(1)) if pose_match else 0
            fname = _dedup_fname("poses", f"pose0{p_num}_{gname}")
            _save_image(img, poses_dir / fname, fmt="WEBP", lossless=True)
            l_item = _make_layer(f"poses/{fname}", img.width * abs(ws_x), img.height * abs(ws_y))
            if pose_match is not None:
                pose_layers.setdefault(str(p_num), []).append(l_item)
                pose_layers.setdefault(f"POSE0{p_num}", []).append(l_item)
            elif _is_chain_active(gid):
                front_layers.append(l_item)
        elif "backcontent" in anc_low:
            if _is_chain_active(gid):
                back_dir.mkdir(parents=True, exist_ok=True)
                fname = _dedup_fname("back", gname)
                _save_image(img, back_dir / fname, fmt="WEBP", lossless=True)
                back_layers.append(_make_layer(f"back/{fname}", img.width * abs(ws_x), img.height * abs(ws_y)))
        elif any("mask" in a for a in anc_low) or gname.lower().startswith("mask"):
            masks_dir.mkdir(parents=True, exist_ok=True)
            mkey = safe_slug(re.sub(r"^mask[_-]?", "", gname, flags=re.IGNORECASE) or gname).upper()
            fname = _dedup_fname("masks", mkey)
            _save_image(img, masks_dir / fname, fmt="WEBP", lossless=True)
            masks.setdefault(mkey, []).append(
                _make_layer(f"masks/{fname}", img.width * abs(ws_x), img.height * abs(ws_y))
            )
        elif any("item" in a for a in anc_low) or gname.lower().startswith("item"):
            items_dir.mkdir(parents=True, exist_ok=True)
            ikey = safe_slug(re.sub(r"^item[_-]?", "", gname, flags=re.IGNORECASE) or gname).upper()
            fname = _dedup_fname("items", ikey)
            _save_image(img, items_dir / fname, fmt="WEBP", lossless=True)
            items.setdefault(ikey, []).append(
                _make_layer(f"items/{fname}", img.width * abs(ws_x), img.height * abs(ws_y))
            )
        else:
            parent_name = anc_names[1] if len(anc_names) > 1 else ""
            if gname.lower() == "closed" and parent_name and parent_name.lower() != "facecontent":
                parent_fkey = _normalize_face_key(parent_name)
                stem = "closed" if parent_fkey == "NORMAL" else f"{parent_fkey.lower()}_closed"
                fname = _dedup_fname("faces", stem)
                _save_image(img, faces_dir / fname, fmt="WEBP", lossless=True)
                layer_item = _make_layer(f"faces/{fname}", img.width * abs(ws_x), img.height * abs(ws_y))
                blink_faces.setdefault(parent_fkey, []).append(layer_item)
                if parent_fkey == "NORMAL":
                    faces.setdefault("CLOSED", []).append(layer_item)
            else:
                # If nested inside a face group (e.g. FaceContent/Unique01/PartA), group under the child of FaceContent
                face_group_name = gname
                if "facecontent" in anc_low:
                    fc_idx = anc_low.index("facecontent")
                    if fc_idx >= 1:
                        face_group_name = anc_names[fc_idx - 1]
                        # Skip inactive optional sub-overlays inside a face group unless it's the face root itself
                        if fc_idx > 1 and not go_active_by_id.get(gid, True):
                            continue
                fkey = _normalize_face_key(face_group_name)
                fname = _dedup_fname("faces", fkey if face_group_name == gname else f"{fkey}_{gname}")
                _save_image(img, faces_dir / fname, fmt="WEBP", lossless=True)
                layer_item = _make_layer(f"faces/{fname}", img.width * abs(ws_x), img.height * abs(ws_y))
                faces.setdefault(fkey, []).append(layer_item)

    poses = _extract_shared_poses(accessor, shared_dir)
    default_height = CHARA_HEIGHT_POS_TABLE.get(height_type, 102.0)

    manifest_doc: dict[str, Any] = {
        "schemaVersion": CHARASTAND_SCHEMA_VERSION,
        "id": resolved_id,
        "is_r18": is_r18,
        "heightType": height_type,
        "defaultHeight": default_height,
        "bodyScale": body_scale,
        "layerCoordsScaled": True,
        "canvasWidth": canvas_w,
        "canvasHeight": canvas_h,
        "pivotX": pivot_x,
        "pivotY": pivot_y,
        "backLayers": back_layers,
        "baseLayers": base_layers,
        "frontLayers": front_layers,
        "faces": faces,
        "blinkFaces": blink_faces,
        "poses": poses,
        "poseLayers": pose_layers,
        "masks": masks,
        "items": items,
        "anchors": {
            "body": find_named_rect("Body"),
            "faceContent": find_named_rect("FaceContent"),
            "backContent": find_named_rect("BackContent"),
            "frontContent": find_named_rect("FrontContent"),
            "emotion": find_named_rect("EmotionPos"),
            "effect": find_named_rect("EffectPos"),
            "zoom": find_named_rect("StandZoomPos"),
            "pose": find_named_rect("Pose"),
        },
    }
    _atomic_write_json(manifest_path, manifest_doc)
    return f"{url_prefix}/manifest.json"


def extract_emotion2d(
    accessor: BundleAccessor,
    shared_dir: Path,
    emo_name: str,
    *,
    force: bool = False,
) -> str:
    """
    Extract a 2D CharaStand head emotion prefab (`General/UI/Emotion/CharaStand/Prefabs/Emo_{0}.prefab`)
    into `shared_dir/emotions2d/<slug>/{emotion.json, *.png}`.
    """
    clean = str(emo_name).strip().removesuffix(".prefab")
    if clean.lower().startswith("emo_"):
        clean = clean[4:]
    slug = safe_slug(clean).lower()
    out_dir = shared_dir / "emotions2d" / slug
    url_prefix = f"/data/shared/emotions2d/{slug}"
    emo_json_path = out_dir / "emotion.json"
    if not force and emo_json_path.is_file():
        try:
            cached_emo = json.loads(emo_json_path.read_text(encoding="utf-8"))
            cached_parts = cached_emo.get("parts") or []
            has_part_tex = isinstance(cached_parts, list) and len(cached_parts) > 0 and any(
                isinstance(p, dict)
                and isinstance(p.get("url"), str)
                and (out_dir / Path(p["url"]).name).is_file()
                and (out_dir / Path(p["url"]).name).stat().st_size > 0
                for p in cached_parts
            )
            if cached_emo.get("schemaVersion") == EMOTION2D_SCHEMA_VERSION and has_part_tex:
                return f"{url_prefix}/emotion.json"
        except Exception:
            pass

    exact_key = f"Assets/Project/LazyAssets/General/UI/Emotion/CharaStand/Prefabs/Emo_{clean}.prefab"
    pk = find_key_case_insensitive(
        accessor,
        exact_key,
        prefix="Assets/Project/LazyAssets/General/UI/Emotion/CharaStand/Prefabs/",
        suffix=f"emo_{clean}.prefab",
    )
    if pk is None:
        raise KeyError(f"2D CharaStand Emotion prefab not found in catalog: {emo_name!r}")

    scope = LazyUnityScope(accessor, primary_key=pk)
    out_dir.mkdir(parents=True, exist_ok=True)

    go_names: dict[int, str] = {}
    go_active: dict[int, bool] = {}
    rects: dict[int, dict[str, Any]] = {}
    tr_by_id: dict[int, dict[str, Any]] = {}
    tr_by_go: dict[int, int] = {}
    tr_to_go: dict[int, int] = {}
    father_by_tr: dict[int, int] = {}
    sprite_refs: list[tuple[int, Any, Any, float]] = []
    queued_clips: list[tuple[int, dict[str, Any]]] = []
    standalone_clips: list[dict[str, Any]] = []
    duration = 1.0
    loop_flag = False
    tracks: list[dict[str, Any]] = []

    for obj in scope.primary_objects:
        tname = obj.type.name
        if tname == "GameObject":
            gtt = obj.read_typetree()
            go_names[obj.path_id] = str(gtt.get("m_Name") or "")
            go_active[obj.path_id] = bool(gtt.get("m_IsActive", 1))
        elif tname in ("RectTransform", "Transform"):
            tt = obj.read_typetree()
            _, gid = _pptr_tuple(tt.get("m_GameObject"))
            _, fid = _pptr_tuple(tt.get("m_Father"))
            rects[gid] = tt
            tr_by_id[obj.path_id] = tt
            tr_by_go[gid] = obj.path_id
            tr_to_go[obj.path_id] = gid
            father_by_tr[obj.path_id] = fid
        elif tname in ("MonoBehaviour", "SpriteRenderer"):
            try:
                tt = obj.read_typetree()
            except Exception:
                continue
            sp = tt.get("m_Sprite")
            if isinstance(sp, dict) and int(sp.get("m_PathID") or 0) != 0:
                _, gid = _pptr_tuple(tt.get("m_GameObject"))
                col_d = tt.get("m_Color")
                alpha_v = _f32(col_d.get("a"), 1.0) if isinstance(col_d, dict) else 1.0
                sprite_refs.append((gid, obj, sp, alpha_v))
        elif tname == "Animator":
            try:
                att = obj.read_typetree()
                _, anim_gid = _pptr_tuple(att.get("m_GameObject"))
                ctrl = scope.resolve_pptr(att.get("m_Controller"), obj)
                if ctrl is not None:
                    ctt = ctrl.read_typetree()
                    for cp in ctt.get("m_AnimationClips") or []:
                        cr = scope.resolve_pptr(cp, ctrl)
                        if cr is not None and cr.type.name == "AnimationClip":
                            queued_clips.append((anim_gid, cr.read_typetree()))
                    for ov in ctt.get("m_Clips") or []:
                        if isinstance(ov, dict):
                            ov_c = scope.resolve_pptr(ov.get("m_OverrideClip"), ctrl) or scope.resolve_pptr(ov.get("m_OriginalClip"), ctrl)
                            if ov_c is not None and ov_c.type.name == "AnimationClip":
                                queued_clips.append((anim_gid, ov_c.read_typetree()))
            except Exception:
                pass
        elif tname == "AnimationClip":
            try:
                standalone_clips.append(obj.read_typetree())
            except Exception:
                pass

    # Find root Transform matching `Emo_<clean>` (in case bundle shares multiple emotion prefabs)
    root_tr_ids = [tid for tid, fid in father_by_tr.items() if fid == 0 or fid not in tr_by_id]
    chosen_root_tr = root_tr_ids[0] if root_tr_ids else 0
    want_root_low = f"emo_{clean}".lower()
    for rtid in root_tr_ids:
        rname = go_names.get(tr_to_go.get(rtid, 0), "").lower()
        if rname == want_root_low or clean.lower() in rname:
            chosen_root_tr = rtid
            break

    children_by_tr: dict[int, list[int]] = {}
    for tid, fid in father_by_tr.items():
        if fid in tr_by_id:
            children_by_tr.setdefault(fid, []).append(tid)

    subtree_tr_set: set[int] = set()

    def _collect_sub(cur_t: int) -> None:
        if not cur_t or cur_t in subtree_tr_set:
            return
        subtree_tr_set.add(cur_t)
        for ch_t in children_by_tr.get(cur_t) or []:
            _collect_sub(ch_t)

    _collect_sub(chosen_root_tr)

    def _rel_path_from_root(tid: int) -> str:
        chain: list[str] = []
        cur = tid
        seen: set[int] = set()
        while cur and cur not in seen and cur in tr_by_id:
            seen.add(cur)
            if cur == chosen_root_tr:
                break
            chain.append(go_names.get(tr_to_go.get(cur, 0), ""))
            cur = father_by_tr.get(cur, 0)
        chain.reverse()
        return "/".join(chain)

    def _descendant_crcs(base_tid: int) -> dict[int, str]:
        cmap: dict[int, str] = {0: ""}

        def _w(cur_t: int, rel_s: str) -> None:
            for ch_t in children_by_tr.get(cur_t) or []:
                cn = go_names.get(tr_to_go.get(ch_t, 0), "")
                sub = f"{rel_s}/{cn}" if rel_s else cn
                cmap[_crc32_u32(sub)] = sub
                _w(ch_t, sub)

        _w(base_tid, "")
        return cmap

    place_offset = [0.0, 0.0]
    for ch_tid in children_by_tr.get(chosen_root_tr) or []:
        if go_names.get(tr_to_go.get(ch_tid, 0), "").lower() == "place":
            pr = tr_by_id.get(ch_tid, {})
            pap = pr.get("m_AnchoredPosition") or pr.get("m_LocalPosition") or {}
            place_offset = [round(_f32(pap.get("x"), 0.0), 3), round(_f32(pap.get("y"), 0.0), 3)]
            break

    subtree_queued = [(ag, ct) for (ag, ct) in queued_clips if tr_by_go.get(ag, 0) in subtree_tr_set]
    if not subtree_queued and standalone_clips and chosen_root_tr:
        root_gid = tr_to_go.get(chosen_root_tr, 0)
        # Prefer clip matching `Emo_<clean>` first
        sorted_sc = sorted(
            standalone_clips,
            key=lambda c: 0 if clean.lower() in str(c.get("m_Name") or "").lower() else 1,
        )
        for s_clip in sorted_sc:
            subtree_queued.append((root_gid, s_clip))

    for anim_gid, clip_tt in subtree_queued:
        anim_tid = tr_by_go.get(anim_gid, chosen_root_tr)
        if not anim_tid:
            continue
        parsed = _parse_animation_clip_tt(clip_tt, path_crc_map=_descendant_crcs(anim_tid))
        if parsed and parsed.get("tracks"):
            pfx = _rel_path_from_root(anim_tid)
            for trk in parsed["tracks"]:
                trk["path"] = f"{pfx}/{trk['path']}".strip("/") if (pfx and trk["path"]) else (pfx or trk["path"])
            duration = parsed["duration"]
            loop_flag = bool(parsed.get("loop", False))
            tracks = parsed["tracks"]
            break

    parts: list[dict[str, Any]] = []
    used: set[str] = set()
    for gid, comp_obj, sp_pptr, alpha_v in sprite_refs:
        tid = tr_by_go.get(gid, 0)
        if subtree_tr_set and tid not in subtree_tr_set:
            continue
        if go_names.get(gid, "").lower() == "dummy":
            continue
        sp_r = scope.resolve_pptr(sp_pptr, comp_obj)
        if sp_r is None or sp_r.type.name != "Sprite":
            continue
        try:
            img, sp_meta = restore_untrimmed_sprite(sp_r, scope=scope)
        except Exception:
            img = None
            sp_meta = {}
        if img is None:
            continue
        pname = safe_slug(go_names.get(gid, "part")).lower()
        fname = f"{pname}.png"
        idx_u = 2
        while fname in used:
            fname = f"{pname}_{idx_u}.png"
            idx_u += 1
        used.add(fname)
        _save_image(img, out_dir / fname, fmt="PNG")
        rtt = rects.get(gid, {})
        ap = rtt.get("m_AnchoredPosition") or rtt.get("m_LocalPosition") or {}
        sd = rtt.get("m_SizeDelta") or {}
        pv = rtt.get("m_Pivot") or {}
        sc_d = rtt.get("m_LocalScale") or {}
        rot_q = rtt.get("m_LocalRotation") or {}
        qz = _f32(rot_q.get("z"), 0.0)
        qw = _f32(rot_q.get("w"), 1.0)
        import math as _math
        rot_deg = round(_math.degrees(2.0 * _math.atan2(qz, qw)), 4)
        parts.append(
            {
                "name": go_names.get(gid, pname),
                "path": _rel_path_from_root(tid),
                "url": f"{url_prefix}/{fname}",
                "x": round(_f32(ap.get("x"), 0.0), 2),
                "y": round(_f32(ap.get("y"), 0.0), 2),
                "width": int(round(_f32(sd.get("x"), float(img.width)))) or img.width,
                "height": int(round(_f32(sd.get("y"), float(img.height)))) or img.height,
                "scaleX": round(_f32(sc_d.get("x"), 1.0), 5),
                "scaleY": round(_f32(sc_d.get("y"), 1.0), 5),
                "rotationZ": rot_deg,
                "alpha": round(alpha_v, 4),
                "active": bool(go_active.get(gid, True)),
                "pivotX": round(_f32(pv.get("x"), sp_meta.get("pivotX", 0.5)), 4),
                "pivotY": round(_f32(pv.get("y"), sp_meta.get("pivotY", 0.5)), 4),
            }
        )

    doc = {
        "schemaVersion": EMOTION2D_SCHEMA_VERSION,
        "id": clean,
        "duration": duration,
        "loop": loop_flag,
        "placeOffset": place_offset,
        "parts": parts,
        "keyframes": tracks,
    }
    _atomic_write_json(emo_json_path, doc)
    return f"{url_prefix}/emotion.json"


def extract_charastand_assets(
    accessor: BundleAccessor,
    shared_dir: Path,
    *,
    charastands: list[str] | None = None,
    emotions2d: list[str] | None = None,
    force: bool = False,
) -> dict[str, dict[str, str]]:
    out: dict[str, dict[str, str]] = {"charastands": {}, "emotions2d": {}}
    for cid in charastands or []:
        out["charastands"][cid] = extract_charastand(accessor, shared_dir, cid, force=force)
    for emo in emotions2d or []:
        out["emotions2d"][emo] = extract_emotion2d(accessor, shared_dir, emo, force=force)
    return out
