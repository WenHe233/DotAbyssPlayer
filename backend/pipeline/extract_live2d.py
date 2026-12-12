from __future__ import annotations

import json
import math
import re
import struct
import zlib
from collections import defaultdict
from pathlib import Path
from typing import Any

import UnityPy

from backend.pipeline.bundle_accessor import BundleAccessor
from backend.pipeline.extract_dot3d import (
    LazyUnityScope,
    _atomic_write_bytes,
    _atomic_write_json,
    _f32,
    _pptr_tuple,
    _save_image,
    safe_slug,
)

LIVE2D_SCHEMA_VERSION = 5

_CRC_VALUE = zlib.crc32(b"Value") & 0xFFFFFFFF          # 3702945584 (CubismParameter.Value)
_CRC_OPACITY = zlib.crc32(b"Opacity") & 0xFFFFFFFF      # 2353026298 (CubismPart.Opacity)
_CRC_IS_ACTIVE = zlib.crc32(b"m_IsActive") & 0xFFFFFFFF # 2086281974 (GameObject.m_IsActive)

_ANIM_PARAM_TYPES: dict[int, str] = {
    1: "Float",
    3: "Int",
    4: "Bool",
    9: "Trigger",
}

_ANIM_COND_MODES: dict[int, str] = {
    1: "If",
    2: "IfNot",
    3: "Greater",
    4: "Less",
    6: "Equals",
    7: "NotEqual",
}

_CUBISM_BLEND_MODES: dict[int, str] = {
    0: "Override",
    1: "Additive",
    2: "Multiply",
}


def _natural_key(value: str) -> list[Any]:
    return [int(part) if part.isdigit() else part.lower() for part in re.split(r"(\d+)", value or "")]


def _unique_filename(stem: str, seen: set[str], suffix: str) -> str:
    base = stem[: -len(suffix)] if stem.lower().endswith(suffix.lower()) else stem
    cand = f"{base}{suffix}"
    idx = 2
    while cand.lower() in seen:
        cand = f"{base}_{idx}{suffix}"
        idx += 1
    seen.add(cand.lower())
    return cand


def _crc32_u32(path: str) -> int:
    return zlib.crc32(path.encode("utf-8")) & 0xFFFFFFFF


def _u32_to_f32(word: int) -> float:
    return struct.unpack("<f", struct.pack("<I", int(word) & 0xFFFFFFFF))[0]


def _tt_get(d: Any, key: str, default: Any = None) -> Any:
    """
    Read a field from a Unity 6 TypeTree dictionary, transparently handling reference-cast
    key prefixes such as `"(int&)m_LayerBlendingMode"`, `"(uint&)..."`, `"(bool&)..."`, etc.
    """
    if not isinstance(d, dict):
        return default
    if key in d and d[key] is not None:
        return d[key]
    for pfx in ("(int&)", "(uint&)", "(bool&)", "(float&)", "(short&)", "(byte&)"):
        cand = f"{pfx}{key}"
        if cand in d and d[cand] is not None:
            return d[cand]
    suf = f"&){key}"
    for k, v in d.items():
        if isinstance(k, str) and k.endswith(suf) and v is not None:
            return v
    return default


def _clean_motion_name(raw_name: str) -> str:
    s = str(raw_name or "").strip().replace("\\", "/").rsplit("/", 1)[-1]
    changed = True
    while changed and s:
        changed = False
        s_low = s.lower()
        for suf in (".fade.asset", ".motion3.json", ".motion3", ".fade", ".anim", ".asset", ".json"):
            if s_low.endswith(suf) and len(s) > len(suf):
                s = s[: -len(suf)]
                changed = True
                break
    return safe_slug(s, "motion")


def _fallback_layer_for_motion(motion_name: str) -> str:
    low = (motion_name or "").lower()
    if low.startswith("scene"):
        return "Scene"
    if low.startswith("headrandom") or re.match(r"^head\d+", low):
        return "HeadRandom"
    if low.startswith("bodyrandom") or re.match(r"^body\d+", low):
        return "BodyRandom"
    if low.startswith("faceangle"):
        return "FaceAngle"
    if low.startswith("bodyangle"):
        return "BodyAngle"
    if low.startswith("faceemotion"):
        return "FaceEmotion"
    if low.startswith("eyeopen"):
        return "EyeOpen"
    if low.startswith("eyeemotion"):
        return "EyeEmotion"
    if low.startswith(("blush", "cheek")):
        return "Blush"
    if low.startswith(("eyebrowemotion", "brow")):
        return "EyebrowEmotion"
    if low.startswith("mouthemotion"):
        return "MouthEmotion"
    if low.startswith("exemotion"):
        return "ExEmotion"
    return "Scene"


def _parse_moc3_canvas_info(moc_bytes: bytes) -> dict[str, float] | None:
    """
    Read exact `CanvasInfo` `(pixelsPerUnit, originX, originY, canvasWidth, canvasHeight)`
    directly from the `.moc3` binary section pointer table (`offset 0x44`).
    """
    if len(moc_bytes) < 0x80 or moc_bytes[:4] != b"MOC3":
        return None
    endian = "<" if moc_bytes[5] == 0 else ">"
    c_ptr = struct.unpack(f"{endian}I", moc_bytes[0x44:0x48])[0]
    if c_ptr < 0x40 or c_ptr + 20 > len(moc_bytes):
        return None
    ppu, ox, oy, cw, ch = struct.unpack(f"{endian}5f", moc_bytes[c_ptr : c_ptr + 20])
    if not (
        all(math.isfinite(x) for x in (ppu, ox, oy, cw, ch))
        and ppu > 1.0
        and cw > 1.0
        and ch > 1.0
    ):
        return None
    return {
        "pixelsPerUnit": round(ppu, 4),
        "originX": round(ox, 4),
        "originY": round(oy, 4),
        "canvasWidth": round(cw, 4),
        "canvasHeight": round(ch, 4),
    }


def _parse_raw_slope(val: Any) -> tuple[float, bool]:
    """Return `(finite_slope, is_stepped_infinity)`."""
    if val is None:
        return (0.0, False)
    if isinstance(val, str):
        s = val.strip().lower()
        if "inf" in s or "nan" in s:
            return (0.0, True)
    try:
        num = float(val)
    except (TypeError, ValueError):
        return (0.0, False)
    if not math.isfinite(num) or abs(num) > 1e5:
        return (0.0, True)
    return (num, False)


