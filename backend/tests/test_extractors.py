from __future__ import annotations

import json
import struct
import sys
from pathlib import Path

_REPO_ROOT = Path(__file__).resolve().parent.parent.parent
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

import pytest
from PIL import Image

from backend.config import ConfigManager, get_default_client_dir
from backend.pipeline.bundle_accessor import BundleAccessor
from backend.pipeline.extract_2d import (
    collect_ui_pack_targets,
    extract_2d_assets,
    extract_linework_ui,
    extract_still,
    extract_subimage,
    extract_transition,
    extract_ui_pack,
)
from backend.pipeline.extract_charastand import extract_charastand, extract_emotion2d
from backend.pipeline.extract_dot3d import (
    LazyUnityScope,
    extract_dot_asset,
    extract_dot_balloons,
    extract_dot_emo,
    extract_dot_icon,
    extract_dot_object,
    extract_dot_prefab,
    extract_dot_stage,
    extract_dot_unit,
    restore_untrimmed_sprite,
)
from backend.pipeline.extract_live2d import _tt_get, extract_live2d


@pytest.fixture(scope="module")
def test_env(tmp_path_factory: pytest.TempPathFactory) -> tuple[BundleAccessor, Path]:
    data_dir = tmp_path_factory.mktemp("da_extractor_data")
    cfg = ConfigManager(data_dir=data_dir)
    assert get_default_client_dir() == Path.home() / "dotabyss_x_cl"
    try:
        acc = BundleAccessor.from_config(cfg=cfg, allow_network=True)
    except FileNotFoundError as exc:
        pytest.skip(f"Local Addressables catalog unavailable in this environment: {exc}")
    return (acc, cfg.shared_dir)


def test_no_hardcoded_non_default_drive_paths() -> None:
    repo_root = Path(__file__).resolve().parent.parent.parent
    owned_files = [
        repo_root / "backend" / "pipeline" / "extract_2d.py",
        repo_root / "backend" / "pipeline" / "extract_charastand.py",
        repo_root / "backend" / "pipeline" / "extract_live2d.py",
        repo_root / "backend" / "pipeline" / "extract_dot3d.py",
        repo_root / "backend" / "pipeline" / "resolver.py",
        repo_root / "backend" / "pipeline" / "scheduler.py",
        repo_root / "backend" / "tests" / "test_extractors.py",
    ]
    forbidden = "D:" + "\\dotabyss_x_cl"
    forbidden_fwd = "D:/" + "dotabyss_x_cl"
    for fp in owned_files:
        content = fp.read_text(encoding="utf-8")
        assert forbidden.lower() not in content.lower(), f"Forbidden path in {fp}"
        assert forbidden_fwd.lower() not in content.lower(), f"Forbidden path in {fp}"


def test_extract_dot_stage_single_room_and_meshes_bin(test_env: tuple[BundleAccessor, Path]) -> None:
    acc, shared_dir = test_env
    res = extract_dot_stage(acc, shared_dir, "1015", "02001")
    assert res["id"] == "101502001"
    assert res["url"] == "/data/shared/dot_stages/101502001/stage.json"

    stage_dir = shared_dir / "dot_stages" / "101502001"
    stage_doc = json.loads((stage_dir / "stage.json").read_text(encoding="utf-8"))
    assert stage_doc["root"]["name"] == "101502001"
    assert stage_doc["floorWidth"] == 20.0
    assert len(stage_doc["materials"]) >= 5
    rqs = [m["renderQueue"] for m in stage_doc["materials"]]
    assert any(1000 <= rq <= 3500 for rq in rqs)

    mesh_bin = (stage_dir / "meshes.bin").read_bytes()
    assert len(mesh_bin) > 512

    # Verify at least one subMesh slice unpacks finite vertex coordinates
    found_slice = None

    def scan(node: dict) -> None:
        nonlocal found_slice
        if node.get("subMeshes") and found_slice is None:
            found_slice = node["subMeshes"][0]
        for ch in node.get("children") or []:
            scan(ch)

    scan(stage_doc["root"])
    assert found_slice is not None
    v_off = found_slice["vertexByteOffset"]
    v0 = struct.unpack_from("<9f", mesh_bin, v_off)
    assert all(abs(x) < 1000.0 for x in v0)

    # Verify animations (UV scroll / CloudSmork) and particles exist
    assert len(stage_doc.get("animations") or []) >= 1
    tex_files = list((stage_dir / "textures").glob("*.webp"))
    assert len(tex_files) >= 3

    # Verify idempotent second call
    res_cached = extract_dot_stage(acc, shared_dir, "101502001")
    assert res_cached["url"] == res["url"]


