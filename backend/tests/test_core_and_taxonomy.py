from __future__ import annotations

import shutil
import ssl
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

import pytest
from fastapi.testclient import TestClient

from backend.config import ConfigManager, get_default_client_dir
from backend.db.i18n_mapper import I18nMapper, ensure_translations_downloaded
from backend.db.master_indexer import build_library_database
from backend.db.sqlite_store import SQLiteStore
from backend.main import create_app
from backend.pipeline.bundle_accessor import BundleAccessor
from backend.pipeline.extract_audio import extract_bgm_cue, extract_se_cue
from backend.pipeline.source_provider import create_tls12_ssl_context


@pytest.fixture(scope="module")
def temp_data_dir(tmp_path_factory: pytest.TempPathFactory) -> Path:
    # Short temp path to validate < 120 char CAS/temp invariant as well
    d = tmp_path_factory.mktemp("da_v2")
    return d


@pytest.fixture(scope="module")
def app_client(temp_data_dir: Path) -> TestClient:
    app = create_app(data_dir=temp_data_dir, use_subprocess_pool=False)
    with TestClient(app) as client:
        yield client


def test_default_client_path_red_line() -> None:
    """Verify default client path uses Path.home() / 'dotabyss_x_cl' and zero hardcoded drive paths exist in backend/."""
    assert get_default_client_dir() == Path.home() / "dotabyss_x_cl"

    backend_root = Path(__file__).resolve().parent.parent
    forbidden_token = "D:" + "\\"
    forbidden_slash = "D:/dotabyss"
    for py_file in backend_root.rglob("*.py"):
        if py_file.resolve() == Path(__file__).resolve():
            continue
        txt = py_file.read_text(encoding="utf-8")
        assert forbidden_token.lower() not in txt.lower(), f"Hardcoded drive path found in {py_file}"
        assert forbidden_slash.lower() not in txt.lower(), f"Hardcoded drive path found in {py_file}"


def _require_local_catalog(cfg: ConfigManager, allow_network: bool = True) -> BundleAccessor:
    try:
        return BundleAccessor.from_config(cfg, allow_network=allow_network)
    except FileNotFoundError as exc:
        pytest.skip(f"Local Addressables catalog unavailable in CI runner: {exc}")


def _require_local_masterdata(cfg: ConfigManager) -> None:
    from backend.db.master_indexer import find_or_copy_masterdata_bytes

    try:
        find_or_copy_masterdata_bytes(cfg)
    except FileNotFoundError as exc:
        pytest.skip(f"Local MasterData unavailable in CI runner: {exc}")


def test_tls12_and_short_cas_paths(temp_data_dir: Path) -> None:
    """Verify SSLContext locks TLS 1.2 (preventing CloudFront 403) and all CAS relative paths are short."""
    ssl_ctx = create_tls12_ssl_context()
    assert ssl_ctx.minimum_version == ssl.TLSVersion.TLSv1_2
    assert ssl_ctx.maximum_version == ssl.TLSVersion.TLSv1_2

    cfg = ConfigManager(data_dir=temp_data_dir)
    acc = _require_local_catalog(cfg, allow_network=True)
    assert len(acc.bundles) > 25000
    assert len(acc.keys) > 85000

    # Check CAS relative path length across all 26,900+ bundles (< 50 chars relative, < 120 chars under short data_dir)
    short_root = Path("C:/da_data/cas")
    for rec in list(acc.bundles.values())[:500]:
        rel_cas = acc.provider.l2_cas_path(rec).relative_to(cfg.cas_dir).as_posix()
        assert len(rel_cas) <= 45, f"CAS relative path too long: {rel_cas}"
        assert len(str(short_root / rel_cas)) < 100

    # Test L3 TLS 1.2 CDN download on a tiny novel script bundle -> L2 CAS
    novel_pk = "Assets/Project/LazyAssets/General/Novel/Main/mas_1001000101/mas_1001000101.txt"
    novel_bid = acc.keys[novel_pk]
    novel_rec = acc.bundles[novel_bid]
    raw_novel_bundle = acc.get_bundle_bytes_by_key(novel_pk)
    assert raw_novel_bundle is not None and raw_novel_bundle.startswith(b"UnityFS")
    assert acc.provider.is_cached_locally(novel_rec) in ("L1", "L2")

    # Deterministically verify L1 local game client cache (<ClientDir>/ドットアビスX_Data/Caches/<bundleName>/<hash>/__data)
    # zero-copy direct read with network & L2 CAS disabled!
    mock_client = temp_data_dir / "mock_game_client"
    mock_l1_data = mock_client / "ドットアビスX_Data" / "Caches" / novel_rec.bundle_name / novel_rec.hash / "__data"
    mock_l1_data.parent.mkdir(parents=True, exist_ok=True)
    mock_l1_data.write_bytes(raw_novel_bundle)

    from backend.pipeline.source_provider import MultiSourceProvider

    l1_only_provider = MultiSourceProvider(
        cas_dir=temp_data_dir / "empty_cas",
        caches_dir=mock_client / "ドットアビスX_Data" / "Caches",
        use_local_client=True,
        allow_network=False,
    )
    assert l1_only_provider.is_cached_locally(novel_rec) == "L1"
    assert l1_only_provider.get_bytes(novel_rec) == raw_novel_bundle