def _segments_from_hermite_keys(
    raw_keys: list[dict[str, Any]],
    duration: float,
) -> tuple[list[Any] | None, int, int]:
    """
    Convert Unity Hermite / Stepped keyframes `(time, value, inSlope, outSlope, stepped)`
    to exact Live2D Cubism `.motion3.json` `Segments`:
      - `2` Stepped `[2, t1, v1]` when `outSlope` or `inSlope` is `Infinity` (prevents 0.5 intermediate form flicker!)
      - `0` Linear `[0, t1, v1]` ONLY when constant (`v0 == v1` with 0 tangents) or tangents match `(v1 - v0) / dt`
      - `1` Cubic Bezier `[1, t0 + dt/3, v0 + outSlope*dt/3, t0 + 2*dt/3, v1 - inSlope*dt/3, t1, v1]`
            for all Hermite curves (including `outSlope = inSlope = 0` S-curves!)
    """
    by_t: dict[float, dict[str, Any]] = {}
    for k in raw_keys:
        if not isinstance(k, dict):
            continue
        t = max(0.0, _f32(k.get("time"), 0.0))
        v = _f32(k.get("value"), 0.0)
        in_s, in_step = _parse_raw_slope(k.get("inSlope"))
        out_s, out_step = _parse_raw_slope(k.get("outSlope"))
        is_step = bool(k.get("stepped")) or in_step or out_step
        by_t[round(t, 6)] = {
            "time": t,
            "value": v,
            "inSlope": in_s,
            "outSlope": out_s,
            "outStepped": bool(k.get("outStepped", out_step or bool(k.get("stepped")))),
            "inStepped": bool(k.get("inStepped", in_step)),
            "stepped": is_step,
        }

    keys = sorted(by_t.values(), key=lambda x: x["time"])
    if not keys:
        return (None, 0, 0)
    if keys[0]["time"] > 1e-5:
        first = keys[0]
        keys.insert(
            0,
            {
                "time": 0.0,
                "value": first["value"],
                "inSlope": 0.0,
                "outSlope": 0.0,
                "outStepped": False,
                "inStepped": False,
                "stepped": False,
            },
        )
    if len(keys) == 1:
        end_t = max(duration, keys[0]["time"] + 0.001)
        keys.append(
            {
                "time": end_t,
                "value": keys[0]["value"],
                "inSlope": 0.0,
                "outSlope": 0.0,
                "outStepped": False,
                "inStepped": False,
                "stepped": False,
            }
        )
    elif duration > keys[-1]["time"] + 1e-4:
        last = keys[-1]
        keys.append(
            {
                "time": duration,
                "value": last["value"],
                "inSlope": 0.0,
                "outSlope": 0.0,
                "outStepped": False,
                "inStepped": False,
                "stepped": False,
            }
        )

    segments: list[Any] = [round(keys[0]["time"], 5), round(keys[0]["value"], 5)]
    seg_cnt = 0
    pt_cnt = 1

    for prev, cur in zip(keys, keys[1:]):
        st = float(prev["time"])
        et = float(cur["time"])
        dt = et - st
        if dt <= 1e-6:
            continue
        v0 = float(prev["value"])
        v1 = float(cur["value"])
        os_val = float(prev["outSlope"])
        is_val = float(cur["inSlope"])

        if prev["outStepped"] or cur["inStepped"]:
            segments.extend([2, round(et, 5), round(v1, 5)])
            seg_cnt += 1
            pt_cnt += 1
            continue

        dv = v1 - v0
        lin_slope = dv / dt
        is_flat = abs(dv) < 1e-6 and abs(os_val) < 1e-5 and abs(is_val) < 1e-5
        is_linear = abs(os_val - lin_slope) < 1e-4 and abs(is_val - lin_slope) < 1e-4

        if is_flat or is_linear:
            segments.extend([0, round(et, 5), round(v1, 5)])
            seg_cnt += 1
            pt_cnt += 1
        else:
            c1t = st + dt / 3.0
            c1v = v0 + os_val * (dt / 3.0)
            c2t = st + dt * 2.0 / 3.0
            c2v = v1 - is_val * (dt / 3.0)
            segments.extend(
                [
                    1,
                    round(c1t, 5),
                    round(c1v, 5),
                    round(c2t, 5),
                    round(c2v, 5),
                    round(et, 5),
                    round(v1, 5),
                ]
            )
            seg_cnt += 1
            pt_cnt += 3

    if seg_cnt == 0:
        return (None, 0, 0)
    return (segments, seg_cnt, pt_cnt)


def _parse_fade_asset_tt(name: str, tree: dict[str, Any]) -> dict[str, Any] | None:
    param_ids = tree.get("ParameterIds")
    param_curves = tree.get("ParameterCurves")
    if not isinstance(param_ids, list) or not isinstance(param_curves, list):
        return None
    if not param_ids or len(param_ids) != len(param_curves):
        return None

    duration = max(0.0, _f32(tree.get("MotionLength"), 0.0))
    fade_in = _f32(tree.get("FadeInTime"), -1.0)
    fade_out = _f32(tree.get("FadeOutTime"), -1.0)
    fade_ins = tree.get("ParameterFadeInTimes") or []
    fade_outs = tree.get("ParameterFadeOutTimes") or []

    param_fades: dict[str, tuple[float, float]] = {}
    curves: list[dict[str, Any]] = []
    total_segments = 0
    total_points = 0

    for idx, pid in enumerate(param_ids):
        if not pid:
            continue
        pid_str = str(pid)
        p_fi = _f32(fade_ins[idx], fade_in) if idx < len(fade_ins) else fade_in
        p_fo = _f32(fade_outs[idx], fade_out) if idx < len(fade_outs) else fade_out
        param_fades[pid_str] = (p_fi, p_fo)

        c_dict = param_curves[idx] if isinstance(param_curves[idx], dict) else {}
        raw_keys = c_dict.get("m_Curve") or c_dict.get("keys") or []
        if not raw_keys:
            continue
        max_kt = max((_f32(k.get("time"), 0.0) for k in raw_keys if isinstance(k, dict)), default=0.0)
        duration = max(duration, max_kt)

    eff_dur = max(0.001, duration)
    for idx, pid in enumerate(param_ids):
        if not pid:
            continue
        pid_str = str(pid)
        c_dict = param_curves[idx] if isinstance(param_curves[idx], dict) else {}
        raw_keys = c_dict.get("m_Curve") or c_dict.get("keys") or []
        segs, sc, pc = _segments_from_hermite_keys(raw_keys, eff_dur)
        if not segs:
            continue
        curve_obj: dict[str, Any] = {
            "Target": "Parameter",
            "Id": pid_str,
            "Segments": segs,
        }
        p_fi, p_fo = param_fades.get(pid_str, (fade_in, fade_out))
        if p_fi >= 0:
            curve_obj["FadeInTime"] = round(p_fi, 4)
        if p_fo >= 0:
            curve_obj["FadeOutTime"] = round(p_fo, 4)
        curves.append(curve_obj)
        total_segments += sc
        total_points += pc

    if not curves:
        return None

    motion_name = _clean_motion_name(str(tree.get("MotionName") or name or "motion"))
    loop = motion_name.lower().endswith("_loop")
    return {
        "name": motion_name,
        "duration": round(eff_dur, 5),
        "loop": loop,
        "fadeInTime": fade_in,
        "fadeOutTime": fade_out,
        "paramFades": param_fades,
        "curves": curves,
        "totalSegments": total_segments,
        "totalPoints": total_points,
        "seEvents": [],
    }


def _decode_streamed_hermite_keys(raw_words: list[int]) -> dict[int, list[dict[str, Any]]]:
    """
    Decode Unity `StreamedClip.data` (`uint32[]`) directly into exact Hermite/Stepped keyframe dicts.
    Never calls `streamed.ReadData()` (fixes Bug L4!).
    """
    pts_by_curve: dict[int, list[tuple[float, float, float, float, float]]] = defaultdict(list)
    i = 0
    n = len(raw_words)
    while i + 1 < n:
        t = _u32_to_f32(raw_words[i])
        cnt = int(raw_words[i + 1] or 0)
        i += 2
        if cnt < 0 or i + cnt * 5 > n:
            break
        is_finite_t = math.isfinite(t) and abs(t) < 1e9
        for _ in range(cnt):
            c_idx = int(raw_words[i])
            c0 = _u32_to_f32(raw_words[i + 1])
            c1 = _u32_to_f32(raw_words[i + 2])
            c2 = _u32_to_f32(raw_words[i + 3])
            c3 = _u32_to_f32(raw_words[i + 4])
            i += 5
            if is_finite_t and math.isfinite(c3):
                pts_by_curve[c_idx].append((max(0.0, t), c0, c1, c2, c3))

    out: dict[int, list[dict[str, Any]]] = {}
    for c_idx, segs in pts_by_curve.items():
        segs.sort(key=lambda x: x[0])
        kfs: list[dict[str, Any]] = []
        for idx_s, (t0, c0, c1, c2, c3) in enumerate(segs):
            out_step = (
                not (math.isfinite(c0) and math.isfinite(c1) and math.isfinite(c2))
                or abs(c2) > 1e5
                or abs(c0) > 1e8
                or abs(c1) > 1e7
            )
            if not out_step and idx_s + 1 < len(segs):
                t_next, _, _, _, next_c3 = segs[idx_s + 1]
                dt = max(0.0, t_next - t0)
                end_v = ((c0 * dt + c1) * dt + c2) * dt + c3
                # Unity 6 compiles Constant/Stepped segments in StreamedClip as (c0=c1=c2=0, c3=v0) -> next_c3=v1
                if (
                    abs(c0) < 1e-5
                    and abs(c1) < 1e-5
                    and abs(c2) < 1e-5
                    and abs(end_v - next_c3) > 1e-3
                ):
                    out_step = True
            out_slope = 0.0 if out_step else c2
            in_slope = 0.0
            in_step = False
            if idx_s > 0:
                pt_prev, pc0, pc1, pc2, _ = segs[idx_s - 1]
                prev_step = bool(kfs[-1]["outStepped"])
                if prev_step:
                    in_step = True
                else:
                    pdt = max(0.0, t0 - pt_prev)
                    cand_in = (3.0 * pc0 * pdt + 2.0 * pc1) * pdt + pc2
                    if not math.isfinite(cand_in) or abs(cand_in) > 1e5:
                        in_step = True
                    else:
                        in_slope = cand_in
            kfs.append(
                {
                    "time": t0,
                    "value": c3,
                    "inSlope": in_slope,
                    "outSlope": out_slope,
                    "inStepped": in_step,
                    "outStepped": out_step,
                }
            )
        out[c_idx] = kfs
    return out


