from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any

from backend.pipeline.bundle_accessor import BundleAccessor
from backend.pipeline.extract_audio import get_cri_index
from backend.pipeline.extract_dot3d import find_key_case_insensitive


def _is_valid_token(val: str | None) -> bool:
    if not val:
        return False
    s = val.strip()
    if not s or s.lower() in ("none", "null", "0", "false", "off", "all"):
        return False
    return True


@dataclass
class EpisodeDependencies:
    backgrounds: list[str] = field(default_factory=list)
    subimages: list[str] = field(default_factory=list)
    stills: list[str] = field(default_factory=list)
    transitions: list[str] = field(default_factory=list)
    effects2d: list[str] = field(default_factory=list)
    charastands: list[str] = field(default_factory=list)
    emotions2d: list[str] = field(default_factory=list)
    live2d_models: list[str] = field(default_factory=list)
    dot_stages: list[tuple[str, str]] = field(default_factory=list)
    dot_assets: list[str] = field(default_factory=list)
    dot_objects: list[str] = field(default_factory=list)
    dot_prefabs: list[str] = field(default_factory=list)
    dot_units: list[tuple[str, str]] = field(default_factory=list)
    dot_emos: list[str] = field(default_factory=list)
    dot_icons: list[str] = field(default_factory=list)
    include_balloons: bool = False
    voice_banks: list[str] = field(default_factory=list)
    bgm_cues: list[str] = field(default_factory=list)
    se_cues: list[str] = field(default_factory=list)

    @property
    def has_dot_stage(self) -> bool:
        return bool(self.dot_stages or self.dot_units or self.dot_objects or self.dot_assets or self.include_balloons)

    @property
    def has_live2d(self) -> bool:
        return bool(self.live2d_models)


def _add_unique(target: list[Any], item: Any) -> None:
    if item not in target:
        target.append(item)