def test_extract_dot_unit_spine_4_1_23_and_novel_motions(test_env: tuple[BundleAccessor, Path]) -> None:
    acc, shared_dir = test_env
    res = extract_dot_unit(acc, shared_dir, "CHARA", "100201001G")
    assert res["key"] == "CHARA_100201001G"
    meta = res["meta"]
    assert meta["schemaVersion"] == 3
    assert abs(meta["scale"] - 0.01) < 1e-4
    assert abs(meta["emoHeight"] - 0.40) < 0.05
    assert abs(meta["headHeight"] - 0.85) < 0.05
    assert meta["centerOffset"] == [0.0, 0.28, 0.0]

    unit_dir = shared_dir / "dot_units" / "CHARA_100201001G"
    skel_raw = (unit_dir / "SpineSD.skel").read_bytes()
    atlas_txt = (unit_dir / "SpineSD.atlas").read_text(encoding="utf-8")
    assert b"4.1.23" in skel_raw[:64]
    # Crucial verification: Novel/Spine .skel must contain dedicated N_* story acting animations!
    assert b"N_talk" in skel_raw or b"N_joy" in skel_raw
    assert "pma:true" in atlas_txt.replace(" ", "")

    with Image.open(unit_dir / "SpineSD.png") as im:
        assert im.format == "PNG"
        assert im.width >= 128 and im.height >= 64

    # Giant Boss height & ConditionEffectPos flip verification (Boss2017401)
    boss_res = extract_dot_unit(acc, shared_dir, "BOSS", "2017401")
    boss_meta = boss_res["meta"]
    assert boss_meta["schemaVersion"] == 3
    assert boss_meta["emoHeight"] > 3.0
    assert boss_meta["headHeight"] > 3.5
    assert boss_meta["emotionOffset"][0] > 0.5  # (-1.0) * (-0.584) = +0.584
    assert abs(boss_meta["centerOffset"][1] - 1.44) < 0.05

    # Straight-alpha PMA cleanup verification (CHARA_101401000G had 43112 dirty A==0 & 288 RGB>A pixels)
    pma_res = extract_dot_unit(acc, shared_dir, "CHARA", "101401000G")
    assert pma_res["meta"]["schemaVersion"] == 3
    with Image.open(shared_dir / "dot_units" / "CHARA_101401000G" / "SpineSD.png") as pma_im:
        raw_b = pma_im.convert("RGBA").tobytes()
        for idx_p in range(0, len(raw_b), 4):
            pr, pg, pb, pa = raw_b[idx_p], raw_b[idx_p + 1], raw_b[idx_p + 2], raw_b[idx_p + 3]
            if pa == 0:
                assert pr == 0 and pg == 0 and pb == 0
            elif pa < 255:
                assert pr <= pa and pg <= pa and pb <= pa


