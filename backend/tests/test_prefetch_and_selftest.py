from __future__ import annotations

import json
import sys
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

import pytest
from fastapi.testclient import TestClient

from backend.config import ConfigManager
from backend.db.sqlite_store import SQLiteStore
from backend.main import create_app
from backend.pipeline.bundle_accessor import BundleAccessor
from backend.pipeline.extract_2d import STILL_SCHEMA_VERSION, extract_still
from backend.pipeline.extract_charastand import CHARASTAND_SCHEMA_VERSION, extract_charastand
from backend.pipeline.resolver import EpisodeDependencies, collect_episode_bundle_ids
from backend.pipeline.scheduler import ExtractionScheduler, MANIFEST_SCHEMA_VERSION, SseBroker
from backend.pipeline.source_provider import BundleRecord, MultiSourceProvider


class _FakeStreamResponse:
    def __init__(self, payload: bytes, status_code: int = 200) -> None:
        self._payload = payload
        self.status_code = status_code

    def raise_for_status(self) -> None:
        if self.status_code >= 400:
            raise RuntimeError(f"HTTP {self.status_code}")

    def iter_bytes(self, chunk_size: int = 131072) -> Iterator[bytes]:
        for i in range(0, len(self._payload), chunk_size):
            yield self._payload[i : i + chunk_size]


def _make_bundle(
    bid: int,
    *,
    name: str = "",
    rel: str = "",
    h: str = "",
    size: int = 0,
    deps: list[int] | None = None,
) -> BundleRecord:
    bname = name or f"bundle_{bid}"
    rpath = rel or f"remote/{bname}.bundle"
    bhash = h or f"{bid:032x}"
    return BundleRecord(
        id=bid,
        bundle_name=bname,
        remote_relative_path=rpath,
        url=f"https://cdn.example.invalid/{rpath}",
        hash=bhash,
        size=size,
        deps=list(deps or []),
    )