def _parse_live2d_animation_clip_tt(
    clip_tt: dict[str, Any],
    param_hashes: dict[int, str],
    part_hashes: dict[int, str],
    se_cues_by_crc: dict[int, tuple[str, float]],
) -> dict[str, Any] | None:
    """
    Decode a compiled Unity `AnimationClip` TypeTree (`m_MuscleClip` + `m_ClipBindingConstant`)
    with authoritative `Streamed -> Dense -> Constant` `ValueArray` indexing, preserving:
      1. `Parameter` Hermite Bezier `[1,...]` & Stepped `[2,...]` curves
      2. `PartOpacity` (`Parts/<PartId>` `CubismPart.Opacity`) curves
      3. `EffectObject/<cue>` (`GameObject.m_IsActive` `0 -> 1` rising edges) `seEvents`
      4. `m_MuscleClip.m_LoopTime` exact loop flag
    """
    raw_name = str(clip_tt.get("m_Name") or "animation")
    motion_name = _clean_motion_name(raw_name)
    muscle = clip_tt.get("m_MuscleClip") or {}
    cbc = clip_tt.get("m_ClipBindingConstant") or {}
    if not isinstance(muscle, dict) or not isinstance(cbc, dict):
        return None

    start_t = max(0.0, _f32(muscle.get("m_StartTime"), 0.0))
    stop_t = max(0.0, _f32(muscle.get("m_StopTime"), 0.0))
    duration = max(0.001, stop_t - start_t)
    loop = bool(muscle.get("m_LoopTime")) or motion_name.lower().endswith("_loop")
    fps = max(1.0, _f32(clip_tt.get("m_SampleRate"), 30.0))

    bindings = cbc.get("genericBindings") or []
    if not bindings:
        return None

    clip_wrap = muscle.get("m_Clip") or {}
    clip_data = clip_wrap.get("data") if isinstance(clip_wrap, dict) and "data" in clip_wrap else clip_wrap
    if not isinstance(clip_data, dict):
        return None

    sc = clip_data.get("m_StreamedClip") or {}
    dc = clip_data.get("m_DenseClip") or {}
    cc = clip_data.get("m_ConstantClip") or {}

    streamed_cnt = int(sc.get("curveCount") or 0)
    streamed_keys = _decode_streamed_hermite_keys(sc.get("data") or []) if streamed_cnt > 0 else {}

    dense_cnt = int(dc.get("m_CurveCount") or 0)
    dense_frames = int(dc.get("m_FrameCount") or 0)
    dense_rate = max(1.0, _f32(dc.get("m_SampleRate"), 30.0))
    dense_begin = max(0.0, _f32(dc.get("m_BeginTime"), 0.0))
    dense_samples = dc.get("m_SampleArray") or []

    const_vals = cc.get("data") or []

    def get_curve_raw_keys(global_idx: int) -> list[dict[str, Any]]:
        if global_idx < streamed_cnt:
            return streamed_keys.get(global_idx, [])
        d_idx = global_idx - streamed_cnt
        if d_idx < dense_cnt and dense_frames > 0 and dense_samples:
            dk: list[dict[str, Any]] = []
            for f_i in range(dense_frames):
                s_pos = f_i * dense_cnt + d_idx
                if s_pos >= len(dense_samples):
                    break
                t_v = dense_begin + f_i / dense_rate
                v_v = _f32(dense_samples[s_pos], 0.0)
                if len(dk) >= 2 and abs(dk[-1]["value"] - v_v) < 1e-6 and abs(dk[-2]["value"] - v_v) < 1e-6:
                    dk[-1]["time"] = t_v
                else:
                    dk.append({"time": t_v, "value": v_v, "inSlope": 0.0, "outSlope": 0.0})
            return dk
        c_idx = d_idx - dense_cnt
        if 0 <= c_idx < len(const_vals):
            fv = _f32(const_vals[c_idx], 0.0)
            return [
                {"time": 0.0, "value": fv, "inSlope": 0.0, "outSlope": 0.0},
                {"time": duration, "value": fv, "inSlope": 0.0, "outSlope": 0.0},
            ]
        return []

    param_key_map: dict[str, list[dict[str, Any]]] = {}
    part_key_map: dict[str, list[dict[str, Any]]] = {}
    se_events: list[dict[str, Any]] = []

    curve_cursor = 0
    for gb in bindings:
        if not isinstance(gb, dict):
            continue
        if int(gb.get("isPPtrCurve") or 0) != 0:
            continue
        type_id = int(gb.get("typeID") or 0)
        path_crc = int(gb.get("path") or 0) & 0xFFFFFFFF
        attr_crc = int(gb.get("attribute") or 0) & 0xFFFFFFFF

        if type_id in (4, 224) and attr_crc in (1, 2, 3, 4):
            curve_cursor += 4 if attr_crc == 2 else 3
            continue

        raw_kfs = get_curve_raw_keys(curve_cursor)
        curve_cursor += 1
        if not raw_kfs:
            continue

        if type_id == 114 and attr_crc == _CRC_VALUE:
            pid = param_hashes.get(path_crc)
            if pid:
                param_key_map[pid] = raw_kfs
        elif type_id == 114 and attr_crc == _CRC_OPACITY and path_crc != 0:
            part_id = part_hashes.get(path_crc)
            if part_id:
                part_key_map[part_id] = raw_kfs
        elif type_id == 1 and attr_crc == _CRC_IS_ACTIVE:
            cue_info = se_cues_by_crc.get(path_crc)
            if cue_info is not None:
                cue_name, cue_vol = cue_info
                prev_active = False  # EffectObject nodes default to m_IsActive=0 in EffectObject.prefab
                for kf in sorted(raw_kfs, key=lambda x: x["time"]):
                    now_active = float(kf["value"]) >= 0.5
                    if now_active and not prev_active:
                        se_events.append(
                            {
                                "time": round(float(kf["time"]), 5),
                                "cue": cue_name,
                                "volume": round(float(cue_vol), 4),
                                "url": f"/data/shared/se/{cue_name.lower()}.ogg",
                            }
                        )
                    prev_active = now_active

    curves: list[dict[str, Any]] = []
    tot_seg = 0
    tot_pts = 0

    for pid in sorted(param_key_map):
        segs, sc_n, pc_n = _segments_from_hermite_keys(param_key_map[pid], duration)
        if not segs:
            continue
        curves.append({"Target": "Parameter", "Id": pid, "Segments": segs})
        tot_seg += sc_n
        tot_pts += pc_n

    for part_id in sorted(part_key_map):
        segs, sc_n, pc_n = _segments_from_hermite_keys(part_key_map[part_id], duration)
        if not segs:
            continue
        curves.append({"Target": "PartOpacity", "Id": part_id, "Segments": segs})
        tot_seg += sc_n
        tot_pts += pc_n

    se_events.sort(key=lambda e: (e["time"], e["cue"]))
    if not curves and not se_events:
        return None

    return {
        "name": motion_name,
        "duration": round(duration, 5),
        "fps": fps,
        "loop": loop,
        "fadeInTime": -1.0,
        "fadeOutTime": -1.0,
        "curves": curves,
        "totalSegments": tot_seg,
        "totalPoints": tot_pts,
        "seEvents": se_events,
    }