def test_extract_dot_emo_icon_balloons_and_props(test_env: tuple[BundleAccessor, Path]) -> None:
    acc, shared_dir = test_env

    # 1. SD Emotion v5 (untrimmed 128x136 balloon + 64x64 icon + full Transform `nodes` hierarchy + compiled bounce tracks!)
    emo_res = extract_dot_emo(acc, shared_dir, "Exclamation")
    assert emo_res["emo"]["schemaVersion"] == 5
    assert emo_res["emo"]["duration"] > 0.1
    assert len(emo_res["emo"].get("keyframes") or []) >= 4
    emo_nodes_by_path = {n["path"]: n for n in (emo_res["emo"].get("nodes") or [])}
    assert "Pos" in emo_nodes_by_path and emo_nodes_by_path["Pos"]["localPosition"] == [0.0, 0.0, 0.0]
    assert "Pos/Ballon" in emo_nodes_by_path and emo_nodes_by_path["Pos/Ballon"]["parentPath"] == "Pos"
    assert "Pos/Ballon/Pos" in emo_nodes_by_path and emo_nodes_by_path["Pos/Ballon/Pos"]["localPosition"][1] == 0.62
    assert "Pos/Ballon/Pos/Icon" in emo_nodes_by_path

    sweat_res = extract_dot_emo(acc, shared_dir, "Sweat")
    sweat_nodes = {n["path"]: n for n in (sweat_res["emo"].get("nodes") or [])}
    assert sweat_nodes["Pos/Ballon/Pos"]["localPosition"][1] == 0.62
    assert sweat_res["emo"]["parts"][0]["path"] == "Pos/Ballon/Pos/Icon"
    assert "alpha" in sweat_res["emo"]["parts"][0]
    assert "iconUrl" in emo_res["emo"] and "balloonUrl" in emo_res["emo"]
    emo_parts = emo_res["emo"].get("parts") or []
    assert len(emo_parts) >= 2
    assert emo_parts[0]["kind"] == "balloon" and emo_parts[1]["kind"] == "icon"
    with Image.open(shared_dir / emo_res["emo"]["iconUrl"].removeprefix("/data/shared/")) as e_im:
        assert e_im.size == (64, 64)
    with Image.open(shared_dir / emo_res["emo"]["balloonUrl"].removeprefix("/data/shared/")) as b_im:
        assert b_im.size == (128, 136)

    # 2. DotNovelCharaIcon (142x142 16-expression face map)
    faces = extract_dot_icon(acc, shared_dir, "106301000G")
    assert "NORMAL" in faces
    assert len(faces) >= 8
    normal_rel = faces["NORMAL"].removeprefix("/data/shared/")
    with Image.open(shared_dir / normal_rel) as im:
        assert im.size == (142, 142)

    # 3. World UI Balloon v5 sprites (DotNovelUI_hd & CommonUI_hd downscaleMultiplier=0.75 isolated crop!),
    #    6 window types, dark/light font colors, shout decos, marker, and 8 layouts
    balloons = extract_dot_balloons(acc, shared_dir)
    assert balloons["schemaVersion"] == 5
    assert balloons["typography"]["fontSizes"] == {"SMALL": 15.0, "MID": 19.0, "BIG": 23.0}
    assert balloons["rootPos"] == [0.0, 110.0]
    assert balloons["thum"]["ap"] == [-14.0, 0.0] and balloons["thum"]["size"] == [142.0, 142.0]
    win_map = balloons["windows"]
    for wk in ("NORMAL", "NORMAL_B", "FEELING", "FEELING_B", "SHOUT", "SHOUT_B"):
        assert wk in win_map
        assert win_map[wk]["slice"] == [30, 30, 30, 30]
        assert win_map[wk]["padding"] == [30, 30, 30, 30]
    assert win_map["NORMAL"]["textColor"] == "#18293f"
    assert win_map["NORMAL_B"]["textColor"] == "#ffffff" and win_map["NORMAL_B"]["isDark"] is True
    assert len(win_map["SHOUT"]["shoutDecos"]) == 2
    assert len(win_map["SHOUT_B"]["shoutDecos"]) == 2
    assert balloons["keyWaitMarker"]["url"] is not None
    assert balloons["keyWaitMarker"]["spriteSize"] == [36, 30]
    for lk in ("NONE", "TOP", "BOTTOM", "RIGHTTOP", "LEFTTOP", "RIGHTBOTTOM", "LEFTBOTTOM", "SCREEN"):
        assert lk in balloons["layouts"]
    # Verify every single exported PNG in dot_balloons has non-empty alpha pixels (zero out-of-bounds 0.75 crop!)
    balloon_pngs = list((shared_dir / "dot_balloons").glob("*.png"))
    assert len(balloon_pngs) >= 15
    for b_png in balloon_pngs:
        with Image.open(b_png) as b_im:
            assert b_im.getbbox() is not None, f"Empty transparent balloon sprite: {b_png.name}"

    # Verify ShoutDeco2_Enemy isolated 0.75x crop bottom border never pulls neighbor lavender pixels (200, 186, 219) from row y=98
    with Image.open(shared_dir / "dot_balloons" / "ShoutDeco2_Enemy.png") as sde_im:
        sde_rgba = sde_im.convert("RGBA")
        assert sde_rgba.size == (62, 38)
        for px_i in range(sde_rgba.width):
            r_c, g_c, b_c, a_c = sde_rgba.getpixel((px_i, sde_rgba.height - 1))
            if a_c > 4:
                # Bottom edge must only have ShoutDeco2_Enemy's own dark purple (~85..110, 36..55, 140..155), never neighbor lavender (200, 186, 219)
                assert r_c < 140 and g_c < 100, f"Neighbor bleed on ShoutDeco2_Enemy bottom edge x={px_i}: {(r_c,g_c,b_c,a_c)}"

    # Synthetic 0-padding 0.75x Variant SpriteAtlas test: zero red neighbor bleed into blue sprite!
    class _FakeReader:
        def __init__(self, tname: str, pid: int, tt: dict, inst: object = None, af: object = None):
            self.type = type("T", (), {"name": tname})()
            self.path_id = pid
            self._tt = tt
            self._inst = inst
            self.assets_file = af

        def read_typetree(self) -> dict:
            return self._tt

        def read(self) -> object:
            return self._inst

    syn_atlas = Image.new("RGBA", (30, 30), (255, 0, 0, 255))  # bright red neighbor everywhere
    for yy in range(6, 24):
        for xx in range(6, 24):
            syn_atlas.putpixel((xx, yy), (0, 80, 220, 255))  # 18x18 blue sprite at [6..24, 6..24] (master [8..32, 8..32] at dm=0.75)
    fake_af = type("AF", (), {"objects": {}})()
    tex_inst = type("Tex", (), {"image": syn_atlas})()
    fake_tex = _FakeReader("Texture2D", 10, {}, inst=tex_inst, af=fake_af)
    fake_sa = _FakeReader(
        "SpriteAtlas",
        20,
        {
            "m_Name": "Syn_hd",
            "m_RenderDataMap": [
                (
                    {"first": [1, 2, 3, 4], "second": 0},
                    {
                        "texture": {"m_FileID": 0, "m_PathID": 10},
                        "textureRect": {"x": 8.0, "y": 8.0, "width": 24.0, "height": 24.0},
                        "textureRectOffset": {"x": 0.0, "y": 0.0},
                        "downscaleMultiplier": 0.75,
                        "settingsRaw": 0,
                    },
                )
            ],
        },
        af=fake_af,
    )
    fake_sp = _FakeReader(
        "Sprite",
        30,
        {
            "m_Name": "SynBlue",
            "m_Rect": {"x": 0.0, "y": 0.0, "width": 24.0, "height": 24.0},
            "m_RD": {"textureRectOffset": {"x": 0.0, "y": 0.0}},
            "m_SpriteAtlas": {"m_FileID": 0, "m_PathID": 20},
            "m_RenderDataKey": {"first": [1, 2, 3, 4], "second": 0},
            "m_PixelsToUnits": 100.0,
        },
        inst=type("SpInst", (), {"m_Name": "SynBlue", "image": Image.new("RGBA", (1, 1))})(),
        af=fake_af,
    )
    fake_af.objects = {10: fake_tex, 20: fake_sa, 30: fake_sp}
    syn_out, _ = restore_untrimmed_sprite(fake_sp)
    assert syn_out.size == (24, 24)
    for py in range(24):
        for px_i in range(24):
            rc, gc, bc, ac = syn_out.getpixel((px_i, py))
            assert rc == 0 and bc == 220 and ac == 255, f"Red neighbor bled at ({px_i},{py}): {(rc,gc,bc,ac)}"

    # 4. StageObject & Novel StageAsset
    obj_keys = acc.find_keys(prefix="Assets/Project/LazyAssets/General/Novel/StageObjects/")
    if obj_keys:
        sample_oid = obj_keys[0].rsplit("/", 1)[-1].removesuffix(".prefab")
        obj_res = extract_dot_object(acc, shared_dir, sample_oid)
        assert (shared_dir / "dot_objects" / sample_oid / "stage.json").is_file()
        assert obj_res["id"] == sample_oid

    asset_keys = acc.find_keys(prefix="Assets/Project/LazyAssets/General/Novel/StageAssets/")
    prefab_assets = [k for k in asset_keys if k.endswith(".prefab")]
    if prefab_assets:
        sample_aname = prefab_assets[0].rsplit("/", 1)[-1].removesuffix(".prefab")
        a_res = extract_dot_asset(acc, shared_dir, sample_aname)
        assert a_res["id"] == sample_aname

    # 5. Round 3 DotPrefabs: SlashEffectBlue (texWraps Clamp + compiled CRC32 SlashEffectBase dissolve)
    #    & DotNovelMagicShield (ParticleSystemRenderer renderMode=4, renderAlignment=2, startDelay=3.5, meshExtent)
    slash_res = extract_dot_prefab(acc, shared_dir, "Novel/VariantEffect/SlashEffectBlue")
    slash_doc = slash_res["scene"]
    assert slash_doc["schemaVersion"] == 8
    slash_mat = next(m for m in slash_doc["materials"] if m["name"] == "SlashMaterial")
    assert slash_mat["effectMode"] == 1
    assert slash_mat["texWraps"]["main"] == [1, 1]
    assert slash_mat["texWraps"]["emission"] == [1, 1]
    assert slash_mat["texWraps"]["rule"] == [0, 0]
    slash_anim = next(a for a in slash_doc["animations"] if a["name"] == "SlashEffectBase")
    assert slash_anim["loop"] is False
    slash_tracks = {(t["path"], t["property"]): t["keyframes"] for t in slash_anim["tracks"]}
    assert ("Pos/SlashMesh", "MultiEffect._ruleValue") in slash_tracks
    assert ("Pos/SlashMesh", "MultiEffect._mainTexUV.x") in slash_tracks
    assert ("Pos/SlashMesh", "MultiEffect._emissionMapUV.x") in slash_tracks
    rule_kfs = slash_tracks[("Pos/SlashMesh", "MultiEffect._ruleValue")]
    assert rule_kfs[0]["v"] == -1.0
    assert 0.85 <= rule_kfs[-1]["v"] <= 1.0

    shield_res = extract_dot_prefab(
        acc, shared_dir, "Effects/Novel/DotNovelMagicShield/Prefabs/DotNovelMagicShield"
    )
    found_awoke: dict | None = None

    def find_awoke(node: dict) -> None:
        nonlocal found_awoke
        if node.get("name") == "MA_Ef_BelisaAwokeArround" and "particle" in node:
            found_awoke = node["particle"]
        for ch in node.get("children") or []:
            find_awoke(ch)

    find_awoke(shield_res["scene"]["root"])
    assert found_awoke is not None
    assert found_awoke["startDelay"] == 3.5
    assert found_awoke["renderMode"] == 4
    assert found_awoke["renderAlignment"] == 2
    assert found_awoke["meshExtent"][1] == 0.0
    assert 0.008 < found_awoke["meshExtent"][0] < 0.009
    assert 0.008 < found_awoke["meshExtent"][2] < 0.009


