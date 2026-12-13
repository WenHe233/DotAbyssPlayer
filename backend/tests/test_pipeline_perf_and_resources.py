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
from backend.db.master_indexer import read_local_meta_versions, run_dotabyss_check_meta
from backend.db.sqlite_store import SQLiteStore
from backend.pipeline.bundle_accessor import BundleAccessor
from backend.pipeline.extract_2d import UI_PACK_SCHEMA_VERSION, extract_ui_pack
from backend.pipeline.scheduler import (
    ExtractionScheduler,
    JobState,
    SseBroker,
    clear_worker_runtime_cache,
    get_worker_runtime,
)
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


def _write_minimal_catalog(meta_dir: Path, keys: dict[str, int] | None = None, asset_ver: str = "15636") -> Path:
    meta_dir.mkdir(parents=True, exist_ok=True)
    keys = keys or {}
    bids = sorted(set(keys.values()))
    doc = {
        "profile": "windows-dmm-r18",
        "assetVersion": asset_ver,
        "catalogHash": "deadbeef",
        "baseUrl": "https://cdn.example.invalid/",
        "bundles": [
            {
                "id": bid,
                "bundleName": f"grp_{bid}",
                "remoteRelativePath": f"remote/grp_{bid}.bundle",
                "url": f"https://cdn.example.invalid/remote/grp_{bid}.bundle",
                "hash": f"{bid:032x}",
                "crc": 0,
                "size": 16,
                "providerId": "AssetBundleProvider",
                "deps": [],
            }
            for bid in bids
        ],
        "keys": keys,
        "keyDeps": {},
    }
    p = meta_dir / "catalog_index.json"
    p.write_text(json.dumps(doc, ensure_ascii=False), encoding="utf-8")
    return p