def resolve_episode_dependencies(
    accessor: BundleAccessor,
    scripts: list[str],
    compiled_parts: list[dict[str, Any]],
) -> EpisodeDependencies:
    """
    Statically analyze all compiled CSV command rows across an episode's multi-part `scripts[]`
    and resolve the exact dependency set verified against the Addressables Catalog.
    """
    deps = EpisodeDependencies()
    cri_idx = get_cri_index(accessor)

    # 1. Per-script voice banks (including R18 `hmr_*_bgv.acb` loop breathing banks) & Live2D scene checks
    for sid in scripts:
        sid_low = sid.lower()
        if sid_low in cri_idx.acb_by_stem or sid_low in cri_idx.awb_bundle_by_stem:
            _add_unique(deps.voice_banks, sid)
        bgv_bank = f"{sid_low}_bgv"
        if bgv_bank in cri_idx.acb_by_stem or bgv_bank in cri_idx.awb_bundle_by_stem:
            _add_unique(deps.voice_banks, bgv_bank)
        if sid_low.startswith("hmr_"):
            num = sid_low.split("_", 1)[-1]
            l2d_Hits = accessor.find_keys(
                prefix=f"Assets/Project/LazyAssets/R18-Only/Novel/MainChara/hmr_{num}/l2d_{num}/"
            )
            if l2d_Hits:
                _add_unique(deps.live2d_models, sid)

    def _has_dot_icon_in_catalog(icon_id: str) -> bool:
        cid = icon_id.strip()
        if cid.lower().startswith("dotnovelcharaicon"):
            cid = cid[len("dotnovelcharaicon") :]
        if not cid:
            return False
        pk = find_key_case_insensitive(
            accessor,
            f"Assets/Project/LazyAssets/General/Novel/DotNovelCharaIcon/Prefabs/DotNovelCharaIcon{cid}.prefab",
            prefix="Assets/Project/LazyAssets/General/Novel/DotNovelCharaIcon/Prefabs/",
            suffix=f"dotnovelcharaicon{cid.lower()}.prefab",
        )
        return pk is not None

    def _has_still_in_catalog(cand: str) -> bool:
        clean = cand.strip().removesuffix(".prefab")
        if not clean:
            return False
        pk = find_key_case_insensitive(
            accessor,
            f"Assets/Project/LazyAssets/General/Novel/EventStills/Prefabs/{clean}.prefab",
            prefix="Assets/Project/LazyAssets/General/Novel/EventStills/Prefabs/",
            suffix=f"/{clean.lower()}.prefab",
        )
        return pk is not None

    def _has_effect2d_in_catalog(cand: str) -> bool:
        clean = cand.strip().strip("/").removesuffix(".prefab")
        if not clean:
            return False
        base_low = clean.rsplit("/", 1)[-1].lower()
        for pfx in (
            "Assets/Project/LazyAssets/General/Effects/Novel/",
            "Assets/Project/LazyAssets/General/Effects/Novel/PrefabCreate/",
        ):
            if (
                find_key_case_insensitive(
                    accessor,
                    f"{pfx}{clean}.prefab",
                    prefix=pfx,
                    suffix=f"/{base_low}.prefab",
                )
                is not None
            ):
                return True
        return False

    # 2. Walk every command row
    for part in compiled_parts:
        part_sid = str(part.get("script_id") or "")
        for row in part.get("rows") or []:
            cmd = str(row.get("cmd") or "").lower()
            args: list[str] = [str(a).strip() for a in (row.get("args") or [])]
            if len(args) <= 1 and cmd not in ("balloonload", "live2dinit"):
                continue

            a1 = args[1] if len(args) > 1 else ""
            a2 = args[2] if len(args) > 2 else ""
            a3 = args[3] if len(args) > 3 else ""
            a4 = args[4] if len(args) > 4 else ""

            # --- 2D Backgrounds, SubImages, Stills, Transitions, 2D Effects ---
            if cmd in ("bg", "asyncbg"):
                if _is_valid_token(a1):
                    _add_unique(deps.backgrounds, a1)
            elif cmd in ("subimage", "asyncsubimage"):
                if _is_valid_token(a1):
                    _add_unique(deps.subimages, a1)
            elif cmd in ("stillload", "asyncstillload", "still"):
                for cand in (a2, a1):
                    if _is_valid_token(cand) and _has_still_in_catalog(cand):
                        _add_unique(deps.stills, cand)
                        break
            elif cmd in (
                "transitionfade",
                "asynctransitionfade",
                "transitioncrossfade",
                "asynctransitioncrossfade",
            ):
                if _is_valid_token(a1):
                    _add_unique(deps.transitions, a1)
            elif cmd in (
                "prefabload",
                "asyncprefabload",
                "prefabloadui",
                "asyncprefabloadui",
                "prefabuiload",
                "prefabshowall",
                "asyncprefabshowall",
                "prefab",
                "prefabui",
                "prefaball",
            ):
                for cand in (a2, a1):
                    if _is_valid_token(cand) and _has_effect2d_in_catalog(cand):
                        _add_unique(deps.effects2d, cand)
                        break
            elif cmd == "item":
                if _is_valid_token(a2):
                    item_sub = f"Icon/Item/Item_{a2}"
                    if find_key_case_insensitive(
                        accessor,
                        f"Assets/Project/LazyAssets/General/{item_sub}.png",
                        prefix="Assets/Project/LazyAssets/General/",
                        suffix=f"/item_{a2.lower()}.png",
                    ):
                        _add_unique(deps.subimages, item_sub)

            # --- 2D CharaStands & 2D Emotions ---
            elif cmd in ("charaload", "asynccharaload"):
                if _is_valid_token(a2):
                    _add_unique(deps.charastands, a2)
            elif cmd in ("charaemo", "asynccharaemo", "emo", "asyncemo"):
                if _is_valid_token(a2):
                    _add_unique(deps.emotions2d, a2)

            # --- Live2D ---
            elif cmd in ("l2dshow", "l2dload", "live2dinit"):
                cand_l2d = a1 if (_is_valid_token(a1) and re.search(r"\d{6,}", a1)) else part_sid
                if cand_l2d:
                    _add_unique(deps.live2d_models, cand_l2d)

            # --- 3D / 2.5D Dot Stage & Spine 4.1.23 Units ---
            elif cmd in ("dotbgload", "asyncdotbgload"):
                # Real CSV: ['dotbgload', tag, folder, path] -> a1=tag, a2=folder, a3=path
                if _is_valid_token(a2) and _is_valid_token(a3) and (a2.isdigit() or not a1.isdigit()):
                    _add_unique(deps.dot_stages, (a2, a3))
                elif _is_valid_token(a1):
                    _add_unique(deps.dot_stages, (a1, a2))
            elif cmd in ("dotassetload", "asyncdotassetload"):
                # Check (a2, a1) against Novel/StageAssets/{cand}/Prefabs/{cand}.prefab
                chosen_asset = ""
                for cand in (a2, a1):
                    if not _is_valid_token(cand):
                        continue
                    clean_a = cand.strip().removesuffix(".prefab")
                    if find_key_case_insensitive(
                        accessor,
                        f"Assets/Project/LazyAssets/General/Novel/StageAssets/{clean_a}/Prefabs/{clean_a}.prefab",
                        prefix="Assets/Project/LazyAssets/General/Novel/StageAssets/",
                        suffix=f"/{clean_a.lower()}.prefab",
                    ):
                        chosen_asset = clean_a
                        break
                if chosen_asset:
                    _add_unique(deps.dot_assets, chosen_asset)
                elif _is_valid_token(a2):
                    _add_unique(deps.dot_assets, a2)
                elif _is_valid_token(a1):
                    _add_unique(deps.dot_assets, a1)
            elif cmd in ("objectload", "asyncobjectload"):
                # Real CSV: ['objectload', tag, objectType, assetId, talkerNameJa]
                otype = a2.upper()
                if otype in ("CHARA", "ENEMY", "BOSS") and _is_valid_token(a3):
                    _add_unique(deps.dot_units, (otype, a3))
                    if _has_dot_icon_in_catalog(a3):
                        _add_unique(deps.dot_icons, a3)
                        deps.include_balloons = True
                elif otype == "OBJECT" and _is_valid_token(a3):
                    _add_unique(deps.dot_objects, a3)
                if _is_valid_token(a4) and _has_dot_icon_in_catalog(a4):
                    _add_unique(deps.dot_icons, a4)
                    deps.include_balloons = True
            elif cmd in ("objectemo", "asyncobjectemo"):
                if _is_valid_token(a2):
                    _add_unique(deps.dot_emos, a2)
            elif cmd in ("dotprefabload", "asyncdotprefabload"):
                # Real CSV: ['dotprefabload', tag, prefabPath, x, y, z, targetTag, followType]
                chosen_pf = ""
                for cand in (a2, a1):
                    if not _is_valid_token(cand):
                        continue
                    clean_pf = cand.strip().strip("/").removesuffix(".prefab")
                    if find_key_case_insensitive(
                        accessor,
                        f"Assets/Project/LazyAssets/General/{clean_pf}.prefab",
                        prefix="Assets/Project/LazyAssets/General/",
                        suffix=f"/{clean_pf.rsplit('/', 1)[-1].lower()}.prefab",
                    ):
                        chosen_pf = clean_pf
                        break
                if chosen_pf:
                    _add_unique(deps.dot_prefabs, chosen_pf)
                elif _is_valid_token(a2):
                    _add_unique(deps.dot_prefabs, a2)
                elif _is_valid_token(a1):
                    _add_unique(deps.dot_prefabs, a1)
            elif cmd == "balloonload":
                deps.include_balloons = True
                for cand in args[1:]:
                    if _is_valid_token(cand) and _has_dot_icon_in_catalog(cand):
                        _add_unique(deps.dot_icons, cand)
            elif cmd in ("dotmessage", "asyncdotmessage"):
                # Real CSV: ['dotmessage', speakerJa, text, '', voiceCue, windowType, fontSize, faceIcon, followTag, ...]
                deps.include_balloons = True
                if _is_valid_token(a1) and _has_dot_icon_in_catalog(a1):
                    _add_unique(deps.dot_icons, a1)
                for v_cand in (a4, a3):
                    if _is_valid_token(v_cand) and v_cand.lower() in cri_idx.acb_by_stem:
                        _add_unique(deps.voice_banks, v_cand)

            # --- Audio (BGM, SE, Voice, BGV) ---
            elif cmd in ("bgmplay", "asyncbgmplay"):
                if _is_valid_token(a2):
                    _add_unique(deps.bgm_cues, a2)
            elif cmd in ("bgmplayworkunit", "asyncbgmplayworkunit"):
                for cand in (a4, a3):
                    if _is_valid_token(cand):
                        _add_unique(deps.bgm_cues, cand)
                        break
            elif cmd in ("seplay", "asyncseplay"):
                if _is_valid_token(a2):
                    _add_unique(deps.se_cues, a2)
            elif cmd in ("seplayingame", "asyncseplayingame"):
                # Real CSV: ['asyncseplayIngame', tag, sheet('battle_general'), cue('ba_battle_physics_slash_s'), ...]
                if _is_valid_token(a2):
                    _add_unique(deps.se_cues, a2)
                if _is_valid_token(a3):
                    _add_unique(deps.se_cues, a3)
            elif cmd in ("loadvoice", "voice"):
                if _is_valid_token(a1) and a1.lower() in cri_idx.acb_by_stem:
                    _add_unique(deps.voice_banks, a1)
            elif cmd in ("bgvplay", "asyncbgvplay"):
                if _is_valid_token(a2):
                    low_cue = a2.lower()
                    if low_cue in cri_idx.acb_by_stem or low_cue in cri_idx.awb_bundle_by_stem:
                        _add_unique(deps.voice_banks, low_cue)
                    else:
                        # Derive `hmr_<11digits>_bgv` from `bgv_<11digits>_001_01`
                        m_bgv = re.match(r"^bgv_(\d{8,})(?:_|$)", low_cue)
                        if m_bgv:
                            num_part = m_bgv.group(1)
                            for pfx_cand in ("hmr", "hmn", "mas", "evs", "men"):
                                bank_cand = f"{pfx_cand}_{num_part}_bgv"
                                if bank_cand in cri_idx.acb_by_stem or bank_cand in cri_idx.awb_bundle_by_stem:
                                    _add_unique(deps.voice_banks, bank_cand)
                                plain_cand = f"{pfx_cand}_{num_part}"
                                if plain_cand in cri_idx.acb_by_stem or plain_cand in cri_idx.awb_bundle_by_stem:
                                    _add_unique(deps.voice_banks, plain_cand)

    # 3. Live2D episodes trigger embedded `EffectObject/<cue>` motion SEs from `adult_se.acb`
    if deps.has_live2d:
        if "adult_se" in cri_idx.acb_by_stem or "adult_se" in cri_idx.awb_bundle_by_stem:
            _add_unique(deps.se_cues, "adult_se")

    return deps