def test_extract_2d_subimage_native_size_bg_still_transition_and_uipack(
    test_env: tuple[BundleAccessor, Path],
) -> None:
    acc, shared_dir = test_env

    # 1. SubImage SetNativeSize verification (abg18200a.png MUST be exact 20x20!)
    sub_meta = extract_subimage(acc, shared_dir, "UI/BG/Novel/abg18200a")
    assert sub_meta["width"] == 20
    assert sub_meta["height"] == 20

    # 2. BG, Transition, Still
    batch = extract_2d_assets(
        acc,
        shared_dir,
        backgrounds=["abg11000a"],
        transitions=["Tra01"],
        stills=["Still002"],
    )
    assert batch["backgrounds"]["abg11000a"].endswith(".webp")
    assert batch["transitions"]["Tra01"].endswith(".png")
    still_rel = batch["stills"]["Still002"].removeprefix("/data/shared/")
    still_doc = json.loads((shared_dir / still_rel).read_text(encoding="utf-8"))
    assert len(still_doc["layers"]) >= 1

    # 3. UI Pack target filter (must NEVER include Stat/G 181MB full-body images, and MUST include Artifact element icon)
    targets = collect_ui_pack_targets(acc, shared_dir)
    assert len(targets) >= 500
    assert all("/stat/" not in pk.lower() for pk, _ in targets)
    assert any(out_p.name == "Common_Element_M_Artifact.png" for _, out_p in targets)
    ui_res = extract_ui_pack(acc, shared_dir, limit=4)
    assert ui_res["extracted"] == 4
    assert ui_res["errorCount"] == 0

    lw_doc = extract_linework_ui(acc, shared_dir)
    for lw_key in ("BlackLight", "BlackMiddle", "BlackStrong", "WhiteLight", "WhiteMiddle", "WhiteStrong"):
        assert lw_key in lw_doc["presets"]
        assert lw_key in lw_doc
        assert len(lw_doc[lw_key]["color"]) == 4