def _insert_episode_row(
    store: SQLiteStore,
    *,
    uid: str,
    section: str,
    scripts: list[str],
    is_r18: int = 0,
    is_ntr: int = 0,
    is_cached: int = 0,
    rating_type: str = "All",
) -> None:
    with store.connect() as conn:
        conn.execute(
            """
            INSERT OR REPLACE INTO episodes (
                episode_uid, section, sub_type, episode_no, display_order,
                title_ja, title_zh_hans, entry_script_id, scripts_json,
                is_r18, rating_type, is_ntr, is_translated, is_cached
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                uid,
                section,
                section,
                1,
                1,
                f"Title {uid}",
                f"标题 {uid}",
                scripts[0],
                json.dumps(scripts),
                is_r18,
                rating_type,
                is_ntr,
                1,
                is_cached,
            ),
        )
        conn.commit()


def test_ensure_cached_with_bytes_and_prefetch_telemetry_callbacks(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """Verify ensure_cached_with_bytes byte accounting & prefetch_bundles on_ready/progress_cb callbacks."""
    cas_dir = tmp_path / "cas"
    caches_dir = tmp_path / "l1_caches"
    provider = MultiSourceProvider(
        cas_dir=cas_dir,
        caches_dir=caches_dir,
        use_local_client=True,
        allow_network=True,
        retries=0,
    )

    rec_l1 = _make_bundle(1, name="grp1", h="11111111111111111111111111111111", size=12)
    l1_p = caches_dir / rec_l1.bundle_name / rec_l1.hash / "__data"
    l1_p.parent.mkdir(parents=True, exist_ok=True)
    l1_p.write_bytes(b"0123456789ab")

    rec_l2 = _make_bundle(2, name="grp2", h="22222222222222222222222222222222", size=10)
    l2_p = provider.l2_cas_path(rec_l2)
    l2_p.parent.mkdir(parents=True, exist_ok=True)
    l2_p.write_bytes(b"abcdefghij")

    rec_l3a = _make_bundle(3, name="grp3", h="33333333333333333333333333333333", size=24)
    rec_l3b = _make_bundle(4, name="grp4", h="44444444444444444444444444444444", size=36)
    rec_fail = _make_bundle(5, name="grp5", h="55555555555555555555555555555555", size=16)

    payloads = {
        rec_l3a.url: b"A" * 24,
        rec_l3b.url: b"B" * 36,
    }

    class _FakeHttp:
        is_closed = False

        @contextmanager
        def stream(self, method: str, url: str, headers: dict[str, str] | None = None) -> Iterator[_FakeStreamResponse]:
            if url in payloads:
                yield _FakeStreamResponse(payloads[url], status_code=200)
            else:
                yield _FakeStreamResponse(b"", status_code=500)

    monkeypatch.setattr(provider, "_get_http_client", lambda: _FakeHttp())

    # Direct ensure_cached_with_bytes assertions
    assert provider.ensure_cached_with_bytes(rec_l1) == (True, 0)
    assert provider.ensure_cached_with_bytes(rec_l2) == (True, 0)
    assert provider.ensure_cached_with_bytes(rec_fail) == (False, 0)

    acc = BundleAccessor(
        bundles={1: rec_l1, 2: rec_l2, 3: rec_l3a, 4: rec_l3b, 5: rec_fail},
        keys={},
        provider=provider,
        download_concurrency=4,
    )
    ready_seen: list[int] = []
    progress_events: list[tuple[int, int, int, int]] = []

    stats = acc.prefetch_bundles(
        [1, 2, 3, 4, 5],
        include_deps=False,
        max_workers=2,
        progress_cb=lambda c, t, b, ch: progress_events.append((c, t, b, ch)),
        on_ready=lambda bid: ready_seen.append(bid),
    )
    assert stats["cached"] == 2
    assert stats["downloaded"] == 2
    assert stats["failed"] == 1
    assert stats["bytes_downloaded"] == 60
    assert set(ready_seen) == {1, 2, 3, 4}
    assert progress_events[-1] == (5, 5, 60, 2)


def test_ui_lazy_extract_fine_grained_file_lock(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """Verify distinct UI icons extract concurrently while concurrent requests for the SAME file deduplicate."""
    import backend.main as main_mod
    from PIL import Image

    data_dir = tmp_path / "lazy_ui_data"
    cfg = ConfigManager(data_dir=data_dir)
    keys = {
        "Assets/Project/LazyAssets/General/MainStory/Chapter/Ch1.png": 1,
        "Assets/Project/LazyAssets/General/MainStory/Chapter/Ch2.png": 2,
        "Assets/Project/LazyAssets/General/MainStory/Chapter/Ch3.png": 3,
    }
    provider = MultiSourceProvider(cas_dir=cfg.cas_dir, use_local_client=False, allow_network=False)
    acc = BundleAccessor(
        bundles={bid: _make_bundle(bid) for bid in (1, 2, 3)},
        keys=keys,
        provider=provider,
    )

    state_lock = threading.Lock()
    active = 0
    peak_active = 0
    calls_by_key: dict[str, int] = {}

    def _fake_get_bytes(pk: str) -> bytes:
        nonlocal active, peak_active
        with state_lock:
            active += 1
            peak_active = max(peak_active, active)
            calls_by_key[pk] = calls_by_key.get(pk, 0) + 1
        try:
            time.sleep(0.08)
            return b"FAKE_UNITYFS"
        finally:
            with state_lock:
                active -= 1

    monkeypatch.setattr(acc, "get_bundle_bytes_by_key", _fake_get_bytes)

    class _FakeTexData:
        m_Name = "Ch"
        image = Image.new("RGBA", (4, 4), (255, 0, 0, 255))

    class _FakeType:
        name = "Texture2D"

    class _FakeObj:
        type = _FakeType()

        def read(self) -> _FakeTexData:
            return _FakeTexData()

    class _FakeScope:
        def __init__(self, accessor: Any, primary_key: str) -> None:
            self.primary_objects = [_FakeObj()]

    monkeypatch.setattr(main_mod, "LazyUnityScope", _FakeScope)

    class _FakeSched:
        def get_accessor(self) -> BundleAccessor:
            return acc

    class _FakeCtx:
        def __init__(self) -> None:
            self.cfg = cfg
            self.scheduler = _FakeSched()

    ctx = _FakeCtx()

    # 1. Two DIFFERENT UI icons requested concurrently must run in parallel (peak_active >= 2)
    b2 = threading.Barrier(2)
    res_diff: list[bool] = []

    def _req_icon(rel: str) -> None:
        b2.wait()
        res_diff.append(main_mod._try_lazy_extract_single_ui_icon(ctx, rel, cfg.data_dir / rel))  # type: ignore[arg-type]

    t1 = threading.Thread(target=_req_icon, args=("shared/ui/chapters/Ch1.png",))
    t2 = threading.Thread(target=_req_icon, args=("shared/ui/chapters/Ch2.png",))
    t1.start()
    t2.start()
    t1.join(timeout=5.0)
    t2.join(timeout=5.0)
    assert res_diff == [True, True]
    assert peak_active >= 2, f"Expected parallel lazy extraction across different icons, got peak_active={peak_active}"

    # 2. Four concurrent requests for the SAME icon must deduplicate to exactly 1 extraction
    b4 = threading.Barrier(4)
    res_same: list[bool] = []

    def _req_same() -> None:
        b4.wait()
        rel = "shared/ui/chapters/Ch3.png"
        res_same.append(main_mod._try_lazy_extract_single_ui_icon(ctx, rel, cfg.data_dir / rel))  # type: ignore[arg-type]

    threads = [threading.Thread(target=_req_same) for _ in range(4)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=5.0)

    assert res_same == [True] * 4
    assert calls_by_key["Assets/Project/LazyAssets/General/MainStory/Chapter/Ch3.png"] == 1


def test_worker_runtime_cache_reuses_and_invalidates(tmp_path: Path) -> None:
    """Verify per-process _WORKER_RUNTIME_CACHE reuses objects & invalidates on settings/catalog/i18n/ai_novels changes."""
    clear_worker_runtime_cache()
    try:
        data_dir = tmp_path / "worker_cache_data"
        cfg = ConfigManager(data_dir=data_dir)
        cat_path = _write_minimal_catalog(cfg.meta_dir, {"k1": 1}, asset_ver="15636")
        meta_i18n = cfg.translations_dir / ".source_meta.json"
        meta_i18n.parent.mkdir(parents=True, exist_ok=True)
        meta_i18n.write_text(json.dumps({"source": "ztztfdsf"}), encoding="utf-8")

        c1, a1, i1, _ = get_worker_runtime(str(data_dir))
        c2, a2, i2, _ = get_worker_runtime(str(data_dir))
        assert c1 is c2
        assert a1 is a2
        assert i1 is i2

        # 1. Settings change -> invalidates
        time.sleep(0.02)
        cfg.update_settings({"download_concurrency": 12})
        _, a3, _, _ = get_worker_runtime(str(data_dir))
        assert a3 is not a2
        assert a3.download_concurrency == 12

        # 2. Catalog change -> invalidates
        time.sleep(0.02)
        _write_minimal_catalog(cfg.meta_dir, {"k1": 1, "k2": 2}, asset_ver="15637")
        assert cat_path.is_file()
        _, a4, i4, _ = get_worker_runtime(str(data_dir))
        assert a4 is not a3
        assert a4.meta["assetVersion"] == "15637"

        # 3. `.source_meta.json` change -> invalidates
        time.sleep(0.02)
        meta_i18n.write_text(json.dumps({"source": "s88037zz", "synced_at": "2026-12-13"}), encoding="utf-8")
        _, a5, i5, _ = get_worker_runtime(str(data_dir))
        assert i5 is not i4

        # 4. `ai_novels/` new file -> invalidates
        time.sleep(0.02)
        ai_dir = cfg.translations_dir / "ai_novels"
        ai_dir.mkdir(parents=True, exist_ok=True)
        (ai_dir / "mas_test.json").write_text(json.dumps({"a": "b"}), encoding="utf-8")
        _, _, i6, _ = get_worker_runtime(str(data_dir))
        assert i6 is not i5
    finally:
        clear_worker_runtime_cache()


def test_extract_ui_pack_producer_consumer_overlap_and_telemetry(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """Verify Producer-Consumer extract_ui_pack overlaps downloads & decodes and emits dual-phase telemetry."""
    import backend.pipeline.extract_2d as e2d
    from PIL import Image

    shared_dir = tmp_path / "ui_pc_shared"
    provider = MultiSourceProvider(cas_dir=tmp_path / "ui_pc_cas", use_local_client=False, allow_network=True, retries=0)

    bundles = {bid: _make_bundle(bid, size=32) for bid in range(1, 7)}
    keys = {f"Assets/Project/LazyAssets/General/Icon/Element/Elem_{bid}.png": bid for bid in range(1, 7)}
    acc = BundleAccessor(bundles=bundles, keys=keys, provider=provider, download_concurrency=2)

    dl_done_ts: list[float] = []
    decode_start_ts: list[float] = []
    ts_lock = threading.Lock()

    class _SlowHttp:
        is_closed = False

        @contextmanager
        def stream(self, method: str, url: str, headers: dict[str, str] | None = None) -> Iterator[_FakeStreamResponse]:
            time.sleep(0.05)
            yield _FakeStreamResponse(b"X" * 32, status_code=200)
            with ts_lock:
                dl_done_ts.append(time.monotonic())

    monkeypatch.setattr(provider, "_get_http_client", lambda: _SlowHttp())

    class _FakeTex:
        def __init__(self, nm: str) -> None:
            self.m_Name = nm
            self.image = Image.new("RGBA", (8, 8), (0, 255, 0, 255))

    class _FakeObj:
        class _T:
            name = "Texture2D"

        type = _T()

        def __init__(self, nm: str) -> None:
            self._nm = nm

        def read(self) -> _FakeTex:
            return _FakeTex(self._nm)

    class _FakeEnv:
        def __init__(self) -> None:
            with ts_lock:
                decode_start_ts.append(time.monotonic())
            self.objects = [_FakeObj("elem_fake")]

    monkeypatch.setattr(e2d.UnityPy, "load", lambda raw: _FakeEnv())

    telemetry_log: list[dict[str, Any]] = []
    summary = extract_ui_pack(
        acc,
        shared_dir,
        force=True,
        telemetry_cb=lambda snap: telemetry_log.append(dict(snap)),
    )

    assert summary["cancelled"] is False
    assert summary["extracted"] == 6
    assert summary["errorCount"] == 0
    assert (shared_dir / "ui" / "pack_manifest.json").is_file()
    assert telemetry_log, "telemetry_cb must be invoked"
    assert any(t["bytes_downloaded"] > 0 for t in telemetry_log)
    assert max(t["bytes_downloaded"] for t in telemetry_log) == 6 * 32
    assert max(t["decode_completed"] for t in telemetry_log) == 6
    # Overlap proof: first decode started BEFORE the final download completed!
    assert min(decode_start_ts) < max(dl_done_ts)


def test_job_telemetry_and_batch_section_routing(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """Verify JobState telemetry fields, speed calculation, and 4 aggregated batch_download section filters."""
    import backend.pipeline.scheduler as smod

    job = JobState(job_id="j1", kind="batch_download", priority="P1", title="t")
    d0 = job.to_dict()
    for field in ("bytes_downloaded", "speed_bps", "phase", "download_completed", "download_total"):
        assert field in d0

    job._speed_ts = time.monotonic() - 0.5
    ExtractionScheduler._record_job_bytes(job, 1024 * 1024)
    assert job.bytes_downloaded == 1024 * 1024
    assert job.speed_bps > 0.0

    data_dir = tmp_path / "batch_route_data"
    cfg = ConfigManager(data_dir=data_dir)
    _write_minimal_catalog(cfg.meta_dir, {"Assets/Project/LazyAssets/General/Novel/s1.txt": 1})
    store = SQLiteStore(cfg.db_path)
    _insert_episode_row(store, uid="prologue:1", section="prologue", scripts=["pro_1"], is_r18=0)
    _insert_episode_row(store, uid="main:1", section="main", scripts=["mas_1"], is_r18=0)
    _insert_episode_row(store, uid="event:1", section="event", scripts=["evs_1"], is_r18=0)
    _insert_episode_row(store, uid="side:1", section="side", scripts=["sid_1"], is_r18=0)
    _insert_episode_row(store, uid="chara:1", section="character", scripts=["men_1"], is_r18=0)
    _insert_episode_row(store, uid="home:1", section="home_mini", scripts=["hmn_1"], is_r18=0)
    _insert_episode_row(store, uid="chara:r18", section="character", scripts=["hmr_1"], is_r18=1, rating_type="R18Only")

    extracted_uids: list[str] = []

    def _fake_worker(data_dir_str: str, episode_uid: str, scripts: list[str], force: bool = False) -> dict[str, Any]:
        extracted_uids.append(episode_uid)
        return {
            "episode_uid": episode_uid,
            "manifest": {},
            "parts": [],
            "fts_by_script": {},
            "has_dot_stage": False,
            "has_live2d": False,
            "errors": [],
        }

    monkeypatch.setattr(smod, "execute_episode_extraction_worker", _fake_worker)
    sched = ExtractionScheduler(cfg=cfg, store=store, sse=SseBroker(), use_subprocess_pool=False)
    try:
        # 1. `section="main"` must match both `prologue:1` and `main:1`
        j_main = sched.create_p1_job({"kind": "batch_download", "section": "main"})
        assert j_main.done_event.wait(timeout=10.0)
        assert j_main.status == "completed"
        assert set(extracted_uids) == {"prologue:1", "main:1"}

        # 2. `section="event"` must match both `event:1` and `side:1`
        extracted_uids.clear()
        j_ev = sched.create_p1_job({"kind": "batch_download", "section": "event"})
        assert j_ev.done_event.wait(timeout=10.0)
        assert set(extracted_uids) == {"event:1", "side:1"}

        # 3. `section="character"` must match non-R18 `chara:1` and `home:1` (NOT `chara:r18`)
        extracted_uids.clear()
        j_ch = sched.create_p1_job({"kind": "batch_download", "section": "character"})
        assert j_ch.done_event.wait(timeout=10.0)
        assert set(extracted_uids) == {"chara:1", "home:1"}

        # 4. `section="r18"` in SFW mode must safely extract 0 episodes
        cfg.update_settings({"sfw_mode": True})
        extracted_uids.clear()
        j_r18_sfw = sched.create_p1_job({"kind": "batch_download", "section": "r18"})
        assert j_r18_sfw.done_event.wait(timeout=10.0)
        assert extracted_uids == []

        # 5. `section="r18"` with SFW off extracts `chara:r18`
        cfg.update_settings({"sfw_mode": False})
        extracted_uids.clear()
        j_r18 = sched.create_p1_job({"kind": "batch_download", "section": "r18"})
        assert j_r18.done_event.wait(timeout=10.0)
        assert extracted_uids == ["chara:r18"]
    finally:
        sched.shutdown()


def test_resources_status_check_update_sync_and_cli_parser(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """Verify GET /api/resources/status, POST /api/resources/check-update, POST /api/sync, and check-meta JSON parser."""
    import backend.api.routes_library as rl
    import backend.db.master_indexer as mi
    from backend.main import create_app

    # 1. Unit test `run_dotabyss_check_meta` parsing JSON after diagnostic lines
    cfg_cli = ConfigManager(data_dir=tmp_path / "cli_parse")
    monkeypatch.setattr(cfg_cli, "find_dotabyss_client", lambda: ("fake_cli", []))

    class _FakeProc:
        returncode = 0
        stdout = (
            "GET https://api.abyss-prod-r18.dotabyss.dmmgames.com/api/maintenance?app_version=1.19.0\n"
            '{"profile":"windows-dmm-r18","assetVersionKey":"windows_r18","assetVersion":"15640","masterVersion":"2026121301","isMaintenance":false,"checkedAt":"2026-12-13T00:00:00Z"}\n'
        )
        stderr = ""

    monkeypatch.setattr(mi.subprocess, "run", lambda *a, **kw: _FakeProc())
    parsed_meta = run_dotabyss_check_meta(cfg_cli)
    assert parsed_meta["assetVersion"] == "15640"
    assert parsed_meta["masterVersion"] == "2026121301"
    assert parsed_meta["isMaintenance"] is False

    # 2. Full API test for `/api/resources/status`, `/api/resources/check-update`, `/api/sync`
    data_dir = tmp_path / "res_api_data"
    cfg = ConfigManager(data_dir=data_dir)
    l1_client_dir = tmp_path / "fake_client"
    l1_caches = l1_client_dir / "ドットアビスX_Data" / "Caches"
    cfg.update_settings({"use_local_client": True, "client_dir": str(l1_client_dir)})

    _write_minimal_catalog(
        cfg.meta_dir,
        keys={
            "Assets/Project/LazyAssets/General/Icon/Element/Elem_1.png": 1,
            "Assets/Project/LazyAssets/General/Icon/Element/Elem_2.png": 2,
            "Assets/Project/LazyAssets/General/Novel/Main/mas_1.txt": 3,
            "Assets/Project/LazyAssets/General/Novel/Event/evs_1.txt": 4,
        },
        asset_ver="15636",
    )
    (cfg.meta_dir / "maintenance.json").write_text(
        json.dumps({"assetVersion": "15636", "masterVersion": "2026121001"}),
        encoding="utf-8",
    )

    # Mark 1 of 2 UI icons extracted
    ui_e1 = cfg.shared_dir / "ui" / "elements" / "Elem_1.png"
    ui_e1.parent.mkdir(parents=True, exist_ok=True)
    ui_e1.write_bytes(b"\x89PNG\r\n\x1a\nok")

    # Seed L1 cache for bundle 3 (`mas_1.txt`) so 1 episode is locally importable!
    l1_b3 = l1_caches / "grp_3" / f"{3:032x}" / "__data"
    l1_b3.parent.mkdir(parents=True, exist_ok=True)
    l1_b3.write_bytes(b"0123456789abcdef")

    store = SQLiteStore(cfg.db_path)
    _insert_episode_row(store, uid="main:1", section="main", scripts=["mas_1"], is_r18=0, is_cached=0)
    _insert_episode_row(store, uid="event:1", section="event", scripts=["evs_1"], is_r18=0, is_cached=1)
    _insert_episode_row(store, uid="chara:1", section="character", scripts=["men_1"], is_r18=0, is_cached=0)
    _insert_episode_row(store, uid="chara:r18", section="character", scripts=["hmr_1"], is_r18=1, is_cached=0, rating_type="R18Only")

    app = create_app(data_dir=data_dir, use_subprocess_pool=False)
    with TestClient(app) as client:
        # GET /api/resources/status (R18 visible)
        r_st = client.get("/api/resources/status")
        assert r_st.status_code == 200
        st = r_st.json()
        assert st["allReady"] is False
        assert st["uiPack"] == {"ready": False, "extractedCount": 1, "totalCount": 2, "missingCount": 1}
        assert st["episodes"] == {"total": 4, "cached": 1, "missing": 3}
        assert len(st["sections"]) == 4
        assert sum(s["total"] for s in st["sections"]) == 4
        assert st["localImportableCount"] == 1
        assert st["localAssetVersion"] == "15636"
        assert st["localMasterVersion"] == "2026121001"
        assert st["lastSyncedAt"] is not None

        # SFW mode hides R18 section & adjusts totals
        client.put("/api/settings", json={"sfwMode": True})
        st_sfw = client.get("/api/resources/status").json()
        assert [s["section"] for s in st_sfw["sections"]] == ["main", "event", "character"]
        assert st_sfw["episodes"] == {"total": 3, "cached": 1, "missing": 2}
        client.put("/api/settings", json={"sfwMode": False})

        # POST /api/resources/check-update: up-to-date
        monkeypatch.setattr(
            rl,
            "run_dotabyss_check_meta",
            lambda _cfg: {
                "profile": "windows-dmm-r18",
                "assetVersionKey": "windows_r18",
                "assetVersion": "15636",
                "masterVersion": "2026121001",
                "isMaintenance": False,
                "checkedAt": "2026-12-13T00:00:00Z",
            },
        )
        r_chk_same = client.post("/api/resources/check-update")
        assert r_chk_same.status_code == 200
        j_same = r_chk_same.json()
        assert j_same["hasUpdate"] is False
        assert "translationStats" in j_same

        # POST /api/resources/check-update: remote version bumped
        monkeypatch.setattr(
            rl,
            "run_dotabyss_check_meta",
            lambda _cfg: {
                "profile": "windows-dmm-r18",
                "assetVersionKey": "windows_r18",
                "assetVersion": "15699",
                "masterVersion": "2026121302",
                "isMaintenance": False,
                "checkedAt": "2026-12-13T00:01:00Z",
            },
        )
        r_chk_new = client.post("/api/resources/check-update")
        assert r_chk_new.status_code == 200
        j_new = r_chk_new.json()
        assert j_new["hasUpdate"] is True
        assert j_new["remoteAssetVersion"] == "15699"
        assert j_new["remoteMasterVersion"] == "2026121302"

        # POST /api/sync defaults force_meta_refresh=True and reports added_episodes & version transition
        cli_called: list[bool] = []

        def _fake_sync_cli(c: ConfigManager, force_online: bool = False) -> dict[str, Any]:
            cli_called.append(force_online)
            (c.meta_dir / "maintenance.json").write_text(
                json.dumps({"assetVersion": "15699", "masterVersion": "2026121302"}),
                encoding="utf-8",
            )
            return {"ran_cli": True, "returncode": 0}

        def _fake_build_db(cfg: ConfigManager, store: SQLiteStore, accessor: Any, sync_translations: bool = True) -> dict[str, Any]:
            _insert_episode_row(store, uid="main:2", section="main", scripts=["mas_2"], is_r18=0, is_cached=0)
            return {"episodes": 5, "characters": 1}

        monkeypatch.setattr(rl, "run_dotabyss_sync_meta", _fake_sync_cli)
        monkeypatch.setattr(rl, "build_library_database", _fake_build_db)

        r_sync = client.post("/api/sync", json={})
        assert r_sync.status_code == 200
        js = r_sync.json()
        assert cli_called == [False]
        assert js["ok"] is True
        assert js["added_episodes"] == 1
        assert js["previous_asset_version"] == "15636"
        assert js["asset_version"] == "15699"
        assert js["master_version"] == "2026121302"

        # Verify `read_local_meta_versions` helper directly
        lv = read_local_meta_versions(cfg, store)
        assert lv["localAssetVersion"] == "15699"
        assert lv["localMasterVersion"] == "2026121302"

        # [P1-3] When CLI sync-meta fails with non-zero exit code, POST /api/sync reports meta_refreshed=False & cli_error
        monkeypatch.setattr(
            rl,
            "run_dotabyss_sync_meta",
            lambda c, force_online=False: {"ran_cli": True, "returncode": 1, "stderr": "CDN timeout 504"},
        )
        r_sync_fail = client.post("/api/sync", json={"force_meta_refresh": True})
        assert r_sync_fail.status_code == 200
        jf = r_sync_fail.json()
        assert jf["meta_refreshed"] is False
        assert "CDN timeout 504" in (jf.get("cli_error") or "")

        # When force_online=True fails and no masterdata.msgpack exists -> HTTP 502
        r_sync_502 = client.post("/api/sync", json={"force_online": True, "force_meta_refresh": True})
        assert r_sync_502.status_code == 502


def test_r6_fix_atomic_write_weakref_cache_batch_fault_isolation_and_worker_detach(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """Verify [P1-1] atomic pid.tid tmp & WinError 32 recovery, [P1-2] WeakKeyDictionary GC, and [P2-1] batch single-ep error isolation."""
    import gc
    import os as _os
    import weakref
    from PIL import Image

    import backend.main as main_mod
    import backend.pipeline.extract_dot3d as ed3
    import backend.pipeline.scheduler as smod

    # 1. [P1-1] Concurrent _atomic_write_bytes & _save_image tolerate Windows PermissionError when target already written
    dst_bytes = tmp_path / "shared_asset.bin"
    dst_img = tmp_path / "shared_icon.png"
    real_replace = _os.replace
    calls = 0

    def _flaky_replace(src: Any, dst: Any) -> None:
        nonlocal calls
        calls += 1
        if calls % 2 == 0 and Path(dst).is_file():
            raise PermissionError("Simulated WinError 32 concurrent replace")
        real_replace(src, dst)

    monkeypatch.setattr(_os, "replace", _flaky_replace)
    ed3._atomic_write_bytes(dst_bytes, b"PAYLOAD_OK")
    ed3._atomic_write_bytes(dst_bytes, b"PAYLOAD_OK")  # triggers PermissionError on 2nd replace -> recovered!
    assert dst_bytes.read_bytes() == b"PAYLOAD_OK"
    assert list(tmp_path.glob("*.tmp")) == []

    img = Image.new("RGBA", (4, 4), (10, 20, 30, 255))
    ed3._save_image(img, dst_img, fmt="PNG")
    ed3._save_image(img, dst_img, fmt="PNG")  # triggers PermissionError on 4th replace -> recovered!
    assert dst_img.is_file() and dst_img.stat().st_size > 0
    assert list(tmp_path.glob("*.tmp")) == []
    monkeypatch.setattr(_os, "replace", real_replace)

    # 2. [P1-2] `_UI_TARGET_MAP_CACHE` is a WeakKeyDictionary (evicts cleanly on GC, zero ABA stale cache)
    assert isinstance(main_mod._UI_TARGET_MAP_CACHE, weakref.WeakKeyDictionary)
    gc.collect()
    before_len = len(main_mod._UI_TARGET_MAP_CACHE)
    temp_acc = BundleAccessor(
        bundles={},
        keys={},
        provider=MultiSourceProvider(cas_dir=tmp_path / "wk_cas", use_local_client=False, allow_network=False),
    )
    temp_ref = weakref.ref(temp_acc)
    main_mod._UI_TARGET_MAP_CACHE[temp_acc] = {"shared/ui/x.png": "k"}
    assert temp_acc in main_mod._UI_TARGET_MAP_CACHE
    assert len(main_mod._UI_TARGET_MAP_CACHE) == before_len + 1
    del temp_acc
    gc.collect()
    assert temp_ref() is None
    assert len(main_mod._UI_TARGET_MAP_CACHE) <= before_len

    # 3. [P2-1] `_run_batch_episodes_job` isolates single-episode worker exceptions and completes remaining episodes
    data_dir = tmp_path / "fault_iso_data"
    cfg = ConfigManager(data_dir=data_dir)
    _write_minimal_catalog(cfg.meta_dir, {"Assets/Project/LazyAssets/General/Novel/s1.txt": 1})
    store = SQLiteStore(cfg.db_path)
    _insert_episode_row(store, uid="main:1", section="main", scripts=["mas_1"], is_r18=0)
    _insert_episode_row(store, uid="main:2", section="main", scripts=["mas_2"], is_r18=0)
    _insert_episode_row(store, uid="main:3", section="main", scripts=["mas_3"], is_r18=0)

    seen_eps: list[str] = []

    def _flaky_worker(data_dir_str: str, episode_uid: str, scripts: list[str], force: bool = False) -> dict[str, Any]:
        seen_eps.append(episode_uid)
        if episode_uid == "main:2":
            raise RuntimeError("corrupt bundle on main:2")
        return {
            "episode_uid": episode_uid,
            "manifest": {},
            "parts": [],
            "fts_by_script": {},
            "has_dot_stage": False,
            "has_live2d": False,
            "errors": [],
        }

    monkeypatch.setattr(smod, "execute_episode_extraction_worker", _flaky_worker)
    sched = ExtractionScheduler(cfg=cfg, store=store, sse=SseBroker(), use_subprocess_pool=False)
    try:
        j = sched.create_p1_job({"kind": "batch_download", "section": "main"})
        assert j.done_event.wait(timeout=10.0)
        assert j.status == "completed"
        assert set(seen_eps) == {"main:1", "main:2", "main:3"}
        assert j.completed_steps == 3
        assert j.result_payload is not None
        assert j.result_payload["succeeded"] == 2
        assert j.result_payload["failed"] == 1
        assert store.get_episode("main:1")["is_cached"] is True  # type: ignore[index]
        assert store.get_episode("main:2")["is_cached"] is False  # type: ignore[index]
        assert store.get_episode("main:3")["is_cached"] is True  # type: ignore[index]
    finally:
        sched.shutdown()

    # 4. [P2-1] `get_worker_runtime` detaches stale accessor without force-closing its active httpx.Client
    clear_worker_runtime_cache()
    try:
        _, acc_old, _, _ = get_worker_runtime(str(data_dir))
        http_client = acc_old.provider._get_http_client()
        assert http_client.is_closed is False
        time.sleep(0.02)
        cfg.update_settings({"download_concurrency": 10})
        _, acc_new, _, _ = get_worker_runtime(str(data_dir))
        assert acc_new is not acc_old
        assert http_client.is_closed is False
        http_client.close()
    finally:
        clear_worker_runtime_cache()