def collect_episode_bundle_ids(
    accessor: BundleAccessor,
    deps: EpisodeDependencies,
) -> list[int]:
    """
    Resolve all visual & audio asset dependencies in `deps` to a deduplicated list of Addressables
    `bundle_ids` (including per-key `key_deps`) suitable for concurrent prefetching via `accessor.prefetch_bundles`.
    """
    from backend.pipeline.extract_charastand import _resolve_charastand_key
    from backend.pipeline.extract_live2d import resolve_live2d_keys

    seen: set[int] = set()
    out: list[int] = []

    def add_bid(bid: int | None) -> None:
        if bid is not None and bid in accessor.bundles and bid not in seen:
            seen.add(bid)
            out.append(bid)

    def add_key(pk: str | None) -> None:
        if not pk or pk not in accessor.keys:
            return
        try:
            owner, kdeps = accessor.get_bundle_and_dep_ids(pk)
        except KeyError:
            return
        add_bid(owner)
        for d in kdeps:
            add_bid(d)

    # 1. 2D Backgrounds
    for bg in deps.backgrounds:
        clean = str(bg).strip().strip("/").removesuffix(".png")
        if clean.lower().startswith("ui/bg/novel/"):
            clean = clean[len("ui/bg/novel/") :]
        if not clean:
            continue
        pk = find_key_case_insensitive(
            accessor,
            f"Assets/Project/LazyAssets/General/UI/BG/Novel/{clean}.png",
            prefix="Assets/Project/LazyAssets/General/UI/BG/Novel/",
            suffix=f"/{clean}.png",
        ) or find_key_case_insensitive(
            accessor,
            f"Assets/Project/LazyAssets/General/{clean}.png",
            prefix="Assets/Project/LazyAssets/General/",
            suffix=f"/{clean.rsplit('/', 1)[-1]}.png",
        )
        add_key(pk)

    # 2. 2D SubImages
    for sub in deps.subimages:
        clean = str(sub).strip().strip("/").removesuffix(".png")
        if not clean:
            continue
        pk = find_key_case_insensitive(
            accessor,
            f"Assets/Project/LazyAssets/General/{clean}.png",
            prefix="Assets/Project/LazyAssets/General/",
            suffix=f"/{clean.rsplit('/', 1)[-1]}.png",
        ) or find_key_case_insensitive(
            accessor,
            f"Assets/Project/LazyAssets/General/UI/BG/Novel/{clean}.png",
            prefix="Assets/Project/LazyAssets/General/UI/BG/Novel/",
            suffix=f"/{clean}.png",
        )
        add_key(pk)

    # 3. 2D EventStills
    for st in deps.stills:
        clean = str(st).strip().removesuffix(".prefab")
        if not clean:
            continue
        add_key(
            find_key_case_insensitive(
                accessor,
                f"Assets/Project/LazyAssets/General/Novel/EventStills/Prefabs/{clean}.prefab",
                prefix="Assets/Project/LazyAssets/General/Novel/EventStills/Prefabs/",
                suffix=f"/{clean}.prefab",
            )
        )

    # 4. 2D Transitions
    for tr in deps.transitions:
        clean = str(tr).strip().removesuffix(".png")
        if not clean:
            continue
        add_key(
            find_key_case_insensitive(
                accessor,
                f"Assets/Project/LazyAssets/General/Novel/Transition/Textures/{clean}.png",
                prefix="Assets/Project/LazyAssets/General/Novel/Transition/Textures/",
                suffix=f"/{clean}.png",
            )
        )

    # 5. 2D Effects
    for fx in deps.effects2d:
        clean = str(fx).strip().strip("/").removesuffix(".prefab")
        if not clean:
            continue
        leaf = clean.rsplit("/", 1)[-1]
        pk = find_key_case_insensitive(
            accessor,
            f"Assets/Project/LazyAssets/General/Effects/Novel/{clean}.prefab",
            prefix="Assets/Project/LazyAssets/General/Effects/Novel/",
            suffix=f"/{leaf}.prefab",
        ) or find_key_case_insensitive(
            accessor,
            f"Assets/Project/LazyAssets/General/Effects/Novel/PrefabCreate/{clean}.prefab",
            prefix="Assets/Project/LazyAssets/General/Effects/Novel/PrefabCreate/",
            suffix=f"/{leaf}.prefab",
        )
        add_key(pk)

    # 6. Screen-space LineWork UI
    add_key(
        find_key_case_insensitive(
            accessor,
            "Assets/Project/LazyAssets/General/UI/SceneUI/NovelUI/Prefabs/NovelLineWork.prefab",
            prefix="Assets/Project/LazyAssets/General/UI/SceneUI/NovelUI/Prefabs/",
            suffix="/novellinework.prefab",
        )
    )

    # 7. 2D CharaStands (+ shared Pose00..03.anim) & 2D Emotions
    for cid in deps.charastands:
        try:
            pk, _ = _resolve_charastand_key(accessor, cid)
            add_key(pk)
        except Exception:
            continue
    if deps.charastands:
        for idx in range(4):
            add_key(f"Assets/Project/LazyAssets/General/Common/Novel/Animator/Pose0{idx}.anim")

    for emo2 in deps.emotions2d:
        clean = str(emo2).strip().removesuffix(".prefab")
        if clean.lower().startswith("emo_"):
            clean = clean[4:]
        if not clean:
            continue
        add_key(
            find_key_case_insensitive(
                accessor,
                f"Assets/Project/LazyAssets/General/UI/Emotion/CharaStand/Prefabs/Emo_{clean}.prefab",
                prefix="Assets/Project/LazyAssets/General/UI/Emotion/CharaStand/Prefabs/",
                suffix=f"emo_{clean}.prefab",
            )
        )

    # 8. Live2D Cubism 4 models
    for mid in deps.live2d_models:
        try:
            _, l2d_keys = resolve_live2d_keys(accessor, mid)
            for lk in l2d_keys:
                add_key(lk)
        except Exception:
            continue

    # 9. 3D / 2.5D DotStage, DotAsset, DotObject, DotPrefab
    for folder_id, stage_id in deps.dot_stages:
        fid = str(folder_id).strip()
        sid = str(stage_id).strip().removesuffix(".prefab")
        if not fid or not sid:
            continue
        add_key(
            find_key_case_insensitive(
                accessor,
                f"Assets/Project/LazyAssets/General/Ingame/StageAssets/{fid}/Prefabs/{sid}.prefab",
                prefix=f"Assets/Project/LazyAssets/General/Ingame/StageAssets/{fid}/",
                suffix=f"/{sid}.prefab",
            )
        )

    for da in deps.dot_assets:
        clean = str(da).strip().removesuffix(".prefab")
        if not clean:
            continue
        add_key(
            find_key_case_insensitive(
                accessor,
                f"Assets/Project/LazyAssets/General/Novel/StageAssets/{clean}/Prefabs/{clean}.prefab",
                prefix="Assets/Project/LazyAssets/General/Novel/StageAssets/",
                suffix=f"/{clean}.prefab",
            )
        )

    for dobj in deps.dot_objects:
        oid = str(dobj).strip().removesuffix(".prefab")
        if not oid:
            continue
        add_key(
            find_key_case_insensitive(
                accessor,
                f"Assets/Project/LazyAssets/General/Novel/StageObjects/{oid}.prefab",
                prefix="Assets/Project/LazyAssets/General/Novel/StageObjects/",
                suffix=f"/{oid}.prefab",
            )
        )

    for dpf in deps.dot_prefabs:
        clean = str(dpf).strip().strip("/").removesuffix(".prefab")
        if not clean:
            continue
        add_key(
            find_key_case_insensitive(
                accessor,
                f"Assets/Project/LazyAssets/General/{clean}.prefab",
                prefix="Assets/Project/LazyAssets/General/",
                suffix=f"/{clean.rsplit('/', 1)[-1]}.prefab",
            )
        )

    # 10. Spine 4.1.23 DotUnits
    for unit_type, asset_id in deps.dot_units:
        utype = str(unit_type or "CHARA").strip().upper()
        if utype not in ("CHARA", "ENEMY", "BOSS"):
            utype = "CHARA"
        clean_id = str(asset_id).strip()
        for pfx in ("Unit", "unit", "Chara", "chara", "Enemy", "enemy", "Boss", "boss"):
            if clean_id.startswith(pfx) and len(clean_id) > len(pfx) and clean_id[len(pfx)].isdigit():
                clean_id = clean_id[len(pfx) :]
                break
        if not clean_id:
            continue
        cat_dir, unit_folder = {
            "CHARA": ("Chara", f"Unit{clean_id}"),
            "ENEMY": ("Enemy", f"Enemy{clean_id}"),
            "BOSS": ("Boss", f"Boss{clean_id}"),
        }[utype]
        novel_prefix = f"Assets/Project/LazyAssets/General/Novel/Spine/{cat_dir}/{unit_folder}/"
        u_keys = accessor.find_keys(prefix=novel_prefix)
        if not u_keys:
            novel_low = novel_prefix.lower()
            u_keys = [
                k
                for k in accessor.find_keys(prefix=f"Assets/Project/LazyAssets/General/Novel/Spine/{cat_dir}/")
                if k.lower().startswith(novel_low)
            ]
        if not u_keys:
            u_keys = accessor.find_keys(prefix=f"Assets/Project/LazyAssets/General/Spine/{cat_dir}/{unit_folder}/")
        for uk in u_keys:
            add_key(uk)

    # 11. DotEmos, DotIcons & DotBalloons
    for demo in deps.dot_emos:
        clean = str(demo).strip().removesuffix(".prefab")
        if clean.lower().startswith("sdemo_"):
            clean = clean[6:]
        if not clean:
            continue
        pk = find_key_case_insensitive(
            accessor,
            f"Assets/Project/LazyAssets/General/UI/Emotion/SD/Prefabs/SdEmo_{clean}.prefab",
            prefix="Assets/Project/LazyAssets/General/UI/Emotion/SD/Prefabs/",
            suffix=f"sdemo_{clean}.prefab",
        ) or find_key_case_insensitive(
            accessor,
            f"Assets/Project/LazyAssets/General/Novel/VariantSdEmotion/SdEmo_{clean}.prefab",
            prefix="Assets/Project/LazyAssets/General/Novel/VariantSdEmotion/",
            suffix=f"sdemo_{clean}.prefab",
        )
        add_key(pk)

    for dicon in deps.dot_icons:
        cid = str(dicon).strip().removesuffix(".prefab")
        if cid.lower().startswith("dotnovelcharaicon"):
            cid = cid[len("dotnovelcharaicon") :]
        if not cid:
            continue
        add_key(
            find_key_case_insensitive(
                accessor,
                f"Assets/Project/LazyAssets/General/Novel/DotNovelCharaIcon/Prefabs/DotNovelCharaIcon{cid}.prefab",
                prefix="Assets/Project/LazyAssets/General/Novel/DotNovelCharaIcon/Prefabs/",
                suffix=f"dotnovelcharaicon{cid.lower()}.prefab",
            )
        )

    if deps.include_balloons or deps.dot_icons:
        add_key("Assets/Project/LazyAssets/General/UI/SceneUI/NovelUI/Prefabs/DotNovelWorldUIBalloon.prefab")
        add_key("Assets/Project/LazyAssets/General/UI/SceneUI/NovelUI/Prefabs/DotNovelTextUIBalloon.prefab")

    # 12. CRI Audio (Voice banks, BGM cues, SE cues)
    cri_idx = get_cri_index(accessor)
    for vb in deps.voice_banks:
        stem = str(vb).strip().lower()
        if not stem:
            continue
        add_key(cri_idx.acb_by_stem.get(stem))
        add_bid(cri_idx.awb_bundle_by_stem.get(stem))

    for bgm in deps.bgm_cues:
        stem = str(bgm).strip().lower()
        if not stem:
            continue
        add_bid(cri_idx.awb_bundle_by_stem.get(stem))
        add_key(cri_idx.acb_by_stem.get(stem))

    for se in deps.se_cues:
        low = str(se).strip().lower()
        if not low:
            continue
        candidate_stems = [low]
        if "_" in low:
            candidate_stems.append(low.split("_", 1)[0])
        m_se = re.match(r"^(se\d+)", low)
        if m_se and m_se.group(1) not in candidate_stems:
            candidate_stems.append(m_se.group(1))
        bank_stem = next(
            (s for s in candidate_stems if s in cri_idx.acb_by_stem or s in cri_idx.awb_bundle_by_stem),
            None,
        )
        if bank_stem is not None:
            add_key(cri_idx.acb_by_stem.get(bank_stem))
            add_bid(cri_idx.awb_bundle_by_stem.get(bank_stem))

    return out