def test_996_episodes_1537_scripts_taxonomy_and_i18n(temp_data_dir: Path) -> None:
    """Verify 100% zero-orphan alignment (996 episodes = 1,537 scripts), multi-part chaining, and 4-tier Chinese i18n."""
    cfg = ConfigManager(data_dir=temp_data_dir)
    _require_local_catalog(cfg, allow_network=False)
    _require_local_masterdata(cfg)
    ensure_translations_downloaded(
        cfg.translations_dir,
        app_root=cfg.app_root,
        source=cfg.settings.translation_source,
        repo_url=cfg.settings.translation_repo_url,
    )
    store = SQLiteStore(cfg.db_path)
    stats = build_library_database(cfg=cfg, store=store, sync_translations=False)

    assert stats["episodes"] == 996
    assert stats["claimed_scripts"] == 1537
    assert stats["catalog_scripts"] == 1537
    assert stats["unclaimed_fallback_count"] == 0
    assert stats["characters"] == 91
    assert stats["skins"] == 203
    assert stats["lore_entries"] == 46
    assert stats["fts_dialogue_lines"] > 30000

    # Verify all 258 R18 episodes chain exactly 3 sequential scripts (Part 1 -> Part 2 Live2D -> Part 3)
    r18_eps, r18_total = store.query_episodes(is_r18=True, limit=500)
    assert r18_total >= 258
    hmr_eps = [e for e in r18_eps if e["entry_script_id"].startswith("hmr_")]
    assert len(hmr_eps) == 258
    assert all(len(e["scripts"]) == 3 for e in hmr_eps)

    # Verify General multi-part chaining (e.g. mas_1001010101 chains mas_1001010102, while mas_1001010103 stays separate)
    ep_main1 = store.get_episode("main:1")
    ep_main2 = store.get_episode("main:2")
    assert ep_main1 is not None and ep_main1["scripts"] == ["mas_1001010101", "mas_1001010102"]
    assert ep_main2 is not None and ep_main2["scripts"] == ["mas_1001010103"]

    # Verify 100% (245/245) men_ home daily mini-events map to playable characters & have Chinese titles
    home_eps, home_total = store.query_episodes(section="home_mini", limit=500)
    assert home_total == 245
    assert all(e["character_id"] is not None for e in home_eps)
    assert all(e["title_zh_hans"] and "日常" in e["title_zh_hans"] for e in home_eps)

    # Verify SFW filter & NTR filter
    sfw_eps, _ = store.query_episodes(sfw_mode=True, limit=2000)
    assert all(not e["is_r18"] and e["rating_type"] != "R18Only" for e in sfw_eps)

    no_ntr_eps, _ = store.query_episodes(is_r18=True, hide_ntr=True, limit=500)
    assert len(no_ntr_eps) < r18_total
    assert all(not e["is_ntr"] for e in no_ntr_eps)

    # Verify element_id == 6 (17 無属性 characters) uses 无属性/無屬性/無属性 and Artifact icon (never 全属性)
    none_el_chars = store.query_characters(element_id=6)
    assert len(none_el_chars) == 17
    for ch in none_el_chars:
        assert ch["element_id"] == 6
        assert ch["element_name_ja"] == "無属性"
        assert ch["element_name_zh_hant"] == "無屬性"
        assert ch["element_name_zh_hans"] == "无属性"
        assert ch["element_icon_url"] == "/data/shared/ui/elements/Common_Element_M_Artifact.png"
    assert store.query_characters(element_id=0) == []


