from __future__ import annotations

import json
import math
import os
import re
import struct
import threading
import zlib
from pathlib import Path
from typing import Any

import UnityPy
from PIL import Image
from UnityPy.helpers.MeshHelper import MeshHandler

from backend.pipeline.bundle_accessor import BundleAccessor


# DotMessageWindowFaceIcon enum mapping (from Project.Novel.NovelDefines)
DOT_FACE_ICON_ENUM: dict[int, str] = {
    0: "NORMAL",
    1: "SURPRISE",
    2: "FUN",
    3: "SHY",
    4: "ANGER",
    5: "HAPPY",
    6: "SAD",
    7: "UNIQUE01",
    8: "UNIQUE02",
    9: "UNIQUE03",
    10: "UNIQUE04",
    11: "UNIQUE05",
    12: "UNIQUE06",
    13: "UNIQUE07",
    14: "EYEOPEN",
    15: "EYECLOSE",
}

PARTICLE_SHAPE_TYPES: dict[int, str] = {
    0: "sphere",
    2: "hemisphere",
    4: "cone",
    5: "box",
    6: "mesh",
    8: "cone",
    10: "circle",
    12: "edge",
    15: "box",
    16: "donut",
}

# Built-in Unity primitive mesh half-extents (unity default resources, fileID in {1, 2})
UNITY_BUILTIN_MESH_EXTENTS: dict[int, list[float]] = {
    10202: [0.5, 0.5, 0.5],   # Cube
    10206: [0.5, 1.0, 0.5],   # Cylinder
    10207: [0.5, 0.5, 0.5],   # Sphere
    10208: [0.5, 1.0, 0.5],   # Capsule
    10209: [5.0, 0.0, 5.0],   # Plane
    10210: [0.5, 0.5, 0.0],   # Quad
}


def _crc32_u32(text: str) -> int:
    return zlib.crc32(text.encode("utf-8")) & 0xFFFFFFFF


def _build_static_attr_crc_map() -> dict[int, str]:
    out: dict[int, str] = {}
    mb_bases = (
        "_ruleValue",
        "_RuleValue",
        "_dotNovelRuleValue",
        "_DotNovelRuleValue",
        "_mainTexUV",
        "_ruleTexUV",
        "_maskTexUV",
        "_emissionMapUV",
        "_rampTexUV",
        "_colorMaskUV",
        "_mainTexColor",
        "_emissionMapColor",
        "_rampTexColor",
        "_maskTexColor",
        "_ruleTexColor",
        "_hue",
        "_sat",
        "_val",
        "_colorMode",
        "_Hue",
        "_Sat",
        "_Val",
        "_ColorMode",
        "_blurIntensity",
        "_blurScale",
        "_blurToggle",
        "_BlurIntensity",
        "_BlurScale",
        "_BlurToggle",
        "_cutOff",
        "_CutOff",
        "_cutoff",
        "_Cutoff",
        "_alpha",
        "_opacity",
        "_distortionValue",
        "_DistortionValue",
        "_grabEffectValue",
        "_GrabEffectValue",
        "_effectColorValue",
        "_EffectColorValue",
        "_grabTexColor",
        "_GrabTexColor",
        "_shineTexColor",
        "_ShineTexColor",
        "_maskValue",
        "_MaskValue",
        "_ruleAngle",
        "_RuleAngle",
        "_mosaicValue",
        "_MosaicValue",
    )
    mb_subs = ("", ".x", ".y", ".z", ".w", ".width", ".height", ".r", ".g", ".b", ".a")
    for b in mb_bases:
        for s in mb_subs:
            name = f"{b}{s}"
            out[_crc32_u32(name)] = name

    std_attrs = (
        "m_IsActive",
        "m_Enabled",
        "m_Alpha",
        "m_Color.r",
        "m_Color.g",
        "m_Color.b",
        "m_Color.a",
        "m_AnchoredPosition.x",
        "m_AnchoredPosition.y",
        "m_SizeDelta.x",
        "m_SizeDelta.y",
        "m_Pivot.x",
        "m_Pivot.y",
        "m_LocalPosition.z",
        "localEulerAnglesRaw.x",
        "localEulerAnglesRaw.y",
        "localEulerAnglesRaw.z",
        "material._RuleValue",
        "material._ruleValue",
        "material._CutOff",
        "material._Cutoff",
        "material._distortionValue",
        "material._grabEffectValue",
        "material._effectColorValue",
        "material._MaskValue",
    )
    for name in std_attrs:
        out[_crc32_u32(name)] = name

    for mat_col in (
        "_Color",
        "_BaseColor",
        "_MainTexColor",
        "_EmissionMapColor",
        "_EmissionColor",
        "_grabTexColor",
        "_ShineTexColor",
        "_RampTexColor",
    ):
        for ch in ("r", "g", "b", "a"):
            name = f"material.{mat_col}.{ch}"
            out[_crc32_u32(name)] = name

    for mat_st in (
        "_MainTex_ST",
        "_BaseMap_ST",
        "_RuleTex_ST",
        "_MaskTex_ST",
        "_EmissionMap_ST",
        "_Tex01_ST",
        "_Tex02_ST",
        "_Tex03_ST",
        "_Tex04_ST",
        "_Tex05_ST",
        "_Tex06_ST",
        "_tex01_ST",
        "_tex02_ST",
        "_tex03_ST",
        "_tex04_ST",
        "_tex05_ST",
        "_tex06_ST",
    ):
        for ch in ("x", "y", "z", "w"):
            name = f"material.{mat_st}.{ch}"
            out[_crc32_u32(name)] = name
    return out


_STATIC_ATTR_CRC_MAP: dict[int, str] = _build_static_attr_crc_map()


def safe_slug(value: str, fallback: str = "item") -> str:
    cleaned = re.sub(r"[^A-Za-z0-9._-]+", "_", (value or "").strip().strip("/\\"))
    cleaned = cleaned.strip("._-")
    return cleaned or fallback