def _build_motion3_json(parsed: dict[str, Any]) -> dict[str, Any]:
    curves = parsed.get("curves") or []
    return {
        "Version": 3,
        "Meta": {
            "Duration": round(max(0.001, float(parsed.get("duration") or 0.001)), 5),
            "Fps": round(float(parsed.get("fps") or 30.0), 2),
            "Loop": bool(parsed.get("loop")),
            "AreBeziersRestricted": True,
            "CurveCount": len(curves),
            "TotalSegmentCount": int(parsed.get("totalSegments") or 0),
            "TotalPointCount": int(parsed.get("totalPoints") or 0),
            "UserDataCount": 0,
            "TotalUserDataSize": 0,
        },
        "Curves": curves,
    }


def _parse_animator_controller(
    scope: LazyUnityScope,
    ctrl_obj: Any,
    ctrl_tt: dict[str, Any],
) -> tuple[dict[str, Any], dict[str, str], dict[str, int], list[dict[str, Any]]]:
    """
    Extract full 10~12 layer Unity Mecanim `AnimatorController` topology:
      - `parameters`: `[{name, type}]`
      - `layers`: `[{index, name, defaultWeight, blendingMode, defaultState, states, anyStateTransitions}]`
      - `clip_to_layer`: `{clip_name_lower: layer_name}`
      - `random_ranges`: `{"faceRandomRange": int, "bodyRandomRange": int}`
      - `referenced_clip_tts`: list of `AnimationClip` TypeTrees referenced by `m_AnimationClips`
    """
    tos: dict[int, str] = {}
    for pair in ctrl_tt.get("m_TOS") or []:
        if isinstance(pair, (list, tuple)) and len(pair) == 2:
            tos[int(pair[0]) & 0xFFFFFFFF] = str(pair[1])
        elif isinstance(pair, dict) and "first" in pair:
            tos[int(pair["first"]) & 0xFFFFFFFF] = str(pair.get("second") or "")

    referenced_clip_tts: list[dict[str, Any]] = []
    clip_names_by_idx: list[str] = []
    for cp in ctrl_tt.get("m_AnimationClips") or []:
        cr = scope.resolve_pptr(cp, ctrl_obj)
        if cr is not None and cr.type.name == "AnimationClip":
            try:
                ctt = cr.read_typetree()
                referenced_clip_tts.append(ctt)
                clip_names_by_idx.append(_clean_motion_name(str(ctt.get("m_Name") or "")))
            except Exception:
                clip_names_by_idx.append("")
        else:
            clip_names_by_idx.append("")

    random_ranges = {"faceRandomRange": 0, "bodyRandomRange": 0}
    for smb_pptr in ctrl_tt.get("m_StateMachineBehaviours") or []:
        smb_r = scope.resolve_pptr(smb_pptr, ctrl_obj)
        if smb_r is None:
            continue
        try:
            smb_tt = smb_r.read_typetree()
        except Exception:
            continue
        if "_faceRandomRange" in smb_tt:
            random_ranges["faceRandomRange"] = max(
                random_ranges["faceRandomRange"], int(smb_tt.get("_faceRandomRange") or 0)
            )
        if "_bodyRandomRange" in smb_tt:
            random_ranges["bodyRandomRange"] = max(
                random_ranges["bodyRandomRange"], int(smb_tt.get("_bodyRandomRange") or 0)
            )

    ctrl_data = ctrl_tt.get("m_Controller") or {}
    val_wrap = ctrl_data.get("m_Values") or {}
    val_data = val_wrap.get("data") if isinstance(val_wrap, dict) and "data" in val_wrap else val_wrap
    val_arr = (val_data.get("m_ValueArray") if isinstance(val_data, dict) else None) or []

    parameters: list[dict[str, str]] = []
    for v_entry in val_arr:
        vd = v_entry.get("data") if isinstance(v_entry, dict) and "data" in v_entry else v_entry
        if not isinstance(vd, dict):
            continue
        vid = int(_tt_get(vd, "m_ID", 0) or 0) & 0xFFFFFFFF
        vtype = int(_tt_get(vd, "m_Type", 0) or 0)
        pname = tos.get(vid) or ""
        if pname:
            parameters.append({"name": pname, "type": _ANIM_PARAM_TYPES.get(vtype, "Trigger")})

    sms = ctrl_data.get("m_StateMachineArray") or []
    layer_arr = ctrl_data.get("m_LayerArray") or []

    layers_out: list[dict[str, Any]] = []
    clip_to_layer: dict[str, str] = {}

    def _decode_transitions(tr_list: list[Any], state_names: list[str]) -> list[dict[str, Any]]:
        out_trs: list[dict[str, Any]] = []
        for tr_w in tr_list or []:
            td = tr_w.get("data") if isinstance(tr_w, dict) and "data" in tr_w else tr_w
            if not isinstance(td, dict):
                continue
            raw_dest = _tt_get(td, "m_DestinationState", -1)
            dest_idx = int(raw_dest if raw_dest is not None else -1)
            if dest_idx < 0 or dest_idx >= len(state_names):
                continue
            conds: list[dict[str, Any]] = []
            for cw in _tt_get(td, "m_ConditionConstantArray", []) or []:
                cd = cw.get("data") if isinstance(cw, dict) and "data" in cw else cw
                if not isinstance(cd, dict):
                    continue
                c_mode = int(_tt_get(cd, "m_ConditionMode", 1) or 1)
                raw_ev = _tt_get(cd, "m_EventID", None)
                if raw_ev is None:
                    raw_ev = _tt_get(cd, "m_ConditionEventID", 0)
                ev_id = int(raw_ev or 0) & 0xFFFFFFFF
                ev_name = tos.get(ev_id) or ""
                conds.append(
                    {
                        "mode": _ANIM_COND_MODES.get(c_mode, "If"),
                        "parameter": ev_name,
                        "threshold": round(_f32(_tt_get(cd, "m_EventThreshold", 0.0), 0.0), 5),
                    }
                )
            out_trs.append(
                {
                    "destination": state_names[dest_idx],
                    "duration": round(max(0.0, _f32(_tt_get(td, "m_TransitionDuration", 0.0), 0.0)), 5),
                    "offset": round(_f32(_tt_get(td, "m_TransitionOffset", 0.0), 0.0), 5),
                    "hasExitTime": bool(_tt_get(td, "m_HasExitTime", False)),
                    "exitTime": round(_f32(_tt_get(td, "m_ExitTime", 1.0), 1.0), 5),
                    "hasFixedDuration": bool(_tt_get(td, "m_HasFixedDuration", True)),
                    "canTransitionToSelf": bool(_tt_get(td, "m_CanTransitionToSelf", True)),
                    "conditions": conds,
                }
            )
        return out_trs

    _BLEND_TREE_TYPES: dict[int, str] = {
        0: "1D",
        1: "2DSimpleDirectional",
        2: "2DFreeformDirectional",
        3: "2DFreeformCartesian",
        4: "Direct",
    }

    for li, lay_w in enumerate(layer_arr):
        ld = lay_w.get("data") if isinstance(lay_w, dict) and "data" in lay_w else lay_w
        if not isinstance(ld, dict):
            continue
        b_id = int(_tt_get(ld, "m_Binding", 0) or 0) & 0xFFFFFFFF
        lname = tos.get(b_id) or f"Layer{li}"
        # Unity Mecanim Base Layer (index 0) ALWAYS evaluates with weight 1.0 even when m_DefaultWeight == 0.0!
        weight = 1.0 if li == 0 else round(_f32(_tt_get(ld, "m_DefaultWeight", 1.0), 1.0), 5)
        blend_mode = "Additive" if int(_tt_get(ld, "m_LayerBlendingMode", 0) or 0) == 1 else "Override"
        sm_idx = int(_tt_get(ld, "m_StateMachineIndex", 0) or 0)
        if sm_idx < 0 or sm_idx >= len(sms):
            continue
        sm_w = sms[sm_idx]
        sm = sm_w.get("data") if isinstance(sm_w, dict) and "data" in sm_w else sm_w
        if not isinstance(sm, dict):
            continue

        st_arr = _tt_get(sm, "m_StateConstantArray", []) or []
        state_names: list[str] = []
        state_dicts: list[dict[str, Any]] = []
        for si, sw in enumerate(st_arr):
            sd = sw.get("data") if isinstance(sw, dict) and "data" in sw else sw
            if not isinstance(sd, dict):
                state_names.append(f"State{si}")
                state_dicts.append({})
                continue
            nid = int(_tt_get(sd, "m_NameID", 0) or 0) & 0xFFFFFFFF
            sname = tos.get(nid) or f"State{si}"
            state_names.append(sname)
            state_dicts.append(sd)

        def_idx = int(_tt_get(sm, "m_DefaultState", 0) or 0)
        default_state = state_names[def_idx] if 0 <= def_idx < len(state_names) else (state_names[0] if state_names else "")

        states_out: list[dict[str, Any]] = []
        is_random_layer = "random" in lname.lower()
        for si, sd in enumerate(state_dicts):
            sname = state_names[si]
            clip_name: str | None = None
            blend_clips: list[str] = []
            blend_type_str: str | None = None
            blend_param_name: str | None = None
            blend_thresholds: list[float] = []
            direct_blend_params: list[str] = []
            bt_arr = _tt_get(sd, "m_BlendTreeConstantArray", []) or []
            if bt_arr:
                bt0 = bt_arr[0].get("data") if isinstance(bt_arr[0], dict) and "data" in bt_arr[0] else bt_arr[0]
                nodes = (_tt_get(bt0, "m_NodeArray", []) if isinstance(bt0, dict) else None) or []
                resolved_node_clips: list[str] = []
                if len(nodes) > 1:
                    root_nd = nodes[0].get("data") if isinstance(nodes[0], dict) and "data" in nodes[0] else nodes[0]
                    if isinstance(root_nd, dict):
                        bt_code = int(_tt_get(root_nd, "m_BlendType", 0) or 0)
                        blend_type_str = _BLEND_TREE_TYPES.get(bt_code, "1D")
                        be_id = int(_tt_get(root_nd, "m_BlendEventID", 0) or 0) & 0xFFFFFFFF
                        blend_param_name = tos.get(be_id) or None
                        b1d_w = _tt_get(root_nd, "m_Blend1dData", None)
                        b1d = b1d_w.get("data") if isinstance(b1d_w, dict) and "data" in b1d_w else b1d_w
                        if isinstance(b1d, dict):
                            for th_v in _tt_get(b1d, "m_ChildThresholdArray", []) or []:
                                blend_thresholds.append(round(_f32(th_v, 0.0), 5))
                        bdir_w = _tt_get(root_nd, "m_BlendDirectData", None)
                        bdir = bdir_w.get("data") if isinstance(bdir_w, dict) and "data" in bdir_w else bdir_w
                        if isinstance(bdir, dict):
                            for d_ev in _tt_get(bdir, "m_ChildBlendEventIDArray", []) or []:
                                direct_blend_params.append(tos.get(int(d_ev or 0) & 0xFFFFFFFF) or "")
                for nw in nodes:
                    nd = nw.get("data") if isinstance(nw, dict) and "data" in nw else nw
                    if not isinstance(nd, dict):
                        continue
                    cid = _tt_get(nd, "m_ClipID", None)
                    if cid is not None and 0 <= int(cid) < len(clip_names_by_idx):
                        cn = clip_names_by_idx[int(cid)]
                        if cn:
                            resolved_node_clips.append(cn)
                if len(resolved_node_clips) == 1:
                    clip_name = resolved_node_clips[0]
                elif len(resolved_node_clips) > 1:
                    blend_clips = resolved_node_clips
                    clip_name = resolved_node_clips[0]

            if clip_name:
                clip_to_layer.setdefault(clip_name.lower(), lname)
            for bc_n in blend_clips:
                clip_to_layer.setdefault(bc_n.lower(), lname)

            is_random_state = is_random_layer and (sname.lower() == "blend" or len(blend_clips) > 1)
            state_entry: dict[str, Any] = {
                "name": sname,
                "clip": clip_name,
                "speed": round(_f32(_tt_get(sd, "m_Speed", 1.0), 1.0), 4),
                "loop": bool(_tt_get(sd, "m_Loop", False)),
                "writeDefaultValues": bool(_tt_get(sd, "m_WriteDefaultValues", True)),
                "isRandomBlend": is_random_state,
                "blendClips": blend_clips,
                "transitions": _decode_transitions(_tt_get(sd, "m_TransitionConstantArray", []) or [], state_names),
            }
            if blend_clips:
                if blend_type_str:
                    state_entry["blendType"] = blend_type_str
                if blend_param_name:
                    state_entry["blendParameter"] = blend_param_name
                if blend_thresholds:
                    state_entry["blendThresholds"] = blend_thresholds
                if direct_blend_params:
                    state_entry["directBlendParameters"] = direct_blend_params
            states_out.append(state_entry)

        any_trs = _decode_transitions(_tt_get(sm, "m_AnyStateTransitionConstantArray", []) or [], state_names)
        layers_out.append(
            {
                "index": li,
                "name": lname,
                "defaultWeight": weight,
                "blendingMode": blend_mode,
                "defaultState": default_state,
                "states": states_out,
                "anyStateTransitions": any_trs,
            }
        )

    animator_doc = {
        "parameters": parameters,
        "layers": layers_out,
    }
    return (animator_doc, clip_to_layer, random_ranges, referenced_clip_tts)