def test_ensure_cached_l1_l2_zero_ram_and_dedup(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """Verify L1/L2 skip, zero-RAM disk streaming in ensure_cached, dynamic pool sizing, and same-key dedup."""
    cas_dir = tmp_path / "cas"
    caches_dir = tmp_path / "client_caches"
    provider = MultiSourceProvider(
        cas_dir=cas_dir,
        caches_dir=caches_dir,
        use_local_client=True,
        allow_network=True,
        retries=0,
    )

    # 1. Dynamic connection pool sizing (`>= max(12, concurrency + 4)`)
    provider.configure_concurrency(24)
    assert provider._max_connections == 28
    provider.configure_concurrency(4)
    assert provider._max_connections == 12

    # 2. L1 client cache hit -> instant True, zero network, zero read_bytes()
    rec_l1 = _make_bundle(1, name="grp_l1", h="11111111111111111111111111111111", size=12)
    l1_file = caches_dir / rec_l1.bundle_name / rec_l1.hash / "__data"
    l1_file.parent.mkdir(parents=True, exist_ok=True)
    l1_file.write_bytes(b"0123456789ab")

    # 3. L2 CAS cache hit -> instant True, zero network, zero read_bytes()
    rec_l2 = _make_bundle(2, name="grp_l2", h="22222222222222222222222222222222", size=10)
    l2_file = provider.l2_cas_path(rec_l2)
    l2_file.parent.mkdir(parents=True, exist_ok=True)
    l2_file.write_bytes(b"abcdefghij")

    # 4. L3 network download with concurrent dedup & zero Path.read_bytes()
    rec_l3 = _make_bundle(3, name="grp_l3", h="33333333333333333333333333333333", size=16)
    payload_l3 = b"ZERO_RAM_PAYLOAD"

    lock = threading.Lock()
    stream_calls: list[str] = []

    class _FakeHttpClient:
        is_closed = False

        @contextmanager
        def stream(self, method: str, url: str, headers: dict[str, str] | None = None) -> Iterator[_FakeStreamResponse]:
            with lock:
                stream_calls.append(url)
            time.sleep(0.08)
            yield _FakeStreamResponse(payload_l3, status_code=200)

        def close(self) -> None:
            self.is_closed = True

    monkeypatch.setattr(provider, "_get_http_client", lambda: _FakeHttpClient())
    monkeypatch.setattr(
        Path,
        "read_bytes",
        lambda self: (_ for _ in ()).throw(AssertionError("ensure_cached must never read bundle bytes into RAM!")),
    )

    assert provider.ensure_cached(rec_l1) is True
    assert provider.ensure_cached(rec_l2) is True
    assert stream_calls == []

    # 6 concurrent threads requesting the same uncached L3 key -> exactly 1 HTTP stream call!
    results: list[bool] = []
    barrier = threading.Barrier(6)

    def _worker() -> None:
        barrier.wait()
        results.append(provider.ensure_cached(rec_l3))

    threads = [threading.Thread(target=_worker) for _ in range(6)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=5.0)

    assert results == [True] * 6
    assert len(stream_calls) == 1
    assert provider.l2_cas_path(rec_l3).is_file()
    assert provider.l2_cas_path(rec_l3).stat().st_size == len(payload_l3)

    # 5. Offline provider returns False cleanly on uncached key
    offline = MultiSourceProvider(cas_dir=cas_dir, allow_network=False)
    rec_missing = _make_bundle(99, size=5)
    assert offline.ensure_cached(rec_missing) is False


def test_prefetch_bundles_transitive_deps_parallelism_fault_tolerance_and_cancel(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """Verify BFS transitive deps, genuine multi-thread concurrency, single-failure isolation, and cancel_check."""
    cas_dir = tmp_path / "cas"
    provider = MultiSourceProvider(cas_dir=cas_dir, use_local_client=False, allow_network=True, retries=0)

    # Transitive chain: 1 -> 2 -> 3; parallel siblings: 4, 5, 6, 7; pre-cached: 8; failing: 9
    bundles: dict[int, BundleRecord] = {
        1: _make_bundle(1, deps=[2], size=8),
        2: _make_bundle(2, deps=[3], size=8),
        3: _make_bundle(3, deps=[1], size=8),  # cycle-safe!
        4: _make_bundle(4, size=8),
        5: _make_bundle(5, size=8),
        6: _make_bundle(6, size=8),
        7: _make_bundle(7, size=8),
        8: _make_bundle(8, size=8),
        9: _make_bundle(9, size=8),
    }
    # Pre-seed bundle 8 in L2 CAS
    p8 = provider.l2_cas_path(bundles[8])
    p8.parent.mkdir(parents=True, exist_ok=True)
    p8.write_bytes(b"CACHED_8")

    state_lock = threading.Lock()
    in_flight = 0
    peak_in_flight = 0
    fetched_urls: list[str] = []

    class _ParallelFakeClient:
        is_closed = False

        @contextmanager
        def stream(self, method: str, url: str, headers: dict[str, str] | None = None) -> Iterator[_FakeStreamResponse]:
            nonlocal in_flight, peak_in_flight
            with state_lock:
                in_flight += 1
                peak_in_flight = max(peak_in_flight, in_flight)
                fetched_urls.append(url)
            try:
                time.sleep(0.06)
                if "bundle_9" in url:
                    yield _FakeStreamResponse(b"", status_code=500)
                else:
                    yield _FakeStreamResponse(b"12345678", status_code=200)
            finally:
                with state_lock:
                    in_flight -= 1

    monkeypatch.setattr(provider, "_get_http_client", lambda: _ParallelFakeClient())
    accessor = BundleAccessor(bundles=bundles, keys={}, provider=provider, download_concurrency=4)

    stats = accessor.prefetch_bundles([1, 4, 5, 6, 7, 8, 9], include_deps=True, max_workers=4)
    assert stats["total"] == 9  # 7 requested + transitive 2 & 3
    assert stats["cached"] == 1  # bundle 8 skipped
    assert stats["downloaded"] == 7  # 1, 2, 3, 4, 5, 6, 7
    assert stats["failed"] == 1  # bundle 9 failed without interrupting others
    assert stats["cancelled"] == 0
    assert peak_in_flight >= 3, f"Expected true multi-thread concurrency, got peak_in_flight={peak_in_flight}"
    assert not any("bundle_8" in u for u in fetched_urls)
    for ok_id in (1, 2, 3, 4, 5, 6, 7):
        assert provider.is_cached_locally(bundles[ok_id]) == "L2"

    # Now verify `cancel_check` halts a larger queue promptly
    many_bundles = {100 + i: _make_bundle(100 + i, size=8) for i in range(20)}
    cancel_flag = False
    cancel_calls = 0

    class _SlowCancelClient:
        is_closed = False

        @contextmanager
        def stream(self, method: str, url: str, headers: dict[str, str] | None = None) -> Iterator[_FakeStreamResponse]:
            nonlocal cancel_flag, cancel_calls
            with state_lock:
                cancel_calls += 1
                if cancel_calls >= 2:
                    cancel_flag = True
            time.sleep(0.05)
            yield _FakeStreamResponse(b"12345678", status_code=200)

    provider2 = MultiSourceProvider(cas_dir=tmp_path / "cas2", use_local_client=False, allow_network=True, retries=0)
    monkeypatch.setattr(provider2, "_get_http_client", lambda: _SlowCancelClient())
    accessor2 = BundleAccessor(bundles=many_bundles, keys={}, provider=provider2, download_concurrency=2)

    c_stats = accessor2.prefetch_bundles(
        many_bundles.keys(),
        include_deps=False,
        max_workers=2,
        cancel_check=lambda: cancel_flag,
    )
    assert c_stats["cancelled"] >= 10
    assert cancel_calls < 8


def test_collect_episode_bundle_ids_covers_visual_audio_and_key_deps(tmp_path: Path) -> None:
    """Verify collect_episode_bundle_ids resolves all 2D/CharaStand/Live2D/Dot3D/CRI Audio keys + key_deps."""
    provider = MultiSourceProvider(cas_dir=tmp_path / "cas", use_local_client=False, allow_network=False)
    bundles = {bid: _make_bundle(bid) for bid in range(1, 25)}
    # AWB streaming bundles discovered by remote_relative_path
    bundles[20] = _make_bundle(20, rel="cri/mas_1001000101.awb")
    bundles[21] = _make_bundle(21, rel="cri/bgm0001.awb")
    bundles[22] = _make_bundle(22, rel="cri/se001.awb")

    keys = {
        "Assets/Project/LazyAssets/General/UI/BG/Novel/abg100.png": 1,
        "Assets/Project/LazyAssets/General/Icon/Item/Item_5.png": 2,
        "Assets/Project/LazyAssets/General/Novel/EventStills/Prefabs/Still01.prefab": 3,
        "Assets/Project/LazyAssets/General/Novel/Transition/Textures/Rule01.png": 4,
        "Assets/Project/LazyAssets/General/Effects/Novel/FxFlash.prefab": 5,
        "Assets/Project/LazyAssets/General/UI/SceneUI/NovelUI/Prefabs/NovelLineWork.prefab": 6,
        "Assets/Project/LazyAssets/R18-Only/CharaStand/Novel/Prefabs/G/CharaStand1001G.prefab": 7,
        "Assets/Project/LazyAssets/General/Common/Novel/Animator/Pose00.anim": 8,
        "Assets/Project/LazyAssets/General/UI/Emotion/CharaStand/Prefabs/Emo_Sweat.prefab": 9,
        "Assets/Project/LazyAssets/R18-Only/Novel/MainChara/hmr_10010100012/l2d_10010100012/model.prefab": 10,
        "Assets/Project/LazyAssets/General/Ingame/StageAssets/101/Prefabs/StageA.prefab": 11,
        "Assets/Project/LazyAssets/General/Novel/StageAssets/CampFire/Prefabs/CampFire.prefab": 12,
        "Assets/Project/LazyAssets/General/Novel/StageObjects/Chair01.prefab": 13,
        "Assets/Project/LazyAssets/General/Effects/Novel/DotDust.prefab": 14,
        "Assets/Project/LazyAssets/General/Novel/Spine/Chara/Unit1001/Chara1001.prefab": 15,
        "Assets/Project/LazyAssets/General/UI/Emotion/SD/Prefabs/SdEmo_Happy.prefab": 16,
        "Assets/Project/LazyAssets/General/Novel/DotNovelCharaIcon/Prefabs/DotNovelCharaIcon1001.prefab": 17,
        "Assets/Project/LazyAssets/General/UI/SceneUI/NovelUI/Prefabs/DotNovelWorldUIBalloon.prefab": 18,
        "Assets/Project/LazyAssets/General/Sound/Cri/mas_1001000101.acb": 19,
        "Assets/Project/LazyAssets/General/Sound/Cri/se001.acb": 23,
    }
    key_deps = {
        "Assets/Project/LazyAssets/General/Novel/EventStills/Prefabs/Still01.prefab": [24],
    }

    accessor = BundleAccessor(bundles=bundles, keys=keys, key_deps=key_deps, provider=provider)
    deps = EpisodeDependencies(
        backgrounds=["abg100"],
        subimages=["Icon/Item/Item_5"],
        stills=["Still01"],
        transitions=["Rule01"],
        effects2d=["FxFlash"],
        charastands=["1001G"],
        emotions2d=["Sweat"],
        live2d_models=["hmr_10010100012"],
        dot_stages=[("101", "StageA")],
        dot_assets=["CampFire"],
        dot_objects=["Chair01"],
        dot_prefabs=["Effects/Novel/DotDust"],
        dot_units=[("CHARA", "1001")],
        dot_emos=["Happy"],
        dot_icons=["1001"],
        include_balloons=True,
        voice_banks=["mas_1001000101"],
        bgm_cues=["bgm0001"],
        se_cues=["se001_hit"],
    )

    bids = collect_episode_bundle_ids(accessor, deps)
    assert len(bids) == len(set(bids))
    assert set(bids) == set(range(1, 25))


def test_build9_empty_cache_self_healing_and_download_concurrency_api(tmp_path: Path) -> None:
    """Verify build-9 corrupt empty still/charastand caches auto-heal, schema bump works, and downloadConcurrency API hot-updates."""
    data_dir = tmp_path / "heal_data"
    cfg = ConfigManager(data_dir=data_dir)
    shared = cfg.shared_dir
    provider = MultiSourceProvider(cas_dir=cfg.cas_dir, use_local_client=False, allow_network=False)

    # 1. Corrupt empty `still.json` (build-9 missing fmod_toolkit artifact) must NOT be treated as valid cache
    empty_still_dir = shared / "stills" / "stillbroken"
    empty_still_dir.mkdir(parents=True, exist_ok=True)
    empty_still_path = empty_still_dir / "still.json"
    empty_still_path.write_text(
        json.dumps({"schemaVersion": STILL_SCHEMA_VERSION, "id": "StillBroken", "layers": [], "states": {"0": []}}),
        encoding="utf-8",
    )
    empty_acc = BundleAccessor(bundles={}, keys={}, provider=provider)
    with pytest.raises(KeyError):
        extract_still(empty_acc, shared, "StillBroken", force=False)

    # Healthy `still.json` with layers hits cache cleanly
    empty_still_path.write_text(
        json.dumps(
            {
                "schemaVersion": STILL_SCHEMA_VERSION,
                "id": "StillBroken",
                "layers": [{"name": "bg", "url": "/data/shared/stills/stillbroken/layers/bg.webp"}],
                "states": {"0": ["bg"]},
            }
        ),
        encoding="utf-8",
    )
    assert extract_still(empty_acc, shared, "StillBroken", force=False) == "/data/shared/stills/stillbroken/still.json"

    # 2. Corrupt empty `charastand` `manifest.json` must NOT hit cache
    cs_key = "Assets/Project/LazyAssets/General/CharaStand/Novel/Prefabs/G/CharaStand9999G.prefab"
    cs_acc = BundleAccessor(bundles={1: _make_bundle(1)}, keys={cs_key: 1}, provider=provider)
    cs_dir = shared / "charastands" / "9999g"
    cs_dir.mkdir(parents=True, exist_ok=True)
    cs_mf = cs_dir / "manifest.json"
    cs_mf.write_text(
        json.dumps(
            {
                "schemaVersion": CHARASTAND_SCHEMA_VERSION,
                "baseLayers": [],
                "faces": {},
                "backLayers": [],
                "frontLayers": [],
            }
        ),
        encoding="utf-8",
    )
    # Because layers are empty, extract_charastand tries to load bundle 1 (network disabled -> FileNotFoundError)
    with pytest.raises(FileNotFoundError):
        extract_charastand(cs_acc, shared, "9999G", force=False)

    # Healthy manifest with faces hits cache immediately without touching bundle 1
    cs_mf.write_text(
        json.dumps(
            {
                "schemaVersion": CHARASTAND_SCHEMA_VERSION,
                "baseLayers": [{"url": "/data/shared/charastands/9999g/body.webp"}],
                "faces": {},
                "backLayers": [],
                "frontLayers": [],
            }
        ),
        encoding="utf-8",
    )
    assert extract_charastand(cs_acc, shared, "9999G", force=False) == "/data/shared/charastands/9999g/manifest.json"

    # 3. Scheduler schema version bumped to 6 & rejects old v5 or empty-layer manifests
    assert MANIFEST_SCHEMA_VERSION == 6
    sched = ExtractionScheduler(cfg=cfg, store=SQLiteStore(cfg.db_path), sse=SseBroker(), use_subprocess_pool=False)
    try:
        assert sched._is_manifest_cache_current({"schema_version": 5}) is False
        assert sched._is_manifest_cache_current({"schema_version": 6}) is True

        # Empty still.json rejected by _is_manifest_cache_current
        empty_still_path.write_text(
            json.dumps({"schemaVersion": STILL_SCHEMA_VERSION, "id": "StillBroken", "layers": []}),
            encoding="utf-8",
        )
        assert (
            sched._is_manifest_cache_current(
                {"schema_version": 6, "stills": {"StillBroken": "/data/shared/stills/stillbroken/still.json"}}
            )
            is False
        )
    finally:
        sched.shutdown()

    # 4. API exposes `downloadConcurrency` and updates live settings cleanly
    app = create_app(data_dir=tmp_path / "api_conc_data", use_subprocess_pool=False)
    with TestClient(app) as client:
        r0 = client.get("/api/settings")
        assert r0.status_code == 200
        assert r0.json()["downloadConcurrency"] == 8
        assert r0.json()["download_concurrency"] == 8

        r1 = client.put("/api/settings", json={"downloadConcurrency": 16})
        assert r1.status_code == 200
        assert r1.json()["downloadConcurrency"] == 16
        assert r1.json()["download_concurrency"] == 16


def test_backend_run_self_test_decodes_textures_and_native_libs() -> None:
    """Verify run_self_test() validates fmod_toolkit, BC7/DXT5/ASTC decoding, PNG/WEBP encoding, libsndfile, and OpenCC."""
    from backend.main import run_self_test

    res = run_self_test()
    assert res.get("ok") is True
    assert set(res.get("decoded_formats") or []) >= {"BC7", "DXT5", "ASTC_RGBA_4x4"}
    assert res.get("opencc") == "簡體"
    assert bool(res.get("libsndfile"))
    assert bool(res.get("fmod_path"))


def test_r6_switch_to_online_locallow_copy_and_sync_fallback(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """[P0-A] Verify LocalLow .bin catalog auto-copies into meta/ and switching useLocalClient=False triggers fallback sync."""
    import backend.pipeline.bundle_accessor as bam
    import backend.api.routes_settings as rsm

    # 1. LocalLow `.bin` auto-caches into `cfg.meta_dir/` so toggling `use_local_client=False` never raises 500
    data_dir = tmp_path / "online_switch_data"
    locallow = tmp_path / "locallow"
    aa_dir = locallow / "com.unity.addressables"
    aa_dir.mkdir(parents=True, exist_ok=True)
    fake_bin = aa_dir / "catalog_test_15636.bin"
    fake_bin.write_bytes(b"FAKE_BINARY_CATALOG_PAYLOAD")

    cfg = ConfigManager(data_dir=data_dir)
    cfg.update_settings({"use_local_client": True, "locallow_dir": str(locallow)})

    monkeypatch.setattr(
        bam,
        "parse_binary_catalog_bytes",
        lambda buf, base_url="", profile="", asset_version="": ({}, {}, {}, {"assetVersion": asset_version}),
    )

    acc1 = BundleAccessor.from_config(cfg, allow_network=False)
    assert isinstance(acc1, BundleAccessor)
    copied_bin = cfg.meta_dir / fake_bin.name
    assert copied_bin.is_file()
    assert copied_bin.read_bytes() == b"FAKE_BINARY_CATALOG_PAYLOAD"
    assert (cfg.meta_dir / "maintenance.json").is_file()

    # Now switch to pure online mode (`use_local_client=False`): `resolved_locallow_dir()` is None, yet `from_config` succeeds!
    cfg.update_settings({"use_local_client": False})
    assert cfg.settings.resolved_locallow_dir() is None
    acc2 = BundleAccessor.from_config(cfg, allow_network=False)
    assert isinstance(acc2, BundleAccessor)

    # 2. If `meta/` had neither `catalog_index.json` nor `*.bin`, `PUT /api/settings {useLocalClient: false}` auto-invokes online sync fallback
    sync_calls: list[bool] = []
    monkeypatch.setattr(
        rsm,
        "run_dotabyss_sync_meta",
        lambda c, force_online=False: sync_calls.append(bool(force_online)),
    )
    app = create_app(data_dir=tmp_path / "fresh_online_fallback", use_subprocess_pool=False)
    with TestClient(app) as client:
        r = client.put("/api/settings", json={"useLocalClient": False})
        assert r.status_code == 200
        assert r.json()["useLocalClient"] is False
    assert sync_calls == [True]


def test_r6_build9_emotions2d_effects2d_dot_emo_balloons_self_healing(tmp_path: Path) -> None:
    """[P0-B] Verify corrupt empty emotions2d, effects2d/dot_stage, dot_emo, and dot_balloons caches auto-heal."""
    from backend.pipeline.extract_charastand import EMOTION2D_SCHEMA_VERSION, extract_emotion2d
    from backend.pipeline.extract_dot3d import (
        DOT_BALLOONS_SCHEMA_VERSION,
        DOT_EMO_SCHEMA_VERSION,
        DOT_SCENE_SCHEMA_VERSION,
        _extract_prefab_scene,
        _is_cached_prefab_scene_healthy,
        extract_dot_balloons,
        extract_dot_emo,
    )

    data_dir = tmp_path / "heal_all"
    cfg = ConfigManager(data_dir=data_dir)
    shared = cfg.shared_dir
    provider = MultiSourceProvider(cas_dir=cfg.cas_dir, use_local_client=False, allow_network=False)
    empty_acc = BundleAccessor(bundles={}, keys={}, provider=provider)
    sched = ExtractionScheduler(cfg=cfg, store=SQLiteStore(cfg.db_path), sse=SseBroker(), use_subprocess_pool=False)

    try:
        # 1. emotions2d empty `parts: []` rejected -> triggers re-extract (KeyError on empty accessor)
        e2_dir = shared / "emotions2d" / "shock"
        e2_dir.mkdir(parents=True, exist_ok=True)
        e2_json = e2_dir / "emotion.json"
        e2_json.write_text(
            json.dumps({"schemaVersion": EMOTION2D_SCHEMA_VERSION, "id": "Shock", "parts": []}),
            encoding="utf-8",
        )
        with pytest.raises(KeyError):
            extract_emotion2d(empty_acc, shared, "Shock", force=False)
        assert (
            sched._is_manifest_cache_current(
                {"schema_version": MANIFEST_SCHEMA_VERSION, "emotions2d": {"Shock": "/data/shared/emotions2d/shock/emotion.json"}}
            )
            is False
        )
        # Healthy emotions2d with real non-empty PNG hits cache
        (e2_dir / "part1.png").write_bytes(b"\x89PNG\r\n\x1a\nfake")
        e2_json.write_text(
            json.dumps(
                {
                    "schemaVersion": EMOTION2D_SCHEMA_VERSION,
                    "id": "Shock",
                    "parts": [{"name": "part1", "url": "/data/shared/emotions2d/shock/part1.png"}],
                }
            ),
            encoding="utf-8",
        )
        assert extract_emotion2d(empty_acc, shared, "Shock", force=False) == "/data/shared/emotions2d/shock/emotion.json"
        assert (
            sched._is_manifest_cache_current(
                {"schema_version": MANIFEST_SCHEMA_VERSION, "emotions2d": {"Shock": "/data/shared/emotions2d/shock/emotion.json"}}
            )
            is True
        )

        # 2. effects2d / dot_stage (`stage.json`): empty materials, untextured UnlitMap, or missing texture PNG all rejected
        fx_dir = shared / "effects2d" / "magic_orange"
        fx_dir.mkdir(parents=True, exist_ok=True)
        fx_json = fx_dir / "stage.json"
        fx_json.write_text(
            json.dumps({"schemaVersion": DOT_SCENE_SCHEMA_VERSION, "id": "magic", "materials": []}),
            encoding="utf-8",
        )
        assert _is_cached_prefab_scene_healthy(json.loads(fx_json.read_text(encoding="utf-8")), fx_dir) is False
        with pytest.raises(KeyError):
            _extract_prefab_scene(empty_acc, "missing.prefab", fx_dir, "magic", force=False)
        assert (
            sched._is_manifest_cache_current(
                {"schema_version": MANIFEST_SCHEMA_VERSION, "effects2d": {"magic": "/data/shared/effects2d/magic_orange/stage.json"}}
            )
            is False
        )

        # Material referencing a texture file that does NOT exist -> rejected
        fx_doc_missing_tex = {
            "schemaVersion": DOT_SCENE_SCHEMA_VERSION,
            "id": "magic",
            "materials": [{"shader": "MultiEffect", "textures": {"main": "circle.webp"}}],
        }
        fx_json.write_text(json.dumps(fx_doc_missing_tex), encoding="utf-8")
        assert _is_cached_prefab_scene_healthy(fx_doc_missing_tex, fx_dir) is False

        # Once texture file exists and is non-empty -> healthy cache hit!
        (fx_dir / "textures").mkdir(parents=True, exist_ok=True)
        (fx_dir / "textures" / "circle.webp").write_bytes(b"RIFF1234WEBP")
        assert _is_cached_prefab_scene_healthy(fx_doc_missing_tex, fx_dir) is True
        assert _extract_prefab_scene(empty_acc, "missing.prefab", fx_dir, "magic", force=False)["id"] == "magic"

        # 3. dot_emos (`emo.json`) empty / missing PNG rejected
        de_dir = shared / "dot_emos" / "happy"
        de_dir.mkdir(parents=True, exist_ok=True)
        (de_dir / "emo.json").write_text(
            json.dumps({"schemaVersion": DOT_EMO_SCHEMA_VERSION, "name": "Happy", "parts": []}),
            encoding="utf-8",
        )
        with pytest.raises(KeyError):
            extract_dot_emo(empty_acc, shared, "Happy", force=False)
        assert (
            sched._is_manifest_cache_current(
                {"schema_version": MANIFEST_SCHEMA_VERSION, "dot_emos": {"Happy": "/data/shared/dot_emos/happy/emo.json"}}
            )
            is False
        )

        # 4. dot_balloons (`balloons.json`) missing window baseUrl PNG rejected
        bl_dir = shared / "dot_balloons"
        bl_dir.mkdir(parents=True, exist_ok=True)
        (bl_dir / "balloons.json").write_text(
            json.dumps(
                {
                    "schemaVersion": DOT_BALLOONS_SCHEMA_VERSION,
                    "windows": {"NORMAL": {"baseUrl": "/data/shared/dot_balloons/normal.png"}},
                }
            ),
            encoding="utf-8",
        )
        with pytest.raises(KeyError):
            extract_dot_balloons(empty_acc, shared, force=False)
        (bl_dir / "normal.png").write_bytes(b"\x89PNG\r\n\x1a\nwin")
        assert extract_dot_balloons(empty_acc, shared, force=False)["schemaVersion"] == DOT_BALLOONS_SCHEMA_VERSION
    finally:
        sched.shutdown()


def test_r6_cross_process_cas_part_isolation_and_ui_pack_yield_cb(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """[P1-A/B] Verify isolated pid.tid.part prevents WinError 32 races & extract_ui_pack yield_cb yields without cancelling."""
    import os as _os
    from backend.pipeline.extract_2d import extract_ui_pack

    # 1. Cross-process CAS download simulation: 2 independent MultiSourceProviders racing on the SAME cas_path
    cas_dir = tmp_path / "shared_cas"
    rec = _make_bundle(77, name="shared_dep", h="77777777777777777777777777777777", size=12)
    payload = b"SHARED_BYTES"

    p1 = MultiSourceProvider(cas_dir=cas_dir, use_local_client=False, allow_network=True, retries=0)
    p2 = MultiSourceProvider(cas_dir=cas_dir, use_local_client=False, allow_network=True, retries=0)

    class _RaceClient:
        is_closed = False

        @contextmanager
        def stream(self, method: str, url: str, headers: dict[str, str] | None = None) -> Iterator[_FakeStreamResponse]:
            time.sleep(0.05)
            yield _FakeStreamResponse(payload, status_code=200)

    monkeypatch.setattr(p1, "_get_http_client", lambda: _RaceClient())
    monkeypatch.setattr(p2, "_get_http_client", lambda: _RaceClient())

    # Simulate Windows PermissionError on second concurrent os.replace AFTER first replace already succeeded
    real_replace = _os.replace
    replace_count = 0
    rep_lock = threading.Lock()

    def _flaky_replace(src: Any, dst: Any) -> None:
        nonlocal replace_count
        with rep_lock:
            replace_count += 1
            n = replace_count
        if n == 2 and Path(dst).is_file():
            raise PermissionError("Simulated Windows WinError 32 concurrent replace")
        real_replace(src, dst)

    monkeypatch.setattr(_os, "replace", _flaky_replace)

    b = threading.Barrier(2)
    outcomes: list[bool] = []

    def _run(prov: MultiSourceProvider) -> None:
        b.wait()
        outcomes.append(prov.ensure_cached(rec))

    t1 = threading.Thread(target=_run, args=(p1,))
    t2 = threading.Thread(target=_run, args=(p2,))
    t1.start()
    t2.start()
    t1.join(timeout=5.0)
    t2.join(timeout=5.0)

    assert outcomes == [True, True]
    cas_file = p1.l2_cas_path(rec)
    assert cas_file.is_file() and cas_file.read_bytes() == payload
    assert list(cas_file.parent.glob("*.part")) == []

    # 2. `extract_ui_pack` `yield_cb` pauses/yields cleanly without cancelling or skipping `pack_manifest.json`
    shared_ui = tmp_path / "ui_shared"
    ui_key = "Assets/Project/LazyAssets/General/Icon/Element/Elem_Fire.png"
    ui_acc = BundleAccessor(
        bundles={1: _make_bundle(1, size=4)},
        keys={ui_key: 1},
        provider=MultiSourceProvider(cas_dir=tmp_path / "ui_cas", use_local_client=False, allow_network=False),
    )
    yield_hits = 0

    def _on_yield() -> None:
        nonlocal yield_hits
        yield_hits += 1

    res_yield = extract_ui_pack(
        ui_acc,
        shared_ui,
        force=True,
        cancel_check=lambda: False,
        yield_cb=_on_yield,
    )
    assert yield_hits == 1
    assert res_yield["cancelled"] is False
    assert (shared_ui / "ui" / "pack_manifest.json").is_file()

    # When `cancel_check` returns True, extraction cancels cleanly and does NOT write `pack_manifest.json`
    shared_ui_cancel = tmp_path / "ui_shared_cancel"
    res_cancel = extract_ui_pack(
        ui_acc,
        shared_ui_cancel,
        force=True,
        cancel_check=lambda: True,
        yield_cb=_on_yield,
    )
    assert res_cancel["cancelled"] is True
    assert not (shared_ui_cancel / "ui" / "pack_manifest.json").exists()