def test_unlit_map_rgb_shadergraph_and_still_prologue_states(
    test_env: tuple[BundleAccessor, Path],
) -> None:
    acc, shared_dir = test_env

    # 1. Stage 101802002 & 800101001: schemaVersion 8, floorWidth, MultiGrab separation, raw _RuleValue, UNorm8 [0..1] vertex colors
    res = extract_dot_stage(acc, shared_dir, "1018", "02002")
    stage_doc = res["scene"]
    assert stage_doc["schemaVersion"] == 8
    assert stage_doc["floorWidth"] == 20.0

    res_8001 = extract_dot_stage(acc, shared_dir, "8001", "01001")
    assert res_8001["scene"]["floorWidth"] > 100.0
    mbin_8001 = (shared_dir / "dot_stages" / "800101001" / "meshes.bin").read_bytes()
    checked_8001_slices = 0

    def _check_vcols(n_d: dict) -> None:
        nonlocal checked_8001_slices
        for sl_d in n_d.get("subMeshes") or []:
            v_off = sl_d["vertexByteOffset"]
            v_cnt = min(16, sl_d["vertexCount"])
            for vi in range(v_cnt):
                vals = struct.unpack_from("<9f", mbin_8001, v_off + vi * 36)
                assert all(0.0 <= c_v <= 1.0001 for c_v in vals[5:9]), f"Unnormalized Color32 in {n_d.get('name')}: {vals[5:9]}"
            checked_8001_slices += 1
        for ch_d in n_d.get("children") or []:
            _check_vcols(ch_d)

    _check_vcols(res_8001["scene"]["root"])
    assert checked_8001_slices >= 5
    mats_by_name = {m["name"]: m for m in stage_doc["materials"]}
    rgb_mats = [m for m in stage_doc["materials"] if m["shader"] == "UnlitMapRGB"]
    assert len(rgb_mats) >= 1
    assert any("tex01" in m["textures"] or "mask01" in m["textures"] for m in rgb_mats)
    assert any(bool(m.get("texSTs")) for m in rgb_mats)
    assert any(bool(m.get("texColors")) for m in rgb_mats)

    bg_a00 = mats_by_name["1000_BackGround_A_00"]
    assert bg_a00["shader"] == "UnlitMap"
    assert bg_a00["shaderName"] == "Abyss/UnlitMapRender"
    assert bg_a00["colorMode"] == 1
    assert bg_a00["hsv"] == [9.39, 1.1, 0.36]

    # Any *RGBAlfaBlocker* material in this room actually uses Abyss/UnlitMapRender with global HSV, NOT UnlitMapRGBRender!
    blocker_mats = [m for k, m in mats_by_name.items() if "RGBAlfaBlocker" in k]
    for bm in blocker_mats:
        assert bm["shader"] == "UnlitMap"
        assert bm.get("shaderName") == "Abyss/UnlitMapRender"

    for rgb_m in rgb_mats:
        assert rgb_m.get("shaderName") == "Abyss/UnlitMapRGBRender"
        assert rgb_m["colorMode"] == 0
        assert "hsv" not in rgb_m
    assert any(bool(m.get("slotHsvs")) and bool(m.get("texHsvs")) for m in rgb_mats)

    for mname, mdesc in mats_by_name.items():
        if "1806_Atlas01Emission" in mname:
            assert mdesc["shader"] == "MultiEffect"
        if "1805_Atlas01" in mname and "_AA" not in mname:
            assert mdesc["alphaClip"] is True
            assert mdesc["cutoff"] > 0.1
        if mname.endswith("_AA") or "_AA_" in mname:
            assert mdesc["srcBlend"] == 5 and mdesc["dstBlend"] == 10
            assert mdesc["zWrite"] is False

    # Verify Abyss/MultiGrabEffect is separated as "MultiGrab" (not "MultiEffect") with _tex02 + _distortionValue + raw _ruleValue
    grab_mats = [m for m in stage_doc["materials"] if m["shader"] == "MultiGrab"]
    assert len(grab_mats) >= 1
    gm0 = grab_mats[0]
    assert gm0.get("shaderName") == "Abyss/MultiGrabEffect"
    assert gm0["ruleValue"] == -1.0
    assert gm0["distortionValue"] == pytest.approx(0.003, abs=1e-5)
    assert "tex02" in gm0["textures"] and "tex02" in gm0.get("texSTs", {})
    assert "grabTexColor" in gm0 and "sortingLayer" in gm0 and "sortingOrder" in gm0

    # Verify ShineSphere MultiEffect materials (e.g. 1811_WallRockShine -> 1811_Atlas01Emission) export raw un-remapped ruleValue=-1.0, effectMode=4, mosaicValue, and exact MultiEffectController _ruleTexUV override
    shine_mats = [m for m in stage_doc["materials"] if m["textures"].get("rule") == "ShineSphere.webp"]
    assert len(shine_mats) >= 1
    assert all(
        m["ruleValue"] == -1.0
        and m.get("effectMode") == 4
        and "mosaicValue" in m
        and "sortingLayer" in m
        and "sortingOrder" in m
        for m in shine_mats
    )
    assert any(m["texSTs"]["rule"] == [1.0, 1.0, 0.0, 0.0] for m in shine_mats if m["name"] == "1811_Atlas02Emission")

    # 1b. DotNovelCharaIcon106501000G: verify icons.json schemaVersion 4 and 0-pixel trim offset restoration via pixel diff bbox!
    sophia_faces = extract_dot_icon(acc, shared_dir, "106501000G")
    icons_meta = json.loads((shared_dir / "dot_icons" / "106501000G" / "icons.json").read_text(encoding="utf-8"))
    assert icons_meta["schemaVersion"] == 4
    assert "BALLOONFACE" not in sophia_faces
    assert "NORMAL" in sophia_faces and "HAPPY" in sophia_faces and "ANGER" in sophia_faces
    pk_icon = "Assets/Project/LazyAssets/General/Novel/DotNovelCharaIcon/Prefabs/DotNovelCharaIcon106501000G.prefab"
    sc_icon = LazyUnityScope(acc, primary_key=pk_icon)
    raw_base_img = None
    for obj in sc_icon.primary_objects:
        if obj.type.name == "Sprite" and obj.read_typetree().get("m_Name") == "BalloonFace":
            raw_base_img, _ = restore_untrimmed_sprite(obj)
            break
    assert raw_base_img is not None and raw_base_img.size == (142, 142)

    happy_rel = sophia_faces["HAPPY"].removeprefix("/data/shared/")
    with Image.open(shared_dir / happy_rel) as happy_im:
        assert happy_im.size == (142, 142)
        # Happy trimmed sprite is (66, 46) with textureRectOffset=(41.076, 41.027) -> top-left=(41, 55), bottom-right=(107, 101)
        b_px = raw_base_img.load()
        h_px = happy_im.convert("RGBA").load()
        diff_xs = [x for y in range(142) for x in range(142) if b_px[x, y] != h_px[x, y]]
        diff_ys = [y for y in range(142) for x in range(142) if b_px[x, y] != h_px[x, y]]
        assert diff_xs and diff_ys
        assert min(diff_xs) >= 41 and max(diff_xs) < 41 + 66
        assert min(diff_ys) >= 55 and max(diff_ys) < 55 + 46

    # 2. StillIPrologue: schemaVersion 3, untrimmed Crack1 (520x380), root (0, 0), states 0..14
    still_url = extract_still(acc, shared_dir, "StillIPrologue")
    still_rel = still_url.removeprefix("/data/shared/")
    still_doc = json.loads((shared_dir / still_rel).read_text(encoding="utf-8"))
    assert still_doc["schemaVersion"] == 3
    layer_names = [ly["name"] for ly in still_doc["layers"]]
    assert len(layer_names) == len(set(layer_names)), "Layer names must be unique relative paths"
    crack_layers = [ly for ly in still_doc["layers"] if ly["name"].endswith("Crack1")]
    assert crack_layers
    with Image.open(shared_dir / crack_layers[0]["url"].removeprefix("/data/shared/")) as cr_im:
        assert cr_im.size == (520, 380)
    # Descendants under inactive BlackPanelContent / Unique04 / Unique14 must NOT be visible in default state
    hidden_black = [ly for ly in still_doc["layers"] if "BlackPanelContent" in ly["name"]]
    assert all(not ly["visible"] for ly in hidden_black)
    assert "0" in still_doc["states"]
    assert "1" in still_doc["states"]
    assert "4" in still_doc["states"]
    assert any("Unique04" in nm for nm in still_doc["states"]["4"])
    assert not any("Unique01" in nm for nm in still_doc["states"]["4"])