def _atomic_write_bytes(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
    try:
        tmp.write_bytes(data)
        try:
            os.replace(tmp, path)
        except OSError:
            if path.is_file() and path.stat().st_size > 0:
                return
            raise
    finally:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass


def _atomic_write_json(path: Path, payload: Any) -> None:
    text = json.dumps(payload, ensure_ascii=False, indent=2)
    _atomic_write_bytes(path, text.encode("utf-8"))


def _save_image(image: Any, dest: Path, fmt: str = "WEBP", lossless: bool = False, quality: int = 92) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_name(f"{dest.name}.{os.getpid()}.{threading.get_ident()}.tmp")
    try:
        if fmt.upper() == "WEBP":
            image.save(tmp, format="WEBP", lossless=lossless, quality=quality, method=4)
        else:
            image.save(tmp, format="PNG")
        try:
            os.replace(tmp, dest)
        except OSError:
            if dest.is_file() and dest.stat().st_size > 0:
                return
            raise
    finally:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass


def _pptr_tuple(pptr: Any) -> tuple[int, int]:
    if pptr is None:
        return (0, 0)
    if isinstance(pptr, dict):
        return (int(pptr.get("m_FileID") or 0), int(pptr.get("m_PathID") or 0))
    return (
        int(getattr(pptr, "file_id", getattr(pptr, "m_FileID", 0)) or 0),
        int(getattr(pptr, "path_id", getattr(pptr, "m_PathID", 0)) or 0),
    )


def _f32(val: Any, default: float = 0.0) -> float:
    try:
        num = float(val)
        return num if math.isfinite(num) else default
    except (TypeError, ValueError):
        return default


def _vec3_from_tt(d: Any, default: tuple[float, float, float] = (0.0, 0.0, 0.0)) -> list[float]:
    if isinstance(d, dict):
        return [
            round(_f32(d.get("x"), default[0]), 6),
            round(_f32(d.get("y"), default[1]), 6),
            round(_f32(d.get("z"), default[2]), 6),
        ]
    if hasattr(d, "x"):
        return [
            round(_f32(getattr(d, "x", default[0]), default[0]), 6),
            round(_f32(getattr(d, "y", default[1]), default[1]), 6),
            round(_f32(getattr(d, "z", default[2]), default[2]), 6),
        ]
    return list(default)


def _quat_from_tt(d: Any) -> list[float]:
    if isinstance(d, dict):
        return [
            round(_f32(d.get("x"), 0.0), 6),
            round(_f32(d.get("y"), 0.0), 6),
            round(_f32(d.get("z"), 0.0), 6),
            round(_f32(d.get("w"), 1.0), 6),
        ]
    if hasattr(d, "w"):
        return [
            round(_f32(getattr(d, "x", 0.0), 0.0), 6),
            round(_f32(getattr(d, "y", 0.0), 0.0), 6),
            round(_f32(getattr(d, "z", 0.0), 0.0), 6),
            round(_f32(getattr(d, "w", 1.0), 1.0), 6),
        ]
    return [0.0, 0.0, 0.0, 1.0]


def _color_rgba(d: Any, default: tuple[float, float, float, float] = (1.0, 1.0, 1.0, 1.0)) -> list[float]:
    if isinstance(d, dict):
        if "rgba" in d and isinstance(d["rgba"], int):
            rgba = int(d["rgba"])
            return [
                round((rgba & 0xFF) / 255.0, 5),
                round(((rgba >> 8) & 0xFF) / 255.0, 5),
                round(((rgba >> 16) & 0xFF) / 255.0, 5),
                round(((rgba >> 24) & 0xFF) / 255.0, 5),
            ]
        return [
            round(_f32(d.get("r"), default[0]), 5),
            round(_f32(d.get("g"), default[1]), 5),
            round(_f32(d.get("b"), default[2]), 5),
            round(_f32(d.get("a"), default[3]), 5),
        ]
    return list(default)


class LazyUnityScope:
    """
    Single-bundle UnityPy loader with on-demand CAB-* external dependency resolution.

    Never bulk-loads `general-common` or scans unrelated MonoBehaviours: cross-bundle PPtrs
    (`m_FileID > 0`) are resolved by O(1) `assets_file.objects[path_id]` lookup on only the
    specific CAB archive referenced by `assets_file.externals[file_id - 1]`.
    """

    def __init__(
        self,
        accessor: BundleAccessor,
        primary_key: str | None = None,
        primary_bundle_id: int | None = None,
    ) -> None:
        self.accessor = accessor
        self.primary_key = primary_key
        if primary_bundle_id is None:
            if not primary_key:
                raise ValueError("Either primary_key or primary_bundle_id is required")
            bid = accessor.keys.get(primary_key)
            if bid is None:
                raise KeyError(f"Primary key not found in catalog: {primary_key}")
            primary_bundle_id = bid
        self.primary_bundle_id = primary_bundle_id
        raw = accessor.get_bundle_bytes_by_id(primary_bundle_id)
        self.primary_env = UnityPy.load(raw)
        self._loaded_envs: list[Any] = [self.primary_env]
        self._cab_assets: dict[str, Any] = {}
        self._loaded_bundle_ids: set[int] = {primary_bundle_id}
        self._register_env(self.primary_env)

    def _register_env(self, env: Any) -> None:
        def _walk_files(files_dict: Any) -> None:
            if not isinstance(files_dict, dict):
                return
            for name, af in files_dict.items():
                if hasattr(af, "objects"):
                    base = str(name).replace("\\", "/").rsplit("/", 1)[-1].lower()
                    self._cab_assets[base] = af
                    if "." in base:
                        self._cab_assets.setdefault(base.split(".", 1)[0], af)
                sub_files = getattr(af, "files", None)
                if isinstance(sub_files, dict):
                    _walk_files(sub_files)

        _walk_files(getattr(env, "files", None))

    @property
    def primary_objects(self) -> list[Any]:
        return list(self.primary_env.objects)

    def resolve_pptr(self, pptr: Any, source_obj: Any | None = None) -> Any | None:
        file_id, path_id = _pptr_tuple(pptr)
        if path_id == 0:
            return None
        af = getattr(source_obj, "assets_file", None) if source_obj is not None else None
        if file_id == 0:
            if af is not None and hasattr(af, "objects"):
                hit = af.objects.get(path_id)
                if hit is not None:
                    return hit
            for cand_af in self._cab_assets.values():
                hit = cand_af.objects.get(path_id)
                if hit is not None:
                    return hit
            return None

        if af is None:
            af = next(iter(self._cab_assets.values()), None)
        externals = getattr(af, "externals", None) or []
        if file_id - 1 < 0 or file_id - 1 >= len(externals):
            return None
        ext = externals[file_id - 1]
        ext_path = getattr(ext, "path", "") or getattr(ext, "name", "")
        cab_name = str(ext_path).replace("\\", "/").rsplit("/", 1)[-1].lower()
        if not cab_name:
            return None

        target_af = self._cab_assets.get(cab_name)
        if target_af is None:
            dep_bid = self.accessor.resolve_external_cab_bundle_id(
                cab_name,
                parent_key=self.primary_key,
                parent_bundle_id=self.primary_bundle_id,
            )
            if dep_bid is None:
                rec0 = self.accessor.bundles.get(self.primary_bundle_id)
                first_hops = list(rec0.deps) if rec0 else []
                if self.primary_key and self.primary_key in self.accessor.keys:
                    _, k_deps = self.accessor.get_bundle_and_dep_ids(self.primary_key)
                    for kd in k_deps:
                        if kd not in first_hops:
                            first_hops.append(kd)
                for hop_id in first_hops:
                    dep_bid = self.accessor.resolve_external_cab_bundle_id(
                        cab_name,
                        parent_bundle_id=hop_id,
                    )
                    if dep_bid is not None:
                        break
            if dep_bid is not None and dep_bid not in self._loaded_bundle_ids:
                self._loaded_bundle_ids.add(dep_bid)
                dep_bytes = self.accessor.get_bundle_bytes_by_id(dep_bid)
                dep_env = UnityPy.load(dep_bytes)
                self._loaded_envs.append(dep_env)
                self._register_env(dep_env)
            target_af = self._cab_assets.get(cab_name)
        if target_af is None:
            return None
        return target_af.objects.get(path_id)


def _rgba_to_hex(rgba: list[float]) -> str:
    r = max(0, min(255, int(round(_f32(rgba[0] if len(rgba) > 0 else 1.0, 1.0) * 255.0))))
    g = max(0, min(255, int(round(_f32(rgba[1] if len(rgba) > 1 else 1.0, 1.0) * 255.0))))
    b = max(0, min(255, int(round(_f32(rgba[2] if len(rgba) > 2 else 1.0, 1.0) * 255.0))))
    a = max(0, min(255, int(round(_f32(rgba[3] if len(rgba) > 3 else 1.0, 1.0) * 255.0))))
    if a >= 255:
        return f"#{r:02x}{g:02x}{b:02x}"
    return f"#{r:02x}{g:02x}{b:02x}{a:02x}"


def restore_untrimmed_sprite(sp_reader: Any, scope: LazyUnityScope | None = None) -> tuple[Image.Image, dict[str, Any]]:
    """
    Reconstruct a Unity Sprite's full untrimmed `m_Rect` RGBA canvas by placing the sprite's
    `textureRect` sub-image at its exact bottom-left `textureRectOffset = (off_x, off_y)` ->
    top-left `(round(off_x), round(rh - off_y - ch))`.

    Also handles Unity variant `SpriteAtlas` assets (`*_hd` with `downscaleMultiplier != 1.0`,
    such as `DotNovelUI_hd` where `downscaleMultiplier = 0.75` on a `192x192` texture while
    `textureRect` is stored in `256x256` master atlas coordinates), which UnityPy's built-in
    `Sprite.image` otherwise crops out-of-bounds into empty transparent images!
    """
    sp_tt = sp_reader.read_typetree()
    sp_inst = sp_reader.read()

    rect_d = sp_tt.get("m_Rect") or {}
    rd: dict[str, Any] = sp_tt.get("m_RD") or {}

    # Check if this Sprite belongs to a SpriteAtlas (which overrides m_RD via m_RenderDataMap[m_RenderDataKey])
    sa_pptr = sp_tt.get("m_SpriteAtlas")
    sa_reader: Any | None = None
    if isinstance(sa_pptr, dict) and int(sa_pptr.get("m_PathID") or 0) != 0:
        if scope is not None:
            sa_reader = scope.resolve_pptr(sa_pptr, sp_reader)
        elif int(sa_pptr.get("m_FileID") or 0) == 0 and hasattr(sp_reader, "assets_file"):
            sa_reader = sp_reader.assets_file.objects.get(int(sa_pptr["m_PathID"]))
    elif sp_tt.get("m_AtlasTags") and hasattr(sp_reader, "assets_file"):
        want_atlas = str(sp_tt["m_AtlasTags"][0])
        for cand_obj in sp_reader.assets_file.objects.values():
            if cand_obj.type.name == "SpriteAtlas":
                try:
                    if str(cand_obj.read_typetree().get("m_Name") or "") == want_atlas:
                        sa_reader = cand_obj
                        break
                except Exception:
                    continue

    sad: dict[str, Any] | None = None
    if sa_reader is not None and sa_reader.type.name == "SpriteAtlas":
        try:
            sa_tt = sa_reader.read_typetree()
            rdk = sp_tt.get("m_RenderDataKey")
            for entry in sa_tt.get("m_RenderDataMap") or []:
                k_pair = entry[0] if isinstance(entry, (list, tuple)) else entry.get("first")
                v_sad = entry[1] if isinstance(entry, (list, tuple)) else entry.get("second")
                if k_pair == rdk and isinstance(v_sad, dict):
                    sad = v_sad
                    break
        except Exception:
            sad = None

    active_rd = sad if sad is not None else rd
    rd_owner = sa_reader if (sad is not None and sa_reader is not None) else sp_reader
    dm = _f32(active_rd.get("downscaleMultiplier"), 1.0)
    if dm <= 0.0:
        dm = 1.0

    crop_img: Image.Image | None = None
    if abs(dm - 1.0) > 1e-3:
        tex_pptr = active_rd.get("texture")
        tex_reader: Any | None = None
        if isinstance(tex_pptr, dict) and int(tex_pptr.get("m_PathID") or 0) != 0:
            if scope is not None:
                tex_reader = scope.resolve_pptr(tex_pptr, rd_owner)
            elif int(tex_pptr.get("m_FileID") or 0) == 0 and hasattr(rd_owner, "assets_file"):
                tex_reader = rd_owner.assets_file.objects.get(int(tex_pptr["m_PathID"]))
        if tex_reader is not None and tex_reader.type.name == "Texture2D":
            atlas_im = tex_reader.read().image.convert("RGBA")
            vw, vh = atlas_im.size
            mw = max(1.0, float(vw) / dm)
            mh = max(1.0, float(vh) / dm)
            tr = active_rd.get("textureRect") or {}
            tx = _f32(tr.get("x"), 0.0)
            ty = _f32(tr.get("y"), 0.0)
            tw = _f32(tr.get("width"), mw)
            th = _f32(tr.get("height"), mh)
            target_w = max(1, int(round(tw)))
            target_h = max(1, int(round(th)))
            # Map master `textureRect` directly into variant `atlas_im` coordinates and isolate
            # ONLY this sprite's own texels BEFORE scaling so neighboring packed sprites never bleed in!
            sx0 = max(0.0, min(float(vw), tx * dm))
            sx1 = max(0.0, min(float(vw), (tx + tw) * dm))
            sy0 = max(0.0, min(float(vh), float(vh) - (ty + th) * dm))
            sy1 = max(0.0, min(float(vh), float(vh) - ty * dm))
            ix0 = max(0, int(math.floor(sx0)))
            iy0 = max(0, int(math.floor(sy0)))
            ix1 = min(vw, int(math.ceil(sx1)))
            iy1 = min(vh, int(math.ceil(sy1)))
            if ix1 > ix0 and iy1 > iy0 and sx1 > sx0 and sy1 > sy0:
                sub = atlas_im.crop((ix0, iy0, ix1, iy1)).copy()
                sw, sh = sub.size
                px = sub.load()
                if px is not None:
                    # Zero any outer-perimeter texel whose center falls outside [sx0, sx1] x [sy0, sy1]
                    if sw > 1 and (ix0 + 0.5) < (sx0 - 1e-4):
                        for ly in range(sh):
                            px[0, ly] = (0, 0, 0, 0)
                    if sw > 1 and (ix0 + sw - 0.5) > (sx1 + 1e-4):
                        for ly in range(sh):
                            px[sw - 1, ly] = (0, 0, 0, 0)
                    if sh > 1 and (iy0 + 0.5) < (sy0 - 1e-4):
                        for lx in range(sw):
                            px[lx, 0] = (0, 0, 0, 0)
                    if sh > 1 and (iy0 + sh - 0.5) > (sy1 + 1e-4):
                        for lx in range(sw):
                            px[lx, sh - 1] = (0, 0, 0, 0)
                sub_box = (
                    max(0.0, sx0 - ix0),
                    max(0.0, sy0 - iy0),
                    min(float(sw), sx1 - ix0),
                    min(float(sh), sy1 - iy0),
                )
                if sub_box[2] > sub_box[0] + 1e-4 and sub_box[3] > sub_box[1] + 1e-4:
                    crop_img = sub.resize((target_w, target_h), Image.Resampling.BILINEAR, box=sub_box)
                else:
                    crop_img = sub.resize((target_w, target_h), Image.Resampling.BILINEAR)
                sraw = int(active_rd.get("settingsRaw") or 0)
                if sraw & 1:
                    rot = (sraw >> 2) & 0xF
                    if rot == 1:  # FlipHorizontal
                        crop_img = crop_img.transpose(Image.Transpose.FLIP_LEFT_RIGHT)
                    elif rot == 2:  # FlipVertical
                        crop_img = crop_img.transpose(Image.Transpose.FLIP_TOP_BOTTOM)
                    elif rot == 3:  # Rotate180
                        crop_img = crop_img.transpose(Image.Transpose.ROTATE_180)
                    elif rot == 4:  # Rotate90
                        crop_img = crop_img.transpose(Image.Transpose.ROTATE_90)

    if crop_img is None:
        crop_img = sp_inst.image.convert("RGBA")

    cw, ch = crop_img.size
    rw = int(round(_f32(rect_d.get("width"), float(cw))))
    rh = int(round(_f32(rect_d.get("height"), float(ch))))
    off_d = active_rd.get("textureRectOffset") or rd.get("textureRectOffset") or {}
    off_x = _f32(off_d.get("x"), 0.0)
    off_y = _f32(off_d.get("y"), 0.0)

    pv = sp_tt.get("m_Pivot") or {}
    border_d = sp_tt.get("m_Border") or {}
    was_trimmed = False

    if rw > 0 and rh > 0 and (cw, ch) != (rw, rh):
        was_trimmed = True
        full_img = Image.new("RGBA", (rw, rh), (0, 0, 0, 0))
        left = int(round(off_x))
        top = int(round(rh - off_y - ch))
        full_img.paste(crop_img, (left, top))
    else:
        full_img = crop_img

    meta: dict[str, Any] = {
        "name": str(sp_tt.get("m_Name") or getattr(sp_inst, "m_Name", "") or ""),
        "width": full_img.width,
        "height": full_img.height,
        "croppedWidth": cw,
        "croppedHeight": ch,
        "offsetX": round(off_x, 4),
        "offsetY": round(off_y, 4),
        "pivotX": round(_f32(pv.get("x"), 0.5), 4),
        "pivotY": round(_f32(pv.get("y"), 0.5), 4),
        "pixelsToUnits": round(max(1.0, _f32(sp_tt.get("m_PixelsToUnits"), 100.0)), 4),
        "downscaleMultiplier": round(dm, 4),
        "border": [
            int(round(_f32(border_d.get("w"), 0.0))),
            int(round(_f32(border_d.get("z"), 0.0))),
            int(round(_f32(border_d.get("y"), 0.0))),
            int(round(_f32(border_d.get("x"), 0.0))),
        ],
        "wasTrimmed": was_trimmed,
    }
    return (full_img, meta)


def find_key_case_insensitive(
    accessor: BundleAccessor,
    exact_key: str,
    prefix: str = "",
    suffix: str = "",
) -> str | None:
    if accessor.has_key(exact_key):
        return exact_key
    target_low = exact_key.lower()
    candidates = accessor.find_keys(prefix=prefix) if prefix else accessor.find_keys(contains=suffix)
    for k in candidates:
        if k.lower() == target_low:
            return k
    if suffix:
        suf_low = suffix.lower()
        for k in candidates:
            if k.lower().endswith(suf_low):
                return k
    return None


def _parse_minmax_scalar(mm: Any, default: float = 0.0) -> float | list[float]:
    if not isinstance(mm, dict):
        return default
    state = int(mm.get("minMaxState") or 0)
    scalar = round(_f32(mm.get("scalar"), default), 5)
    min_scalar = round(_f32(mm.get("minScalar"), scalar), 5)
    if state == 3 and abs(scalar - min_scalar) > 1e-5:
        return [min(min_scalar, scalar), max(min_scalar, scalar)]
    return scalar


def _parse_gradient_stops(grad: Any) -> list[dict[str, Any]]:
    if not isinstance(grad, dict):
        return []
    num_c = int(grad.get("m_NumColorKeys") or 0)
    num_a = int(grad.get("m_NumAlphaKeys") or 0)
    if num_c <= 0 and num_a <= 0:
        return []
    c_stops: list[tuple[float, list[float]]] = []
    for i in range(max(1, num_c)):
        ck = grad.get(f"key{i}")
        ct = _f32(grad.get(f"ctime{i}"), 0.0) / 65535.0
        if ck is not None:
            c_stops.append((round(max(0.0, min(1.0, ct)), 4), _color_rgba(ck)))
    a_stops: list[tuple[float, float]] = []
    for i in range(max(1, num_a)):
        at = _f32(grad.get(f"atime{i}"), 0.0) / 65535.0
        ck = grad.get(f"key{i}")
        alpha = _color_rgba(ck)[3] if ck is not None else 1.0
        a_stops.append((round(max(0.0, min(1.0, at)), 4), alpha))

    out: list[dict[str, Any]] = []
    for t, rgba in c_stops:
        alpha = rgba[3]
        if a_stops:
            nearest = min(a_stops, key=lambda item: abs(item[0] - t))
            alpha = nearest[1]
        out.append({"t": t, "color": [rgba[0], rgba[1], rgba[2], round(alpha, 5)]})
    return out


def _parse_curve_keys(curve_dict: Any, scalar: float = 1.0) -> list[dict[str, float]]:
    if not isinstance(curve_dict, dict):
        return []
    inner = curve_dict.get("maxCurve") if "maxCurve" in curve_dict else curve_dict
    if not isinstance(inner, dict):
        return []
    raw_keys = inner.get("m_Curve") or []
    out: list[dict[str, float]] = []
    for k in raw_keys:
        if not isinstance(k, dict):
            continue
        item: dict[str, float] = {
            "t": round(_f32(k.get("time"), 0.0), 5),
            "v": round(_f32(k.get("value"), 0.0) * scalar, 6),
        }
        in_s = _f32(k.get("inSlope"), 0.0)
        out_s = _f32(k.get("outSlope"), 0.0)
        if abs(in_s) > 1e-6:
            item["inTan"] = round(in_s * scalar, 6)
        if abs(out_s) > 1e-6:
            item["outTan"] = round(out_s * scalar, 6)
        out.append(item)
    return out


def _u32_to_f32(word: int) -> float:
    return struct.unpack("<f", struct.pack("<I", int(word) & 0xFFFFFFFF))[0]


def _decode_streamed_clip_curves(raw_words: list[int], stop_time: float) -> dict[int, list[dict[str, float]]]:
    """
    Decode Unity runtime `StreamedClip.data` (`uint32[]`) frames:
      [time_f32, keyCount, (curveIndex, coeff0, coeff1, coeff2, coeff3) * keyCount, ...]
    where `v(t0 + u) = ((c0 * u + c1) * u + c2) * u + c3` for `u in [0, t1 - t0]`.
    Subdivides non-linear cubic segments at ~60 Hz so piecewise-linear runtime evaluators
    reproduce smooth cubic eases with <1e-3 error.
    """
    pts_by_curve: dict[int, list[tuple[float, float, float, float, float]]] = {}
    i = 0
    n = len(raw_words)
    while i + 1 < n:
        t = _u32_to_f32(raw_words[i])
        cnt = int(raw_words[i + 1] or 0)
        i += 2
        if cnt < 0 or i + cnt * 5 > n:
            break
        is_finite_frame = math.isfinite(t) and abs(t) < 1e9
        for _ in range(cnt):
            c_idx = int(raw_words[i])
            c0 = _u32_to_f32(raw_words[i + 1])
            c1 = _u32_to_f32(raw_words[i + 2])
            c2 = _u32_to_f32(raw_words[i + 3])
            c3 = _u32_to_f32(raw_words[i + 4])
            i += 5
            if is_finite_frame and math.isfinite(c3):
                pts_by_curve.setdefault(c_idx, []).append(
                    (
                        t,
                        c0 if math.isfinite(c0) else 0.0,
                        c1 if math.isfinite(c1) else 0.0,
                        c2 if math.isfinite(c2) else 0.0,
                        c3,
                    )
                )

    out: dict[int, list[dict[str, float]]] = {}
    for c_idx, segs in pts_by_curve.items():
        if not segs:
            continue
        kfs: list[dict[str, float]] = []
        for idx_s, (t0, c0, c1, c2, c3) in enumerate(segs):
            kf0: dict[str, float] = {"t": round(t0, 5), "v": round(c3, 6)}
            if abs(c2) > 1e-6:
                kf0["outTan"] = round(c2, 6)
            if idx_s > 0:
                pt_prev, pc0, pc1, pc2, _ = segs[idx_s - 1]
                pdt = max(0.0, t0 - pt_prev)
                in_tan = (3.0 * pc0 * pdt + 2.0 * pc1) * pdt + pc2
                if math.isfinite(in_tan) and abs(in_tan) > 1e-6:
                    kf0["inTan"] = round(in_tan, 6)
            kfs.append(kf0)

            if idx_s + 1 < len(segs):
                t1 = segs[idx_s + 1][0]
                v1 = segs[idx_s + 1][4]
                dt = t1 - t0
                if dt > 0.02 and (abs(c0) > 1e-5 or abs(c1) > 1e-5):
                    max_dev = 0.0
                    for frac in (0.25, 0.5, 0.75):
                        u = dt * frac
                        v_cub = ((c0 * u + c1) * u + c2) * u + c3
                        v_lin = c3 + (v1 - c3) * frac
                        dev = abs(v_cub - v_lin)
                        if dev > max_dev:
                            max_dev = dev
                    if max_dev > 0.002:
                        steps = min(64, max(2, int(math.ceil(dt * 60.0))))
                        for step in range(1, steps):
                            u = dt * (step / steps)
                            v_sub = ((c0 * u + c1) * u + c2) * u + c3
                            slope = (3.0 * c0 * u + 2.0 * c1) * u + c2
                            sub_kf: dict[str, float] = {"t": round(t0 + u, 5), "v": round(v_sub, 6)}
                            if math.isfinite(slope) and abs(slope) > 1e-6:
                                sub_kf["inTan"] = round(slope, 6)
                                sub_kf["outTan"] = round(slope, 6)
                            kfs.append(sub_kf)
            elif stop_time > t0 + 0.01 and (abs(c0) > 1e-5 or abs(c1) > 1e-5 or abs(c2) > 1e-5):
                dt = stop_time - t0
                steps = min(64, max(1, int(math.ceil(dt * 60.0))))
                for step in range(1, steps + 1):
                    u = dt * (step / steps)
                    v_sub = ((c0 * u + c1) * u + c2) * u + c3
                    kfs.append({"t": round(t0 + u, 5), "v": round(v_sub, 6)})
        out[c_idx] = kfs
    return out


def _decode_compiled_muscle_clip_tracks(
    clip_tt: dict[str, Any],
    stop_time: float,
    path_crc_map: dict[int, str] | None = None,
    extra_attr_crc_map: dict[int, str] | None = None,
) -> tuple[list[dict[str, Any]], float]:
    muscle = clip_tt.get("m_MuscleClip")
    cbc = clip_tt.get("m_ClipBindingConstant")
    if not isinstance(muscle, dict) or not isinstance(cbc, dict):
        return ([], stop_time)
    generic_bindings = cbc.get("genericBindings") or []
    if not generic_bindings:
        return ([], stop_time)

    clip_wrap = muscle.get("m_Clip") or {}
    clip_data = clip_wrap.get("data") if isinstance(clip_wrap, dict) and "data" in clip_wrap else clip_wrap
    if not isinstance(clip_data, dict):
        return ([], stop_time)

    sc = clip_data.get("m_StreamedClip") or {}
    dc = clip_data.get("m_DenseClip") or {}
    cc = clip_data.get("m_ConstantClip") or {}

    streamed_count = int(sc.get("curveCount") or 0)
    streamed_curves = _decode_streamed_clip_curves(sc.get("data") or [], stop_time) if streamed_count > 0 else {}

    dense_count = int(dc.get("m_CurveCount") or 0)
    dense_frames = int(dc.get("m_FrameCount") or 0)
    dense_rate = max(1e-3, _f32(dc.get("m_SampleRate"), 60.0))
    dense_begin = _f32(dc.get("m_BeginTime"), 0.0)
    dense_samples = dc.get("m_SampleArray") or []

    const_values = cc.get("data") or []

    def get_curve_kfs(global_idx: int) -> list[dict[str, float]]:
        if global_idx < streamed_count:
            return streamed_curves.get(global_idx, [])
        d_idx = global_idx - streamed_count
        if d_idx < dense_count and dense_frames > 0 and dense_samples:
            kfs: list[dict[str, float]] = []
            for f_i in range(dense_frames):
                s_pos = f_i * dense_count + d_idx
                if s_pos >= len(dense_samples):
                    break
                t_val = round(dense_begin + f_i / dense_rate, 5)
                v_val = round(_f32(dense_samples[s_pos], 0.0), 6)
                if len(kfs) >= 2 and abs(kfs[-1]["v"] - v_val) < 1e-6 and abs(kfs[-2]["v"] - v_val) < 1e-6:
                    kfs[-1]["t"] = t_val
                else:
                    kfs.append({"t": t_val, "v": v_val})
            return kfs
        c_idx = d_idx - dense_count
        if 0 <= c_idx < len(const_values):
            v_const = round(_f32(const_values[c_idx], 0.0), 6)
            if stop_time > 0.0:
                return [{"t": 0.0, "v": v_const}, {"t": round(stop_time, 5), "v": v_const}]
            return [{"t": 0.0, "v": v_const}]
        return []

    tracks: list[dict[str, Any]] = []
    max_t = max(0.0, stop_time)
    curve_cursor = 0

    for gb in generic_bindings:
        if not isinstance(gb, dict):
            continue
        if int(gb.get("isPPtrCurve") or 0) != 0:
            continue
        type_id = int(gb.get("typeID") or 0)
        path_crc = int(gb.get("path") or 0) & 0xFFFFFFFF
        attr_crc = int(gb.get("attribute") or 0) & 0xFFFFFFFF

        if type_id in (4, 224) and attr_crc in (1, 2, 3, 4):
            if attr_crc == 1:
                props = ["localPosition.x", "localPosition.y", "localPosition.z"]
            elif attr_crc == 2:
                props = ["localRotation.x", "localRotation.y", "localRotation.z", "localRotation.w"]
            elif attr_crc == 3:
                props = ["localScale.x", "localScale.y", "localScale.z"]
            else:
                props = ["localEulerAngles.x", "localEulerAngles.y", "localEulerAngles.z"]
        else:
            attr_name = (
                (extra_attr_crc_map.get(attr_crc) if extra_attr_crc_map else None)
                or _STATIC_ATTR_CRC_MAP.get(attr_crc)
                or ""
            )
            if type_id == 1 and (attr_name == "m_IsActive" or attr_crc == 2086281974):
                prop_name = "active"
            elif type_id == 224 and attr_name.startswith("m_AnchoredPosition."):
                prop_name = f"anchoredPosition.{attr_name.split('.', 1)[1]}"
            elif type_id == 224 and attr_name.startswith("m_SizeDelta."):
                prop_name = f"sizeDelta.{attr_name.split('.', 1)[1]}"
            elif type_id == 224 and attr_name.startswith("m_Pivot."):
                prop_name = f"pivot.{attr_name.split('.', 1)[1]}"
            elif type_id == 114 and attr_name:
                prop_name = f"MultiEffect.{attr_name}" if attr_name.startswith("_") else attr_name
            else:
                prop_name = attr_name
            props = [prop_name]

        num_curves = len(props)
        resolved_path: str | None
        if path_crc == 0:
            resolved_path = ""
        elif path_crc_map is not None:
            resolved_path = path_crc_map.get(path_crc)
        else:
            resolved_path = None

        for offset_i, prop_name in enumerate(props):
            c_kfs = get_curve_kfs(curve_cursor + offset_i)
            if prop_name and resolved_path is not None and c_kfs:
                max_t = max(max_t, c_kfs[-1]["t"])
                tracks.append(
                    {
                        "path": resolved_path,
                        "property": prop_name,
                        "keyframes": c_kfs,
                    }
                )
        curve_cursor += num_curves

    return (tracks, max_t)


def _parse_animation_clip_tt(
    clip_tt: dict[str, Any],
    path_crc_map: dict[int, str] | None = None,
    extra_attr_crc_map: dict[int, str] | None = None,
) -> dict[str, Any] | None:
    name = str(clip_tt.get("m_Name") or "Anim")
    wrap = int(clip_tt.get("m_WrapMode") or 0)
    muscle = clip_tt.get("m_MuscleClip") or {}
    settings = clip_tt.get("m_AnimationClipSettings") or {}
    loop_time = (
        bool(muscle.get("m_LoopTime") if isinstance(muscle, dict) else False)
        or bool(settings.get("m_LoopTime") if isinstance(settings, dict) else False)
        or (wrap == 2)
    )
    stop_time = _f32(muscle.get("m_StopTime") if isinstance(muscle, dict) else None, 0.0)
    if stop_time <= 0:
        stop_time = _f32(settings.get("m_StopTime") if isinstance(settings, dict) else None, 0.0)

    tracks: list[dict[str, Any]] = []
    max_t = max(0.0, stop_time)

    # 1. Float curves (editor / uncompiled AssetBundle fallback)
    for fc in clip_tt.get("m_FloatCurves") or []:
        if not isinstance(fc, dict):
            continue
        path = str(fc.get("path") or "")
        attr = str(fc.get("attribute") or "")
        class_id = int(fc.get("classID") or 0)
        kfs = _parse_curve_keys(fc.get("curve") or {}, 1.0)
        if not kfs or not attr:
            continue
        max_t = max(max_t, kfs[-1]["t"])
        prop = f"MultiEffect.{attr}" if class_id == 114 and attr.startswith("_") else attr
        tracks.append({"path": path, "property": prop, "keyframes": kfs})

    # 2. Vector3 position & scale curves
    for vec_field, prefix in (("m_PositionCurves", "localPosition"), ("m_ScaleCurves", "localScale"), ("m_EulerCurves", "localEulerAngles")):
        for vc in clip_tt.get(vec_field) or []:
            if not isinstance(vc, dict):
                continue
            path = str(vc.get("path") or "")
            curve = vc.get("curve") or {}
            raw_keys = curve.get("m_Curve") or []
            if not raw_keys:
                continue
            by_axis: dict[str, list[dict[str, float]]] = {"x": [], "y": [], "z": []}
            for rk in raw_keys:
                if not isinstance(rk, dict):
                    continue
                t = round(_f32(rk.get("time"), 0.0), 5)
                max_t = max(max_t, t)
                val = rk.get("value") or {}
                ins = rk.get("inSlope") or {}
                outs = rk.get("outSlope") or {}
                for ax in ("x", "y", "z"):
                    entry: dict[str, float] = {"t": t, "v": round(_f32(val.get(ax), 0.0), 6)}
                    it = _f32(ins.get(ax) if isinstance(ins, dict) else 0.0, 0.0)
                    ot = _f32(outs.get(ax) if isinstance(outs, dict) else 0.0, 0.0)
                    if abs(it) > 1e-6:
                        entry["inTan"] = round(it, 6)
                    if abs(ot) > 1e-6:
                        entry["outTan"] = round(ot, 6)
                    by_axis[ax].append(entry)
            for ax in ("x", "y", "z"):
                if by_axis[ax]:
                    tracks.append({"path": path, "property": f"{prefix}.{ax}", "keyframes": by_axis[ax]})

    # 3. Rotation quaternion curves
    for rc in clip_tt.get("m_RotationCurves") or []:
        if not isinstance(rc, dict):
            continue
        path = str(rc.get("path") or "")
        raw_keys = (rc.get("curve") or {}).get("m_Curve") or []
        if not raw_keys:
            continue
        by_axis_q: dict[str, list[dict[str, float]]] = {"x": [], "y": [], "z": [], "w": []}
        for rk in raw_keys:
            if not isinstance(rk, dict):
                continue
            t = round(_f32(rk.get("time"), 0.0), 5)
            max_t = max(max_t, t)
            val = rk.get("value") or {}
            for ax in ("x", "y", "z", "w"):
                by_axis_q[ax].append({"t": t, "v": round(_f32(val.get(ax), 1.0 if ax == "w" else 0.0), 6)})
        for ax in ("x", "y", "z", "w"):
            if by_axis_q[ax]:
                tracks.append({"path": path, "property": f"localRotation.{ax}", "keyframes": by_axis_q[ax]})

    # 4. Compiled runtime AssetBundle curves (`m_MuscleClip` + `m_ClipBindingConstant` CRC32 bindings)
    if not tracks:
        compiled_tracks, compiled_max_t = _decode_compiled_muscle_clip_tracks(
            clip_tt,
            stop_time=stop_time,
            path_crc_map=path_crc_map,
            extra_attr_crc_map=extra_attr_crc_map,
        )
        tracks.extend(compiled_tracks)
        max_t = max(max_t, compiled_max_t)

    if not tracks:
        return None
    return {
        "name": name,
        "duration": round(max(0.001, max_t), 5),
        "loop": loop_time,
        "tracks": tracks,
    }


def _infer_render_queue_from_name(name: str, alpha_clip: bool, is_transparent: bool) -> int:
    m = re.match(r"^(\d{4})(?:_|$)", name or "")
    if m:
        return int(m.group(1))
    if is_transparent:
        return 3000
    if alpha_clip:
        return 2450
    return 2000


DOT_SCENE_SCHEMA_VERSION = 8


def _classify_abyss_shader(
    shader_name: str,
    mat_name: str,
    tex_slots: dict[str, str],
    floats: dict[str, float],
    tex_colors: dict[str, list[float]] | None = None,
    raw_tex_props: set[str] | None = None,
) -> str:
    sh_low = (shader_name or "").strip().lower()
    if sh_low:
        if "multigrab" in sh_low:
            return "MultiGrab"
        if "unlitmaprgb" in sh_low or ("unlitmap" in sh_low and "rgb" in sh_low):
            return "UnlitMapRGB"
        if "multieffect" in sh_low:
            return "MultiEffect"
        if "grad" in sh_low:
            return "UnlitGrad"
        if "unlitmap" in sh_low:
            return "UnlitMap"

    combined = f"{shader_name} {mat_name}".lower()
    if "multigrab" in combined or "_grabEffectValue" in floats or "_distortionValue" in floats:
        return "MultiGrab"
    has_valid_mask_tex = ("mask01" in tex_slots) or ("mask02" in tex_slots)
    is_explicit_rgb_name = any(tok in combined for tok in ("rgb", "upperrock", "hidesoil"))
    if has_valid_mask_tex or is_explicit_rgb_name:
        return "UnlitMapRGB"
    if (
        "multieffect" in combined
        or "emission" in combined
        or "rule" in tex_slots
        or "emission" in tex_slots
        or _f32(floats.get("_EffectMode"), 0.0) > 0.5
        or _f32(floats.get("_EmissionMapMode"), 0.0) > 0.5
        or abs(_f32(floats.get("_RuleValue", floats.get("_ruleValue", 0.0)), 0.0)) > 0.001
    ):
        return "MultiEffect"
    if "grad" in combined:
        return "UnlitGrad"
    return "UnlitMap"


def _is_cached_prefab_scene_healthy(cached_doc: dict[str, Any], out_dir: Path) -> bool:
    if not isinstance(cached_doc, dict) or cached_doc.get("schemaVersion") != DOT_SCENE_SCHEMA_VERSION:
        return False
    materials = cached_doc.get("materials")
    if not isinstance(materials, list) or not materials:
        return False
    tex_dir = out_dir / "textures"
    referenced_texs: list[str] = []
    for mat in materials:
        if not isinstance(mat, dict):
            continue
        tex_map = mat.get("textures")
        if isinstance(tex_map, dict):
            for fname in tex_map.values():
                if isinstance(fname, str) and fname.strip():
                    referenced_texs.append(fname.strip())
    if referenced_texs:
        for fname in referenced_texs:
            fp = tex_dir / fname
            if not fp.is_file() or fp.stat().st_size <= 0:
                return False
        return True
    # Materials with zero extracted textures are only valid for pure screen-grab shaders (e.g. MultiGrab)
    return all(isinstance(mat, dict) and mat.get("shader") == "MultiGrab" for mat in materials)


def _extract_prefab_scene(
    accessor: BundleAccessor,
    primary_key: str,
    out_dir: Path,
    scene_id: str,
    target_root_name: str | None = None,
    url_prefix: str = "",
    force: bool = False,
) -> dict[str, Any]:
    stage_json_path = out_dir / "stage.json"
    if not force and stage_json_path.is_file():
        try:
            cached_doc = json.loads(stage_json_path.read_text(encoding="utf-8"))
            if _is_cached_prefab_scene_healthy(cached_doc, out_dir):
                return cached_doc
        except Exception:
            pass

    scope = LazyUnityScope(accessor, primary_key=primary_key)
    tex_dir = out_dir / "textures"
    tex_dir.mkdir(parents=True, exist_ok=True)

    # Index all GameObjects & Transforms in the primary bundle
    go_tt_by_id: dict[int, dict[str, Any]] = {}
    go_obj_by_id: dict[int, Any] = {}
    tr_tt_by_id: dict[int, dict[str, Any]] = {}
    tr_to_go: dict[int, int] = {}
    go_to_tr: dict[int, int] = {}
    children_by_tr: dict[int, list[int]] = {}
    comp_readers_by_go: dict[int, list[Any]] = {}

    for obj in scope.primary_objects:
        tname = obj.type.name
        if tname == "GameObject":
            tt = obj.read_typetree()
            go_tt_by_id[obj.path_id] = tt
            go_obj_by_id[obj.path_id] = obj
            comps: list[Any] = []
            for c_entry in tt.get("m_Component") or []:
                pptr = c_entry.get("component") if isinstance(c_entry, dict) else None
                c_reader = scope.resolve_pptr(pptr, obj)
                if c_reader is not None:
                    comps.append(c_reader)
            comp_readers_by_go[obj.path_id] = comps
        elif tname in ("Transform", "RectTransform"):
            tt = obj.read_typetree()
            tr_tt_by_id[obj.path_id] = tt
            _, go_id = _pptr_tuple(tt.get("m_GameObject"))
            tr_to_go[obj.path_id] = go_id
            go_to_tr[go_id] = obj.path_id

    root_tr_ids: list[int] = []
    for tr_id, tt in tr_tt_by_id.items():
        _, father_id = _pptr_tuple(tt.get("m_Father"))
        if father_id == 0 or father_id not in tr_tt_by_id:
            root_tr_ids.append(tr_id)
        for ch_pptr in tt.get("m_Children") or []:
            _, ch_id = _pptr_tuple(ch_pptr)
            if ch_id in tr_tt_by_id:
                children_by_tr.setdefault(tr_id, []).append(ch_id)

    if not root_tr_ids:
        raise RuntimeError(f"No root Transform found in bundle for {primary_key}")

    chosen_root_tr = root_tr_ids[0]
    if target_root_name:
        want_low = target_root_name.lower()
        for r_tr in root_tr_ids:
            gname = str(go_tt_by_id.get(tr_to_go.get(r_tr, 0), {}).get("m_Name") or "")
            if gname.lower() == want_low:
                chosen_root_tr = r_tr
                break
        else:
            for r_tr in root_tr_ids:
                gname = str(go_tt_by_id.get(tr_to_go.get(r_tr, 0), {}).get("m_Name") or "")
                if want_low in gname.lower():
                    chosen_root_tr = r_tr
                    break

    # Export caches scoped to this prefab subtree
    exported_textures: dict[tuple[int, int], str] = {}
    exported_tex_wraps: dict[tuple[int, int], list[int]] = {}
    materials_list: list[dict[str, Any]] = []
    material_index_by_key: dict[tuple[Any, ...], int] = {}
    node_mat_indices_by_path: dict[str, list[int]] = {}
    mesh_slices_cache: dict[tuple[int, int], list[dict[str, Any]]] = {}
    mesh_x_bounds_cache: dict[tuple[int, int], tuple[float, float]] = {}
    mesh_bin = bytearray()
    anim_clips: list[dict[str, Any]] = []
    queued_clips: list[tuple[Any, int, str]] = []
    dynamic_attr_crc_map: dict[int, str] = {}
    seen_clip_names: set[str] = set()
    states_map: dict[str, dict[str, Any]] = {}
    stage_part_floor_width: float | None = None
    floor_bbox_min_x = math.inf
    floor_bbox_max_x = -math.inf
    all_mesh_min_x = math.inf
    all_mesh_max_x = -math.inf

    def _read_tex_wrap_pair(tex_reader: Any, tex_data: Any | None = None) -> list[int]:
        ts = getattr(tex_data, "m_TextureSettings", None) if tex_data is not None else None
        if ts is not None:
            wu = getattr(ts, "m_WrapU", None)
            wv = getattr(ts, "m_WrapV", None)
            if wu is not None or wv is not None:
                return [int(wu or 0), int(wv or 0)]
        try:
            tt = tex_reader.read_typetree()
            ts_dict = tt.get("m_TextureSettings")
            if isinstance(ts_dict, dict):
                return [int(ts_dict.get("m_WrapU") or 0), int(ts_dict.get("m_WrapV") or 0)]
        except Exception:
            pass
        return [0, 0]

    def export_texture_reader(tex_reader: Any | None) -> tuple[str | None, int, int, list[int]]:
        if tex_reader is None:
            return (None, 0, 0, [0, 0])
        af_id = id(getattr(tex_reader, "assets_file", None))
        cache_key = (af_id, tex_reader.path_id)
        if tex_reader.type.name == "Sprite":
            img, sp_meta = restore_untrimmed_sprite(tex_reader, scope=scope)
            sp_name = safe_slug(sp_meta["name"] or f"sp_{tex_reader.path_id}")
            fname = f"{sp_name}_{abs(tex_reader.path_id) & 0xFFFF:04x}.webp"
            if cache_key not in exported_textures:
                _save_image(img, tex_dir / fname, fmt="WEBP", lossless=True)
                exported_textures[cache_key] = fname
                exported_tex_wraps[cache_key] = [1, 1]
            return (exported_textures[cache_key], img.width, img.height, exported_tex_wraps.get(cache_key, [1, 1]))

        if tex_reader.type.name != "Texture2D":
            return (None, 0, 0, [0, 0])
        tex_data = tex_reader.read()
        w = int(getattr(tex_data, "m_Width", 0) or 0)
        h = int(getattr(tex_data, "m_Height", 0) or 0)
        if cache_key in exported_textures:
            return (exported_textures[cache_key], w, h, exported_tex_wraps.get(cache_key, [0, 0]))
        wrap_pair = _read_tex_wrap_pair(tex_reader, tex_data)
        t_name = safe_slug(str(getattr(tex_data, "m_Name", None) or getattr(tex_data, "name", "") or f"tex_{tex_reader.path_id}"))
        fname = f"{t_name}.webp"
        if (tex_dir / fname).exists():
            fname = f"{t_name}_{abs(tex_reader.path_id) & 0xFFFF:04x}.webp"
        img = tex_data.image
        _save_image(img, tex_dir / fname, fmt="WEBP", lossless=(w <= 256 and h <= 256), quality=94)
        exported_textures[cache_key] = fname
        exported_tex_wraps[cache_key] = wrap_pair
        return (fname, w, h, wrap_pair)

    def register_material(
        mat_reader: Any | None,
        multi_fx_tt: dict[str, Any] | None,
        owner_name: str,
        sorting_layer: int = 0,
        sorting_order: int = 0,
    ) -> int:
        af_id = id(getattr(mat_reader, "assets_file", None)) if mat_reader is not None else 0
        mat_pid = mat_reader.path_id if mat_reader is not None else 0
        fx_sig = json.dumps(multi_fx_tt, sort_keys=True) if multi_fx_tt else ""
        mkey = (af_id, mat_pid, fx_sig, int(sorting_layer), int(sorting_order))
        if mkey in material_index_by_key:
            return material_index_by_key[mkey]

        mat_name = owner_name or "DefaultMat"
        shader_name = ""
        custom_rq = -1
        floats: dict[str, float] = {}
        colors: dict[str, list[float]] = {}
        tex_slots: dict[str, str] = {}
        tex_sts: dict[str, list[float]] = {}
        tex_wraps: dict[str, list[int]] = {}
        tex_colors: dict[str, list[float]] = {}
        raw_tex_props: set[str] = set()
        main_st = [1.0, 1.0, 0.0, 0.0]

        if mat_reader is not None and mat_reader.type.name == "Material":
            mtt = mat_reader.read_typetree()
            mat_name = str(mtt.get("m_Name") or mat_name)
            custom_rq = int(mtt.get("m_CustomRenderQueue") if mtt.get("m_CustomRenderQueue") is not None else -1)
            sh_reader = scope.resolve_pptr(mtt.get("m_Shader"), mat_reader)
            if sh_reader is not None:
                try:
                    sh_tt = sh_reader.read_typetree()
                    shader_name = str(sh_tt.get("m_ParsedForm", {}).get("m_Name") or sh_tt.get("m_Name") or "")
                except Exception:
                    shader_name = ""

            saved = mtt.get("m_SavedProperties") or {}
            for k_val in saved.get("m_Floats") or []:
                if isinstance(k_val, (list, tuple)) and len(k_val) == 2:
                    floats[str(k_val[0])] = _f32(k_val[1])
                elif isinstance(k_val, dict) and "first" in k_val:
                    floats[str(k_val["first"])] = _f32(k_val.get("second"))
            for k_val in saved.get("m_Colors") or []:
                if isinstance(k_val, (list, tuple)) and len(k_val) == 2:
                    colors[str(k_val[0])] = _color_rgba(k_val[1])
                elif isinstance(k_val, dict) and "first" in k_val:
                    colors[str(k_val["first"])] = _color_rgba(k_val.get("second"))

            for idx_tc in range(1, 7):
                c_val = colors.get(f"Tex0{idx_tc}Color") or colors.get(f"_Tex0{idx_tc}Color")
                if c_val is not None:
                    tex_colors[f"tex0{idx_tc}"] = c_val

            sh_low_local = shader_name.lower()
            is_multi_grab_shader = (
                "multigrab" in sh_low_local
                or "_grabEffectValue" in floats
                or "_distortionValue" in floats
            )
            is_multi_effect_shader = ("multieffect" in sh_low_local) and not is_multi_grab_shader
            slot_alias = {
                "_MainTex": "main",
                "MainTex": "main",
                "_BaseMap": "main",
                "BaseMap": "main",
                "_Tex01": "rule" if is_multi_effect_shader else "tex01",
                "_tex01": "rule" if is_multi_effect_shader else "tex01",
                "Tex01": "tex01",
                "_Tex02": "colorMask" if is_multi_effect_shader else "tex02",
                "_tex02": "colorMask" if is_multi_effect_shader else "tex02",
                "Tex02": "tex02",
                "_Tex03": "ramp" if is_multi_effect_shader else "tex03",
                "_tex03": "ramp" if is_multi_effect_shader else "tex03",
                "Tex03": "tex03",
                "_Tex04": ("mask" if _f32(floats.get("_MaskMode"), 0.0) >= 0.5 else "") if is_multi_effect_shader else "tex04",
                "_tex04": ("mask" if _f32(floats.get("_MaskMode"), 0.0) >= 0.5 else "") if is_multi_effect_shader else "tex04",
                "Tex04": "tex04",
                "_Tex05": ("emission" if _f32(floats.get("_EmissionMapMode"), 0.0) >= 0.5 else "") if is_multi_effect_shader else "tex05",
                "_tex05": ("emission" if _f32(floats.get("_EmissionMapMode"), 0.0) >= 0.5 else "") if is_multi_effect_shader else "tex05",
                "Tex05": "tex05",
                "_Tex06": "tex06",
                "_tex06": "tex06",
                "Tex06": "tex06",
                "_MaskTex01": "mask01",
                "MaskTex01": "mask01",
                "_MaskTex02": "mask02",
                "MaskTex02": "mask02",
                "_RuleTex": "rule",
                "RuleTex": "rule",
                "_MaskTex": "mask",
                "MaskTex": "mask",
                "_EmissionMap": "emission",
                "EmissionMap": "emission",
                "_EmissionMapTex": "emission",
                "EmissionMapTex": "emission",
            }
            preferred_tex_props = {"_MainTex", "MainTex", "_BaseMap", "BaseMap", "_Tex01", "_tex01", "Tex01"}
            for k_val in saved.get("m_TexEnvs") or []:
                if isinstance(k_val, (list, tuple)) and len(k_val) == 2:
                    prop_name, env_dict = str(k_val[0]), k_val[1]
                elif isinstance(k_val, dict) and "first" in k_val:
                    prop_name, env_dict = str(k_val["first"]), k_val.get("second") or {}
                else:
                    continue
                if not isinstance(env_dict, dict):
                    continue
                raw_tex_props.add(prop_name)
                slot = slot_alias.get(prop_name) or ""
                if not slot:
                    continue
                t_reader = scope.resolve_pptr(env_dict.get("m_Texture"), mat_reader)
                fname, _, _, wrap_pair = export_texture_reader(t_reader)
                sc = env_dict.get("m_Scale") or {}
                of = env_dict.get("m_Offset") or {}
                st_vec = [
                    round(_f32(sc.get("x"), 1.0), 5),
                    round(_f32(sc.get("y"), 1.0), 5),
                    round(_f32(of.get("x"), 0.0), 5),
                    round(_f32(of.get("y"), 0.0), 5),
                ]
                if slot not in tex_sts or fname is not None:
                    tex_sts[slot] = st_vec
                if fname and (slot not in tex_slots or prop_name in preferred_tex_props):
                    tex_slots[slot] = fname
                    tex_wraps[slot] = list(wrap_pair)
                if prop_name in ("_MainTex", "MainTex", "_BaseMap", "BaseMap", "_Tex01", "_tex01", "Tex01") and slot in ("main", "tex01"):
                    if prop_name in ("_MainTex", "MainTex", "_BaseMap", "BaseMap") or "main" not in tex_slots:
                        main_st = st_vec

        if "main" not in tex_slots and "tex01" in tex_slots and not ("multigrab" in shader_name.lower()):
            tex_slots["main"] = tex_slots["tex01"]
            if "main" not in tex_sts and "tex01" in tex_sts:
                tex_sts["main"] = list(tex_sts["tex01"])
            if "main" not in tex_wraps and "tex01" in tex_wraps:
                tex_wraps["main"] = list(tex_wraps["tex01"])

        raw_cutoff = floats.get("_CutOff", floats.get("CutOff"))
        if raw_cutoff is not None and _f32(raw_cutoff, 0.0) > 0.002:
            alpha_clip = True
            cutoff = round(_f32(raw_cutoff, 0.5), 4)
        else:
            alpha_clip = bool(floats.get("_AlphaClip", 0.0) >= 0.5 or floats.get("_AlphaTest", 0.0) >= 0.5)
            cutoff = round(_f32(floats.get("_Cutoff"), 0.5), 4)

        if "_BlendSrc" in floats or "_BlendDst" in floats:
            src_blend = int(_f32(floats.get("_BlendSrc"), 1.0))
            dst_blend = int(_f32(floats.get("_BlendDst"), 0.0))
        else:
            src_blend = int(_f32(floats.get("_SrcBlend"), 1.0))
            dst_blend = int(_f32(floats.get("_DstBlend"), 0.0))

        is_aa_mat = bool(re.search(r"_AA(?:$|_)", mat_name, flags=re.IGNORECASE))
        if is_aa_mat and (src_blend, dst_blend) in ((1, 0), (0, 0)):
            src_blend = 5
            dst_blend = 10

        blend_mode = int(_f32(floats.get("_Blend"), 0.0))
        additive = (dst_blend == 1) or (blend_mode == 2)
        is_alpha_blend = (src_blend == 5 and dst_blend == 10) or is_aa_mat
        is_transparent = additive or is_alpha_blend or dst_blend in (10, 5) or int(_f32(floats.get("_Surface"), 0.0)) == 1
        if is_aa_mat or is_alpha_blend:
            z_write = False
        else:
            z_write = bool(_f32(floats.get("_ZWrite"), 0.0 if is_transparent else 1.0) >= 0.5)
        rq = custom_rq if custom_rq > 0 else _infer_render_queue_from_name(mat_name, alpha_clip, is_transparent)

        base_color = (
            colors.get("_MainTexColor")
            or colors.get("MainTexColor")
            or colors.get("_BaseColor")
            or colors.get("BaseColor")
            or colors.get("_Color")
            or colors.get("Color")
            or [1.0, 1.0, 1.0, 1.0]
        )
        emission_color = (
            colors.get("_EmissionMapColor")
            or colors.get("EmissionMapColor")
            or colors.get("_EmissionColor")
            or colors.get("EmissionColor")
        )
        raw_rule_prop = floats.get("_RuleValue")
        if raw_rule_prop is None:
            raw_rule_prop = floats.get("_ruleValue", floats.get("RuleValue", 0.0))
        rule_val = round(_f32(raw_rule_prop, 0.0), 5)

        if multi_fx_tt:
            if "_mainTexColor" in multi_fx_tt:
                base_color = _color_rgba(multi_fx_tt["_mainTexColor"], tuple(base_color))  # type: ignore[arg-type]
            if "_emissionMapColor" in multi_fx_tt:
                emission_color = _color_rgba(multi_fx_tt["_emissionMapColor"])
            if "_ruleValue" in multi_fx_tt:
                rule_val = round(_f32(multi_fx_tt["_ruleValue"], rule_val), 5)
            uv_rect = multi_fx_tt.get("_mainTexUV")
            if isinstance(uv_rect, dict):
                main_st = [
                    round(_f32(uv_rect.get("x"), main_st[0]), 5),
                    round(_f32(uv_rect.get("y"), main_st[1]), 5),
                    round(_f32(uv_rect.get("width"), main_st[2]), 5),
                    round(_f32(uv_rect.get("height"), main_st[3]), 5),
                ]
                tex_sts["main"] = list(main_st)
            for fx_uv_key, slot_key in (("_emissionMapUV", "emission"), ("_ruleTexUV", "rule"), ("_maskTexUV", "mask")):
                fx_rect = multi_fx_tt.get(fx_uv_key)
                if isinstance(fx_rect, dict) and slot_key in tex_slots:
                    cand_st = [
                        round(_f32(fx_rect.get("x"), 1.0), 5),
                        round(_f32(fx_rect.get("y"), 1.0), 5),
                        round(_f32(fx_rect.get("width"), 0.0), 5),
                        round(_f32(fx_rect.get("height"), 0.0), 5),
                    ]
                    if cand_st != [0.0, 0.0, 0.0, 0.0]:
                        tex_sts[slot_key] = cand_st

        sh_kind = _classify_abyss_shader(
            shader_name,
            mat_name,
            tex_slots,
            floats,
            tex_colors=tex_colors,
            raw_tex_props=raw_tex_props,
        )
        if multi_fx_tt and sh_kind == "UnlitMap":
            sh_kind = "MultiEffect"

        # Extract shader-specific HSV / ColorMode parameters:
        #  - Abyss/UnlitMapRender: global _Hue, _Sat, _Val always active (no _ColorMode toggle; default [1, 1, 1])
        #  - Abyss/MultiEffectUnlit & Abyss/MultiGrabEffect: _ColorMode KeywordEnum(0=None, 1=Hsv, 2=GrayScale, 3=Sepia, 4=Invert) + _Hue, _Sat, _Val
        #  - Abyss/UnlitMapRGBRender: per-channel _Tex01RHue/_Tex01RSat/_Tex01RVal .. _Tex02BHue/_Tex02BSat/_Tex02BVal
        hue_val = round(_f32(floats.get("_Hue", floats.get("_hue", 1.0)), 1.0), 4)
        sat_val = round(_f32(floats.get("_Sat", floats.get("_sat", 1.0)), 1.0), 4)
        val_val = round(_f32(floats.get("_Val", floats.get("_val", 1.0)), 1.0), 4)
        hsv_non_neutral = (
            abs(hue_val - 1.0) > 0.005 and abs(hue_val) > 0.005
        ) or abs(sat_val - 1.0) > 0.005 or abs(val_val - 1.0) > 0.005

        color_mode = 0
        tex_hsvs: dict[str, list[float]] = {}
        if sh_kind == "UnlitMapRGB":
            rgb_hsv_prefixes = [
                ("tex01", "_Tex01R"),
                ("tex02", "_Tex01G"),
                ("tex03", "_Tex01B"),
                ("tex04", "_Tex02R"),
                ("tex05", "_Tex02G"),
                ("tex06", "_Tex02B"),
            ]
            for slot_k, pfx_k in rgb_hsv_prefixes:
                sh_h = round(_f32(floats.get(f"{pfx_k}Hue", 1.0), 1.0), 4)
                sh_s = round(_f32(floats.get(f"{pfx_k}Sat", 1.0), 1.0), 4)
                sh_v = round(_f32(floats.get(f"{pfx_k}Val", 1.0), 1.0), 4)
                if (abs(sh_h - 1.0) > 0.005 and abs(sh_h) > 0.005) or abs(sh_s - 1.0) > 0.005 or abs(sh_v - 1.0) > 0.005:
                    tex_hsvs[slot_k] = [sh_h, sh_s, sh_v]
        elif sh_kind == "UnlitMap":
            if hsv_non_neutral:
                color_mode = 1
        elif sh_kind in ("MultiEffect", "MultiGrab"):
            color_mode = int(round(_f32(floats.get("_ColorMode", 0.0), 0.0)))

        mat_desc: dict[str, Any] = {
            "name": mat_name,
            "shader": sh_kind,
            "renderQueue": rq,
            "sortingLayer": int(sorting_layer),
            "sortingOrder": int(sorting_order),
            "alphaClip": alpha_clip,
            "cutoff": cutoff,
            "zWrite": z_write,
            "srcBlend": src_blend,
            "dstBlend": dst_blend,
            "additive": additive,
            "color": base_color,
            "mainTexST": main_st,
            "ruleValue": rule_val,
            "colorMode": color_mode,
            "textures": tex_slots,
        }
        if shader_name:
            mat_desc["shaderName"] = shader_name
        if color_mode == 1 or (sh_kind != "UnlitMapRGB" and hsv_non_neutral):
            mat_desc["hsv"] = [hue_val, sat_val, val_val]
        if tex_hsvs:
            mat_desc["slotHsvs"] = tex_hsvs
            mat_desc["texHsvs"] = tex_hsvs
        if _f32(floats.get("_BlurToggle"), 0.0) > 0.5:
            mat_desc["blurToggle"] = True
            mat_desc["blurIntensity"] = round(_f32(floats.get("_BlurIntensity"), 0.0), 4)
            mat_desc["blurScale"] = round(max(1e-4, _f32(floats.get("_BlurScale"), 1.0)), 4)
        if tex_sts:
            mat_desc["texSTs"] = tex_sts
        if tex_wraps:
            mat_desc["texWraps"] = tex_wraps
        if tex_colors:
            mat_desc["texColors"] = tex_colors
        if emission_color is not None:
            mat_desc["emissionColor"] = emission_color

        if sh_kind == "MultiEffect":
            mat_desc["effectMode"] = int(round(_f32(floats.get("_EffectMode", 0.0), 0.0)))
            mat_desc["maskMode"] = int(round(_f32(floats.get("_MaskMode", 0.0), 0.0)))
            mat_desc["maskValue"] = round(_f32(floats.get("_MaskValue", 0.0), 0.0), 5)
            mat_desc["emissionMapMode"] = int(round(_f32(floats.get("_EmissionMapMode", 0.0), 0.0)))
            mat_desc["rampMode"] = int(round(_f32(floats.get("_RampMode", 0.0), 0.0)))
            mat_desc["colorMaskMode"] = int(round(_f32(floats.get("_ColorMaskMode", 0.0), 0.0)))
            mat_desc["effectColorValue"] = round(
                _f32(floats.get("_EffectColorValue", floats.get("_effectColorValue", 0.0)), 0.0), 5
            )
            mat_desc["ruleAngle"] = round(_f32(floats.get("_RuleAngle", 0.0), 0.0), 5)
            mat_desc["mosaicValue"] = round(
                _f32(floats.get("_MosaicValue", floats.get("_mosaicValue", 1.0)), 1.0), 5
            )
            mat_desc["dotNovelRuleValue"] = round(_f32(floats.get("_DotNovelRuleValue", 0.01), 0.01), 5)
            mat_desc["noAlpha"] = int(round(_f32(floats.get("_noAlpha", 0.0), 0.0)))
            mat_desc["noAlphaValue"] = round(_f32(floats.get("_noAlphaValue", 0.2), 0.2), 5)
            shine_col = colors.get("_ShineTexColor") or colors.get("ShineTexColor")
            if shine_col is not None:
                mat_desc["shineColor"] = shine_col
            ramp_col = (
                _color_rgba(multi_fx_tt["_rampTexColor"])
                if (multi_fx_tt and "_rampTexColor" in multi_fx_tt)
                else (colors.get("_RampTexColor") or colors.get("RampTexColor"))
            )
            if ramp_col is not None:
                mat_desc["rampColor"] = ramp_col
        elif sh_kind == "MultiGrab":
            mat_desc["effectMode"] = int(round(_f32(floats.get("_EffectMode", 0.0), 0.0)))
            mat_desc["distortionValue"] = round(
                _f32(floats.get("_distortionValue", floats.get("_DistortionValue", 0.0)), 0.0), 6
            )
            mat_desc["grabEffectValue"] = round(
                _f32(floats.get("_grabEffectValue", floats.get("_GrabEffectValue", 1.0)), 1.0), 5
            )
            mat_desc["effectColorValue"] = round(
                _f32(floats.get("_effectColorValue", floats.get("_EffectColorValue", 1.0)), 1.0), 5
            )
            grab_col = colors.get("_grabTexColor") or colors.get("_GrabTexColor")
            if grab_col is not None:
                mat_desc["grabColor"] = grab_col
                mat_desc["grabTexColor"] = grab_col

        idx = len(materials_list)
        materials_list.append(mat_desc)
        material_index_by_key[mkey] = idx
        return idx

    def serialize_mesh(mesh_reader: Any) -> list[dict[str, Any]]:
        af_id = id(getattr(mesh_reader, "assets_file", None))
        ck = (af_id, mesh_reader.path_id)
        if ck in mesh_slices_cache:
            return [dict(s) for s in mesh_slices_cache[ck]]

        mesh_obj = mesh_reader.read()
        handler = MeshHandler(mesh_obj)
        handler.process()
        v_count = int(handler.m_VertexCount or 0)
        verts = handler.m_Vertices or []
        if v_count <= 0 or not verts:
            mesh_slices_cache[ck] = []
            return []

        uvs = handler.m_UV0 or []
        cols = handler.m_Colors or []
        sub_tris = handler.get_triangles() or []

        # Track local X-axis bounding box for floorWidth fallback
        min_vx = math.inf
        max_vx = -math.inf
        for v_pos in verts[:v_count]:
            vx = _f32(v_pos[0] if len(v_pos) > 0 else 0.0)
            if vx < min_vx:
                min_vx = vx
            if vx > max_vx:
                max_vx = vx
        if max_vx >= min_vx and math.isfinite(min_vx) and math.isfinite(max_vx):
            mesh_x_bounds_cache[ck] = (min_vx, max_vx)

        # Normalize UNorm8 / Color32 [0..255] vertex colors to [0.0..1.0]
        color_div = 1.0
        if cols:
            max_chan = 0.0
            has_int_gt1 = False
            for c_tup in cols:
                if len(c_tup) >= 4:
                    for cv in c_tup[:4]:
                        fv = _f32(cv, 0.0)
                        if fv > max_chan:
                            max_chan = fv
                        if isinstance(cv, int) and cv > 1:
                            has_int_gt1 = True
                if max_chan > 1.5:
                    break
            if max_chan > 1.5 or has_int_gt1:
                color_div = 255.0

        # Align vertexByteOffset to 4 bytes
        while len(mesh_bin) % 4 != 0:
            mesh_bin.append(0)
        v_byte_offset = len(mesh_bin)

        pack_v = struct.Struct("<9f").pack
        for i in range(v_count):
            px, py, pz = verts[i] if i < len(verts) else (0.0, 0.0, 0.0)
            u, v = uvs[i][:2] if i < len(uvs) and len(uvs[i]) >= 2 else (0.0, 0.0)
            if i < len(cols) and len(cols[i]) >= 4:
                r0, g0, b0, a0 = cols[i][:4]
                cr = _f32(r0, color_div) / color_div
                cg = _f32(g0, color_div) / color_div
                cb = _f32(b0, color_div) / color_div
                ca = _f32(a0, color_div) / color_div
                if cr > 1.5 or cg > 1.5 or cb > 1.5 or ca > 1.5:
                    cr, cg, cb, ca = cr / 255.0, cg / 255.0, cb / 255.0, ca / 255.0
            else:
                cr, cg, cb, ca = (1.0, 1.0, 1.0, 1.0)
            mesh_bin.extend(
                pack_v(
                    _f32(px),
                    _f32(py),
                    _f32(pz),
                    _f32(u),
                    _f32(v),
                    cr,
                    cg,
                    cb,
                    ca,
                )
            )

        use_u32 = v_count > 65535
        idx_type = "uint32" if use_u32 else "uint16"
        slices: list[dict[str, Any]] = []
        for tris in sub_tris:
            if not tris:
                continue
            while len(mesh_bin) % 4 != 0:
                mesh_bin.append(0)
            i_byte_offset = len(mesh_bin)
            flat_indices: list[int] = []
            for tri in tris:
                if len(tri) >= 3:
                    flat_indices.extend((int(tri[0]), int(tri[1]), int(tri[2])))
            if not flat_indices:
                continue
            if use_u32:
                mesh_bin.extend(struct.pack(f"<{len(flat_indices)}I", *flat_indices))
            else:
                mesh_bin.extend(struct.pack(f"<{len(flat_indices)}H", *flat_indices))
            slices.append(
                {
                    "vertexByteOffset": v_byte_offset,
                    "vertexCount": v_count,
                    "vertexStrideFloats": 9,
                    "indexByteOffset": i_byte_offset,
                    "indexCount": len(flat_indices),
                    "indexType": idx_type,
                    "materialIndex": 0,
                }
            )

        mesh_slices_cache[ck] = slices
        return [dict(s) for s in slices]

    def serialize_builtin_primitive_mesh(builtin_pid: int) -> list[dict[str, Any]]:
        ck = (-1, int(builtin_pid))
        if ck in mesh_slices_cache:
            return [dict(s) for s in mesh_slices_cache[ck]]
        if builtin_pid == 10210:  # Unity built-in Quad (unity default resources)
            verts = [(-0.5, -0.5, 0.0), (0.5, -0.5, 0.0), (-0.5, 0.5, 0.0), (0.5, 0.5, 0.0)]
            uvs = [(0.0, 0.0), (1.0, 0.0), (0.0, 1.0), (1.0, 1.0)]
            flat_indices = [0, 3, 1, 3, 0, 2]
            mesh_x_bounds_cache[ck] = (-0.5, 0.5)
        elif builtin_pid == 10209:  # Unity built-in Plane (unity default resources)
            verts = [(5.0, 0.0, 5.0), (-5.0, 0.0, 5.0), (5.0, 0.0, -5.0), (-5.0, 0.0, -5.0)]
            uvs = [(0.0, 0.0), (1.0, 0.0), (0.0, 1.0), (1.0, 1.0)]
            flat_indices = [0, 3, 1, 3, 0, 2]
            mesh_x_bounds_cache[ck] = (-5.0, 5.0)
        else:
            return []

        while len(mesh_bin) % 4 != 0:
            mesh_bin.append(0)
        v_byte_offset = len(mesh_bin)
        pack_v = struct.Struct("<9f").pack
        for (px, py, pz), (u, v) in zip(verts, uvs):
            mesh_bin.extend(pack_v(px, py, pz, u, v, 1.0, 1.0, 1.0, 1.0))

        while len(mesh_bin) % 4 != 0:
            mesh_bin.append(0)
        i_byte_offset = len(mesh_bin)
        mesh_bin.extend(struct.pack(f"<{len(flat_indices)}H", *flat_indices))
        slices = [
            {
                "vertexByteOffset": v_byte_offset,
                "vertexCount": len(verts),
                "vertexStrideFloats": 9,
                "indexByteOffset": i_byte_offset,
                "indexCount": len(flat_indices),
                "indexType": "uint16",
                "materialIndex": 0,
            }
        ]
        mesh_slices_cache[ck] = slices
        return [dict(s) for s in slices]

    def queue_clip_reader(clip_reader: Any | None, anim_tr_id: int, prefix_path: str) -> None:
        if clip_reader is None or clip_reader.type.name != "AnimationClip":
            return
        queued_clips.append((clip_reader, anim_tr_id, prefix_path))

    def _build_subtree_path_crc_map(base_tr_id: int) -> dict[int, str]:
        crc_map: dict[int, str] = {0: ""}

        def _walk(cur_tr: int, cur_rel: str) -> None:
            for cid in children_by_tr.get(cur_tr) or []:
                c_go_id = tr_to_go.get(cid, 0)
                c_name = str(go_tt_by_id.get(c_go_id, {}).get("m_Name") or f"Node_{cid}")
                c_rel = f"{cur_rel}/{c_name}" if cur_rel else c_name
                crc_map[_crc32_u32(c_rel)] = c_rel
                _walk(cid, c_rel)

        _walk(base_tr_id, "")
        return crc_map

    def _extract_bounds_floor_width(bounds_dict: Any) -> float | None:
        if not isinstance(bounds_dict, dict):
            return None
        ext = bounds_dict.get("m_Extent") or bounds_dict.get("m_Extents") or {}
        ext_x = abs(_f32(ext.get("x"), 0.0))
        if ext_x > 0.01:
            return round(2.0 * ext_x, 4)
        return None

    def build_node(
        tr_id: int,
        rel_path: str,
        parent_wx: float = 0.0,
        parent_wsx: float = 1.0,
        parent_active: bool = True,
    ) -> dict[str, Any]:
        nonlocal stage_part_floor_width, floor_bbox_min_x, floor_bbox_max_x, all_mesh_min_x, all_mesh_max_x
        tr_tt = tr_tt_by_id[tr_id]
        go_id = tr_to_go.get(tr_id, 0)
        go_tt = go_tt_by_id.get(go_id, {})
        name = str(go_tt.get("m_Name") or f"Node_{tr_id}")
        active = bool(go_tt.get("m_IsActive", 1))
        eff_active = parent_active and active

        loc_pos = _vec3_from_tt(tr_tt.get("m_LocalPosition"), (0.0, 0.0, 0.0))
        loc_scale = _vec3_from_tt(tr_tt.get("m_LocalScale"), (1.0, 1.0, 1.0))
        # Zero root position offset when accumulating room-local X bounds (e.g. 101901001 root position=[-15,0,0])
        if tr_id == chosen_root_tr:
            cur_wx = 0.0
            cur_wsx = loc_scale[0]
        else:
            cur_wx = parent_wx + parent_wsx * loc_pos[0]
            cur_wsx = parent_wsx * loc_scale[0]

        node: dict[str, Any] = {
            "name": name,
            "active": active,
            "position": loc_pos,
            "rotation": _quat_from_tt(tr_tt.get("m_LocalRotation")),
            "scale": loc_scale,
        }

        comps = comp_readers_by_go.get(go_id, [])
        mesh_filter_reader = None
        mesh_renderer_reader = None
        sprite_renderer_reader = None
        ps_reader = None
        psr_reader = None
        multi_fx_tt: dict[str, Any] | None = None

        for comp in comps:
            ct = comp.type.name
            if ct == "MeshFilter":
                mesh_filter_reader = comp
            elif ct == "MeshRenderer":
                mesh_renderer_reader = comp
            elif ct == "SpriteRenderer":
                sprite_renderer_reader = comp
            elif ct == "ParticleSystem":
                ps_reader = comp
            elif ct == "ParticleSystemRenderer":
                psr_reader = comp
            elif ct == "Animation":
                try:
                    att = comp.read_typetree()
                    queue_clip_reader(scope.resolve_pptr(att.get("m_Animation"), comp), tr_id, rel_path)
                    for cp in att.get("m_Animations") or []:
                        queue_clip_reader(scope.resolve_pptr(cp, comp), tr_id, rel_path)
                except Exception:
                    pass
            elif ct == "Animator":
                try:
                    att = comp.read_typetree()
                    ctrl = scope.resolve_pptr(att.get("m_Controller"), comp)
                    if ctrl is not None:
                        ctrl_tt = ctrl.read_typetree()
                        for cp in ctrl_tt.get("m_AnimationClips") or []:
                            queue_clip_reader(scope.resolve_pptr(cp, ctrl), tr_id, rel_path)
                        for ov in ctrl_tt.get("m_Clips") or []:
                            if isinstance(ov, dict):
                                ov_clip = scope.resolve_pptr(ov.get("m_OverrideClip"), ctrl)
                                if ov_clip is not None:
                                    queue_clip_reader(ov_clip, tr_id, rel_path)
                                else:
                                    queue_clip_reader(scope.resolve_pptr(ov.get("m_OriginalClip"), ctrl), tr_id, rel_path)
                except Exception:
                    pass
            elif ct == "MonoBehaviour":
                try:
                    mb_tt = comp.read_typetree()
                except Exception:
                    continue
                for mb_k, mb_v in mb_tt.items():
                    if mb_k.startswith("m_"):
                        continue
                    dynamic_attr_crc_map[_crc32_u32(mb_k)] = mb_k
                    if isinstance(mb_v, dict):
                        for sub_k in mb_v.keys():
                            full_attr = f"{mb_k}.{sub_k}"
                            dynamic_attr_crc_map[_crc32_u32(full_attr)] = full_attr
                if "_mainTexUV" in mb_tt or "_ruleValue" in mb_tt:
                    multi_fx_tt = mb_tt
                if stage_part_floor_width is None and "_assetBounds" in mb_tt:
                    fw_cand = _extract_bounds_floor_width(mb_tt.get("_assetBounds"))
                    if fw_cand is not None:
                        stage_part_floor_width = fw_cand
                if stage_part_floor_width is None and "_stagePartSize" in mb_tt:
                    sps_r = scope.resolve_pptr(mb_tt.get("_stagePartSize"), comp)
                    if sps_r is not None:
                        try:
                            fw_cand = _extract_bounds_floor_width(sps_r.read_typetree().get("_assetBounds"))
                            if fw_cand is not None:
                                stage_part_floor_width = fw_cand
                        except Exception:
                            pass
                # NovelDotStageAssetsComponent state switching array
                for state_key in ("_objectList", "_stateObjects", "_changeObjectList", "_assetsList"):
                    raw_list = mb_tt.get(state_key)
                    if isinstance(raw_list, list) and raw_list:
                        for s_idx, s_pptr in enumerate(raw_list):
                            s_go = scope.resolve_pptr(s_pptr, comp)
                            if s_go is not None and s_go.type.name == "GameObject":
                                s_name = str(s_go.read_typetree().get("m_Name") or "")
                                if s_name:
                                    states_map[str(s_idx)] = {"activePaths": [s_name]}

        # 1. MeshFilter + MeshRenderer
        if mesh_filter_reader is not None and mesh_renderer_reader is not None:
            mf_tt = mesh_filter_reader.read_typetree()
            mr_tt = mesh_renderer_reader.read_typetree()
            if int(mr_tt.get("m_Enabled", 1)) != 0:
                mesh_pptr = mf_tt.get("m_Mesh")
                mesh_reader = scope.resolve_pptr(mesh_pptr, mesh_filter_reader)
                slices: list[dict[str, Any]] = []
                m_ck: tuple[int, int] | None = None
                if mesh_reader is not None and mesh_reader.type.name == "Mesh":
                    slices = serialize_mesh(mesh_reader)
                    m_ck = (id(getattr(mesh_reader, "assets_file", None)), mesh_reader.path_id)
                else:
                    m_fid, m_pid = _pptr_tuple(mesh_pptr)
                    if m_fid > 0 and m_pid in (10210, 10209):
                        slices = serialize_builtin_primitive_mesh(m_pid)
                        m_ck = (-1, int(m_pid))
                if slices:
                    mr_sort_layer = int(mr_tt.get("m_SortingLayer") or 0)
                    mr_sort_order = int(mr_tt.get("m_SortingOrder") or 0)
                    mat_pptrs = mr_tt.get("m_Materials") or []
                    mat_indices: list[int] = []
                    for mp in mat_pptrs:
                        m_reader = scope.resolve_pptr(mp, mesh_renderer_reader)
                        mat_indices.append(
                            register_material(
                                m_reader,
                                multi_fx_tt,
                                name,
                                sorting_layer=mr_sort_layer,
                                sorting_order=mr_sort_order,
                            )
                        )
                    if not mat_indices:
                        mat_indices.append(
                            register_material(
                                None,
                                multi_fx_tt,
                                name,
                                sorting_layer=mr_sort_layer,
                                sorting_order=mr_sort_order,
                            )
                        )
                    for idx_s, sl in enumerate(slices):
                        sl["materialIndex"] = mat_indices[min(idx_s, len(mat_indices) - 1)]
                    node["subMeshes"] = slices
                    if mr_sort_layer != 0:
                        node["sortingLayer"] = mr_sort_layer
                    if mr_sort_order != 0:
                        node["sortingOrder"] = mr_sort_order
                    node_mat_indices_by_path[rel_path] = list(mat_indices)
                    is_grab_quad = any(materials_list[mi].get("shader") == "MultiGrab" for mi in mat_indices)
                    if eff_active and not is_grab_quad and m_ck is not None and m_ck in mesh_x_bounds_cache:
                        lx0, lx1 = mesh_x_bounds_cache[m_ck]
                        wx0 = cur_wx + cur_wsx * lx0
                        wx1 = cur_wx + cur_wsx * lx1
                        w_min, w_max = (wx0, wx1) if wx0 <= wx1 else (wx1, wx0)
                        if w_min < all_mesh_min_x:
                            all_mesh_min_x = w_min
                        if w_max > all_mesh_max_x:
                            all_mesh_max_x = w_max
                        path_low = f"{rel_path}/{name}".lower()
                        if "floor" in path_low or "ground" in path_low:
                            if w_min < floor_bbox_min_x:
                                floor_bbox_min_x = w_min
                            if w_max > floor_bbox_max_x:
                                floor_bbox_max_x = w_max

        # 2. SpriteRenderer (3D billboard / effect sprite)
        if sprite_renderer_reader is not None:
            sr_tt = sprite_renderer_reader.read_typetree()
            if int(sr_tt.get("m_Enabled", 1)) != 0:
                sp_reader = scope.resolve_pptr(sr_tt.get("m_Sprite"), sprite_renderer_reader)
                if sp_reader is not None:
                    fname, w, h, _ = export_texture_reader(sp_reader)
                    ppu = 100.0
                    try:
                        ppu = _f32(sp_reader.read_typetree().get("m_PixelsToUnits"), 100.0)
                    except Exception:
                        ppu = 100.0
                    if fname:
                        sort_order = int(sr_tt.get("m_SortingOrder") or 0)
                        node["sprite"] = {
                            "texture": fname,
                            "width": w,
                            "height": h,
                            "pixelsPerUnit": round(max(1.0, ppu), 4),
                            "color": _color_rgba(sr_tt.get("m_Color")),
                            "renderQueue": 3000 + sort_order,
                        }

        # 3. ParticleSystem + ParticleSystemRenderer
        if ps_reader is not None and psr_reader is not None:
            try:
                ps_tt = ps_reader.read_typetree()
                psr_tt = psr_reader.read_typetree()
                init_mod = ps_tt.get("InitialModule") or {}
                em_mod = ps_tt.get("EmissionModule") or {}
                sh_mod = ps_tt.get("ShapeModule") or {}
                col_mod = ps_tt.get("ColorModule") or {}
                sz_mod = ps_tt.get("SizeModule") or {}
                uv_mod = ps_tt.get("UVModule") or {}

                psr_enabled = int(psr_tt.get("m_Enabled", 1) or 0) != 0
                em_enabled = int(em_mod.get("enabled", 1) or 0) != 0
                render_mode = int(psr_tt.get("m_RenderMode") or 0)
                render_alignment = int(psr_tt.get("m_RenderAlignment") or 0)

                mesh_extent: list[float] | None = None
                skip_particle = (not psr_enabled) or (not em_enabled) or (render_mode == 5)
                if not skip_particle and render_mode == 4:
                    mesh_pptr = psr_tt.get("m_Mesh")
                    m_fid, m_pid = _pptr_tuple(mesh_pptr)
                    if m_fid == 0 and m_pid == 0:
                        for cand_mp in psr_tt.get("m_Meshes") or []:
                            cf, cp = _pptr_tuple(cand_mp)
                            if cf != 0 or cp != 0:
                                mesh_pptr = cand_mp
                                m_fid, m_pid = cf, cp
                                break
                    if m_fid == 0 and m_pid == 0:
                        skip_particle = True
                    else:
                        p_mesh_reader = scope.resolve_pptr(mesh_pptr, psr_reader)
                        if p_mesh_reader is not None and p_mesh_reader.type.name == "Mesh":
                            pm_tt = p_mesh_reader.read_typetree()
                            aabb = pm_tt.get("m_LocalAABB") or {}
                            ext_d = aabb.get("m_Extent") or aabb.get("m_Extents") or {}
                            mesh_extent = [
                                round(abs(_f32(ext_d.get("x"), 0.0)), 6),
                                round(abs(_f32(ext_d.get("y"), 0.0)), 6),
                                round(abs(_f32(ext_d.get("z"), 0.0)), 6),
                            ]
                        elif m_pid in UNITY_BUILTIN_MESH_EXTENTS:
                            mesh_extent = list(UNITY_BUILTIN_MESH_EXTENTS[m_pid])
                        else:
                            skip_particle = True

                if not skip_particle:
                    p_tex: str | None = None
                    p_add = False
                    p_rq = 3100
                    p_mat_col: list[float] | None = None
                    mats = psr_tt.get("m_Materials") or []
                    if mats:
                        pm_reader = scope.resolve_pptr(mats[0], psr_reader)
                        m_idx = register_material(pm_reader, multi_fx_tt, f"{name}_Particle")
                        node_mat_indices_by_path.setdefault(rel_path, []).append(m_idx)
                        pm_desc = materials_list[m_idx]
                        p_tex = pm_desc["textures"].get("main")
                        p_add = bool(pm_desc.get("additive"))
                        p_rq = int(pm_desc.get("renderQueue") or 3100)
                        if isinstance(pm_desc.get("color"), list):
                            p_mat_col = list(pm_desc["color"])

                    start_col_mm = init_mod.get("startColor") or {}
                    start_col = _color_rgba(start_col_mm.get("maxColor"), (1.0, 1.0, 1.0, 1.0))
                    radius_field = sh_mod.get("radius")
                    rad_val = _f32(radius_field.get("value") if isinstance(radius_field, dict) else radius_field, 0.5)
                    start_delay = _parse_minmax_scalar(
                        ps_tt.get("startDelay") if ps_tt.get("startDelay") is not None else init_mod.get("startDelay"),
                        0.0,
                    )

                    p_desc: dict[str, Any] = {
                        "maxParticles": int(init_mod.get("maxNumParticles") or 64),
                        "duration": round(_f32(ps_tt.get("lengthInSec"), 5.0), 4),
                        "looping": bool(ps_tt.get("looping", 1)),
                        "startDelay": start_delay,
                        "startLifetime": _parse_minmax_scalar(init_mod.get("startLifetime"), 2.5),
                        "startSpeed": _parse_minmax_scalar(init_mod.get("startSpeed"), 0.5),
                        "startSize": _parse_minmax_scalar(init_mod.get("startSize"), 0.25),
                        "startColor": start_col,
                        "gravityModifier": _parse_minmax_scalar(init_mod.get("gravityModifier"), 0.0)
                        if isinstance(_parse_minmax_scalar(init_mod.get("gravityModifier"), 0.0), float)
                        else 0.0,
                        "rateOverTime": _f32(
                            _parse_minmax_scalar(em_mod.get("rateOverTime"), 8.0)
                            if not isinstance(_parse_minmax_scalar(em_mod.get("rateOverTime"), 8.0), list)
                            else _parse_minmax_scalar(em_mod.get("rateOverTime"), 8.0)[1],  # type: ignore[index]
                            8.0,
                        ),
                        "renderMode": render_mode,
                        "renderAlignment": render_alignment,
                        "shapeType": PARTICLE_SHAPE_TYPES.get(int(sh_mod.get("type") or 0), "box"),
                        "shapeScale": _vec3_from_tt(sh_mod.get("m_Scale") or sh_mod.get("boxThickness"), (1.0, 1.0, 1.0)),
                        "shapeRadius": round(rad_val, 4),
                        "additive": p_add,
                        "renderQueue": p_rq,
                    }
                    if p_mat_col is not None:
                        p_desc["materialColor"] = p_mat_col
                    if mesh_extent is not None:
                        p_desc["meshExtent"] = mesh_extent
                    burst_total = 0
                    for b_item in em_mod.get("m_Bursts") or []:
                        if isinstance(b_item, dict):
                            cnt_curve = b_item.get("countCurve")
                            if isinstance(cnt_curve, dict):
                                c_mm = _parse_minmax_scalar(cnt_curve, 0.0)
                                b_cnt = int(round(c_mm[1] if isinstance(c_mm, list) else c_mm))
                            else:
                                b_cnt = int(b_item.get("maxCount") or b_item.get("minCount") or 0)
                            cycles = max(1, int(b_item.get("cycleCount") or 1))
                            burst_total += max(0, b_cnt) * min(cycles, 8)
                    if burst_total > 0:
                        p_desc["burstCount"] = burst_total
                    if p_tex:
                        p_desc["texture"] = p_tex
                    if int(uv_mod.get("enabled") or 0) != 0:
                        p_desc["tilesX"] = max(1, int(uv_mod.get("tilesX") or 1))
                        p_desc["tilesY"] = max(1, int(uv_mod.get("tilesY") or 1))
                    if int(col_mod.get("enabled") or 0) != 0:
                        stops = _parse_gradient_stops((col_mod.get("gradient") or {}).get("maxGradient"))
                        if stops:
                            p_desc["colorOverLifetime"] = stops
                    if int(sz_mod.get("enabled") or 0) != 0:
                        sz_kfs = _parse_curve_keys(sz_mod.get("curve"), 1.0)
                        if sz_kfs:
                            p_desc["sizeOverLifetime"] = [{"t": k["t"], "size": k["v"]} for k in sz_kfs]
                    node["particle"] = p_desc
            except Exception:
                pass

        ch_ids = children_by_tr.get(tr_id) or []
        if ch_ids:
            ch_nodes: list[dict[str, Any]] = []
            for cid in ch_ids:
                ch_go_id = tr_to_go.get(cid, 0)
                ch_name = str(go_tt_by_id.get(ch_go_id, {}).get("m_Name") or f"Node_{cid}")
                ch_rel = f"{rel_path}/{ch_name}" if rel_path else ch_name
                ch_nodes.append(build_node(cid, ch_rel, cur_wx, cur_wsx, eff_active))
            node["children"] = ch_nodes

        return node

    root_node = build_node(chosen_root_tr, "")

    # Decode queued AnimationClips now that all subtree node paths, MonoBehaviour attributes,
    # and alphaClip rule materials have been indexed.
    path_crc_cache: dict[int, dict[int, str]] = {}
    for clip_reader, anim_tr_id, prefix_path in queued_clips:
        try:
            ctt = clip_reader.read_typetree()
        except Exception:
            continue
        if anim_tr_id not in path_crc_cache:
            path_crc_cache[anim_tr_id] = _build_subtree_path_crc_map(anim_tr_id)
        parsed = _parse_animation_clip_tt(
            ctt,
            path_crc_map=path_crc_cache[anim_tr_id],
            extra_attr_crc_map=dynamic_attr_crc_map,
        )
        if not parsed:
            continue
        for trk in parsed["tracks"]:
            if prefix_path:
                trk["path"] = f"{prefix_path}/{trk['path']}".strip("/") if trk["path"] else prefix_path
        cname = parsed["name"]
        key_name = f"{prefix_path}:{cname}"
        if key_name in seen_clip_names:
            continue
        seen_clip_names.add(key_name)
        anim_clips.append(parsed)

    floor_width: float | None = stage_part_floor_width
    if floor_width is None:
        if floor_bbox_max_x > floor_bbox_min_x and math.isfinite(floor_bbox_min_x):
            floor_width = round(floor_bbox_max_x - floor_bbox_min_x, 4)
        elif all_mesh_max_x > all_mesh_min_x and math.isfinite(all_mesh_min_x):
            floor_width = round(all_mesh_max_x - all_mesh_min_x, 4)

    mesh_bin_name: str | None = None
    if len(mesh_bin) > 0:
        mesh_bin_name = "meshes.bin"
        _atomic_write_bytes(out_dir / mesh_bin_name, bytes(mesh_bin))

    base_url = url_prefix.rstrip("/")
    scene_doc: dict[str, Any] = {
        "schemaVersion": DOT_SCENE_SCHEMA_VERSION,
        "id": scene_id,
        "meshBin": f"{base_url}/{mesh_bin_name}" if (base_url and mesh_bin_name) else mesh_bin_name,
        "textureBaseUrl": f"{base_url}/textures" if base_url else "textures",
        "materials": materials_list,
        "root": root_node,
    }
    if floor_width is not None and floor_width > 0.0:
        scene_doc["floorWidth"] = floor_width
    if anim_clips:
        scene_doc["animations"] = anim_clips
    if states_map:
        scene_doc["states"] = states_map

    _atomic_write_json(stage_json_path, scene_doc)
    return scene_doc


# ============================================================================
# Public Extraction Entry Points
# ============================================================================


def extract_dot_stage(
    accessor: BundleAccessor,
    shared_dir: Path,
    folder: str,
    path: str = "",
    force: bool = False,
) -> dict[str, Any]:
    """
    Extract a `dotbgload(folder, path, tag)` 3D/2.5D stage room prefab to
    `shared_dir/dot_stages/<stageId>/{stage.json, meshes.bin, textures/*.webp}`.
    Accepts either `(folder="1015", path="02001")` or combined `(folder="101502001", path="")`.
    """
    folder = str(folder).strip()
    path = str(path).strip()
    if path:
        stage_id = f"{folder}{path}" if not path.startswith(folder) else path
        folder_id = folder
    else:
        stage_id = folder
        folder_id = stage_id[:4]

    exact_key = f"Assets/Project/LazyAssets/General/Ingame/StageAssets/{folder_id}/Prefabs/{stage_id}.prefab"
    pk = find_key_case_insensitive(
        accessor,
        exact_key,
        prefix=f"Assets/Project/LazyAssets/General/Ingame/StageAssets/{folder_id}/",
        suffix=f"/{stage_id}.prefab",
    )
    if pk is None:
        raise KeyError(f"DotStage prefab not found in catalog for stage_id={stage_id!r} (tried {exact_key})")

    slug = safe_slug(stage_id)
    out_dir = shared_dir / "dot_stages" / slug
    url_prefix = f"/data/shared/dot_stages/{slug}"
    doc = _extract_prefab_scene(
        accessor=accessor,
        primary_key=pk,
        out_dir=out_dir,
        scene_id=stage_id,
        target_root_name=stage_id,
        url_prefix=url_prefix,
        force=force,
    )
    return {"id": stage_id, "url": f"{url_prefix}/stage.json", "scene": doc}


def extract_dot_asset(
    accessor: BundleAccessor,
    shared_dir: Path,
    asset_name: str,
    force: bool = False,
) -> dict[str, Any]:
    """
    Extract a `dotassetload(assetName, tag)` interactive stage prop prefab
    (`General/Novel/StageAssets/{name}/Prefabs/{name}.prefab`) to `shared_dir/dot_assets/<slug>/`.
    """
    name = str(asset_name).strip()
    exact_key = f"Assets/Project/LazyAssets/General/Novel/StageAssets/{name}/Prefabs/{name}.prefab"
    pk = find_key_case_insensitive(
        accessor,
        exact_key,
        prefix="Assets/Project/LazyAssets/General/Novel/StageAssets/",
        suffix=f"/{name}.prefab",
    )
    if pk is None:
        raise KeyError(f"DotAsset prefab not found in catalog: {name!r}")

    slug = safe_slug(name)
    out_dir = shared_dir / "dot_assets" / slug
    url_prefix = f"/data/shared/dot_assets/{slug}"
    doc = _extract_prefab_scene(
        accessor=accessor,
        primary_key=pk,
        out_dir=out_dir,
        scene_id=name,
        target_root_name=name,
        url_prefix=url_prefix,
        force=force,
    )
    return {"id": name, "url": f"{url_prefix}/stage.json", "scene": doc}


def extract_dot_object(
    accessor: BundleAccessor,
    shared_dir: Path,
    object_id: str,
    force: bool = False,
) -> dict[str, Any]:
    """
    Extract an `objectload(tag, OBJECT, objectId)` non-Spine 3D stage object
    (`General/Novel/StageObjects/{id}.prefab`) to `shared_dir/dot_objects/<slug>/`.
    """
    oid = str(object_id).strip()
    exact_key = f"Assets/Project/LazyAssets/General/Novel/StageObjects/{oid}.prefab"
    pk = find_key_case_insensitive(
        accessor,
        exact_key,
        prefix="Assets/Project/LazyAssets/General/Novel/StageObjects/",
        suffix=f"/{oid}.prefab",
    )
    if pk is None:
        raise KeyError(f"DotObject prefab not found in catalog: {oid!r}")

    slug = safe_slug(oid)
    out_dir = shared_dir / "dot_objects" / slug
    url_prefix = f"/data/shared/dot_objects/{slug}"
    doc = _extract_prefab_scene(
        accessor=accessor,
        primary_key=pk,
        out_dir=out_dir,
        scene_id=oid,
        target_root_name=oid,
        url_prefix=url_prefix,
        force=force,
    )
    return {"id": oid, "url": f"{url_prefix}/stage.json", "scene": doc}


def extract_dot_prefab(
    accessor: BundleAccessor,
    shared_dir: Path,
    prefab_path: str,
    force: bool = False,
) -> dict[str, Any]:
    """
    Extract a `dotprefabload(path, ...)` 3D effect / projectile prefab
    (`General/{path}.prefab`) to `shared_dir/dot_prefabs/<slug>/`.
    """
    clean_path = str(prefab_path).strip().strip("/").removesuffix(".prefab")
    exact_key = f"Assets/Project/LazyAssets/General/{clean_path}.prefab"
    pk = find_key_case_insensitive(
        accessor,
        exact_key,
        prefix="Assets/Project/LazyAssets/General/",
        suffix=f"/{clean_path.rsplit('/', 1)[-1]}.prefab",
    )
    if pk is None:
        raise KeyError(f"DotPrefab not found in catalog: {prefab_path!r}")

    slug = safe_slug(clean_path.replace("/", "__"))
    target_name = clean_path.rsplit("/", 1)[-1]
    out_dir = shared_dir / "dot_prefabs" / slug
    url_prefix = f"/data/shared/dot_prefabs/{slug}"
    doc = _extract_prefab_scene(
        accessor=accessor,
        primary_key=pk,
        out_dir=out_dir,
        scene_id=clean_path,
        target_root_name=target_name,
        url_prefix=url_prefix,
        force=force,
    )
    return {"id": clean_path, "url": f"{url_prefix}/stage.json", "scene": doc}


DOT_UNIT_SCHEMA_VERSION = 3
DOT_EMO_SCHEMA_VERSION = 5
DOT_ICON_SCHEMA_VERSION = 4
DOT_BALLOONS_SCHEMA_VERSION = 5


def _sanitize_spine_pma_image(img: Image.Image, is_pma_atlas: bool = True) -> Image.Image:
    """
    Clean Spine RGBA atlas textures marked `pma:true`:
      1) Zero out RGB on all `A == 0` background pixels (prevents white bleed fringes under bilinear/PMA);
      2) Detect textures accidentally exported in Unity as straight-alpha despite `.atlas` `pma:true`
         (e.g. `CHARA_101401000G` where ~28% of `0 < A < 255` pixels have `RGB > A + 2`) and premultiply
         `RGB = round(RGB * A / 255)`, or clamp minor `RGB > A` rounding residuals on already-PMA textures.
    """
    rgba = img.convert("RGBA")
    buf = bytearray(rgba.tobytes())
    n_bytes = len(buf)
    a0_dirty = 0
    semi_total = 0
    semi_gt_a = 0

    for i in range(0, n_bytes, 4):
        a = buf[i + 3]
        if a == 0:
            if buf[i] or buf[i + 1] or buf[i + 2]:
                a0_dirty += 1
        elif a < 255:
            semi_total += 1
            if buf[i] > a + 2 or buf[i + 1] > a + 2 or buf[i + 2] > a + 2:
                semi_gt_a += 1

    needs_premultiply = is_pma_atlas and semi_total > 0 and (semi_gt_a >= max(4, int(semi_total * 0.02)))
    needs_clamp = is_pma_atlas and semi_gt_a > 0
    if a0_dirty == 0 and not needs_premultiply and not needs_clamp:
        return rgba

    for i in range(0, n_bytes, 4):
        a = buf[i + 3]
        if a == 0:
            buf[i] = 0
            buf[i + 1] = 0
            buf[i + 2] = 0
        elif a < 255:
            if needs_premultiply:
                buf[i] = (buf[i] * a + 127) // 255
                buf[i + 1] = (buf[i + 1] * a + 127) // 255
                buf[i + 2] = (buf[i + 2] * a + 127) // 255
            elif needs_clamp:
                if buf[i] > a:
                    buf[i] = a
                if buf[i + 1] > a:
                    buf[i + 1] = a
                if buf[i + 2] > a:
                    buf[i + 2] = a

    return Image.frombytes("RGBA", rgba.size, bytes(buf))


def extract_dot_unit(
    accessor: BundleAccessor,
    shared_dir: Path,
    unit_type: str,
    asset_id: str,
    force: bool = False,
) -> dict[str, Any]:
    """
    Extract a Spine 4.1.23 SD unit (`CHARA | ENEMY | BOSS`) from `General/Novel/Spine/...`
    into `shared_dir/dot_units/<TYPE>_<cleanId>/{SpineSD.skel, SpineSD.atlas, SpineSD.png, meta.json}`.
    Preserves lossless RGBA PNG to protect `pma: true` premultiplied alpha edges, and exports
    exact root-relative `emotionOffset` / `emoHeight` / `headHeight` / `centerOffset` / `zSpacing`.
    """
    utype = str(unit_type or "CHARA").strip().upper()
    if utype not in ("CHARA", "ENEMY", "BOSS"):
        utype = "CHARA"

    raw_id = str(asset_id).strip()
    clean_id = raw_id
    for pfx in ("Unit", "unit", "Chara", "chara", "Enemy", "enemy", "Boss", "boss"):
        if clean_id.startswith(pfx) and len(clean_id) > len(pfx) and clean_id[len(pfx)].isdigit():
            clean_id = clean_id[len(pfx) :]
            break

    folder_map = {
        "CHARA": ("Chara", f"Unit{clean_id}", f"Chara{clean_id}"),
        "ENEMY": ("Enemy", f"Enemy{clean_id}", f"Enemy{clean_id}"),
        "BOSS": ("Boss", f"Boss{clean_id}", f"Boss{clean_id}"),
    }
    cat_dir, unit_folder, prefab_stem = folder_map[utype]
    unit_slug = f"{utype}_{safe_slug(clean_id)}"
    out_dir = shared_dir / "dot_units" / unit_slug
    url_prefix = f"/data/shared/dot_units/{unit_slug}"
    meta_path = out_dir / "meta.json"

    if not force and meta_path.is_file() and (out_dir / "SpineSD.skel").is_file() and (out_dir / "SpineSD.png").is_file():
        try:
            meta_doc = json.loads(meta_path.read_text(encoding="utf-8"))
            if meta_doc.get("schemaVersion") == DOT_UNIT_SCHEMA_VERSION:
                return {"key": f"{utype}_{clean_id}", "url": f"{url_prefix}/meta.json", "meta": meta_doc}
        except Exception:
            pass

    # Prefer General/Novel/Spine/ (contains N_* acting motions!), fallback to General/Spine/ if absent
    novel_prefix = f"Assets/Project/LazyAssets/General/Novel/Spine/{cat_dir}/{unit_folder}/"
    keys = accessor.find_keys(prefix=novel_prefix)
    if not keys:
        novel_low = novel_prefix.lower()
        keys = [
            k
            for k in accessor.find_keys(prefix=f"Assets/Project/LazyAssets/General/Novel/Spine/{cat_dir}/")
            if k.lower().startswith(novel_low)
        ]
    if not keys:
        battle_prefix = f"Assets/Project/LazyAssets/General/Spine/{cat_dir}/{unit_folder}/"
        keys = accessor.find_keys(prefix=battle_prefix)
    if not keys:
        raise KeyError(f"Spine unit not found in catalog: unit_type={utype}, asset_id={asset_id!r}")

    bundle_ids: list[int] = []
    for k in keys:
        bid = accessor.keys.get(k)
        if bid is not None and bid not in bundle_ids:
            bundle_ids.append(bid)

    skel_bytes: bytes | None = None
    atlas_text: str | None = None
    raw_tex_candidates: list[tuple[str, Image.Image]] = []
    png_saved_names: list[str] = []
    scale = 0.01
    default_mix = 0.0
    z_spacing = -0.003
    center_offset = [0.0, 0.28 if utype != "BOSS" else 1.40, 0.0]
    spine_data_offset = [0.0, -0.28 if utype != "BOSS" else -1.40, 0.0]
    emotion_offset: list[float] | None = None
    max_head_bone_y = 0.0
    shadow_world_scale: list[float] | None = None
    sockets: dict[str, list[float]] = {}

    out_dir.mkdir(parents=True, exist_ok=True)
    for bid in bundle_ids:
        env = UnityPy.load(accessor.get_bundle_bytes_by_id(bid))
        go_names: dict[int, str] = {}
        tr_by_id: dict[int, dict[str, Any]] = {}
        tr_by_go: dict[int, int] = {}
        tr_to_go: dict[int, int] = {}
        father_by_tr: dict[int, int] = {}
        children_by_tr: dict[int, list[int]] = {}

        for obj in env.objects:
            tname = obj.type.name
            if tname == "TextAsset":
                d = obj.read()
                name = str(getattr(d, "m_Name", None) or getattr(d, "name", "") or "")
                raw_script = getattr(d, "m_Script", b"")
                if isinstance(raw_script, str):
                    b_data = raw_script.encode("utf-8", errors="surrogateescape")
                else:
                    b_data = bytes(raw_script)
                n_low = name.lower()
                if ".skel" in n_low or n_low == "spinesd.skel":
                    skel_bytes = b_data
                elif ".atlas" in n_low:
                    atlas_text = b_data.decode("utf-8", errors="replace")
            elif tname == "Texture2D":
                d = obj.read()
                t_name = str(getattr(d, "m_Name", None) or getattr(d, "name", "") or "SpineSD")
                if t_name.lower() != "circleshadow":
                    raw_tex_candidates.append((t_name, d.image))
            elif tname == "MonoBehaviour":
                try:
                    tt = obj.read_typetree()
                except Exception:
                    continue
                mb_name = str(tt.get("m_Name") or "")
                if "SkeletonData" in mb_name and "scale" in tt:
                    scale = round(_f32(tt.get("scale"), 0.01), 6)
                    default_mix = round(_f32(tt.get("defaultMix"), 0.0), 4)
                if "zSpacing" in tt:
                    z_spacing = round(_f32(tt.get("zSpacing"), -0.003), 6)
            elif tname == "GameObject":
                tt = obj.read_typetree()
                go_names[obj.path_id] = str(tt.get("m_Name") or "")
            elif tname in ("Transform", "RectTransform"):
                tt = obj.read_typetree()
                _, gid = _pptr_tuple(tt.get("m_GameObject"))
                _, fid = _pptr_tuple(tt.get("m_Father"))
                tr_by_id[obj.path_id] = tt
                tr_by_go[gid] = obj.path_id
                tr_to_go[obj.path_id] = gid
                father_by_tr[obj.path_id] = fid
                if fid:
                    children_by_tr.setdefault(fid, []).append(obj.path_id)

        # Walk prefab Transform hierarchy from roots matching prefab_stem (or any root)
        root_trs = [tid for tid, fid in father_by_tr.items() if fid == 0 or fid not in tr_by_id]
        preferred_roots = [
            tid for tid in root_trs if go_names.get(tr_to_go.get(tid, 0), "").lower() == prefab_stem.lower()
        ] or root_trs

        def _walk_unit_tr(tid: int, p_pos: list[float], p_scale: list[float]) -> None:
            nonlocal center_offset, spine_data_offset, emotion_offset, max_head_bone_y, shadow_world_scale
            tt = tr_by_id.get(tid, {})
            loc_p = _vec3_from_tt(tt.get("m_LocalPosition"), (0.0, 0.0, 0.0))
            loc_s = _vec3_from_tt(tt.get("m_LocalScale"), (1.0, 1.0, 1.0))
            w_pos = [
                round(p_pos[0] + p_scale[0] * loc_p[0], 6),
                round(p_pos[1] + p_scale[1] * loc_p[1], 6),
                round(p_pos[2] + p_scale[2] * loc_p[2], 6),
            ]
            w_scale = [
                round(p_scale[0] * loc_s[0], 6),
                round(p_scale[1] * loc_s[1], 6),
                round(p_scale[2] * loc_s[2], 6),
            ]
            gname = go_names.get(tr_to_go.get(tid, 0), "")
            g_low = gname.lower()
            if gname == "SpineContent":
                center_offset = loc_p
            elif gname == "SpineData":
                spine_data_offset = loc_p
            elif gname == "EmotionPos":
                emotion_offset = w_pos
                sockets["EmotionPos"] = w_pos
            elif gname == "Shadow":
                shadow_world_scale = [abs(w_scale[0]), abs(w_scale[1]), abs(w_scale[2])]

            if "head" in g_low and w_pos[1] > max_head_bone_y:
                max_head_bone_y = w_pos[1]
            if any(s in gname for s in ("EffectPos", "RotatePos", "ThrowEffectPos", "BossActionEffectPos", "EmotionPos")):
                sockets[gname] = w_pos

            for ch_tid in children_by_tr.get(tid, []):
                _walk_unit_tr(ch_tid, w_pos, w_scale)

        for r_tid in preferred_roots:
            _walk_unit_tr(r_tid, [0.0, 0.0, 0.0], [1.0, 1.0, 1.0])

    is_pma_atlas = "pma:true" in (atlas_text or "").lower().replace(" ", "")
    atlas_low = (atlas_text or "").lower()
    for t_name, t_img in raw_tex_candidates:
        t_low = t_name.lower()
        if "spine" in t_low or f"{t_low}.png" in atlas_low or not png_saved_names:
            if "emission" in t_low and f"{t_low}.png" not in atlas_low:
                continue
            fname = f"{t_name}.png" if t_low.startswith("spinesd") else "SpineSD.png"
            clean_im = _sanitize_spine_pma_image(t_img, is_pma_atlas=is_pma_atlas)
            _save_image(clean_im, out_dir / fname, fmt="PNG")
            if fname not in png_saved_names:
                png_saved_names.append(fname)

    if skel_bytes is None or atlas_text is None or not png_saved_names:
        raise RuntimeError(
            f"Incomplete Spine bundle for {utype}_{clean_id}: skel={skel_bytes is not None}, "
            f"atlas={atlas_text is not None}, pngs={png_saved_names}"
        )

    _atomic_write_bytes(out_dir / "SpineSD.skel", skel_bytes)
    primary_png = "SpineSD.png" if "SpineSD.png" in png_saved_names else png_saved_names[0]
    _atomic_write_bytes(out_dir / "SpineSD.atlas", atlas_text.encode("utf-8"))

    if emotion_offset is None:
        fallback_emo_y = max(0.40, round(max_head_bone_y, 4)) if max_head_bone_y > 0.05 else (2.50 if utype == "BOSS" else 0.40)
        emotion_offset = [0.0, fallback_emo_y, 0.0]

    emo_height = round(max(0.20, emotion_offset[1]), 4)
    # In Unity, EmotionPos sits at ~0.40m on SD units (visual head top ~0.85m, SdEmo Pos +0.60m -> 1.00m,
    # WorldBalloon RootPos +1.10m) and at ~3.11..3.53m on Giant Bosses (visual head top ~3.56..3.98m).
    head_height = round(max(emo_height + 0.45, max_head_bone_y + 0.35), 4)

    if shadow_world_scale and shadow_world_scale[0] > 0.05 and shadow_world_scale[2] > 0.05:
        shadow_rx = round(shadow_world_scale[0] * 0.5, 4)
        shadow_rz = round(shadow_world_scale[2] * 0.5, 4)
    else:
        shadow_rx = 0.42 if utype != "BOSS" else 0.95
        shadow_rz = 0.18 if utype != "BOSS" else 0.40

    meta_doc: dict[str, Any] = {
        "schemaVersion": DOT_UNIT_SCHEMA_VERSION,
        "id": clean_id,
        "unitType": utype,
        "scale": scale,
        "defaultMix": default_mix,
        "zSpacing": z_spacing,
        "centerOffset": center_offset,
        "spineDataOffset": spine_data_offset,
        "emotionOffset": emotion_offset,
        "emoHeight": emo_height,
        "headHeight": head_height,
        "skelUrl": f"{url_prefix}/SpineSD.skel",
        "atlasUrl": f"{url_prefix}/SpineSD.atlas",
        "pngUrl": f"{url_prefix}/{primary_png}",
        "shadowRadiusX": shadow_rx,
        "shadowRadiusZ": shadow_rz,
    }
    if sockets:
        meta_doc["sockets"] = sockets

    _atomic_write_json(meta_path, meta_doc)
    return {"key": f"{utype}_{clean_id}", "url": f"{url_prefix}/meta.json", "meta": meta_doc}


def extract_dot_emo(
    accessor: BundleAccessor,
    shared_dir: Path,
    emo_name: str,
    force: bool = False,
) -> dict[str, Any]:
    """
    Extract an `objectemo(tag, emoName)` world-space SD emotion prefab (`SdEmo_{emo}.prefab`)
    to `shared_dir/dot_emos/<slug>/{emo.json, balloon.png, icon.png}` with untrimmed `m_Rect` sprites
    and exact hierarchy part transforms/pivots.
    """
    clean_emo = str(emo_name).strip()
    if clean_emo.lower().startswith("sdemo_"):
        clean_emo = clean_emo[6:]
    exact_key = f"Assets/Project/LazyAssets/General/UI/Emotion/SD/Prefabs/SdEmo_{clean_emo}.prefab"
    pk = find_key_case_insensitive(
        accessor,
        exact_key,
        prefix="Assets/Project/LazyAssets/General/UI/Emotion/SD/Prefabs/",
        suffix=f"sdemo_{clean_emo}.prefab",
    )
    if pk is None:
        pk = find_key_case_insensitive(
            accessor,
            f"Assets/Project/LazyAssets/General/Novel/VariantSdEmotion/SdEmo_{clean_emo}.prefab",
            prefix="Assets/Project/LazyAssets/General/Novel/VariantSdEmotion/",
            suffix=f"sdemo_{clean_emo}.prefab",
        )
    if pk is None:
        raise KeyError(f"SdEmo prefab not found in catalog: {emo_name!r}")

    slug = safe_slug(clean_emo).lower()
    out_dir = shared_dir / "dot_emos" / slug
    url_prefix = f"/data/shared/dot_emos/{slug}"
    emo_json_path = out_dir / "emo.json"
    if not force and emo_json_path.is_file():
        try:
            cached_emo = json.loads(emo_json_path.read_text(encoding="utf-8"))
            if cached_emo.get("schemaVersion") == DOT_EMO_SCHEMA_VERSION:
                img_urls: list[str] = []
                for uk in ("balloonUrl", "iconUrl"):
                    uv = cached_emo.get(uk)
                    if isinstance(uv, str) and uv.strip():
                        img_urls.append(uv.strip())
                for part in cached_emo.get("parts") or []:
                    if isinstance(part, dict) and isinstance(part.get("url"), str) and part["url"].strip():
                        img_urls.append(part["url"].strip())
                if img_urls and all(
                    (out_dir / Path(u).name).is_file() and (out_dir / Path(u).name).stat().st_size > 0
                    for u in img_urls
                ):
                    return {"id": clean_emo, "url": f"{url_prefix}/emo.json", "emo": cached_emo}
        except Exception:
            pass

    scope = LazyUnityScope(accessor, primary_key=pk)
    out_dir.mkdir(parents=True, exist_ok=True)

    offset = [0.0, 0.60, -0.10]
    is_not_reverse = False
    duration = 1.25
    balloon_url: str | None = None
    icon_url: str | None = None
    keyframes: list[dict[str, Any]] = []
    parts: list[dict[str, Any]] = []

    go_names: dict[int, str] = {}
    go_active: dict[int, bool] = {}
    tr_by_id: dict[int, dict[str, Any]] = {}
    tr_by_go: dict[int, int] = {}
    tr_to_go: dict[int, int] = {}
    father_by_tr: dict[int, int] = {}
    sr_by_go: dict[int, tuple[Any, dict[str, Any]]] = {}

    queued_emo_clips: list[tuple[int, dict[str, Any]]] = []
    standalone_emo_clips: list[dict[str, Any]] = []

    for obj in scope.primary_objects:
        tname = obj.type.name
        if tname == "GameObject":
            gtt = obj.read_typetree()
            go_names[obj.path_id] = str(gtt.get("m_Name") or "")
            go_active[obj.path_id] = bool(gtt.get("m_IsActive", 1))
        elif tname in ("Transform", "RectTransform"):
            ttt = obj.read_typetree()
            _, gid = _pptr_tuple(ttt.get("m_GameObject"))
            _, fid = _pptr_tuple(ttt.get("m_Father"))
            tr_by_id[obj.path_id] = ttt
            tr_by_go[gid] = obj.path_id
            tr_to_go[obj.path_id] = gid
            father_by_tr[obj.path_id] = fid
        elif tname == "MonoBehaviour":
            try:
                tt = obj.read_typetree()
            except Exception:
                continue
            if "_isNotReverse" in tt:
                is_not_reverse = bool(tt.get("_isNotReverse"))
        elif tname == "SpriteRenderer":
            tt = obj.read_typetree()
            _, gid = _pptr_tuple(tt.get("m_GameObject"))
            if gid:
                sr_by_go[gid] = (obj, tt)
        elif tname == "AnimationClip":
            try:
                standalone_emo_clips.append(obj.read_typetree())
            except Exception:
                pass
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
                            queued_emo_clips.append((anim_gid, cr.read_typetree()))
                    for ov in ctt.get("m_Clips") or []:
                        if isinstance(ov, dict):
                            ov_c = scope.resolve_pptr(ov.get("m_OverrideClip"), ctrl) or scope.resolve_pptr(ov.get("m_OriginalClip"), ctrl)
                            if ov_c is not None and ov_c.type.name == "AnimationClip":
                                queued_emo_clips.append((anim_gid, ov_c.read_typetree()))
            except Exception:
                pass

    # Locate chosen root Transform matching `SdEmo_<clean_emo>` and its top-level 'Pos' child ([0, 0.60, -0.10])
    root_tr_ids = [tid for tid, fid in father_by_tr.items() if fid == 0 or fid not in tr_by_id]
    chosen_emo_root_tr = root_tr_ids[0] if root_tr_ids else 0
    want_emo_low = f"sdemo_{clean_emo}".lower()
    for rtid in root_tr_ids:
        rn = go_names.get(tr_to_go.get(rtid, 0), "").lower()
        if rn == want_emo_low or clean_emo.lower() in rn:
            chosen_emo_root_tr = rtid
            break

    children_by_emo_tr: dict[int, list[int]] = {}
    for tid, fid in father_by_tr.items():
        if fid in tr_by_id:
            children_by_emo_tr.setdefault(fid, []).append(tid)

    emo_subtree_trs: set[int] = set()

    def _mark_emo_sub(cur_t: int) -> None:
        if not cur_t or cur_t in emo_subtree_trs:
            return
        emo_subtree_trs.add(cur_t)
        for ch_t in children_by_emo_tr.get(cur_t) or []:
            _mark_emo_sub(ch_t)

    _mark_emo_sub(chosen_emo_root_tr)

    top_pos_tr_id = 0
    for tid in children_by_emo_tr.get(chosen_emo_root_tr) or []:
        if go_names.get(tr_to_go.get(tid, 0), "") == "Pos":
            top_pos_tr_id = tid
            pos_v = _vec3_from_tt(tr_by_id[tid].get("m_LocalPosition"), (0.0, 0.60, -0.10))
            if abs(pos_v[1]) > 0.01 or abs(pos_v[2]) > 0.01:
                offset = pos_v
            break

    def _emo_rel_from_root(tid: int) -> str:
        chain: list[str] = []
        cur = tid
        seen: set[int] = set()
        while cur and cur not in seen and cur in tr_by_id:
            seen.add(cur)
            if cur == chosen_emo_root_tr or cur in root_tr_ids:
                break
            chain.append(go_names.get(tr_to_go.get(cur, 0), ""))
            cur = father_by_tr.get(cur, 0)
        chain.reverse()
        return "/".join(chain)

    def _emo_descendant_crcs(base_tid: int) -> dict[int, str]:
        cmap: dict[int, str] = {0: ""}

        def _w(cur_t: int, rel_s: str) -> None:
            for ch_t in children_by_emo_tr.get(cur_t) or []:
                cn = go_names.get(tr_to_go.get(ch_t, 0), "")
                sub = f"{rel_s}/{cn}" if rel_s else cn
                cmap[_crc32_u32(sub)] = sub
                _w(ch_t, sub)

        _w(base_tid, "")
        return cmap

    # Build complete Transform hierarchy `nodes` under Prefab root (preserving initial m_IsActive=0 nodes for animation activation!)
    emo_nodes: list[dict[str, Any]] = []

    def _collect_emo_nodes(cur_t: int, parent_path: str) -> None:
        for ch_t in children_by_emo_tr.get(cur_t) or []:
            c_gid = tr_to_go.get(ch_t, 0)
            c_name = go_names.get(c_gid, "")
            if c_name.lower() == "dummy":
                continue
            c_path = f"{parent_path}/{c_name}" if parent_path else c_name
            ttt = tr_by_id.get(ch_t, {})
            raw_lp = _vec3_from_tt(ttt.get("m_LocalPosition"), (0.0, 0.0, 0.0))
            # Top-level `Pos` offset ([0, 0.60, -0.10]) is already exported as `emo_doc["offset"]` and applied on `emoGroup`,
            # so zero `localPosition` on `top_pos_tr_id` to prevent double +0.60 vertical shift while preserving all child offsets!
            eff_lp = [0.0, 0.0, 0.0] if ch_t == top_pos_tr_id else raw_lp
            ls = _vec3_from_tt(ttt.get("m_LocalScale"), (1.0, 1.0, 1.0))
            rq = _quat_from_tt(ttt.get("m_LocalRotation"))
            euler_z = round(math.degrees(2.0 * math.atan2(rq[2], rq[3])), 4)
            emo_nodes.append(
                {
                    "path": c_path,
                    "parentPath": parent_path,
                    "localPosition": eff_lp,
                    "localScale": ls,
                    "localEulerZ": euler_z,
                    "active": bool(go_active.get(c_gid, True)),
                }
            )
            _collect_emo_nodes(ch_t, c_path)

    if chosen_emo_root_tr:
        _collect_emo_nodes(chosen_emo_root_tr, "")

    scoped_emo_clips = [(ag, ct) for (ag, ct) in queued_emo_clips if tr_by_go.get(ag, 0) in emo_subtree_trs]
    if not scoped_emo_clips and standalone_emo_clips and chosen_emo_root_tr:
        for s_clip in standalone_emo_clips:
            scoped_emo_clips.append((tr_to_go.get(chosen_emo_root_tr, 0), s_clip))

    for anim_gid, clip_tt_item in scoped_emo_clips:
        anim_tid = tr_by_go.get(anim_gid, chosen_emo_root_tr)
        if not anim_tid:
            continue
        parsed = _parse_animation_clip_tt(clip_tt_item, path_crc_map=_emo_descendant_crcs(anim_tid))
        if parsed and parsed.get("tracks"):
            pfx = _emo_rel_from_root(anim_tid)
            for trk in parsed["tracks"]:
                trk["path"] = f"{pfx}/{trk['path']}".strip("/") if (pfx and trk["path"]) else (pfx or trk["path"])
            duration = parsed["duration"]
            keyframes = parsed["tracks"]
            break

    def _rel_path_and_xform(gid: int) -> tuple[str, list[float], list[float], bool]:
        cur = tr_by_go.get(gid, 0)
        chain: list[int] = []
        seen: set[int] = set()
        while cur and cur not in seen and cur in tr_by_id:
            seen.add(cur)
            chain.append(cur)
            cur = father_by_tr.get(cur, 0)
        chain.reverse()
        active = True
        rel_names: list[str] = []
        w_pos = [0.0, 0.0, 0.0]
        w_scale = [1.0, 1.0, 1.0]
        after_top_pos = top_pos_tr_id == 0
        for idx_c, tid in enumerate(chain):
            g_id = tr_to_go.get(tid, 0)
            active = active and go_active.get(g_id, True)
            if idx_c > 0:
                rel_names.append(go_names.get(g_id, ""))
            if tid == top_pos_tr_id:
                after_top_pos = True
                continue
            if idx_c > 0 and after_top_pos:
                ttt = tr_by_id[tid]
                lp = _vec3_from_tt(ttt.get("m_LocalPosition"), (0.0, 0.0, 0.0))
                ls = _vec3_from_tt(ttt.get("m_LocalScale"), (1.0, 1.0, 1.0))
                w_pos = [
                    round(w_pos[0] + w_scale[0] * lp[0], 5),
                    round(w_pos[1] + w_scale[1] * lp[1], 5),
                    round(w_pos[2] + w_scale[2] * lp[2], 5),
                ]
                w_scale = [
                    round(w_scale[0] * ls[0], 5),
                    round(w_scale[1] * ls[1], 5),
                    round(w_scale[2] * ls[2], 5),
                ]
        return ("/".join(rel_names), w_pos, w_scale, active)

    saved_by_sp_pid: dict[int, tuple[str, dict[str, Any]]] = {}
    used_emo_fnames: set[str] = set()
    for gid, (sr_obj, sr_tt) in sr_by_go.items():
        if emo_subtree_trs and tr_by_go.get(gid, 0) not in emo_subtree_trs:
            continue
        if int(sr_tt.get("m_Enabled", 1)) == 0:
            continue
        gname = go_names.get(gid, "")
        g_low = gname.lower()
        if g_low == "dummy":
            continue
        sp_reader = scope.resolve_pptr(sr_tt.get("m_Sprite"), sr_obj)
        if sp_reader is None or sp_reader.type.name != "Sprite":
            continue
        rel_path, rel_pos, rel_scale, is_act = _rel_path_and_xform(gid)
        is_balloon = "ballon" in g_low or "balloon" in g_low
        if sp_reader.path_id in saved_by_sp_pid:
            part_url, sp_meta = saved_by_sp_pid[sp_reader.path_id]
        else:
            sp_img, sp_meta = restore_untrimmed_sprite(sp_reader, scope=scope)
            if is_balloon and balloon_url is None:
                fname = "balloon.png"
            elif not is_balloon and icon_url is None:
                fname = "icon.png"
            else:
                stem_c = safe_slug(sp_meta["name"] or gname).lower()
                fname = f"{stem_c}.png"
                idx_f = 2
                while fname in used_emo_fnames:
                    fname = f"{stem_c}_{idx_f}.png"
                    idx_f += 1
            used_emo_fnames.add(fname)
            _save_image(sp_img, out_dir / fname, fmt="PNG")
            part_url = f"{url_prefix}/{fname}"
            saved_by_sp_pid[sp_reader.path_id] = (part_url, sp_meta)
            if is_balloon and balloon_url is None:
                balloon_url = part_url
            elif not is_balloon and icon_url is None:
                icon_url = part_url

        sr_col = sr_tt.get("m_Color")
        sr_alpha = round(_f32(sr_col.get("a"), 1.0), 4) if isinstance(sr_col, dict) else 1.0
        parts.append(
            {
                "name": gname,
                "path": rel_path,
                "kind": "balloon" if is_balloon else "icon",
                "url": part_url,
                "width": sp_meta["width"],
                "height": sp_meta["height"],
                "pivot": [sp_meta["pivotX"], sp_meta["pivotY"]],
                "pixelsPerUnit": sp_meta["pixelsToUnits"],
                "position": rel_pos,
                "scale": rel_scale,
                "alpha": sr_alpha,
                "active": bool(go_active.get(gid, True)),
                "flipX": bool(sr_tt.get("m_FlipX", False)),
                "flipY": bool(sr_tt.get("m_FlipY", False)),
                "sortingOrder": int(sr_tt.get("m_SortingOrder") or 0),
            }
        )

    # Guarantee `kind == "balloon"` precedes `kind == "icon"` at equal sortingOrder (e.g. both 80)
    parts.sort(
        key=lambda p: (
            int(p.get("sortingOrder", 0)),
            0 if p.get("kind") == "balloon" else 1,
            len(str(p.get("path") or "").split("/")),
        )
    )

    emo_doc: dict[str, Any] = {
        "schemaVersion": DOT_EMO_SCHEMA_VERSION,
        "name": clean_emo,
        "offset": offset,
        "isNotReverse": is_not_reverse,
        "duration": duration,
    }
    if balloon_url:
        emo_doc["balloonUrl"] = balloon_url
    if icon_url:
        emo_doc["iconUrl"] = icon_url
    if emo_nodes:
        emo_doc["nodes"] = emo_nodes
    if parts:
        emo_doc["parts"] = parts
    if keyframes:
        emo_doc["keyframes"] = keyframes

    _atomic_write_json(emo_json_path, emo_doc)
    return {"id": clean_emo, "url": f"{url_prefix}/emo.json", "emo": emo_doc}


def extract_dot_icon(
    accessor: BundleAccessor,
    shared_dir: Path,
    chara_icon_id: str,
    force: bool = False,
) -> dict[str, str]:
    """
    Extract a `DotNovelCharaIcon{id}.prefab` (16 facial expressions at 142x142) to
    `shared_dir/dot_icons/<slug>/{faces.json, <FACE>.png}`, returning `{FACE_UPPER: url}`.
    Restores each trimmed Sprite to its full untrimmed `m_Rect (142x142)` canvas using
    `m_RD.textureRectOffset` before alpha-compositing onto `BalloonFace`, achieving 0px shift.
    """
    cid = str(chara_icon_id).strip()
    if cid.lower().startswith("dotnovelcharaicon"):
        cid = cid[len("dotnovelcharaicon") :]
    exact_key = f"Assets/Project/LazyAssets/General/Novel/DotNovelCharaIcon/Prefabs/DotNovelCharaIcon{cid}.prefab"
    pk = find_key_case_insensitive(
        accessor,
        exact_key,
        prefix="Assets/Project/LazyAssets/General/Novel/DotNovelCharaIcon/Prefabs/",
        suffix=f"dotnovelcharaicon{cid}.prefab",
    )
    if pk is None:
        raise KeyError(f"DotNovelCharaIcon prefab not found in catalog: {chara_icon_id!r}")

    slug = safe_slug(cid)
    out_dir = shared_dir / "dot_icons" / slug
    url_prefix = f"/data/shared/dot_icons/{slug}"
    faces_json_path = out_dir / "faces.json"
    icons_json_path = out_dir / "icons.json"
    if not force and icons_json_path.is_file() and faces_json_path.is_file():
        try:
            icons_doc = json.loads(icons_json_path.read_text(encoding="utf-8"))
            cached_faces = json.loads(faces_json_path.read_text(encoding="utf-8"))
            norm_path = out_dir / "normal.png"
            if (
                icons_doc.get("schemaVersion") == DOT_ICON_SCHEMA_VERSION
                and isinstance(cached_faces, dict)
                and "BALLOONFACE" not in cached_faces
                and norm_path.is_file()
            ):
                with Image.open(norm_path) as chk_im:
                    if chk_im.size == (142, 142):
                        return cached_faces
        except Exception:
            pass

    scope = LazyUnityScope(accessor, primary_key=pk)
    out_dir.mkdir(parents=True, exist_ok=True)

    go_name_by_id: dict[int, str] = {}
    go_sprite_by_id: dict[int, Any] = {}
    pair_face_by_go_id: dict[int, str] = {}
    rect_by_tr_id: dict[int, dict[str, Any]] = {}
    tr_by_go_id: dict[int, int] = {}
    father_by_tr_id: dict[int, int] = {}
    pos_tr_id = 0

    for obj in scope.primary_objects:
        tname = obj.type.name
        if tname == "GameObject":
            tt = obj.read_typetree()
            go_name_by_id[obj.path_id] = str(tt.get("m_Name") or "")
        elif tname in ("RectTransform", "Transform"):
            tt = obj.read_typetree()
            _, gid = _pptr_tuple(tt.get("m_GameObject"))
            _, fid = _pptr_tuple(tt.get("m_Father"))
            rect_by_tr_id[obj.path_id] = tt
            tr_by_go_id[gid] = obj.path_id
            father_by_tr_id[obj.path_id] = fid
        elif tname == "MonoBehaviour":
            try:
                tt = obj.read_typetree()
            except Exception:
                continue
            if "m_Sprite" in tt:
                _, gid = _pptr_tuple(tt.get("m_GameObject"))
                sp_r = scope.resolve_pptr(tt.get("m_Sprite"), obj)
                if gid and sp_r is not None:
                    go_sprite_by_id[gid] = sp_r
            if "_pairs" in tt and isinstance(tt["_pairs"], list):
                for pair in tt["_pairs"]:
                    if not isinstance(pair, dict):
                        continue
                    enum_val = int(pair.get("_faceIcon") or 0)
                    _, p_gid = _pptr_tuple(pair.get("_gameObject"))
                    face_label = DOT_FACE_ICON_ENUM.get(enum_val, f"FACE_{enum_val}")
                    if p_gid:
                        pair_face_by_go_id[p_gid] = face_label

    for gid, gname in go_name_by_id.items():
        if gname.strip().lower() == "pos" and gid in tr_by_go_id:
            pos_tr_id = tr_by_go_id[gid]
            break

    def rel_anchored_pos(gid: int) -> tuple[float, float]:
        cur = tr_by_go_id.get(gid, 0)
        ax, ay = 0.0, 0.0
        seen: set[int] = set()
        while cur and cur != pos_tr_id and cur not in seen and cur in rect_by_tr_id:
            seen.add(cur)
            if father_by_tr_id.get(cur, 0) == 0:
                break
            rtt = rect_by_tr_id[cur]
            ap = rtt.get("m_AnchoredPosition") or rtt.get("m_LocalPosition") or {}
            ax += _f32(ap.get("x"), 0.0)
            ay += _f32(ap.get("y"), 0.0)
            cur = father_by_tr_id.get(cur, 0)
        return (ax, ay)

    # Identify BalloonFace (142x142 full head/hair base layer), restored to untrimmed m_Rect
    base_gid: int | None = None
    base_img: Image.Image | None = None
    base_ax, base_ay = 0.0, 0.0
    best_non_pair_area = 0

    for gid, sp_reader in go_sprite_by_id.items():
        if sp_reader.type.name != "Sprite" or gid in pair_face_by_go_id:
            continue
        gname_low = go_name_by_id.get(gid, "").strip().lower()
        try:
            im, _ = restore_untrimmed_sprite(sp_reader, scope=scope)
        except Exception:
            continue
        area = im.width * im.height
        if gname_low == "balloonface":
            base_gid = gid
            base_img = im
            base_ax, base_ay = rel_anchored_pos(gid)
            break
        if area > best_non_pair_area:
            best_non_pair_area = area
            base_gid = gid
            base_img = im
            base_ax, base_ay = rel_anchored_pos(gid)

    faces_urls: dict[str, str] = {}
    for gid, sp_reader in go_sprite_by_id.items():
        if sp_reader.type.name != "Sprite" or gid == base_gid:
            continue
        raw_gname_up = go_name_by_id.get(gid, "").strip().upper()
        if raw_gname_up == "BALLOONFACE":
            continue
        face_key = pair_face_by_go_id.get(gid) or (raw_gname_up if raw_gname_up else f"ICON_{gid}")
        face_img, _ = restore_untrimmed_sprite(sp_reader, scope=scope)

        if base_img is not None:
            bw, bh = base_img.size
            fw, fh = face_img.size
            ax, ay = rel_anchored_pos(gid)
            dx = ax - base_ax
            dy = ay - base_ay
            px = int(round(bw * 0.5 + dx - fw * 0.5))
            py = int(round(bh * 0.5 - dy - fh * 0.5))
            if px == 0 and py == 0 and (fw, fh) == (bw, bh):
                out_img = Image.alpha_composite(base_img.copy(), face_img)
            else:
                overlay = Image.new("RGBA", (bw, bh), (0, 0, 0, 0))
                overlay.paste(face_img, (px, py))
                out_img = Image.alpha_composite(base_img.copy(), overlay)
        else:
            out_img = face_img

        fname = f"{face_key.lower()}.png"
        _save_image(out_img, out_dir / fname, fmt="PNG")
        faces_urls[face_key.upper()] = f"{url_prefix}/{fname}"

    if not faces_urls and base_img is not None:
        _save_image(base_img, out_dir / "normal.png", fmt="PNG")
        faces_urls["NORMAL"] = f"{url_prefix}/normal.png"
    elif "NORMAL" not in faces_urls and faces_urls:
        first_url = next(iter(faces_urls.values()))
        faces_urls["NORMAL"] = first_url

    _atomic_write_json(faces_json_path, faces_urls)
    _atomic_write_json(
        icons_json_path,
        {
            "schemaVersion": DOT_ICON_SCHEMA_VERSION,
            "id": cid,
            "faces": faces_urls,
        },
    )
    return faces_urls


def extract_dot_balloons(
    accessor: BundleAccessor,
    shared_dir: Path,
    force: bool = False,
) -> dict[str, Any]:
    """
    Extract `DotNovelWorldUIBalloon.prefab` & `DotNovelTextUIBalloon.prefab` 9-slice windows
    (`NORMAL`, `NORMAL_B`, `FEELING`, `FEELING_B`, `SHOUT`, `SHOUT_B`), tail sprites (`32x40`),
    shout corner explosion decorations, keyWaitMarker (`Common_Icon_Order`), TMP font colors
    (`#18293f` vs `#ffffff`), and exact 7-branch + SCREEN UI RectTransform layout parameters
    into `shared_dir/dot_balloons/{balloons.json, *.png}`.
    """
    out_dir = shared_dir / "dot_balloons"
    url_prefix = "/data/shared/dot_balloons"
    meta_path = out_dir / "balloons.json"
    if not force and meta_path.is_file():
        try:
            cached_doc = json.loads(meta_path.read_text(encoding="utf-8"))
            wins = cached_doc.get("windows")
            if (
                cached_doc.get("schemaVersion") == DOT_BALLOONS_SCHEMA_VERSION
                and isinstance(wins, dict)
                and len(wins) > 0
                and all(
                    isinstance(wcfg, dict)
                    and isinstance(wcfg.get("baseUrl"), str)
                    and wcfg["baseUrl"].strip()
                    and (out_dir / Path(wcfg["baseUrl"]).name).is_file()
                    and (out_dir / Path(wcfg["baseUrl"]).name).stat().st_size > 0
                    for wcfg in wins.values()
                )
            ):
                return cached_doc
        except Exception:
            pass

    pk = "Assets/Project/LazyAssets/General/UI/SceneUI/NovelUI/Prefabs/DotNovelWorldUIBalloon.prefab"
    if not accessor.has_key(pk):
        found = accessor.find_keys(contains="DotNovelWorldUIBalloon.prefab")
        if not found:
            raise KeyError("DotNovelWorldUIBalloon.prefab not found in catalog")
        pk = found[0]

    scope = LazyUnityScope(accessor, primary_key=pk)
    out_dir.mkdir(parents=True, exist_ok=True)

    tail_enum_names = ["NONE", "TOP", "BOTTOM", "RIGHTTOP", "LEFTTOP", "RIGHTBOTTOM", "LEFTBOTTOM"]
    saved_sprites: dict[tuple[int, int], tuple[str, dict[str, Any]]] = {}

    def save_untrimmed(sp_reader: Any, fallback_stem: str) -> tuple[str, dict[str, Any]]:
        af_id = id(getattr(sp_reader, "assets_file", None))
        ck = (af_id, sp_reader.path_id)
        if ck in saved_sprites:
            return saved_sprites[ck]
        img, sp_meta = restore_untrimmed_sprite(sp_reader, scope=scope)
        sname = safe_slug(sp_meta["name"] or fallback_stem)
        fname = f"{sname}.png"
        _save_image(img, out_dir / fname, fmt="PNG")
        res = (f"{url_prefix}/{fname}", sp_meta)
        saved_sprites[ck] = res
        return res

    def _rect_desc(rtt: dict[str, Any]) -> dict[str, Any]:
        ap = rtt.get("m_AnchoredPosition") or {}
        sd = rtt.get("m_SizeDelta") or {}
        amin = rtt.get("m_AnchorMin") or {}
        amax = rtt.get("m_AnchorMax") or {}
        pv = rtt.get("m_Pivot") or {}
        sc = rtt.get("m_LocalScale") or {}
        return {
            "ap": [round(_f32(ap.get("x"), 0.0), 4), round(_f32(ap.get("y"), 0.0), 4)],
            "size": [round(_f32(sd.get("x"), 0.0), 4), round(_f32(sd.get("y"), 0.0), 4)],
            "anchorMin": [round(_f32(amin.get("x"), 0.5), 4), round(_f32(amin.get("y"), 0.5), 4)],
            "anchorMax": [round(_f32(amax.get("x"), 0.5), 4), round(_f32(amax.get("y"), 0.5), 4)],
            "pivot": [round(_f32(pv.get("x"), 0.5), 4), round(_f32(pv.get("y"), 0.5), 4)],
            "scale": [round(_f32(sc.get("x"), 1.0), 4), round(_f32(sc.get("y"), 1.0), 4)],
        }

    obj_by_pid: dict[int, Any] = {o.path_id: o for o in scope.primary_objects}
    go_name_by_id: dict[int, str] = {}
    tr_by_id: dict[int, dict[str, Any]] = {}
    tr_by_go: dict[int, int] = {}
    tr_to_go: dict[int, int] = {}
    father_by_tr: dict[int, int] = {}
    children_by_tr: dict[int, list[int]] = {}
    mb_by_pid: dict[int, tuple[Any, dict[str, Any]]] = {}
    mbs_by_go: dict[int, list[tuple[Any, dict[str, Any]]]] = {}

    for obj in scope.primary_objects:
        tname = obj.type.name
        if tname == "GameObject":
            go_name_by_id[obj.path_id] = str(obj.read_typetree().get("m_Name") or "")
        elif tname in ("RectTransform", "Transform"):
            rtt = obj.read_typetree()
            _, gid = _pptr_tuple(rtt.get("m_GameObject"))
            _, fid = _pptr_tuple(rtt.get("m_Father"))
            tr_by_id[obj.path_id] = rtt
            tr_by_go[gid] = obj.path_id
            tr_to_go[obj.path_id] = gid
            father_by_tr[obj.path_id] = fid
            if fid:
                children_by_tr.setdefault(fid, []).append(obj.path_id)
        elif tname == "MonoBehaviour":
            try:
                tt = obj.read_typetree()
            except Exception:
                continue
            mb_by_pid[obj.path_id] = (obj, tt)
            _, gid = _pptr_tuple(tt.get("m_GameObject"))
            if gid:
                mbs_by_go.setdefault(gid, []).append((obj, tt))

    root_pos_tr_id = 0
    root_pos_ap = [0.0, 110.0]
    for gid, gname in go_name_by_id.items():
        if gname == "RootPos" and gid in tr_by_go:
            root_pos_tr_id = tr_by_go[gid]
            root_pos_ap = _rect_desc(tr_by_id[root_pos_tr_id])["ap"]
            break

    balloon_list_pids: list[int] = []
    adjust_top_tr_id = 0
    adjust_none_tr_id = 0
    for _, tt in mb_by_pid.values():
        if "_balloonList" in tt and isinstance(tt["_balloonList"], list):
            balloon_list_pids = [int(p.get("m_PathID") or 0) for p in tt["_balloonList"] if isinstance(p, dict)]
            _, adjust_top_tr_id = _pptr_tuple(tt.get("_transformAdjustCameraTop"))
            _, adjust_none_tr_id = _pptr_tuple(tt.get("_transformAdjustCameraNone"))
            break

    def _find_descendant_tr(start_tr_id: int, target_name: str) -> int:
        queue = list(children_by_tr.get(start_tr_id, []))
        while queue:
            cur = queue.pop(0)
            if go_name_by_id.get(tr_to_go.get(cur, 0), "") == target_name:
                return cur
            queue.extend(children_by_tr.get(cur, []))
        return 0

    def _branch_offset_from_root_pos(balloon_tr_id: int) -> tuple[list[float], str]:
        cur = father_by_tr.get(balloon_tr_id, 0)
        bx, by = 0.0, 0.0
        group = "bottom"
        seen: set[int] = set()
        while cur and cur != root_pos_tr_id and cur not in seen and cur in tr_by_id:
            seen.add(cur)
            if cur == adjust_top_tr_id:
                group = "top"
            elif cur == adjust_none_tr_id:
                group = "none"
            ap = tr_by_id[cur].get("m_AnchoredPosition") or {}
            bx += _f32(ap.get("x"), 0.0)
            by += _f32(ap.get("y"), 0.0)
            cur = father_by_tr.get(cur, 0)
        return ([round(bx, 4), round(by, 4)], group)

    # Defaults verified against FOT-UDMarugo_SmallPr6-E - DarkBlue & SDF Material
    light_text_rgba = [0.09412, 0.16078, 0.24706, 1.0]
    dark_text_rgba = [1.0, 1.0, 1.0, 1.0]
    padding_box = [30, 30, 30, 30]  # [top, right, bottom, left]
    font_size_base = 11.0
    char_spacing = 0.0
    line_spacing = 0.0
    thum_rect_desc: dict[str, Any] = {
        "ap": [-14.0, 0.0],
        "size": [142.0, 142.0],
        "anchorMin": [0.0, 0.5],
        "anchorMax": [0.0, 0.5],
        "pivot": [1.0, 0.5],
        "scale": [1.0, 1.0],
    }
    marker_info: dict[str, Any] = {
        "url": None,
        "spriteSize": [36, 30],
        "ap": [12.75, 0.0],
        "size": [14.0, 30.0],
        "anchorMin": [1.0, 0.0],
        "anchorMax": [1.0, 0.0],
        "pivot": [1.0, 0.0],
        "tint": "#2e2c3a",
        "tintRgba": [0.18039, 0.17255, 0.22745, 1.0],
        "darkWindowTint": "#ffffff",
        "bounceOffset": [0.0, 3.0],
        "bounceDuration": 0.33,
    }
    shout_deco_rects: list[dict[str, Any]] = []
    base_sprites_4: list[tuple[str, dict[str, Any]] | None] = [None, None, None, None]
    shout_sprites_4: list[tuple[str, dict[str, Any]] | None] = [None, None, None, None]
    branch_tail_sprites: dict[str, list[str | None]] = {}
    layouts: dict[str, dict[str, Any]] = {}

    for idx_b, mb_pid in enumerate(balloon_list_pids):
        if mb_pid not in mb_by_pid:
            continue
        b_obj, b_tt = mb_by_pid[mb_pid]
        mode_name = tail_enum_names[idx_b] if idx_b < len(tail_enum_names) else f"MODE_{idx_b}"
        _, b_gid = _pptr_tuple(b_tt.get("m_GameObject"))
        b_tr_id = tr_by_go.get(b_gid, 0)

        # 1. Resolve 4 base 9-slice window sprites:
        # [0]=DotNovelBase_Normal, [1]=DotNovelBase_Enemy, [2]=DotNovelBase_NormalThought, [3]=DotNovelBase_EnemyThought
        raw_bs = b_tt.get("_balloonSprite") or []
        for i_s in range(min(4, len(raw_bs))):
            if base_sprites_4[i_s] is None:
                sp_r = scope.resolve_pptr(raw_bs[i_s], b_obj)
                if sp_r is not None and sp_r.type.name == "Sprite":
                    base_sprites_4[i_s] = save_untrimmed(sp_r, f"window_base_{i_s}")

        # 2. Resolve 4 shout corner sprites:
        # [0]=ShoutDeco1_Normal, [1]=ShoutDeco2_Normal, [2]=ShoutDeco1_Enemy, [3]=ShoutDeco2_Enemy
        raw_ss = b_tt.get("_shoutSprite") or []
        for i_s in range(min(4, len(raw_ss))):
            if shout_sprites_4[i_s] is None:
                sp_r = scope.resolve_pptr(raw_ss[i_s], b_obj)
                if sp_r is not None and sp_r.type.name == "Sprite":
                    shout_sprites_4[i_s] = save_untrimmed(sp_r, f"shout_deco_{i_s}")

        # 3. Resolve 4 tail sprites for this direction branch:
        # [0]=Normal/Shout, [1]=Enemy/Shout_B, [2]=NormalThought, [3]=EnemyThought
        raw_ts = b_tt.get("_tailSprite") or []
        t_urls_4: list[str | None] = [None, None, None, None]
        for i_s in range(min(4, len(raw_ts))):
            sp_r = scope.resolve_pptr(raw_ts[i_s], b_obj)
            if sp_r is not None and sp_r.type.name == "Sprite":
                t_url, _ = save_untrimmed(sp_r, f"tail_{mode_name.lower()}_{i_s}")
                t_urls_4[i_s] = t_url
        branch_tail_sprites[mode_name] = t_urls_4

        # 4. Resolve _balloonFontMaterial[0..1] _FaceColor once
        raw_fm = b_tt.get("_balloonFontMaterial") or []
        for i_fm in range(min(2, len(raw_fm))):
            fm_r = scope.resolve_pptr(raw_fm[i_fm], b_obj)
            if fm_r is not None and fm_r.type.name == "Material":
                fm_saved = fm_r.read_typetree().get("m_SavedProperties") or {}
                for kv in fm_saved.get("m_Colors") or []:
                    k_c = kv[0] if isinstance(kv, (list, tuple)) else kv.get("first")
                    v_c = kv[1] if isinstance(kv, (list, tuple)) else kv.get("second")
                    if k_c == "_FaceColor":
                        if i_fm == 0:
                            light_text_rgba = _color_rgba(v_c, tuple(light_text_rgba))  # type: ignore[arg-type]
                        else:
                            dark_text_rgba = _color_rgba(v_c, tuple(dark_text_rgba))  # type: ignore[arg-type]

        # 5. Extract branch RectTransforms & padding / TMP / Marker / Shout Deco
        pos_tr = _find_descendant_tr(b_tr_id, "Pos")
        bg_tr = _find_descendant_tr(pos_tr or b_tr_id, "BackGround")
        tail_tr = _find_descendant_tr(pos_tr or b_tr_id, "Tail")
        words_tr = _find_descendant_tr(bg_tr or b_tr_id, "CharaWords")
        thum_tr = _find_descendant_tr(words_tr or b_tr_id, "Thum")
        marker_tr = _find_descendant_tr(words_tr or b_tr_id, "Marker")
        shout_tr = _find_descendant_tr(words_tr or b_tr_id, "Shout")

        if bg_tr:
            for _, bg_mb in mbs_by_go.get(tr_to_go.get(bg_tr, 0), []):
                pad_d = bg_mb.get("_padding")
                if isinstance(pad_d, dict) and "m_Left" in pad_d:
                    padding_box = [
                        int(pad_d.get("m_Top") or 30),
                        int(pad_d.get("m_Right") or 30),
                        int(pad_d.get("m_Bottom") or 30),
                        int(pad_d.get("m_Left") or 30),
                    ]
        if words_tr:
            for _, w_mb in mbs_by_go.get(tr_to_go.get(words_tr, 0), []):
                if "m_fontSize" in w_mb:
                    font_size_base = round(_f32(w_mb.get("m_fontSize"), 11.0), 3)
                    char_spacing = round(_f32(w_mb.get("m_characterSpacing"), 0.0), 3)
                    line_spacing = round(_f32(w_mb.get("m_lineSpacing"), 0.0), 3)
        if thum_tr:
            thum_rect_desc = _rect_desc(tr_by_id[thum_tr])
        if marker_tr:
            m_rect = _rect_desc(tr_by_id[marker_tr])
            marker_info["ap"] = m_rect["ap"]
            marker_info["size"] = m_rect["size"]
            marker_info["anchorMin"] = m_rect["anchorMin"]
            marker_info["anchorMax"] = m_rect["anchorMax"]
            marker_info["pivot"] = m_rect["pivot"]
            if marker_info["url"] is None:
                tween_tr = _find_descendant_tr(marker_tr, "Tween")
                if tween_tr:
                    for tw_obj, tw_mb in mbs_by_go.get(tr_to_go.get(tween_tr, 0), []):
                        if "m_Sprite" in tw_mb:
                            c_rgba = _color_rgba(tw_mb.get("m_Color"), (0.18039, 0.17255, 0.22745, 1.0))
                            marker_info["tintRgba"] = c_rgba
                            marker_info["tint"] = _rgba_to_hex(c_rgba)
                            sp_r = scope.resolve_pptr(tw_mb.get("m_Sprite"), tw_obj)
                            if sp_r is not None and sp_r.type.name == "Sprite":
                                m_url, m_meta = save_untrimmed(sp_r, "Common_Icon_Order")
                                marker_info["url"] = m_url
                                marker_info["spriteSize"] = [m_meta["width"], m_meta["height"]]
                        elif "_offset" in tw_mb:
                            off_v = _vec3_from_tt(tw_mb.get("_offset"), (0.0, 3.0, 0.0))
                            marker_info["bounceOffset"] = [off_v[0], off_v[1]]
                            marker_info["bounceDuration"] = round(_f32(tw_mb.get("_time"), 0.33), 4)
        if shout_tr and not shout_deco_rects:
            for d_tr in children_by_tr.get(shout_tr, []):
                shout_deco_rects.append(_rect_desc(tr_by_id[d_tr]))
            # Ensure deterministic order: [0] top-right (anchor=[1,1]), [1] bottom-left (anchor=[0,0])
            shout_deco_rects.sort(key=lambda r: (-r["anchorMin"][0], -r["anchorMin"][1]))

        b_offset, adj_group = _branch_offset_from_root_pos(b_tr_id)
        layouts[mode_name] = {
            "branchOffset": b_offset,
            "adjustCameraGroup": adj_group,
            "pos": _rect_desc(tr_by_id[pos_tr]) if pos_tr else None,
            "background": _rect_desc(tr_by_id[bg_tr]) if bg_tr else None,
            "tail": _rect_desc(tr_by_id[tail_tr]) if (tail_tr and mode_name != "NONE") else None,
            "charaWords": _rect_desc(tr_by_id[words_tr]) if words_tr else None,
            "thum": _rect_desc(tr_by_id[thum_tr]) if thum_tr else thum_rect_desc,
        }

    # Also inspect DotNovelTextUIBalloon.prefab for followTargetTag == "SCREEN"
    screen_pk = "Assets/Project/LazyAssets/General/UI/SceneUI/NovelUI/Prefabs/DotNovelTextUIBalloon.prefab"
    if not accessor.has_key(screen_pk):
        found_scr = accessor.find_keys(contains="DotNovelTextUIBalloon.prefab")
        screen_pk = found_scr[0] if found_scr else ""
    if screen_pk and accessor.has_key(screen_pk):
        sc_scr = LazyUnityScope(accessor, primary_key=screen_pk)
        scr_gos: dict[int, str] = {}
        scr_trs: dict[int, dict[str, Any]] = {}
        scr_tr_by_go: dict[int, int] = {}
        for o_s in sc_scr.primary_objects:
            if o_s.type.name == "GameObject":
                scr_gos[o_s.path_id] = str(o_s.read_typetree().get("m_Name") or "")
            elif o_s.type.name in ("RectTransform", "Transform"):
                rtt_s = o_s.read_typetree()
                _, gid_s = _pptr_tuple(rtt_s.get("m_GameObject"))
                scr_trs[o_s.path_id] = rtt_s
                scr_tr_by_go[gid_s] = o_s.path_id

        def _scr_rect(name_want: str) -> dict[str, Any] | None:
            for gid_s, nm_s in scr_gos.items():
                if nm_s == name_want and gid_s in scr_tr_by_go:
                    return _rect_desc(scr_trs[scr_tr_by_go[gid_s]])
            return None

        layouts["SCREEN"] = {
            "branchOffset": [0.0, 0.0],
            "adjustCameraGroup": "screen",
            "pos": _scr_rect("Pos"),
            "background": _scr_rect("BackGround"),
            "tail": None,
            "charaWords": _scr_rect("CharaWords"),
            "thum": _scr_rect("Thum") or thum_rect_desc,
        }

    # Build all 6 window descriptors:
    # NORMAL -> base[0], NORMAL_B -> base[1], FEELING -> base[2], FEELING_B -> base[3], SHOUT -> base[0]+deco[0,1], SHOUT_B -> base[1]+deco[2,3]
    window_map_spec: list[tuple[str, int, bool, int, list[int]]] = [
        ("NORMAL", 0, False, 0, []),
        ("NORMAL_B", 1, True, 1, []),
        ("FEELING", 2, False, 2, []),
        ("FEELING_B", 3, True, 3, []),
        ("SHOUT", 0, False, 0, [0, 1]),
        ("SHOUT_B", 1, True, 1, [2, 3]),
    ]

    windows: dict[str, dict[str, Any]] = {}
    tail_sprites_by_window: dict[str, dict[str, str]] = {}
    default_rect_tr = {"ap": [-5.0, 6.0], "size": [50.0, 56.0], "anchorMin": [1.0, 1.0], "anchorMax": [1.0, 1.0], "pivot": [0.0, 0.0], "scale": [1.0, 1.0]}
    default_rect_bl = {"ap": [-52.0, -46.0], "size": [62.0, 38.0], "anchorMin": [0.0, 0.0], "anchorMax": [0.0, 0.0], "pivot": [0.0, 0.0], "scale": [1.0, 1.0]}
    deco_tr_rect = shout_deco_rects[0] if len(shout_deco_rects) >= 1 else default_rect_tr
    deco_bl_rect = shout_deco_rects[1] if len(shout_deco_rects) >= 2 else default_rect_bl

    for w_key, base_idx, is_dark, tail_style_idx, deco_indices in window_map_spec:
        bs_entry = base_sprites_4[base_idx] or base_sprites_4[0]
        if bs_entry is None:
            continue
        b_url, b_meta = bs_entry
        t_rgba = dark_text_rgba if is_dark else light_text_rgba
        decos_out: list[dict[str, Any]] = []
        for pos_slot, d_idx in enumerate(deco_indices):
            ds_entry = shout_sprites_4[d_idx] if d_idx < len(shout_sprites_4) else None
            if ds_entry is not None:
                d_url, d_meta = ds_entry
                r_ref = deco_tr_rect if pos_slot == 0 else deco_bl_rect
                decos_out.append(
                    {
                        "corner": "topRight" if pos_slot == 0 else "bottomLeft",
                        "url": d_url,
                        "width": d_meta["width"],
                        "height": d_meta["height"],
                        "ap": r_ref["ap"],
                        "size": r_ref["size"],
                        "anchorMin": r_ref["anchorMin"],
                        "anchorMax": r_ref["anchorMax"],
                        "pivot": r_ref["pivot"],
                    }
                )

        sl_border = b_meta["border"] if any(b_meta["border"]) else [30, 30, 30, 30]
        windows[w_key] = {
            "baseUrl": b_url,
            "width": b_meta["width"],
            "height": b_meta["height"],
            "slice": sl_border,
            "padding": padding_box,
            "isDark": is_dark,
            "textColor": _rgba_to_hex(t_rgba),
            "textColorRgba": t_rgba,
            "markerTint": "#ffffff" if is_dark else marker_info["tint"],
            "shoutDecos": decos_out,
        }

        per_dir: dict[str, str] = {}
        for dir_name, urls_4 in branch_tail_sprites.items():
            if dir_name == "NONE":
                continue
            chosen_t = urls_4[tail_style_idx] if tail_style_idx < len(urls_4) else None
            if chosen_t:
                per_dir[dir_name] = chosen_t
        tail_sprites_by_window[w_key] = per_dir

    # Backwards-compatible flat `tails` dictionary (NORMAL directional URLs + named style keys)
    tails: dict[str, str] = dict(tail_sprites_by_window.get("NORMAL", {}))
    if tail_sprites_by_window.get("NORMAL", {}).get("TOP"):
        tails["NORMAL_CENTER"] = tail_sprites_by_window["NORMAL"]["TOP"]
    if tail_sprites_by_window.get("NORMAL_B", {}).get("TOP"):
        tails["ENEMY_CENTER"] = tail_sprites_by_window["NORMAL_B"]["TOP"]
    if tail_sprites_by_window.get("NORMAL", {}).get("RIGHTTOP"):
        tails["NORMAL_SIDE"] = tail_sprites_by_window["NORMAL"]["RIGHTTOP"]
    if tail_sprites_by_window.get("NORMAL_B", {}).get("RIGHTTOP"):
        tails["ENEMY_SIDE"] = tail_sprites_by_window["NORMAL_B"]["RIGHTTOP"]
    if tail_sprites_by_window.get("FEELING", {}).get("TOP"):
        tails["THOUGHT_NORMAL"] = tail_sprites_by_window["FEELING"]["TOP"]
    if tail_sprites_by_window.get("FEELING_B", {}).get("TOP"):
        tails["THOUGHT_ENEMY"] = tail_sprites_by_window["FEELING_B"]["TOP"]
    for idx_s, ss_e in enumerate(shout_sprites_4):
        if ss_e is not None:
            tails[f"SHOUT_PART_{idx_s}"] = ss_e[0]

    doc: dict[str, Any] = {
        "schemaVersion": DOT_BALLOONS_SCHEMA_VERSION,
        "worldCanvasScale": 0.01,
        "rootPos": root_pos_ap,
        "adjustCameraTopOffset": _rect_desc(tr_by_id[adjust_top_tr_id])["ap"] if adjust_top_tr_id in tr_by_id else [0.0, 0.0],
        "adjustCameraNoneOffset": _rect_desc(tr_by_id[adjust_none_tr_id])["ap"] if adjust_none_tr_id in tr_by_id else [0.0, -100.0],
        "typography": {
            "fontSize": 19.0,
            "prefabFontSize": font_size_base,
            "fontSizes": {"SMALL": 15.0, "MID": 19.0, "BIG": 23.0},
            "characterSpacing": char_spacing,
            "lineSpacing": line_spacing,
            "lightTextColor": _rgba_to_hex(light_text_rgba),
            "darkTextColor": _rgba_to_hex(dark_text_rgba),
        },
        "thum": thum_rect_desc,
        "keyWaitMarker": marker_info,
        "windows": windows,
        "tailSprites": tail_sprites_by_window,
        "tails": tails,
        "layouts": layouts,
    }
    _atomic_write_json(meta_path, doc)
    return doc


def extract_dot3d_assets(
    accessor: BundleAccessor,
    shared_dir: Path,
    *,
    stages: list[tuple[str, str] | str] | None = None,
    dot_assets: list[str] | None = None,
    dot_objects: list[str] | None = None,
    dot_prefabs: list[str] | None = None,
    dot_units: list[tuple[str, str]] | None = None,
    dot_emos: list[str] | None = None,
    dot_icons: list[str] | None = None,
    include_balloons: bool = False,
    force: bool = False,
) -> dict[str, Any]:
    """
    Unified batch orchestrator returning manifest-ready URL maps matching `EpisodeAssetManifest`.
    """
    out: dict[str, Any] = {
        "dot_stages": {},
        "dot_assets": {},
        "dot_objects": {},
        "dot_prefabs": {},
        "dot_units": {},
        "dot_emos": {},
        "dot_icons": {},
        "dot_balloons": None,
    }

    for st in stages or []:
        if isinstance(st, (tuple, list)) and len(st) >= 2:
            res = extract_dot_stage(accessor, shared_dir, str(st[0]), str(st[1]), force=force)
        else:
            res = extract_dot_stage(accessor, shared_dir, str(st), "", force=force)
        out["dot_stages"][res["id"]] = res["url"]

    for aname in dot_assets or []:
        res = extract_dot_asset(accessor, shared_dir, aname, force=force)
        out["dot_assets"][res["id"]] = res["url"]

    for oid in dot_objects or []:
        res = extract_dot_object(accessor, shared_dir, oid, force=force)
        out["dot_objects"][res["id"]] = res["url"]

    for ppath in dot_prefabs or []:
        res = extract_dot_prefab(accessor, shared_dir, ppath, force=force)
        out["dot_prefabs"][res["id"]] = res["url"]

    for utype, uid in dot_units or []:
        res = extract_dot_unit(accessor, shared_dir, utype, uid, force=force)
        out["dot_units"][res["key"]] = res["url"]

    for emo in dot_emos or []:
        res = extract_dot_emo(accessor, shared_dir, emo, force=force)
        out["dot_emos"][res["id"]] = res["url"]
        out["dot_emos"][emo] = res["url"]

    for icon_id in dot_icons or []:
        out["dot_icons"][icon_id] = extract_dot_icon(accessor, shared_dir, icon_id, force=force)

    if include_balloons or dot_icons:
        out["dot_balloons"] = extract_dot_balloons(accessor, shared_dir, force=force)

    return out