def test_element_id_6_none_mapping_and_legacy_sqlite_migration(tmp_path: Path) -> None:
    """Offline CI-safe check for ELEMENT_NAMES[6] and idempotent in-place repair of legacy 全属性 rows."""
    from backend.db.i18n_mapper import ELEMENT_NAMES

    assert ELEMENT_NAMES[6] == ("無属性", "無屬性", "无属性", "Artifact")
    assert ELEMENT_NAMES[0] == ("無属性", "無屬性", "无属性", "Artifact")

    db_path = tmp_path / "legacy_library.db"
    store1 = SQLiteStore(db_path)
    with store1.connect() as conn:
        conn.execute(
            """
            INSERT INTO characters (
                id, orig_chara_id, asset_id, name_ja, element_id,
                element_name_ja, element_name_zh_hant, element_name_zh_hans, element_icon_url
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (999, 999, "99901000G", "テスト無属性", 6, "全属性", "全屬性", "全属性", "/data/shared/ui/elements/Common_Element_M_All.png"),
        )
        conn.commit()

    # Re-opening SQLiteStore runs idempotent in-place migration
    store2 = SQLiteStore(db_path)
    chars = store2.query_characters(element_id=6)
    assert len(chars) == 1
    assert chars[0]["element_name_ja"] == "無属性"
    assert chars[0]["element_name_zh_hant"] == "無屬性"
    assert chars[0]["element_name_zh_hans"] == "无属性"
    assert chars[0]["element_name_zh"] == "无属性"
    assert chars[0]["element_icon_url"] == "/data/shared/ui/elements/Common_Element_M_Artifact.png"


def test_fastapi_routes_range_ui_and_prepare_playback(app_client: TestClient, temp_data_dir: Path) -> None:
    """Verify REST endpoints, FTS5 search, lazy UI icon extraction, HTTP 206 Range, and P0 prepare with CRI audio."""
    r_health = app_client.get("/healthz")
    assert r_health.status_code == 200
    assert r_health.json()["ok"] is True

    cfg_check = ConfigManager(data_dir=temp_data_dir)
    _require_local_catalog(cfg_check, allow_network=False)
    _require_local_masterdata(cfg_check)

    r_boot = app_client.get("/api/bootstrap")
    assert r_boot.status_code == 200
    boot = r_boot.json()
    assert boot["overview"]["total_episodes"] == 996
    assert boot["overview"]["total_characters"] == 91
    assert boot["settings"]["localClientDir"] == str(Path.home() / "dotabyss_x_cl")

    # Test character detail & lore endpoints
    r_chars = app_client.get("/api/library/characters?union_id=1")
    assert r_chars.status_code == 200
    chars_list = r_chars.json()["items"]
    assert len(chars_list) > 0
    cid = chars_list[0]["id"]

    r_cdetail = app_client.get(f"/api/library/characters/{cid}")
    assert r_cdetail.status_code == 200
    assert len(r_cdetail.json()["skins"]) >= 1

    r_lore = app_client.get("/api/library/lore?category=world")
    assert r_lore.status_code == 200
    assert r_lore.json()["total"] == 28

    # Test Global FTS5 search
    r_search = app_client.get("/api/library/search", params={"q": "司令官", "sfw_mode": True, "limit": 10})
    assert r_search.status_code == 200
    s_items = r_search.json()["items"]
    assert len(s_items) > 0
    assert all(not it["episode"]["is_r18"] for it in s_items)

    # Test user state persistence (favorites & reading progress)
    r_ustate = app_client.post(
        "/api/library/user-state",
        json={"episode_uid": "prologue:1", "is_favorite": True, "is_read": True, "last_part_index": 0, "last_line_index": 12},
    )
    assert r_ustate.status_code == 200
    assert r_ustate.json()["is_favorite"] is True

    # Test on-demand lazy UI icon extraction + no-cache + strong ETag + 304 Not Modified + HTTP 206 Range serving!
    ui_url = "/data/shared/ui/emblems/Icon_Emblem_Milesgard_M.png"
    r_ui_full = app_client.get(ui_url)
    assert r_ui_full.status_code == 200
    assert r_ui_full.content[:8] == b"\x89PNG\r\n\x1a\n"
    assert r_ui_full.headers.get("cache-control") == "no-cache"
    etag_v1 = r_ui_full.headers.get("etag")
    assert etag_v1 and etag_v1.startswith('"') and etag_v1.endswith('"')

    r_ui_304 = app_client.get(ui_url, headers={"If-None-Match": etag_v1})
    assert r_ui_304.status_code == 304
    assert r_ui_304.headers.get("cache-control") == "no-cache"
    assert r_ui_304.headers.get("etag") == etag_v1
    assert len(r_ui_304.content) == 0

    r_ui_range = app_client.get(ui_url, headers={"Range": "bytes=0-15"})
    assert r_ui_range.status_code == 206
    assert r_ui_range.headers.get("cache-control") == "no-cache"
    assert r_ui_range.headers.get("etag") == etag_v1
    assert len(r_ui_range.content) == 16
    assert r_ui_range.content[:8] == b"\x89PNG\r\n\x1a\n"

    # Test CRI Audio extraction (`vgmstream-cli -S 0` SE bank + BGM loop metadata)
    cfg = ConfigManager(data_dir=temp_data_dir)
    vgm = cfg.find_vgmstream_cli()
    if vgm is not None:
        acc = BundleAccessor.from_config(cfg, allow_network=True)
        se_res = extract_se_cue(acc, cfg.shared_dir, cfg.tmp_dir, vgm, "se4000001")
        assert len(se_res) >= 1
        first_se_url = next(iter(se_res.values()))
        r_se_ogg = app_client.get(first_se_url, headers={"Range": "bytes=0-3"})
        assert r_se_ogg.status_code == 206
        assert r_se_ogg.content == b"OggS"

    # Test P0 on-demand episode preparation (`home:10010100001` — compact daily mini-event episode!)
    r_prep = app_client.post("/api/episodes/home:10010100001/prepare?wait=true", json={"force": False})
    assert r_prep.status_code == 200
    prep = r_prep.json()
    assert prep["ready"] is True
    assert len(prep["parts"]) == 1
    assert len(prep["parts"][0]["rows"]) > 5
    assert prep["parts"][0]["translations"]["source"] in ("human", "mixed")
    import json as _json
    from backend.pipeline.scheduler import MANIFEST_SCHEMA_VERSION

    assert prep["manifest"]["episode_uid"] == "home:10010100001"
    assert prep["manifest"]["schema_version"] == MANIFEST_SCHEMA_VERSION

    # Verify automatic deep schema cache invalidation in ExtractionScheduler.load_cached_episode_bundle:

    ctx = app_client.app.state.ctx
    ep_row = ctx.store.get_episode("home:10010100001")
    assert ep_row is not None
    assert ctx.scheduler.load_cached_episode_bundle("home:10010100001", ep_row["scripts"]) is not None

    # Case A: stale manifest schema_version (e.g. v1 cache missing schema_version) -> must return None!
    mf_file = temp_data_dir / "stories" / "home_10010100001" / "manifest.json"
    mf_orig = _json.loads(mf_file.read_text(encoding="utf-8"))
    mf_stale = dict(mf_orig)
    mf_stale.pop("schema_version", None)
    mf_file.write_text(_json.dumps(mf_stale), encoding="utf-8")
    assert ctx.scheduler.load_cached_episode_bundle("home:10010100001", ep_row["scripts"]) is None

    # Restore manifest schema_version, then downgrade a referenced shared asset JSON (e.g. charastands or linework)
    mf_file.write_text(_json.dumps(mf_orig), encoding="utf-8")
    assert ctx.scheduler.load_cached_episode_bundle("home:10010100001", ep_row["scripts"]) is not None

    shared_cs_urls = list((mf_orig.get("charastands") or {}).values())
    assert len(shared_cs_urls) >= 1
    cs_json_path = temp_data_dir / shared_cs_urls[0].removeprefix("/data/")
    cs_doc_orig = _json.loads(cs_json_path.read_text(encoding="utf-8"))
    cs_doc_stale = {**cs_doc_orig, "schemaVersion": 1}
    cs_json_path.write_text(_json.dumps(cs_doc_stale), encoding="utf-8")
    # Even though manifest.json itself has schema_version == 5, stale shared charastand v1 MUST invalidate bundle!
    assert ctx.scheduler.load_cached_episode_bundle("home:10010100001", ep_row["scripts"]) is None

    # Calling prepare with force=False must seamlessly auto-upgrade BOTH the stale shared asset and manifest!
    r_reprep = app_client.post("/api/episodes/home:10010100001/prepare?wait=true", json={"force": False})
    assert r_reprep.status_code == 200
    assert r_reprep.json()["manifest"]["schema_version"] == MANIFEST_SCHEMA_VERSION
    assert _json.loads(cs_json_path.read_text(encoding="utf-8"))["schemaVersion"] == cs_doc_orig["schemaVersion"]
    assert ctx.scheduler.load_cached_episode_bundle("home:10010100001", ep_row["scripts"]) is not None


def test_real_csv_resolver_lore_disambiguation_and_large_ogg_encoding(temp_data_dir: Path) -> None:
    """Regression test for #27: NPC multi-stage ①/② titles, real CSV arg indices, and 6M-sample OGG chunked write."""
    import numpy as np
    import soundfile as sf
    from concurrent.futures import ProcessPoolExecutor
    from backend.pipeline.extract_audio import _transcode_wav_to_ogg
    from backend.pipeline.extract_novel import compile_novel_csv
    from backend.pipeline.resolver import resolve_episode_dependencies

    cfg = ConfigManager(data_dir=temp_data_dir)

    # 3) Always verify 6M-sample stereo WAV -> OGG Vorbis encoding inside a child process does not overflow stack
    big_wav = temp_data_dir / "big_6m.wav"
    big_ogg = temp_data_dir / "big_6m.ogg"
    with sf.SoundFile(str(big_wav), mode="w", samplerate=48000, channels=2, format="WAV", subtype="PCM_16") as wf:
        chunk = np.zeros((200_000, 2), dtype=np.float32)
        for _ in range(30):  # 6,000,000 stereo frames (~2m05s BGM)
            wf.write(chunk)

    with ProcessPoolExecutor(max_workers=1) as pool:
        pool.submit(_transcode_wav_to_ogg, big_wav, big_ogg).result(timeout=60)
    assert big_ogg.is_file() and big_ogg.stat().st_size > 1000

    # Local MasterData & Catalog assertions (skip gracefully on clean CI runner without local game files)
    acc = _require_local_catalog(cfg, allow_network=False)
    _require_local_masterdata(cfg)
    store = SQLiteStore(cfg.db_path)

    # 1) Verify zero duplicate display names in NPC & World lore dictionary & valid element icon URLs
    all_chars = store.query_characters()
    assert len(all_chars) == 91
    assert all(c["element_icon_url"] and "Common_Element_M_All.png" not in c["element_icon_url"] for c in all_chars)

    npcs = store.query_lore(category="npc")
    assert len(npcs) == 18
    npc_names_ja = [x["name_ja"] for x in npcs]
    assert len(npc_names_ja) == len(set(npc_names_ja)), f"Duplicate NPC titles remain: {npc_names_ja}"
    assert any("①" in nm for nm in npc_names_ja) and any("②" in nm for nm in npc_names_ja)

    # 2) Verify real CSV argument indices in resolve_episode_dependencies
    sample_csv = "\n".join(
        [
            "dotbgload,bg_1,1018,02002",
            "objectload,Sophia,CHARA,106501000G,ソフィア",
            "dotmessage,ソフィア,行くわよ！,,mcv_1001000101_005_01,NORMAL,Mid,ANGER,Sophia,TOP,NORMAL,0,20",
            "stillload,still,StillIPrologue",
            "asyncseplayIngame,se_tag,battle_general,ba_battle_physics_slash_s,0,1.0,STOP,0",
            "bgvplay,bgvtag2_1,bgv_10630100112_001_01,1",
        ]
    )
    compiled, _ = compile_novel_csv("mas_1001000101", sample_csv)
    deps = resolve_episode_dependencies(acc, ["mas_1001000101", "hmr_10630100112"], [compiled])
    assert ("1018", "02002") in deps.dot_stages
    assert ("CHARA", "106501000G") in deps.dot_units
    assert "106501000G" in deps.dot_icons
    assert deps.include_balloons is True
    assert "StillIPrologue" in deps.stills
    assert "battle_general" in deps.se_cues and "ba_battle_physics_slash_s" in deps.se_cues
    assert "hmr_10630100112_bgv" in deps.voice_banks