def test_extract_charastand_and_live2d_cubism4(test_env: tuple[BundleAccessor, Path]) -> None:
    acc, shared_dir = test_env

    # 1. CharaStand v6 (untrimmed 215x209 m_Rect faces + Body 0.75 scale propagation + blinkFaces + poseLayers)
    cs_url = extract_charastand(acc, shared_dir, "106501000G")
    cs_rel = cs_url.removeprefix("/data/shared/")
    cs_doc = json.loads((shared_dir / cs_rel).read_text(encoding="utf-8"))
    assert cs_doc["schemaVersion"] == 6
    assert cs_doc["heightType"] == 1 and cs_doc["defaultHeight"] == 102.0
    assert cs_doc["bodyScale"] == 0.75 and cs_doc["layerCoordsScaled"] is True
    assert cs_doc["canvasWidth"] >= 512
    assert len(cs_doc["baseLayers"]) == 1
    body_layer = cs_doc["baseLayers"][0]
    assert body_layer["scaleX"] == 0.75 and body_layer["scaleY"] == 0.75
    assert body_layer["width"] == 1364.25 and body_layer["height"] == 1476.75
    assert "NORMAL" in cs_doc["faces"] and "HAPPY" in cs_doc["faces"] and "CLOSED" in cs_doc["faces"]
    assert "NORMAL" in cs_doc["blinkFaces"]
    assert "poseLayers" in cs_doc and "backLayers" in cs_doc
    for f_check in ("NORMAL", "HAPPY", "CLOSED"):
        flayer = cs_doc["faces"][f_check][0]
        # Untrimmed image is 215x209, scaled by Body 0.75 -> (161.25, 156.75) at (-2.625, -4.25)
        assert (flayer["rawWidth"], flayer["rawHeight"]) == (215, 209)
        assert (flayer["width"], flayer["height"]) == (161.25, 156.75)
        assert (flayer["x"], flayer["y"]) == (-2.625, -4.25)
        assert "pivotX" in flayer and "pivotY" in flayer
        with Image.open(shared_dir / flayer["url"].removeprefix("/data/shared/")) as fim:
            assert fim.size == (215, 209)
    assert "0" in cs_doc["poses"]

    e2d_url = extract_emotion2d(acc, shared_dir, "Exclamation")
    e2d_doc = json.loads((shared_dir / e2d_url.removeprefix("/data/shared/")).read_text(encoding="utf-8"))
    assert e2d_doc["schemaVersion"] == 3
    assert len(e2d_doc["keyframes"]) >= 4
    with Image.open(shared_dir / e2d_doc["parts"][0]["url"].removeprefix("/data/shared/")) as e2_im:
        assert e2_im.size == (152, 152)

    # 2. Live2D v2 (Mecanim AnimatorController 10 layers + Bezier/Stepped curves + CanvasInfo + SE events + no Idle/Groups)
    m3_url = extract_live2d(acc, shared_dir, "hmr_10310100112")
    m3_path = shared_dir / m3_url.removeprefix("/data/shared/")
    m3_doc = json.loads(m3_path.read_text(encoding="utf-8"))
    l2d_dir = m3_path.parent
    moc_bytes = (l2d_dir / m3_doc["FileReferences"]["Moc"]).read_bytes()
    assert moc_bytes[:4] == b"MOC3"
    assert len(m3_doc["FileReferences"]["Textures"]) >= 1
    assert m3_doc["Groups"] == []
    assert "Idle" not in m3_doc["FileReferences"]["Motions"]
    assert "Scene" in m3_doc["FileReferences"]["Motions"]
    assert "FaceEmotion" in m3_doc["FileReferences"]["Motions"]

    meta_doc = json.loads((l2d_dir / "live2d_meta.json").read_text(encoding="utf-8"))
    assert meta_doc["schemaVersion"] == 5
    assert meta_doc["canvasInfo"]["canvasHeight"] == 1696.0
    assert meta_doc["eyeBlink"]["blendMode"] == "Multiply"
    assert len(meta_doc["animator"]["layers"]) == 10
    assert meta_doc["animator"]["layers"][0]["name"] == "Scene"
    assert meta_doc["animator"]["layers"][0]["defaultWeight"] == 1.0
    assert meta_doc["animator"]["layers"][0]["blendingMode"] == "Override"
    assert meta_doc["animator"]["layers"][1]["name"] == "FaceAngle"
    assert 0.85 <= meta_doc["animator"]["layers"][1]["defaultWeight"] <= 0.95
    assert meta_doc["animator"]["layers"][1]["blendingMode"] == "Additive"
    assert meta_doc["animator"]["layers"][2]["name"] == "BodyAngle"
    assert meta_doc["animator"]["layers"][2]["blendingMode"] == "Additive"
    assert all(ly["blendingMode"] == "Override" for ly in meta_doc["animator"]["layers"][3:])
    assert "scene01_loop" in meta_doc["clips"]
    assert meta_doc["clips"]["scene01_loop"]["loop"] is True
    assert any(len(c.get("seEvents") or []) > 0 for c in meta_doc["clips"].values())
    assert len(meta_doc["mosaicRenderers"]) >= 2

    # Verify Unity 6 `(int&)m_LayerBlendingMode` across l2d_10630100112 and l2d_10040100012 + _tt_get helper
    assert _tt_get({"(int&)m_LayerBlendingMode": 1}, "m_LayerBlendingMode", 0) == 1
    assert _tt_get({"(uint&)m_ID": 42}, "m_ID", 0) == 42

    m3_1063_url = extract_live2d(acc, shared_dir, "l2d_10630100112")
    meta_1063 = json.loads(
        (shared_dir / m3_1063_url.removeprefix("/data/shared/")).parent.joinpath("live2d_meta.json").read_text(encoding="utf-8")
    )
    layers_1063 = {ly["name"]: ly["blendingMode"] for ly in meta_1063["animator"]["layers"]}
    assert layers_1063["Scene"] == "Override"
    assert layers_1063["FaceAngle"] == "Additive"
    assert layers_1063["BodyAngle"] == "Override"

    m3_1004_url = extract_live2d(acc, shared_dir, "l2d_10040100012")
    l2d_1004_dir = (shared_dir / m3_1004_url.removeprefix("/data/shared/")).parent
    meta_1004 = json.loads((l2d_1004_dir / "live2d_meta.json").read_text(encoding="utf-8"))
    assert meta_1004["schemaVersion"] == 5
    layers_1004 = {ly["name"]: ly["blendingMode"] for ly in meta_1004["animator"]["layers"]}
    assert layers_1004["Scene"] == "Override"
    assert layers_1004["FaceAngle"] == "Additive"
    assert layers_1004["FaceEmotion"] == "Additive"

    # R4-2 regression: Unity 6 compiled StreamedClip constant-hold jumps must export Cubism Stepped [2, t, v],
    # while continuous cubic body/angle curves keep smooth Cubic Bezier [1, ...] segments!
    def _parse_cubism_seg_types(segs: list) -> list[tuple[int, float, float]]:
        out_segs: list[tuple[int, float, float]] = []
        idx_s = 2
        while idx_s < len(segs):
            st = int(segs[idx_s])
            if st == 1 and idx_s + 6 < len(segs):
                out_segs.append((1, float(segs[idx_s + 5]), float(segs[idx_s + 6])))
                idx_s += 7
            elif idx_s + 2 < len(segs):
                out_segs.append((st, float(segs[idx_s + 1]), float(segs[idx_s + 2])))
                idx_s += 3
            else:
                break
        return out_segs

    sc06_1004 = json.loads((l2d_1004_dir / "motions" / "scene06.motion3.json").read_text(encoding="utf-8"))
    curves_1004 = {c["Id"]: _parse_cubism_seg_types(c["Segments"]) for c in sc06_1004["Curves"]}
    assert "ParamMan" in curves_1004
    assert any(st == 2 and abs(t1 - 1.667) < 0.01 and abs(v1 - 1.0) < 1e-4 for st, t1, v1 in curves_1004["ParamMan"])

    sc06_1031 = json.loads((l2d_dir / "motions" / "scene06.motion3.json").read_text(encoding="utf-8"))
    curves_1031 = {c["Id"]: _parse_cubism_seg_types(c["Segments"]) for c in sc06_1031["Curves"]}
    assert "ParamPenisSwitch2" in curves_1031
    assert any(st == 2 and abs(v1 - 1.0) < 1e-4 for st, _, v1 in curves_1031["ParamPenisSwitch2"])
    assert "ParamAngleY" in curves_1031
    assert sum(1 for st, _, _ in curves_1031["ParamAngleY"] if st == 1) >= 10
    assert sum(1 for st, _, _ in curves_1031["ParamAngleY"] if st == 2) == 0

    # 3. Multi-texture Live2D `l2d_1001041002` (`main:64`): strictly `texture_00`, `texture_01` (no Bg / LightMap / Emission hijack!)
    m3_1001_url = extract_live2d(acc, shared_dir, "1001041002")
    m3_1001_doc = json.loads((shared_dir / m3_1001_url.removeprefix("/data/shared/")).read_text(encoding="utf-8"))
    assert m3_1001_doc["FileReferences"]["Textures"] == [
        "textures/texture_00.png",
        "textures/texture_01.png",
    ]