def resolve_live2d_keys(accessor: BundleAccessor, model_or_script_id: str) -> tuple[str, list[str]]:
    """
    Resolve a Live2D scene ID (`l2d_10010100012`, `hmr_10010100012`, or `10010100012`)
    to `(canonical_l2d_id, matching_catalog_keys)`.
    """
    raw = str(model_or_script_id or "").strip()
    m = re.search(r"(\d{8,})", raw)
    num_id = m.group(1) if m else raw
    l2d_id = f"l2d_{num_id}" if num_id.isdigit() else safe_slug(raw).lower()

    direct_prefix = f"Assets/Project/LazyAssets/R18-Only/Novel/MainChara/hmr_{num_id}/{l2d_id}/"
    keys = accessor.find_keys(prefix=direct_prefix)
    if not keys:
        keys = accessor.find_keys(
            prefix="Assets/Project/LazyAssets/R18-Only/Novel/MainChara/",
            contains=f"/{l2d_id}/",
        )
    if not keys:
        keys = accessor.find_keys(contains=l2d_id)
    if not keys:
        raise KeyError(f"Live2D model not found in catalog for {model_or_script_id!r}")
    return (l2d_id, keys)


def extract_live2d(
    accessor: BundleAccessor,
    shared_dir: Path,
    model_or_script_id: str,
    *,
    force: bool = False,
) -> str:
    """
    Extract a Live2D Cubism 4 scene + 10~12 layer Unity Mecanim `AnimatorController` state machine
    into `shared_dir/live2d/<l2d_id>/{<l2d_id>.model3.json, live2d_meta.json, moc/*.moc3, textures/*.png, motions/*.motion3.json}`,
    returning `/data/shared/live2d/<l2d_id>/<l2d_id>.model3.json`.
    """
    l2d_id, cat_keys = resolve_live2d_keys(accessor, model_or_script_id)
    slug = safe_slug(l2d_id).lower()
    out_dir = shared_dir / "live2d" / slug
    url_prefix = f"/data/shared/live2d/{slug}"
    model3_path = out_dir / f"{slug}.model3.json"
    meta_path = out_dir / "live2d_meta.json"
    if not force and model3_path.is_file() and meta_path.is_file():
        try:
            cached_meta = json.loads(meta_path.read_text(encoding="utf-8"))
            if cached_meta.get("schemaVersion") == LIVE2D_SCHEMA_VERSION:
                return f"{url_prefix}/{slug}.model3.json"
        except Exception:
            pass

    # Collect unique owning + dependency bundle IDs for the Live2D model (excluding general-common)
    bundle_ids: list[int] = []
    for pk in cat_keys:
        owner_bid, dep_bids = accessor.get_bundle_and_dep_ids(pk)
        if owner_bid not in bundle_ids:
            bundle_ids.append(owner_bid)
        for dbid in dep_bids:
            rec = accessor.get_bundle_record(dbid)
            rel_low = (rec.remote_relative_path if rec else "").lower()
            if ("mainchara" in rel_low or "l2d" in rel_low) and dbid not in bundle_ids:
                bundle_ids.append(dbid)

    out_dir.mkdir(parents=True, exist_ok=True)
    # Clean stale motions & textures directories when re-extracting
    motions_dir = out_dir / "motions"
    if motions_dir.is_dir():
        for old_m in motions_dir.glob("*.motion3.json"):
            old_m.unlink(missing_ok=True)
    textures_dir = out_dir / "textures"
    if textures_dir.is_dir():
        for old_t in textures_dir.glob("*.png"):
            old_t.unlink(missing_ok=True)

    moc_rel_path: str | None = None
    canvas_info: dict[str, float] | None = None
    textures: list[dict[str, Any]] = []
    tex_seen: set[str] = set()

    param_hashes: dict[int, str] = {}
    part_hashes: dict[int, str] = {}
    se_cues_by_crc: dict[int, tuple[str, float]] = {}

    default_parameters: dict[str, float] = {}
    default_part_opacities: dict[str, float] = {}
    eye_blink_cfg: dict[str, Any] = {
        "blendMode": "Multiply",
        "mean": 7.0,
        "maxDeviation": 2.0,
        "timescale": 6.0,
        "parameterIds": [],
    }
    lip_sync_cfg: dict[str, Any] = {
        "blendMode": "Additive",
        "gain": 100.0,
        "smoothing": 0.45,
        "parameters": [],
    }
    pose_parts: list[dict[str, Any]] = []
    mosaic_renderers: list[dict[str, Any]] = []
    random_ranges = {"faceRandomRange": 0, "bodyRandomRange": 0}
    animator_doc: dict[str, Any] = {"parameters": [], "layers": []}
    clip_to_layer: dict[str, str] = {}

    loaded_envs: list[tuple[int, Any]] = []
    for bid in bundle_ids:
        raw = accessor.get_bundle_bytes_by_id(bid)
        env = UnityPy.load(raw)
        loaded_envs.append((bid, env))

    # Locate main Live2D prefab key (e.g. `.../l2d_10310100112.prefab`, NOT `EffectObject.prefab`)
    main_prefab_key = next(
        (k for k in cat_keys if k.lower().endswith(f"/{l2d_id.lower()}.prefab")),
        next((k for k in cat_keys if k.lower().endswith(".prefab") and "effectobject" not in k.lower()), None),
    )

    # Pass 1: Index GameObject hierarchies across all bundles (Parameters/*, Parts/*, Drawables/*, EffectObject/*)
    for _bid, env in loaded_envs:
        go_names: dict[int, str] = {}
        tr_to_go: dict[int, int] = {}
        go_to_tr: dict[int, int] = {}
        father_tr: dict[int, int] = {}
        for obj in env.objects:
            tname = obj.type.name
            if tname == "GameObject":
                tt = obj.read_typetree()
                go_names[obj.path_id] = str(tt.get("m_Name") or "")
            elif tname in ("Transform", "RectTransform"):
                tt = obj.read_typetree()
                _, gid = _pptr_tuple(tt.get("m_GameObject"))
                _, fid = _pptr_tuple(tt.get("m_Father"))
                tr_to_go[obj.path_id] = gid
                go_to_tr[gid] = obj.path_id
                father_tr[obj.path_id] = fid

        def _all_rel_subpaths_for_go(gid: int) -> list[str]:
            cur = go_to_tr.get(gid, 0)
            parts: list[str] = []
            seen_t: set[int] = set()
            while cur and cur not in seen_t and cur in tr_to_go:
                seen_t.add(cur)
                parts.append(go_names.get(tr_to_go[cur], ""))
                cur = father_tr.get(cur, 0)
            parts.reverse()
            return ["/".join(parts[i:]) for i in range(len(parts)) if parts[i:]]

        for gid in go_to_tr:
            for sp in _all_rel_subpaths_for_go(gid):
                if sp.startswith("Parameters/"):
                    pid = sp.rsplit("/", 1)[-1]
                    if pid:
                        param_hashes[_crc32_u32(sp)] = pid
                elif sp.startswith("Parts/"):
                    part_id = sp.rsplit("/", 1)[-1]
                    if part_id:
                        part_hashes[_crc32_u32(sp)] = part_id

        for obj in env.objects:
            if obj.type.name != "MonoBehaviour":
                continue
            try:
                tt = obj.read_typetree()
            except Exception:
                continue
            _, gid = _pptr_tuple(tt.get("m_GameObject"))
            gname = go_names.get(gid, "")
            subpaths = _all_rel_subpaths_for_go(gid) if gid else []
            in_params = any(sp.startswith("Parameters/") for sp in subpaths)
            in_parts = any(sp.startswith("Parts/") for sp in subpaths)

            if "_cueName" in tt:
                cue_name = str(tt.get("_cueName") or "").strip()
                cue_vol = _f32(tt.get("_volume"), 1.0)
                if cue_name and gname:
                    for cand_p in (gname, f"EffectObject/{gname}", *subpaths):
                        se_cues_by_crc[_crc32_u32(cand_p)] = (cue_name, cue_vol)
            elif in_params and "Value" in tt and "_unmanagedIndex" in tt:
                if gname:
                    default_parameters[gname] = round(_f32(tt.get("Value"), 0.0), 6)
            elif in_parts and "Opacity" in tt and "_unmanagedIndex" in tt:
                if gname:
                    default_part_opacities[gname] = round(_f32(tt.get("Opacity"), 1.0), 6)
            elif in_params and "isMouthForm" in tt:
                if gname and not any(p["id"] == gname for p in lip_sync_cfg["parameters"]):
                    lip_sync_cfg["parameters"].append(
                        {"id": gname, "isMouthForm": bool(int(tt.get("isMouthForm") or 0))}
                    )
            elif in_params:
                custom_keys = [k for k in tt.keys() if not k.startswith("m_")]
                if not custom_keys and gname and "eye" in gname.lower() and "open" in gname.lower():
                    if gname not in eye_blink_cfg["parameterIds"]:
                        eye_blink_cfg["parameterIds"].append(gname)
            elif "EyeOpening" in tt and "BlendMode" in tt:
                eye_blink_cfg["blendMode"] = _CUBISM_BLEND_MODES.get(int(tt.get("BlendMode") or 2), "Multiply")
            elif "Mean" in tt and "MaximumDeviation" in tt and "Timescale" in tt:
                eye_blink_cfg["mean"] = round(_f32(tt.get("Mean"), 7.0), 4)
                eye_blink_cfg["maxDeviation"] = round(_f32(tt.get("MaximumDeviation"), 2.0), 4)
                eye_blink_cfg["timescale"] = round(_f32(tt.get("Timescale"), 6.0), 4)
            elif "MouthOpening" in tt and "BlendMode" in tt:
                lip_sync_cfg["blendMode"] = _CUBISM_BLEND_MODES.get(int(tt.get("BlendMode") or 1), "Additive")
            elif "Gain" in tt and "Smoothing" in tt:
                lip_sync_cfg["gain"] = round(_f32(tt.get("Gain"), 100.0), 4)
                lip_sync_cfg["smoothing"] = round(_f32(tt.get("Smoothing"), 0.45), 4)
            elif in_parts and ("GroupIndex" in tt or "PartIndex" in tt):
                if gname:
                    pose_parts.append(
                        {
                            "id": gname,
                            "groupIndex": int(tt.get("GroupIndex") or 0),
                            "partIndex": int(tt.get("PartIndex") or 0),
                            "link": [str(x) for x in (tt.get("Link") or []) if isinstance(x, (str, int))],
                        }
                    )
            elif "_renderOrder" in tt and "_sortingOrder" in tt and gname.lower().startswith("mosaic"):
                r_ord = int(tt.get("_renderOrder") or 0)
                s_ord = int(tt.get("_sortingOrder") or 0)
                eff_order = r_ord if s_ord == 0 else s_ord
                if not any(m["id"] == gname for m in mosaic_renderers):
                    mosaic_renderers.append(
                        {
                            "id": gname,
                            "renderOrder": r_ord,
                            "sortingOrder": eff_order,
                            "opacity": round(_f32(tt.get("_opacity"), 1.0), 5),
                        }
                    )

    if not eye_blink_cfg["parameterIds"]:
        for cand_eb in ("ParamEyeLOpen", "ParamEyeROpen"):
            if not default_parameters or cand_eb in default_parameters:
                eye_blink_cfg["parameterIds"].append(cand_eb)
    if not lip_sync_cfg["parameters"]:
        for cand_mp in sorted(k for k in default_parameters if k.startswith("ParamMouthOpenY")):
            lip_sync_cfg["parameters"].append({"id": cand_mp, "isMouthForm": False})
        if not lip_sync_cfg["parameters"]:
            lip_sync_cfg["parameters"].append({"id": "ParamMouthOpenY", "isMouthForm": False})
    mosaic_renderers.sort(key=lambda m: (m["sortingOrder"], m["id"]))

    # Pass 2: Parse AnimatorController & collect authoritative `CubismRenderer._mainTexture` atlas Texture2Ds via LazyUnityScope
    referenced_clip_tts: list[dict[str, Any]] = []
    referenced_tex_readers: list[Any] = []
    referenced_tex_keys: set[tuple[int, int]] = set()
    if main_prefab_key:
        prefab_scope = LazyUnityScope(accessor, primary_key=main_prefab_key)
        prefab_go_names: dict[int, str] = {}
        for obj in prefab_scope.primary_objects:
            if obj.type.name == "GameObject":
                try:
                    prefab_go_names[obj.path_id] = str(obj.read_typetree().get("m_Name") or "")
                except Exception:
                    pass
        for obj in prefab_scope.primary_objects:
            if obj.type.name == "AnimatorController" and not animator_doc["layers"]:
                try:
                    ctt = obj.read_typetree()
                    animator_doc, clip_to_layer, random_ranges, referenced_clip_tts = _parse_animator_controller(
                        prefab_scope, obj, ctt
                    )
                except Exception:
                    pass
            elif obj.type.name == "Animator" and not animator_doc["layers"]:
                try:
                    att = obj.read_typetree()
                    ctrl_r = prefab_scope.resolve_pptr(att.get("m_Controller"), obj)
                    if ctrl_r is not None and ctrl_r.type.name == "AnimatorController":
                        animator_doc, clip_to_layer, random_ranges, referenced_clip_tts = _parse_animator_controller(
                            prefab_scope, ctrl_r, ctrl_r.read_typetree()
                        )
                except Exception:
                    pass
            elif obj.type.name == "MonoBehaviour":
                try:
                    mtt = obj.read_typetree()
                except Exception:
                    continue
                if "_mainTexture" in mtt and "_renderOrder" in mtt:
                    _, r_gid = _pptr_tuple(mtt.get("m_GameObject"))
                    r_gname = prefab_go_names.get(r_gid, "")
                    if r_gname.lower().startswith("mosaic"):
                        continue
                    tex_r = prefab_scope.resolve_pptr(mtt.get("_mainTexture"), obj)
                    if tex_r is not None and tex_r.type.name == "Texture2D":
                        tk = (id(getattr(tex_r, "assets_file", None)), tex_r.path_id)
                        if tk not in referenced_tex_keys:
                            referenced_tex_keys.add(tk)
                            referenced_tex_readers.append(tex_r)

    def _is_valid_cubism_atlas_tex_name(t_name: str) -> bool:
        low = (t_name or "").strip().lower()
        if not low:
            return False
        if re.match(r"^texture_\d+$", low):
            return True
        bad_tokens = ("lightmap", "ligjtmap", "lightsubmap", "emission", "mask", "normal", "grab")
        if low in ("bg", "white", "dummy") or any(tok in low for tok in bad_tokens):
            return False
        return True

    def _cubism_atlas_sort_key(item: dict[str, Any]) -> tuple[int, int, list[Any]]:
        nm = str(item.get("name") or "")
        m_idx = re.match(r"^texture_(\d+)$", nm.strip(), flags=re.IGNORECASE)
        if m_idx:
            return (0, int(m_idx.group(1)), [])
        return (1, 0, _natural_key(nm))

    # Export authoritative `CubismRenderer._mainTexture` textures first
    for tex_r in referenced_tex_readers:
        try:
            d = tex_r.read()
            w = int(getattr(d, "m_Width", 0) or 0)
            h = int(getattr(d, "m_Height", 0) or 0)
            if w < 64 or h < 64:
                continue
            t_name = str(getattr(d, "m_Name", None) or getattr(d, "name", "") or f"tex_{tex_r.path_id}")
            if not _is_valid_cubism_atlas_tex_name(t_name):
                continue
            if any(t["name"].lower() == t_name.lower() for t in textures):
                continue
            fname = _unique_filename(safe_slug(t_name), tex_seen, ".png")
            rel_t = f"textures/{fname}"
            _save_image(d.image, out_dir / rel_t, fmt="PNG")
            textures.append({"name": t_name, "path": rel_t, "width": w, "height": h})
        except Exception:
            continue

    # Pass 3: Extract MOC3, Texture2Ds, `.fade.asset` motions, and `.anim` AnimationClips
    fade_motions: dict[str, dict[str, Any]] = {}
    raw_clip_tts: dict[str, dict[str, Any]] = {}

    for ctt in referenced_clip_tts:
        cn = _clean_motion_name(str(ctt.get("m_Name") or ""))
        if cn:
            raw_clip_tts.setdefault(cn.lower(), ctt)

    for _bid, env in loaded_envs:
        for obj in env.objects:
            tname = obj.type.name
            if tname == "MonoBehaviour":
                try:
                    tt = obj.read_typetree()
                except Exception:
                    continue
                mb_name = str(tt.get("m_Name") or f"mb_{obj.path_id}")
                if "_bytes" in tt:
                    b_raw = bytes(tt["_bytes"])
                    if b_raw[:4] == b"MOC3":
                        moc_fname = f"{safe_slug(mb_name)}.moc3"
                        moc_rel_path = f"moc/{moc_fname}"
                        _atomic_write_bytes(out_dir / moc_rel_path, b_raw)
                        canvas_info = _parse_moc3_canvas_info(b_raw)
                        continue
                fade_parsed = _parse_fade_asset_tt(mb_name, tt)
                if fade_parsed is not None:
                    for pid_k in fade_parsed["paramFades"]:
                        param_hashes.setdefault(_crc32_u32(f"Parameters/{pid_k}"), pid_k)
                    fade_motions[fade_parsed["name"].lower()] = fade_parsed

            elif tname == "Texture2D" and not referenced_tex_readers:
                try:
                    d = obj.read()
                    w = int(getattr(d, "m_Width", 0) or 0)
                    h = int(getattr(d, "m_Height", 0) or 0)
                    if w < 512 or h < 512:
                        continue
                    t_name = str(getattr(d, "m_Name", None) or getattr(d, "name", "") or f"tex_{obj.path_id}")
                    if not _is_valid_cubism_atlas_tex_name(t_name):
                        continue
                    if any(t["name"].lower() == t_name.lower() for t in textures):
                        continue
                    fname = _unique_filename(safe_slug(t_name), tex_seen, ".png")
                    rel_t = f"textures/{fname}"
                    _save_image(d.image, out_dir / rel_t, fmt="PNG")
                    textures.append({"name": t_name, "path": rel_t, "width": w, "height": h})
                except Exception:
                    continue

            elif tname == "AnimationClip":
                try:
                    ctt = obj.read_typetree()
                    cn = _clean_motion_name(str(ctt.get("m_Name") or ""))
                    if cn:
                        raw_clip_tts.setdefault(cn.lower(), ctt)
                except Exception:
                    continue

    if not moc_rel_path or not textures:
        raise RuntimeError(
            f"Incomplete Live2D model {l2d_id}: moc={moc_rel_path is not None}, textures={len(textures)}"
        )

    # Pass 4: Build authoritative merged motions (`.anim` primary for exact Mecanim curves + `PartOpacity` + `seEvents` + `m_LoopTime`,
    # enriched with `.fade.asset` per-curve fade metadata and fallback for any fade-only motions)
    all_motion_keys = sorted(set(raw_clip_tts.keys()) | set(fade_motions.keys()))
    motions_by_key: dict[str, dict[str, Any]] = {}
    motion_file_seen: set[str] = set()

    for m_key in all_motion_keys:
        clip_parsed: dict[str, Any] | None = None
        if m_key in raw_clip_tts:
            clip_parsed = _parse_live2d_animation_clip_tt(
                raw_clip_tts[m_key],
                param_hashes=param_hashes,
                part_hashes=part_hashes,
                se_cues_by_crc=se_cues_by_crc,
            )
        fade_parsed = fade_motions.get(m_key)

        chosen: dict[str, Any] | None = None
        if clip_parsed is not None:
            chosen = clip_parsed
            if fade_parsed is not None:
                chosen["fadeInTime"] = fade_parsed["fadeInTime"]
                chosen["fadeOutTime"] = fade_parsed["fadeOutTime"]
                pf_map: dict[str, tuple[float, float]] = fade_parsed.get("paramFades") or {}
                for c_obj in chosen["curves"]:
                    if c_obj.get("Target") == "Parameter" and c_obj.get("Id") in pf_map:
                        p_fi, p_fo = pf_map[c_obj["Id"]]
                        if p_fi >= 0:
                            c_obj["FadeInTime"] = round(p_fi, 4)
                        if p_fo >= 0:
                            c_obj["FadeOutTime"] = round(p_fo, 4)
                # If clip had only SE events and 0 curves while fade had parameter curves, append fade curves
                if not chosen["curves"] and fade_parsed["curves"]:
                    chosen["curves"] = fade_parsed["curves"]
                    chosen["totalSegments"] = fade_parsed["totalSegments"]
                    chosen["totalPoints"] = fade_parsed["totalPoints"]
        elif fade_parsed is not None:
            chosen = fade_parsed

        if chosen is None:
            continue

        m_name = chosen["name"]
        layer_group = clip_to_layer.get(m_key) or _fallback_layer_for_motion(m_name)
        fname = _unique_filename(m_name, motion_file_seen, ".motion3.json")
        rel_m = f"motions/{fname}"
        motion3_payload = _build_motion3_json(chosen)
        _atomic_write_json(out_dir / rel_m, motion3_payload)

        motions_by_key[m_key] = {
            "name": m_name,
            "group": layer_group,
            "path": rel_m,
            "url": f"{url_prefix}/{rel_m}",
            "duration": chosen["duration"],
            "loop": bool(chosen["loop"]),
            "fadeInTime": chosen["fadeInTime"],
            "fadeOutTime": chosen["fadeOutTime"],
            "seEvents": chosen.get("seEvents") or [],
        }

    # Sync exact `loop` flag back onto `animator_doc` states from `motions_by_key`
    for lay in animator_doc.get("layers") or []:
        for st in lay.get("states") or []:
            c_ref = st.get("clip")
            if isinstance(c_ref, str) and c_ref.lower() in motions_by_key:
                m_entry = motions_by_key[c_ref.lower()]
                st["clip"] = m_entry["name"]
                st["loop"] = m_entry["loop"]
            if st.get("blendClips"):
                norm_bcs: list[str] = []
                for bc in st["blendClips"]:
                    hit_m = motions_by_key.get(str(bc).lower())
                    norm_bcs.append(hit_m["name"] if hit_m else str(bc))
                st["blendClips"] = norm_bcs

    # If `^texture_\d+$` textures exist, exclude any non-numbered auxiliary textures from fallback
    numbered_textures = [t for t in textures if re.match(r"^texture_\d+$", str(t["name"]).strip(), flags=re.IGNORECASE)]
    if numbered_textures and not referenced_tex_readers:
        textures = numbered_textures
    sorted_textures = sorted(textures, key=_cubism_atlas_sort_key)
    sorted_motions = sorted(
        motions_by_key.values(),
        key=lambda m: (m["group"].lower(), _natural_key(m["name"])),
    )

    # Group strictly by true Animator layer names; NO `"Idle"` auto-group and `"Groups": []`
    # so `pixi-live2d-display` never hijacks parameters with autonomous Idle/Breath/EyeBlink!
    model_motions: dict[str, list[dict[str, Any]]] = defaultdict(list)
    clips_dict: dict[str, dict[str, Any]] = {}
    for m in sorted_motions:
        grp = m["group"]
        entry: dict[str, Any] = {"File": m["path"], "Name": m["name"]}
        if m.get("fadeInTime", -1.0) >= 0:
            entry["FadeInTime"] = round(m["fadeInTime"], 4)
        if m.get("fadeOutTime", -1.0) >= 0:
            entry["FadeOutTime"] = round(m["fadeOutTime"], 4)
        model_motions[grp].append(entry)
        clips_dict[m["name"]] = {
            "name": m["name"],
            "layer": grp,
            "file": m["path"],
            "url": m["url"],
            "duration": m["duration"],
            "loop": m["loop"],
            "fadeInTime": m["fadeInTime"],
            "fadeOutTime": m["fadeOutTime"],
            "seEvents": m["seEvents"],
        }

    model3_doc = {
        "Version": 3,
        "FileReferences": {
            "Moc": moc_rel_path,
            "Textures": [t["path"] for t in sorted_textures],
            "Motions": dict(sorted(model_motions.items())),
        },
        "Groups": [],
        "HitAreas": [],
    }
    _atomic_write_json(model3_path, model3_doc)

    meta_doc = {
        "schemaVersion": LIVE2D_SCHEMA_VERSION,
        "id": l2d_id,
        "model3Url": f"{url_prefix}/{slug}.model3.json",
        "canvasInfo": canvas_info,
        "defaultParameters": default_parameters,
        "defaultPartOpacities": default_part_opacities,
        "eyeBlink": eye_blink_cfg,
        "lipSync": lip_sync_cfg,
        "poseParts": pose_parts,
        "mosaicRenderers": mosaic_renderers,
        "randomRanges": random_ranges,
        "animator": animator_doc,
        "clips": clips_dict,
        "textureCount": len(sorted_textures),
        "motionCount": len(sorted_motions),
        "motions": [
            {
                "name": m["name"],
                "group": m["group"],
                "file": m["path"],
                "url": m["url"],
                "duration": m["duration"],
                "loop": m["loop"],
                "fadeInTime": m["fadeInTime"],
                "fadeOutTime": m["fadeOutTime"],
                "seEvents": m["seEvents"],
            }
            for m in sorted_motions
        ],
    }
    _atomic_write_json(meta_path, meta_doc)
    return f"{url_prefix}/{slug}.model3.json"


def extract_live2d_assets(
    accessor: BundleAccessor,
    shared_dir: Path,
    model_ids: list[str],
    *,
    force: bool = False,
) -> dict[str, str]:
    out: dict[str, str] = {}
    for mid in model_ids or []:
        url = extract_live2d(accessor, shared_dir, mid, force=force)
        out[mid] = url
        l2d_id, _ = resolve_live2d_keys(accessor, mid)
        out[l2d_id] = url
    return out
