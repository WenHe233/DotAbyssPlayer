from __future__ import annotations

import asyncio
import json
import os
import queue
import threading
import time
import uuid
from concurrent.futures import FIRST_COMPLETED, Future, ProcessPoolExecutor, wait as wait_futures
from concurrent.futures.process import BrokenProcessPool
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from backend.config import ConfigManager, get_config
from backend.db.i18n_mapper import I18nMapper
from backend.db.master_indexer import build_library_database, run_dotabyss_sync_meta
from backend.db.sqlite_store import SQLiteStore
from backend.pipeline.bundle_accessor import BundleAccessor
from backend.pipeline.extract_2d import (
    LINEWORK_SCHEMA_VERSION,
    STILL_SCHEMA_VERSION,
    UI_PACK_SCHEMA_VERSION,
    extract_2d_assets,
    extract_linework_ui,
    extract_ui_pack,
)
from backend.pipeline.extract_audio import extract_episode_audio
from backend.pipeline.extract_charastand import (
    CHARASTAND_SCHEMA_VERSION,
    EMOTION2D_SCHEMA_VERSION,
    extract_charastand_assets,
)
from backend.pipeline.extract_dot3d import (
    DOT_BALLOONS_SCHEMA_VERSION,
    DOT_EMO_SCHEMA_VERSION,
    DOT_ICON_SCHEMA_VERSION,
    DOT_SCENE_SCHEMA_VERSION,
    DOT_UNIT_SCHEMA_VERSION,
    _is_cached_prefab_scene_healthy,
    extract_dot3d_assets,
)
from backend.pipeline.extract_live2d import LIVE2D_SCHEMA_VERSION, extract_live2d_assets
from backend.pipeline.extract_novel import (
    compile_novel_csv,
    extract_and_compile_episode_scripts,
    find_novel_script_key,
    read_novel_text_from_accessor,
)
from backend.pipeline.resolver import collect_episode_bundle_ids, resolve_episode_dependencies

MANIFEST_SCHEMA_VERSION = 6

_WORKER_CACHE_LOCK = threading.Lock()
_WORKER_RUNTIME_CACHE: dict[str, dict[str, Any]] = {}


def _stat_sig(path: Path) -> tuple[int, int] | None:
    try:
        st = path.stat()
        return (st.st_mtime_ns, st.st_size)
    except OSError:
        return None


def _compute_worker_runtime_stamp(cfg: ConfigManager) -> tuple[Any, ...]:
    settings_stamp = _stat_sig(cfg.settings_path)

    cat_idx = cfg.meta_dir / "catalog_index.json"
    catalog_stamp: Any = None
    if cat_idx.is_file():
        catalog_stamp = ("catalog_index.json", _stat_sig(cat_idx))
    else:
        bins = sorted(cfg.meta_dir.glob("*.bin"), key=lambda p: p.stat().st_mtime, reverse=True)
        if bins:
            catalog_stamp = (bins[0].name, _stat_sig(bins[0]))
        else:
            ll_dir = cfg.settings.resolved_locallow_dir()
            if ll_dir is not None:
                aa_dir = ll_dir / "com.unity.addressables"
                if aa_dir.is_dir():
                    ll_bins = sorted(aa_dir.glob("*.bin"), key=lambda p: p.stat().st_mtime, reverse=True)
                    if ll_bins:
                        catalog_stamp = (f"ll:{ll_bins[0].name}", _stat_sig(ll_bins[0]))

    i18n_meta_stamp = _stat_sig(cfg.translations_dir / ".source_meta.json")

    ai_dir = cfg.translations_dir / "ai_novels"
    ai_novels_stamp: Any = None
    if ai_dir.is_dir():
        try:
            ast = ai_dir.stat()
            json_files = [p for p in ai_dir.iterdir() if p.is_file() and p.suffix.lower() == ".json"]
            max_mtime = max((p.stat().st_mtime_ns for p in json_files), default=0)
            ai_novels_stamp = (ast.st_mtime_ns, len(json_files), max_mtime)
        except OSError:
            ai_novels_stamp = None

    return (settings_stamp, catalog_stamp, i18n_meta_stamp, ai_novels_stamp)


def clear_worker_runtime_cache() -> None:
    with _WORKER_CACHE_LOCK:
        for entry in _WORKER_RUNTIME_CACHE.values():
            try:
                entry["accessor"].provider.close()
            except Exception:
                pass
        _WORKER_RUNTIME_CACHE.clear()


def get_worker_runtime(data_dir_str: str) -> tuple[ConfigManager, BundleAccessor, I18nMapper, Path | None]:
    """
    Per-process warm runtime cache for `execute_episode_extraction_worker`.
    Reuses `ConfigManager`, `BundleAccessor` (preserving TLS 1.2 Keep-Alive `httpx.Client` & parsed catalog),
    `I18nMapper`, and `vgmstream` path across worker tasks; invalidates immediately when settings, catalog,
    `.source_meta.json`, or `ai_novels/` change on disk.
    """
    norm_key = str(Path(data_dir_str).resolve())
    with _WORKER_CACHE_LOCK:
        cached = _WORKER_RUNTIME_CACHE.get(norm_key)
        if cached is not None:
            cur_stamp = _compute_worker_runtime_stamp(cached["cfg"])
            if cur_stamp == cached["stamp"]:
                return (cached["cfg"], cached["accessor"], cached["i18n"], cached["vgmstream"])
            # Detach stale runtime instead of forcibly closing its httpx.Client so any concurrent
            # inline thread still holding a reference can finish streaming cleanly before GC.
            _WORKER_RUNTIME_CACHE.pop(norm_key, None)

        cfg = ConfigManager(data_dir=Path(norm_key))
        accessor = BundleAccessor.from_config(cfg, allow_network=True)
        i18n = I18nMapper(cfg.translations_dir)
        vgmstream = cfg.find_vgmstream_cli()
        stamp = _compute_worker_runtime_stamp(cfg)
        _WORKER_RUNTIME_CACHE[norm_key] = {
            "stamp": stamp,
            "cfg": cfg,
            "accessor": accessor,
            "i18n": i18n,
            "vgmstream": vgmstream,
        }
        return (cfg, accessor, i18n, vgmstream)


class SseBroker:
    """Thread-safe broadcast hub feeding `/api/events` SSE clients from sync & async workers."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._subscribers: list[tuple[asyncio.AbstractEventLoop, asyncio.Queue[dict[str, Any]]]] = []

    def subscribe(self) -> asyncio.Queue[dict[str, Any]]:
        loop = asyncio.get_running_loop()
        q: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=256)
        with self._lock:
            self._subscribers.append((loop, q))
        return q

    def unsubscribe(self, q: asyncio.Queue[dict[str, Any]]) -> None:
        with self._lock:
            self._subscribers = [(lp, sq) for (lp, sq) in self._subscribers if sq is not q]

    def publish(self, event: dict[str, Any]) -> None:
        payload = {**event, "timestamp": event.get("timestamp") or int(time.time() * 1000)}
        with self._lock:
            subs = list(self._subscribers)
        for loop, q in subs:
            try:
                loop.call_soon_threadsafe(self._offer_nowait, q, payload)
            except RuntimeError:
                pass

    @staticmethod
    def _offer_nowait(q: asyncio.Queue[dict[str, Any]], payload: dict[str, Any]) -> None:
        if q.full():
            try:
                q.get_nowait()
            except asyncio.QueueEmpty:
                pass
        try:
            q.put_nowait(payload)
        except asyncio.QueueFull:
            pass


def execute_episode_extraction_worker(
    data_dir_str: str,
    episode_uid: str,
    scripts: list[str],
    force: bool = False,
) -> dict[str, Any]:
    """
    Standalone top-level function suitable for both `ProcessPoolExecutor(max_tasks_per_child=50)`
    and inline thread execution. Extracts script CSVs, 2D, CharaStand, Live2D, 3D DotStage/Spine, and CRI Audio.
    """
    cfg, accessor, i18n, vgmstream = get_worker_runtime(data_dir_str)

    safe_uid = episode_uid.replace(":", "_")
    ep_dir = cfg.stories_dir / safe_uid
    ep_dir.mkdir(parents=True, exist_ok=True)
    manifest_path = ep_dir / "manifest.json"

    # 0. Concurrently prefetch all novel script bundles for this episode
    script_bids: list[int] = []
    for sid in scripts:
        pk = find_novel_script_key(accessor, sid)
        if pk is not None:
            try:
                owner, kdeps = accessor.get_bundle_and_dep_ids(pk)
                if owner not in script_bids:
                    script_bids.append(owner)
                for kd in kdeps:
                    if kd not in script_bids:
                        script_bids.append(kd)
            except KeyError:
                pass
    if script_bids:
        accessor.prefetch_bundles(script_bids, include_deps=True)

    # 1. Extract & compile novel CSV scripts
    parts, fts_by_script = extract_and_compile_episode_scripts(
        accessor=accessor,
        stories_dir=cfg.stories_dir,
        episode_uid=episode_uid,
        scripts=scripts,
        i18n=i18n,
        force=force,
    )

    # 2. Resolve exact visual & audio asset dependencies and concurrently prefetch all missing bundles to L2 CAS
    deps = resolve_episode_dependencies(accessor, scripts, parts)
    dep_bids = collect_episode_bundle_ids(accessor, deps)
    if dep_bids:
        accessor.prefetch_bundles(dep_bids, include_deps=True)

    errors: list[str] = []

    # 3. Extract 2D stage assets
    res_2d: dict[str, Any] = {"backgrounds": {}, "subimages": {}, "stills": {}, "transitions": {}, "effects2d": {}}
    for bg in deps.backgrounds:
        try:
            r = extract_2d_assets(accessor, cfg.shared_dir, backgrounds=[bg], force=force)
            res_2d["backgrounds"].update(r["backgrounds"])
        except Exception as exc:
            errors.append(f"bg:{bg}: {exc}")
    for sub in deps.subimages:
        try:
            r = extract_2d_assets(accessor, cfg.shared_dir, subimages=[sub], force=force)
            res_2d["subimages"].update(r["subimages"])
        except Exception as exc:
            errors.append(f"subimage:{sub}: {exc}")
    for st in deps.stills:
        try:
            r = extract_2d_assets(accessor, cfg.shared_dir, stills=[st], force=force)
            res_2d["stills"].update(r["stills"])
        except Exception as exc:
            errors.append(f"still:{st}: {exc}")
    for tr in deps.transitions:
        try:
            r = extract_2d_assets(accessor, cfg.shared_dir, transitions=[tr], force=force)
            res_2d["transitions"].update(r["transitions"])
        except Exception as exc:
            errors.append(f"transition:{tr}: {exc}")
    for fx in deps.effects2d:
        try:
            r = extract_2d_assets(accessor, cfg.shared_dir, effects2d=[fx], force=force)
            res_2d["effects2d"].update(r["effects2d"])
        except Exception as exc:
            errors.append(f"effect2d:{fx}: {exc}")

    # 4. Extract 2D CharaStands & 2D Emotions
    res_cs: dict[str, dict[str, str]] = {"charastands": {}, "emotions2d": {}}
    for cid in deps.charastands:
        try:
            r = extract_charastand_assets(accessor, cfg.shared_dir, charastands=[cid], force=force)
            res_cs["charastands"].update(r["charastands"])
        except Exception as exc:
            errors.append(f"charastand:{cid}: {exc}")
    for emo2 in deps.emotions2d:
        try:
            r = extract_charastand_assets(accessor, cfg.shared_dir, emotions2d=[emo2], force=force)
            res_cs["emotions2d"].update(r["emotions2d"])
        except Exception as exc:
            errors.append(f"emotion2d:{emo2}: {exc}")

    # 5. Extract Live2D models
    res_l2d: dict[str, str] = {}
    res_l2d_meta: dict[str, str] = {}
    for mid in deps.live2d_models:
        try:
            r = extract_live2d_assets(accessor, cfg.shared_dir, [mid], force=force)
            res_l2d.update(r)
            for mk, murl in r.items():
                res_l2d_meta[mk] = f"{murl.rsplit('/', 1)[0]}/live2d_meta.json"
        except Exception as exc:
            errors.append(f"live2d:{mid}: {exc}")

    linework_url: str | None = None
    try:
        lw_doc = extract_linework_ui(accessor, cfg.shared_dir, force=False)
        if lw_doc.get("presets"):
            linework_url = "/data/shared/ui/linework.json"
    except Exception:
        pass

    # 6. Extract 3D / 2.5D DotStage, Spine 4.1.23 Units, Props, Emos, Icons & Balloons
    res_dot: dict[str, Any] = {
        "dot_stages": {},
        "dot_assets": {},
        "dot_objects": {},
        "dot_prefabs": {},
        "dot_units": {},
        "dot_emos": {},
        "dot_icons": {},
        "dot_balloons": None,
    }
    for st_pair in deps.dot_stages:
        try:
            r = extract_dot3d_assets(accessor, cfg.shared_dir, stages=[st_pair], force=force)
            res_dot["dot_stages"].update(r["dot_stages"])
        except Exception as exc:
            errors.append(f"dot_stage:{st_pair}: {exc}")
    for da in deps.dot_assets:
        try:
            r = extract_dot3d_assets(accessor, cfg.shared_dir, dot_assets=[da], force=force)
            res_dot["dot_assets"].update(r["dot_assets"])
        except Exception as exc:
            errors.append(f"dot_asset:{da}: {exc}")
    for dobj in deps.dot_objects:
        try:
            r = extract_dot3d_assets(accessor, cfg.shared_dir, dot_objects=[dobj], force=force)
            res_dot["dot_objects"].update(r["dot_objects"])
        except Exception as exc:
            errors.append(f"dot_object:{dobj}: {exc}")
    for dpf in deps.dot_prefabs:
        try:
            r = extract_dot3d_assets(accessor, cfg.shared_dir, dot_prefabs=[dpf], force=force)
            res_dot["dot_prefabs"].update(r["dot_prefabs"])
        except Exception as exc:
            errors.append(f"dot_prefab:{dpf}: {exc}")
    for du in deps.dot_units:
        try:
            r = extract_dot3d_assets(accessor, cfg.shared_dir, dot_units=[du], force=force)
            res_dot["dot_units"].update(r["dot_units"])
        except Exception as exc:
            errors.append(f"dot_unit:{du}: {exc}")
    for demo in deps.dot_emos:
        try:
            r = extract_dot3d_assets(accessor, cfg.shared_dir, dot_emos=[demo], force=force)
            res_dot["dot_emos"].update(r["dot_emos"])
        except Exception as exc:
            errors.append(f"dot_emo:{demo}: {exc}")
    for dicon in deps.dot_icons:
        try:
            r = extract_dot3d_assets(accessor, cfg.shared_dir, dot_icons=[dicon], force=force)
            res_dot["dot_icons"].update(r["dot_icons"])
        except Exception as exc:
            errors.append(f"dot_icon:{dicon}: {exc}")
    if deps.include_balloons or deps.dot_icons:
        try:
            r = extract_dot3d_assets(accessor, cfg.shared_dir, include_balloons=True, force=force)
            res_dot["dot_balloons"] = r["dot_balloons"]
        except Exception as exc:
            errors.append(f"dot_balloons: {exc}")

    # 7. Extract CRI Audio (Voice, BGM with loop points, SE)
    res_aud = extract_episode_audio(
        accessor=accessor,
        shared_dir=cfg.shared_dir,
        tmp_root=cfg.tmp_dir,
        vgmstream=vgmstream,
        voice_banks=deps.voice_banks,
        bgm_cues=deps.bgm_cues,
        se_cues=deps.se_cues,
        force=force,
    )

    manifest: dict[str, Any] = {
        "schema_version": MANIFEST_SCHEMA_VERSION,
        "episode_uid": episode_uid,
        "base_data_url": "/data",
        "backgrounds": res_2d["backgrounds"],
        "subimages": res_2d["subimages"],
        "stills": res_2d["stills"],
        "transitions": res_2d["transitions"],
        "effects2d": res_2d["effects2d"],
        "linework": linework_url,
        "charastands": res_cs["charastands"],
        "emotions2d": res_cs["emotions2d"],
        "live2d": res_l2d,
        "live2d_meta": res_l2d_meta,
        "dot_stages": res_dot["dot_stages"],
        "dot_assets": res_dot["dot_assets"],
        "dot_objects": res_dot["dot_objects"],
        "dot_prefabs": res_dot["dot_prefabs"],
        "dot_units": res_dot["dot_units"],
        "dot_emos": res_dot["dot_emos"],
        "dot_icons": res_dot["dot_icons"],
        "dot_balloons": res_dot["dot_balloons"],
        "bgm": res_aud["bgm"],
        "se": res_aud["se"],
        "voices": res_aud["voices"],
    }
    tmp_mf = manifest_path.with_suffix(".json.tmp")
    tmp_mf.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp_mf.replace(manifest_path)

    return {
        "episode_uid": episode_uid,
        "manifest": manifest,
        "parts": parts,
        "fts_by_script": fts_by_script,
        "has_dot_stage": deps.has_dot_stage,
        "has_live2d": deps.has_live2d,
        "errors": errors,
    }


def execute_ui_pack_worker(data_dir_str: str, force: bool = False) -> dict[str, Any]:
    cfg = ConfigManager(data_dir=Path(data_dir_str))
    accessor = BundleAccessor.from_config(cfg, allow_network=True)
    return extract_ui_pack(accessor, cfg.shared_dir, force=force)


@dataclass
class JobState:
    job_id: str
    kind: str
    priority: str  # 'P0' | 'P1'
    status: str = "queued"  # queued | running | completed | failed | cancelled
    title: str = ""
    episode_uid: str | None = None
    progress: float = 0.0
    completed_steps: int = 0
    total_steps: int = 1
    current_step: str = ""
    error: str | None = None
    created_at: str = field(default_factory=lambda: datetime.now(timezone.utc).isoformat())
    bytes_downloaded: int = 0
    speed_bps: float = 0.0
    phase: str = ""  # 'downloading' | 'extracting' | 'syncing' | ''
    download_completed: int = 0
    download_total: int = 0
    cancel_requested: bool = False
    done_event: threading.Event = field(default_factory=threading.Event, repr=False)
    result_payload: dict[str, Any] | None = field(default=None, repr=False)
    _last_emit_ts: float = field(default=0.0, repr=False)
    _speed_ts: float = field(default_factory=time.monotonic, repr=False)
    _speed_bytes: int = field(default=0, repr=False)

    def to_dict(self) -> dict[str, Any]:
        return {
            "job_id": self.job_id,
            "kind": self.kind,
            "priority": self.priority,
            "status": self.status,
            "title": self.title,
            "episode_uid": self.episode_uid,
            "progress": round(self.progress, 1),
            "completed_steps": self.completed_steps,
            "total_steps": self.total_steps,
            "current_step": self.current_step,
            "error": self.error,
            "created_at": self.created_at,
            "bytes_downloaded": int(self.bytes_downloaded),
            "speed_bps": round(float(self.speed_bps), 1),
            "phase": self.phase or None,
            "download_completed": int(self.download_completed),
            "download_total": int(self.download_total),
        }


class ExtractionScheduler:
    """
    Dual-priority extraction & download scheduler:
      - P0 (`prepare_episode`): Preemptive instant on-demand playback preparation (1-3s).
      - P1 (`ui_pack`, `import_local_cache`, `batch_download`, `sync_meta`): Background queue that yields to P0 between items!
    """

    def __init__(
        self,
        cfg: ConfigManager,
        store: SQLiteStore,
        sse: SseBroker,
        use_subprocess_pool: bool | None = None,
    ) -> None:
        self.cfg = cfg
        self.store = store
        self.sse = sse
        if use_subprocess_pool is None:
            use_subprocess_pool = os.environ.get("DOTABYSS_INLINE_WORKER", "") != "1"
        self.use_subprocess_pool = use_subprocess_pool

        self._lock = threading.RLock()
        self._jobs: dict[str, JobState] = {}
        self._active_p0_by_uid: dict[str, JobState] = {}
        self._p0_count = 0
        self._p0_clear_cond = threading.Condition(self._lock)

        self._p1_queue: queue.Queue[tuple[JobState, Callable[[JobState], None]]] = queue.Queue()
        self._stop = False
        self._pool: ProcessPoolExecutor | None = None
        self._p1_thread = threading.Thread(target=self._p1_loop, name="dotabyss-p1-scheduler", daemon=True)
        self._p1_thread.start()

        self._accessor_cache: BundleAccessor | None = None
        self._accessor_lock = threading.Lock()

    def get_accessor(self, reload: bool = False) -> BundleAccessor:
        with self._accessor_lock:
            if self._accessor_cache is None or reload:
                self._accessor_cache = BundleAccessor.from_config(self.cfg, allow_network=True)
            return self._accessor_cache

    def _get_pool(self) -> ProcessPoolExecutor:
        with self._lock:
            if self._pool is None:
                self._pool = ProcessPoolExecutor(max_workers=2, max_tasks_per_child=50)
            return self._pool

    def shutdown(self) -> None:
        self._stop = True
        with self._lock:
            if self._pool is not None:
                self._pool.shutdown(wait=False, cancel_futures=True)
                self._pool = None

    def is_ui_pack_ready(self) -> bool:
        mf = self.cfg.shared_dir / "ui" / "pack_manifest.json"
        if not mf.is_file():
            return False
        try:
            doc = json.loads(mf.read_text(encoding="utf-8"))
            return isinstance(doc, dict) and doc.get("schemaVersion") == UI_PACK_SCHEMA_VERSION
        except Exception:
            return False

    def _data_url_to_path(self, url: Any) -> Path | None:
        if not isinstance(url, str) or not url.startswith("/data/"):
            return None
        rel = url[len("/data/") :].lstrip("/")
        if not rel:
            return None
        return self.cfg.data_dir / rel

    @staticmethod
    def _json_has_schema(path: Path | None, expected_version: int) -> bool:
        if path is None or not path.is_file():
            return False
        try:
            doc = json.loads(path.read_text(encoding="utf-8"))
            return isinstance(doc, dict) and doc.get("schemaVersion") == expected_version
        except Exception:
            return False

    def _is_manifest_cache_current(self, manifest: dict[str, Any]) -> bool:
        if not isinstance(manifest, dict):
            return False
        if manifest.get("schema_version") != MANIFEST_SCHEMA_VERSION:
            return False

        # 1. 3D/2.5D DotStage, DotAsset, DotObject, DotPrefab & 2D Effects (`stage.json`)
        for scene_cat in ("dot_stages", "dot_assets", "dot_objects", "dot_prefabs", "effects2d"):
            for url in (manifest.get(scene_cat) or {}).values():
                sp = self._data_url_to_path(url)
                if not self._json_has_schema(sp, DOT_SCENE_SCHEMA_VERSION):
                    return False
                try:
                    sdoc = json.loads(sp.read_text(encoding="utf-8"))  # type: ignore[union-attr]
                    if not _is_cached_prefab_scene_healthy(sdoc, sp.parent):  # type: ignore[union-attr]
                        return False
                except Exception:
                    return False

        # 2. Spine 4.1.23 DotUnits (`meta.json`)
        for url in (manifest.get("dot_units") or {}).values():
            if not self._json_has_schema(self._data_url_to_path(url), DOT_UNIT_SCHEMA_VERSION):
                return False

        # 3. 3D World SD Emotions (`emo.json`)
        for url in set((manifest.get("dot_emos") or {}).values()):
            ep = self._data_url_to_path(url)
            if not self._json_has_schema(ep, DOT_EMO_SCHEMA_VERSION):
                return False
            try:
                edoc = json.loads(ep.read_text(encoding="utf-8"))  # type: ignore[union-attr]
                e_urls = [
                    u
                    for u in (
                        [edoc.get("balloonUrl"), edoc.get("iconUrl")]
                        + [p.get("url") for p in (edoc.get("parts") or []) if isinstance(p, dict)]
                    )
                    if isinstance(u, str) and u.strip()
                ]
                if not e_urls or not all(
                    (ep.parent / Path(u).name).is_file() and (ep.parent / Path(u).name).stat().st_size > 0  # type: ignore[union-attr]
                    for u in e_urls
                ):
                    return False
            except Exception:
                return False

        # 4. 3D DotCharaIcons (`icons.json` + face PNGs)
        for face_map in (manifest.get("dot_icons") or {}).values():
            if not isinstance(face_map, dict) or not face_map:
                return False
            checked_icon_dir: Path | None = None
            for face_url in face_map.values():
                fp = self._data_url_to_path(face_url)
                if fp is None or not fp.is_file():
                    return False
                if checked_icon_dir is None:
                    checked_icon_dir = fp.parent
            if checked_icon_dir is None or not self._json_has_schema(
                checked_icon_dir / "icons.json", DOT_ICON_SCHEMA_VERSION
            ):
                return False

        # 5. 3D World/Screen Balloons (`balloons.json` + window base PNGs)
        db_doc = manifest.get("dot_balloons")
        if db_doc is not None:
            if not isinstance(db_doc, dict) or db_doc.get("schemaVersion") != DOT_BALLOONS_SCHEMA_VERSION:
                return False
            balloons_json = self.cfg.shared_dir / "dot_balloons" / "balloons.json"
            if not self._json_has_schema(balloons_json, DOT_BALLOONS_SCHEMA_VERSION):
                return False
            for win_cfg in (db_doc.get("windows") or {}).values():
                if isinstance(win_cfg, dict):
                    bp = self._data_url_to_path(win_cfg.get("baseUrl"))
                    if bp is None or not bp.is_file():
                        return False

        # 6. 2D EventStills (`still.json`) & Screen-space LineWork (`linework.json`)
        for url in (manifest.get("stills") or {}).values():
            sp = self._data_url_to_path(url)
            if not self._json_has_schema(sp, STILL_SCHEMA_VERSION):
                return False
            try:
                sdoc = json.loads(sp.read_text(encoding="utf-8"))  # type: ignore[union-attr]
                if not sdoc.get("layers"):
                    return False
            except Exception:
                return False
        lw_url = manifest.get("linework")
        if lw_url and not self._json_has_schema(self._data_url_to_path(lw_url), LINEWORK_SCHEMA_VERSION):
            return False

        # 7. 2D CharaStands (`manifest.json`) & 2D Emotions (`emotion.json`)
        for url in (manifest.get("charastands") or {}).values():
            cp = self._data_url_to_path(url)
            if not self._json_has_schema(cp, CHARASTAND_SCHEMA_VERSION):
                return False
            try:
                cdoc = json.loads(cp.read_text(encoding="utf-8"))  # type: ignore[union-attr]
                if not (
                    cdoc.get("baseLayers")
                    or cdoc.get("faces")
                    or cdoc.get("backLayers")
                    or cdoc.get("frontLayers")
                ):
                    return False
            except Exception:
                return False
        for url in (manifest.get("emotions2d") or {}).values():
            ep2 = self._data_url_to_path(url)
            if not self._json_has_schema(ep2, EMOTION2D_SCHEMA_VERSION):
                return False
            try:
                e2doc = json.loads(ep2.read_text(encoding="utf-8"))  # type: ignore[union-attr]
                e2parts = e2doc.get("parts") or []
                if not isinstance(e2parts, list) or not e2parts or not any(
                    isinstance(p, dict)
                    and isinstance(p.get("url"), str)
                    and (ep2.parent / Path(p["url"]).name).is_file()  # type: ignore[union-attr]
                    and (ep2.parent / Path(p["url"]).name).stat().st_size > 0  # type: ignore[union-attr]
                    for p in e2parts
                ):
                    return False
            except Exception:
                return False

        # 8. Live2D Cubism 4 (`model3.json` + `live2d_meta.json`)
        l2d_map = manifest.get("live2d") or {}
        l2d_meta_map = manifest.get("live2d_meta") or {}
        if l2d_map and not l2d_meta_map:
            return False
        for mk, model_url in l2d_map.items():
            mp = self._data_url_to_path(model_url)
            if mp is None or not mp.is_file():
                return False
            meta_url = l2d_meta_map.get(mk)
            meta_path = self._data_url_to_path(meta_url) if meta_url else (mp.parent / "live2d_meta.json")
            if not self._json_has_schema(meta_path, LIVE2D_SCHEMA_VERSION):
                return False
        for meta_url in l2d_meta_map.values():
            if not self._json_has_schema(self._data_url_to_path(meta_url), LIVE2D_SCHEMA_VERSION):
                return False

        # 9. Flat image assets (backgrounds, transitions, subimages)
        for img_cat in ("backgrounds", "transitions"):
            for url in (manifest.get(img_cat) or {}).values():
                p = self._data_url_to_path(url)
                if p is None or not p.is_file():
                    return False
        for sub_val in (manifest.get("subimages") or {}).values():
            s_url = sub_val.get("url") if isinstance(sub_val, dict) else sub_val
            p = self._data_url_to_path(s_url)
            if p is None or not p.is_file():
                return False

        return True

    def load_cached_episode_bundle(self, episode_uid: str, scripts: list[str]) -> tuple[dict[str, Any], list[dict[str, Any]]] | None:
        safe_uid = episode_uid.replace(":", "_")
        ep_dir = self.cfg.stories_dir / safe_uid
        mf_path = ep_dir / "manifest.json"
        if not mf_path.is_file():
            return None
        try:
            manifest = json.loads(mf_path.read_text(encoding="utf-8"))
            if not self._is_manifest_cache_current(manifest):
                return None
            i18n = I18nMapper(self.cfg.translations_dir)
            parts: list[dict[str, Any]] = []
            for idx, sid in enumerate(scripts):
                cp = ep_dir / f"{sid}.compiled.json"
                if not cp.is_file():
                    return None
                doc = json.loads(cp.read_text(encoding="utf-8"))
                doc["part_index"] = idx
                doc["total_parts"] = len(scripts)
                doc["translations"] = i18n.build_script_translation_payload(sid, compiled_rows=doc.get("rows"))
                parts.append(doc)
            return manifest, parts
        except Exception:
            return None

    def list_jobs(self, active_only: bool = False) -> list[dict[str, Any]]:
        with self._lock:
            items = list(self._jobs.values())
        if active_only:
            items = [j for j in items if j.status in ("queued", "running")]
        items.sort(key=lambda j: j.created_at, reverse=True)
        return [j.to_dict() for j in items[:100]]

    def cancel_job(self, job_id: str) -> dict[str, Any] | None:
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                return None
            job.cancel_requested = True
            if job.status == "queued":
                job.status = "cancelled"
                job.done_event.set()
        self._emit_job(job, "job_failed" if job.status == "cancelled" else "job_progress")
        return job.to_dict()

    def _emit_job(self, job: JobState, event_type: str) -> None:
        with self._lock:
            job._last_emit_ts = time.monotonic()
            snapshot = job.to_dict()
            ep_uid = job.episode_uid
        self.sse.publish({"type": event_type, "job": snapshot, "episode_uid": ep_uid})

    def _emit_job_throttled(
        self,
        job: JobState,
        event_type: str = "job_progress",
        *,
        min_interval: float = 0.25,
        force: bool = False,
    ) -> None:
        now = time.monotonic()
        with self._lock:
            if not force and (now - job._last_emit_ts) < min_interval:
                return
            job._last_emit_ts = now
            snapshot = job.to_dict()
            ep_uid = job.episode_uid
        self.sse.publish({"type": event_type, "job": snapshot, "episode_uid": ep_uid})

    @staticmethod
    def _record_job_bytes(job: JobState, total_bytes: int, *, lock: threading.RLock | None = None) -> None:
        def _apply() -> None:
            now = time.monotonic()
            if total_bytes < job.bytes_downloaded:
                return
            job.bytes_downloaded = int(total_bytes)
            dt = now - job._speed_ts
            if dt >= 0.2:
                delta_b = job.bytes_downloaded - job._speed_bytes
                inst_bps = max(0.0, delta_b / dt)
                job.speed_bps = inst_bps if job.speed_bps <= 0.0 else (0.55 * inst_bps + 0.45 * job.speed_bps)
                job._speed_ts = now
                job._speed_bytes = job.bytes_downloaded

        if lock is not None:
            with lock:
                _apply()
        else:
            _apply()

    def _persist_episode_result(self, episode_uid: str, res: dict[str, Any]) -> None:
        self.store.mark_episode_cached(
            episode_uid,
            is_cached=True,
            has_dot_stage=bool(res.get("has_dot_stage")),
            has_live2d=bool(res.get("has_live2d")),
        )
        for sid, fts_rows in (res.get("fts_by_script") or {}).items():
            if fts_rows:
                self.store.index_extracted_script_fts(episode_uid, sid, fts_rows)

    def _prefetch_episode_bundles_with_telemetry(
        self,
        acc: BundleAccessor,
        scripts: list[str],
        *,
        cancel_check: Callable[[], bool] | None = None,
        on_progress: Callable[[int, int, int], None] | None = None,
    ) -> dict[str, int]:
        """Prefetch script bundles -> compile in-memory -> resolve & prefetch all visual/audio dependency bundles."""
        script_bids: list[int] = []
        for sid in scripts:
            pk = find_novel_script_key(acc, sid)
            if pk is not None:
                try:
                    owner, kdeps = acc.get_bundle_and_dep_ids(pk)
                    if owner not in script_bids:
                        script_bids.append(owner)
                    for kd in kdeps:
                        if kd not in script_bids:
                            script_bids.append(kd)
                except KeyError:
                    pass

        total_bytes = 0
        s_stats: dict[str, int] = {"total": 0, "cached": 0, "downloaded": 0, "failed": 0, "cancelled": 0, "bytes_downloaded": 0}
        if script_bids:
            def _cb_scripts(comp: int, tot: int, nb: int, _cached: int) -> None:
                if on_progress is not None:
                    on_progress(comp, tot, nb)

            s_stats = acc.prefetch_bundles(
                script_bids,
                include_deps=True,
                cancel_check=cancel_check,
                progress_cb=_cb_scripts if on_progress is not None else None,
            )
            total_bytes += int(s_stats.get("bytes_downloaded", 0))
            if cancel_check is not None and cancel_check():
                return s_stats

        compiled_parts: list[dict[str, Any]] = []
        for idx_s, sid in enumerate(scripts):
            if cancel_check is not None and cancel_check():
                return s_stats
            try:
                raw_txt = read_novel_text_from_accessor(acc, sid)
                compiled, _ = compile_novel_csv(sid, raw_txt, part_index=idx_s, total_parts=len(scripts))
                compiled_parts.append(compiled)
            except Exception:
                continue

        if not compiled_parts:
            return s_stats

        deps = resolve_episode_dependencies(acc, scripts, compiled_parts)
        dep_bids = collect_episode_bundle_ids(acc, deps)
        if not dep_bids:
            return s_stats

        base_bytes = total_bytes

        def _cb_deps(comp: int, tot: int, nb: int, _cached: int) -> None:
            if on_progress is not None:
                on_progress(comp, tot, base_bytes + nb)

        d_stats = acc.prefetch_bundles(
            dep_bids,
            include_deps=True,
            cancel_check=cancel_check,
            progress_cb=_cb_deps if on_progress is not None else None,
        )
        d_stats["bytes_downloaded"] = base_bytes + int(d_stats.get("bytes_downloaded", 0))
        return d_stats

    def _reset_broken_pool(self) -> None:
        with self._lock:
            old = self._pool
            self._pool = None
        if old is not None:
            try:
                old.shutdown(wait=False, cancel_futures=True)
            except Exception:
                pass

    def _run_episode_worker(self, episode_uid: str, scripts: list[str], force: bool = False) -> dict[str, Any]:
        if self.use_subprocess_pool:
            try:
                fut: Future[dict[str, Any]] = self._get_pool().submit(
                    execute_episode_extraction_worker,
                    str(self.cfg.data_dir),
                    episode_uid,
                    scripts,
                    force,
                )
                res = fut.result()
            except BrokenProcessPool:
                self._reset_broken_pool()
                fut = self._get_pool().submit(
                    execute_episode_extraction_worker,
                    str(self.cfg.data_dir),
                    episode_uid,
                    scripts,
                    force,
                )
                res = fut.result()
        else:
            res = execute_episode_extraction_worker(
                str(self.cfg.data_dir),
                episode_uid,
                scripts,
                force,
            )

        # Persist cached flags & FTS5 dialogue lines into SQLite
        self._persist_episode_result(episode_uid, res)
        return res

    # ------------------------------------------------------------------
    # P0 Preemptive On-Demand Episode Preparation
    # ------------------------------------------------------------------
    def enqueue_prepare_episode(self, episode: dict[str, Any], force: bool = False) -> JobState:
        uid = str(episode["episode_uid"])
        scripts = list(episode["scripts"])
        with self._lock:
            existing = self._active_p0_by_uid.get(uid)
            if existing is not None and existing.status in ("queued", "running"):
                return existing

            job = JobState(
                job_id=f"p0_{uuid.uuid4().hex[:10]}",
                kind="prepare_episode",
                priority="P0",
                status="running",
                title=f"准备舞台：{episode.get('title_zh_hans') or episode['title_ja']}",
                episode_uid=uid,
                progress=10.0,
                completed_steps=0,
                total_steps=max(1, len(scripts) + 1),
                current_step="解析剧本与舞台依赖...",
            )
            self._jobs[job.job_id] = job
            self._active_p0_by_uid[uid] = job
            self._p0_count += 1

        self._emit_job(job, "job_progress")
        t = threading.Thread(
            target=self._execute_p0_thread,
            args=(job, uid, scripts, force),
            name=f"p0-{uid}",
            daemon=True,
        )
        t.start()
        return job

    def _execute_p0_thread(self, job: JobState, uid: str, scripts: list[str], force: bool) -> None:
        try:
            job.phase = "downloading"
            job.progress = 8.0
            job.current_step = "正在并发预拉本话剧本与资源..."
            self._emit_job(job, "job_progress")

            try:
                acc = self.get_accessor()

                def _on_p0_dl(comp: int, tot: int, nbytes: int) -> None:
                    with self._lock:
                        job.phase = "downloading"
                        job.download_completed = comp
                        job.download_total = max(tot, comp)
                        self._record_job_bytes(job, nbytes)
                        if tot > 0:
                            job.progress = 10.0 + (comp / tot) * 45.0
                        job.current_step = f"正在下载资源 ({comp}/{max(1, tot)})..."
                    self._emit_job_throttled(job, "job_progress")

                self._prefetch_episode_bundles_with_telemetry(acc, scripts, on_progress=_on_p0_dl)
            except Exception:
                pass

            job.phase = "extracting"
            job.progress = max(job.progress, 55.0)
            job.current_step = "正在解包立绘、像素舞台与音频..."
            self._emit_job(job, "job_progress")

            res = self._run_episode_worker(uid, scripts, force=force)
            job.result_payload = res
            job.progress = 100.0
            job.speed_bps = 0.0
            job.completed_steps = job.total_steps
            job.current_step = "就绪"
            job.status = "completed"
            self._emit_job(job, "job_completed")
            self.sse.publish({"type": "episode_ready", "episode_uid": uid, "job": job.to_dict()})
        except Exception as exc:
            job.status = "failed"
            job.error = str(exc)
            job.current_step = f"提取失败: {exc}"
            self._emit_job(job, "job_failed")
        finally:
            job.done_event.set()
            with self._p0_clear_cond:
                self._active_p0_by_uid.pop(uid, None)
                self._p0_count = max(0, self._p0_count - 1)
                if self._p0_count == 0:
                    self._p0_clear_cond.notify_all()

    # ------------------------------------------------------------------
    # P1 Background Batch Jobs (yields automatically whenever P0 > 0!)
    # ------------------------------------------------------------------
    def _yield_to_p0(self) -> None:
        with self._p0_clear_cond:
            while self._p0_count > 0 and not self._stop:
                self._p0_clear_cond.wait(timeout=0.5)

    def _p1_loop(self) -> None:
        while not self._stop:
            try:
                job, runner = self._p1_queue.get(timeout=0.5)
            except queue.Empty:
                continue
            if job.cancel_requested or job.status == "cancelled":
                job.status = "cancelled"
                job.done_event.set()
                continue

            self._yield_to_p0()
            job.status = "running"
            self._emit_job(job, "job_progress")
            try:
                runner(job)
                if job.cancel_requested:
                    job.status = "cancelled"
                    self._emit_job(job, "job_failed")
                else:
                    job.progress = 100.0
                    job.status = "completed"
                    self._emit_job(job, "job_completed")
            except Exception as exc:
                job.status = "failed"
                job.error = str(exc)
                self._emit_job(job, "job_failed")
            finally:
                job.done_event.set()

    def create_p1_job(self, payload: dict[str, Any]) -> JobState:
        kind = str(payload.get("kind") or "batch_download")
        title_map = {
            "ui_pack": "提取图鉴大厅视觉封面与头像包",
            "import_local_cache": "扫描并导入本地客户端已缓存剧情",
            "batch_download": "批量下载并提取离线剧情资源",
            "sync_meta": "同步最新 MasterData、Catalog 与汉化库",
        }
        job = JobState(
            job_id=f"p1_{uuid.uuid4().hex[:10]}",
            kind=kind,
            priority="P1",
            status="queued",
            title=str(payload.get("title") or title_map.get(kind, kind)),
        )
        with self._lock:
            self._jobs[job.job_id] = job

        if kind == "ui_pack":
            runner = lambda j: self._run_ui_pack_job(j, force=bool(payload.get("force", False)))
        elif kind == "sync_meta":
            runner = lambda j: self._run_sync_meta_job(j, force_online=bool(payload.get("force_online", False)))
        elif kind == "import_local_cache":
            runner = self._run_import_local_cache_job
        else:
            runner = lambda j: self._run_batch_episodes_job(j, payload)

        self._p1_queue.put((job, runner))
        self._emit_job(job, "job_progress")
        return job

    def _run_ui_pack_job(self, job: JobState, force: bool = False) -> None:
        job.phase = "downloading"
        job.current_step = "正在并发拉取并提取章节封面、活动横幅与角色头像..."
        self._emit_job(job, "job_progress")

        # Run Producer-Consumer pipeline directly on the P1 thread so download & decode overlap
        # while streaming real-time dual-phase progress and transfer speed over SSE.
        acc = self.get_accessor()

        def _on_telemetry(t: dict[str, Any]) -> None:
            phase = str(t.get("phase") or "extracting")
            dl_c = int(t.get("download_completed", 0))
            dl_t = int(t.get("download_total", 0))
            dec_c = int(t.get("decode_completed", 0))
            dec_t = max(1, int(t.get("decode_total", 1)))
            nbytes = int(t.get("bytes_downloaded", 0))
            sample = str(t.get("sample") or "")

            with self._lock:
                job.phase = phase
                job.download_completed = dl_c
                job.download_total = dl_t
                job.completed_steps = dec_c
                job.total_steps = dec_t
                self._record_job_bytes(job, nbytes)

                dl_ratio = (dl_c / dl_t) if dl_t > 0 else 1.0
                dec_ratio = dec_c / dec_t
                job.progress = min(99.5, (dl_ratio * 0.45 + dec_ratio * 0.55) * 100.0)
                if sample:
                    job.current_step = f"流水线提取 UI 资源 (下载 {dl_c}/{max(1, dl_t)} · 解包 {dec_c}/{dec_t}): {sample}"
                else:
                    job.current_step = f"正在并发拉取 UI 资源包 ({dl_c}/{max(1, dl_t)})..."
            self._emit_job_throttled(job, "job_progress")

        summary = extract_ui_pack(
            acc,
            self.cfg.shared_dir,
            force=force,
            cancel_check=lambda: job.cancel_requested,
            yield_cb=self._yield_to_p0,
            telemetry_cb=_on_telemetry,
        )

        job.result_payload = summary
        job.speed_bps = 0.0
        if not summary.get("cancelled") and not job.cancel_requested:
            job.phase = "extracting"
            job.current_step = f"完成 ({summary.get('extracted', 0)} 新增, {summary.get('skippedCached', 0)} 已缓存)"
            self.sse.publish({"type": "ui_pack_ready", "job": job.to_dict()})
        else:
            job.current_step = "已取消"

    def _run_sync_meta_job(self, job: JobState, force_online: bool = False) -> None:
        job.phase = "syncing"
        job.current_step = "同步 Catalog 与 MasterData..."
        job.progress = 20.0
        self._emit_job(job, "job_progress")
        run_dotabyss_sync_meta(self.cfg, force_online=force_online)

        job.current_step = "构建剧情分类库与汉化字典..."
        job.progress = 60.0
        self._emit_job(job, "job_progress")
        acc = self.get_accessor(reload=True)
        build_library_database(cfg=self.cfg, store=self.store, accessor=acc, sync_translations=True)
        self.sse.publish({"type": "meta_synced", "job": job.to_dict()})

    def _run_import_local_cache_job(self, job: JobState) -> None:
        acc = self.get_accessor()
        eps, _ = self.store.query_episodes(limit=2000)
        # Identify episodes whose entry_script `.txt` bundle is already present in L1 client cache or L2 CAS!
        local_eps: list[dict[str, Any]] = []
        for ep in eps:
            if ep["is_cached"]:
                continue
            all_scripts_local = True
            for sid in ep["scripts"]:
                from backend.pipeline.extract_novel import find_novel_script_key

                pk = find_novel_script_key(acc, sid)
                if pk is None:
                    all_scripts_local = False
                    break
                rec = acc.get_bundle_record(acc.keys[pk])
                if rec is None or acc.provider.is_cached_locally(rec) is None:
                    all_scripts_local = False
                    break
            if all_scripts_local:
                local_eps.append(ep)

        job.total_steps = max(1, len(local_eps))
        if not local_eps:
            job.current_step = "本地客户端暂无尚未导入的已缓存剧本（可点播任意剧集按需秒下）"
            return

        for idx, ep in enumerate(local_eps, start=1):
            if job.cancel_requested:
                return
            self._yield_to_p0()
            job.completed_steps = idx - 1
            job.progress = ((idx - 1) / len(local_eps)) * 100.0
            job.current_step = f"导入本地缓存 ({idx}/{len(local_eps)}): {ep.get('title_zh_hans') or ep['title_ja']}"
            self._emit_job(job, "job_progress")
            self._run_episode_worker(ep["episode_uid"], ep["scripts"], force=False)
            job.completed_steps = idx
            self.sse.publish({"type": "episode_ready", "episode_uid": ep["episode_uid"], "job": job.to_dict()})

    def _run_batch_episodes_job(self, job: JobState, payload: dict[str, Any]) -> None:
        uids: list[str] | None = payload.get("episode_uids")
        if uids:
            targets = [ep for uid in uids if (ep := self.store.get_episode(uid)) is not None]
        else:
            raw_sec = (payload.get("section") or "").strip().lower() or None
            eff_sfw = bool(self.cfg.settings.sfw_mode)
            eff_hide_ntr = bool(self.cfg.settings.hide_ntr)
            q_section: str | None = raw_sec
            q_is_r18: bool | None = None
            if raw_sec == "main":
                q_section = "main,prologue"
                q_is_r18 = False
            elif raw_sec == "event":
                q_section = "event,side,other"
                q_is_r18 = False
            elif raw_sec == "character":
                q_section = "character,character_skin,home_mini"
                q_is_r18 = False
            elif raw_sec == "r18":
                q_section = None
                q_is_r18 = True

            if raw_sec == "r18" and eff_sfw:
                targets = []
            else:
                targets, _ = self.store.query_episodes(
                    section=q_section,
                    collection_id=payload.get("collection_id"),
                    character_id=payload.get("character_id"),
                    is_r18=q_is_r18,
                    sfw_mode=eff_sfw,
                    hide_ntr=eff_hide_ntr,
                    limit=2000,
                )
                targets = [ep for ep in targets if not ep["is_cached"]]

        total_eps = len(targets)
        job.total_steps = max(1, total_eps)
        if total_eps == 0:
            job.current_step = "所选范围全部剧集已离线缓存，无需下载"
            return

        acc_batch: BundleAccessor | None = None
        try:
            acc_batch = self.get_accessor()
        except Exception:
            acc_batch = None

        job.phase = "downloading"
        job.download_completed = 0
        job.download_total = total_eps
        job.current_step = f"准备滑窗预拉与并行提取 ({total_eps} 话)..."
        self._emit_job(job, "job_progress")

        window_size = 4
        window_sem = threading.Semaphore(window_size)
        ready_q: queue.Queue[dict[str, Any] | None] = queue.Queue()
        dl_lock = threading.Lock()
        committed_bytes = 0
        prefetched_eps = 0

        def _prefetch_loop() -> None:
            nonlocal committed_bytes, prefetched_eps
            try:
                # Step 1: Prefetch script bundles for the initial window ahead of extraction
                if acc_batch is not None:
                    first_script_bids: list[int] = []
                    for ep_head in targets[: min(total_eps, window_size * 2)]:
                        for sid in ep_head.get("scripts") or []:
                            pk = find_novel_script_key(acc_batch, sid)
                            if pk is not None:
                                bid = acc_batch.keys.get(pk)
                                if bid is not None and bid not in first_script_bids:
                                    first_script_bids.append(bid)
                    if first_script_bids and not job.cancel_requested:
                        self._yield_to_p0()
                        if not job.cancel_requested:
                            s_res = acc_batch.prefetch_bundles(
                                first_script_bids,
                                include_deps=True,
                                cancel_check=lambda: job.cancel_requested or self._p0_count > 0,
                            )
                            with dl_lock:
                                committed_bytes += int(s_res.get("bytes_downloaded", 0))
                                self._record_job_bytes(job, committed_bytes, lock=self._lock)

                # Step 2: Sliding-window 4-episode lookahead prefetch overlapping with extraction workers
                for ep_obj in targets:
                    while not window_sem.acquire(timeout=0.1):
                        if job.cancel_requested or self._stop:
                            return
                    if job.cancel_requested or self._stop:
                        return

                    if acc_batch is not None:
                        while not job.cancel_requested and not self._stop:
                            self._yield_to_p0()
                            if job.cancel_requested or self._stop:
                                return
                            with dl_lock:
                                base_b = committed_bytes

                            def _on_ep_dl(comp: int, tot: int, nb: int) -> None:
                                with self._lock:
                                    self._record_job_bytes(job, base_b + nb)
                                    if job.completed_steps == 0:
                                        job.phase = "downloading"
                                        job.current_step = (
                                            f"预拉第 1/{total_eps} 话资源 ({comp}/{max(1, tot)}): "
                                            f"{ep_obj.get('title_zh_hans') or ep_obj['title_ja']}"
                                        )
                                self._emit_job_throttled(job, "job_progress")

                            try:
                                pf_stats = self._prefetch_episode_bundles_with_telemetry(
                                    acc_batch,
                                    list(ep_obj.get("scripts") or []),
                                    cancel_check=lambda: job.cancel_requested or self._p0_count > 0,
                                    on_progress=_on_ep_dl,
                                )
                                with dl_lock:
                                    committed_bytes = base_b + int(pf_stats.get("bytes_downloaded", 0))
                                    self._record_job_bytes(job, committed_bytes, lock=self._lock)
                                # If paused solely because P0 arrived, yield to P0 and finish prefetching this episode
                                if pf_stats.get("cancelled", 0) > 0 and not job.cancel_requested and self._p0_count > 0:
                                    continue
                            except Exception:
                                pass
                            break

                    if job.cancel_requested or self._stop:
                        return

                    with dl_lock:
                        prefetched_eps += 1
                    with self._lock:
                        job.download_completed = prefetched_eps
                        job.download_total = total_eps
                    ready_q.put(ep_obj)
            finally:
                ready_q.put(None)

        pf_thread = threading.Thread(target=_prefetch_loop, name=f"p1-prefetch-{job.job_id}", daemon=True)
        pf_thread.start()

        max_workers_in_flight = 2 if self.use_subprocess_pool else 1
        in_flight: dict[Future[dict[str, Any]], dict[str, Any]] = {}
        producer_done = False
        completed_eps = 0
        failed_eps = 0
        failed_errors: list[str] = []

        def _finish_episode(ep_done: dict[str, Any], res_obj: dict[str, Any], *, already_persisted: bool = False) -> None:
            nonlocal completed_eps
            if not already_persisted:
                self._persist_episode_result(ep_done["episode_uid"], res_obj)
            completed_eps += 1
            with self._lock:
                job.completed_steps = completed_eps
                job.progress = (completed_eps / max(1, total_eps)) * 100.0
                job.phase = "extracting"
                job.current_step = (
                    f"离线提取 ({completed_eps}/{total_eps}): "
                    f"{ep_done.get('title_zh_hans') or ep_done['title_ja']}"
                )
                snap = job.to_dict()
            self.sse.publish({"type": "episode_ready", "episode_uid": ep_done["episode_uid"], "job": snap})
            self._emit_job_throttled(job, "job_progress", force=(completed_eps == total_eps))
            window_sem.release()

        def _record_episode_failure(ep_failed: dict[str, Any], exc: Exception) -> None:
            nonlocal completed_eps, failed_eps
            failed_eps += 1
            completed_eps += 1
            failed_errors.append(f"{ep_failed['episode_uid']}: {exc}")
            with self._lock:
                job.completed_steps = completed_eps
                job.progress = (completed_eps / max(1, total_eps)) * 100.0
                job.phase = "extracting"
                job.current_step = (
                    f"离线提取 ({completed_eps}/{total_eps}，跳过 {failed_eps} 失败): "
                    f"{ep_failed.get('title_zh_hans') or ep_failed['title_ja']}"
                )
            self._emit_job_throttled(job, "job_progress", force=(completed_eps == total_eps))
            window_sem.release()

        try:
            while not producer_done or in_flight:
                if job.cancel_requested or self._stop:
                    break

                # Submit newly prefetched episodes up to dual-worker concurrency (yielding to P0 first)
                while not producer_done and len(in_flight) < max_workers_in_flight:
                    if job.cancel_requested or self._stop:
                        break
                    self._yield_to_p0()
                    if job.cancel_requested or self._stop:
                        break
                    try:
                        next_ep = ready_q.get(timeout=0.05 if in_flight else 0.25)
                    except queue.Empty:
                        break
                    if next_ep is None:
                        producer_done = True
                        break

                    with self._lock:
                        job.phase = "extracting"
                        job.current_step = (
                            f"并行提取 ({completed_eps + 1}/{total_eps}): "
                            f"{next_ep.get('title_zh_hans') or next_ep['title_ja']}"
                        )
                    self._emit_job_throttled(job, "job_progress")

                    if self.use_subprocess_pool:
                        try:
                            fut = self._get_pool().submit(
                                execute_episode_extraction_worker,
                                str(self.cfg.data_dir),
                                next_ep["episode_uid"],
                                list(next_ep["scripts"]),
                                False,
                            )
                        except BrokenProcessPool:
                            self._reset_broken_pool()
                            fut = self._get_pool().submit(
                                execute_episode_extraction_worker,
                                str(self.cfg.data_dir),
                                next_ep["episode_uid"],
                                list(next_ep["scripts"]),
                                False,
                            )
                        in_flight[fut] = next_ep
                    else:
                        try:
                            res = execute_episode_extraction_worker(
                                str(self.cfg.data_dir),
                                next_ep["episode_uid"],
                                list(next_ep["scripts"]),
                                False,
                            )
                            _finish_episode(next_ep, res)
                        except Exception as exc:
                            _record_episode_failure(next_ep, exc)

                if not in_flight:
                    continue

                done_futs, _ = wait_futures(
                    list(in_flight.keys()),
                    timeout=0.1,
                    return_when=FIRST_COMPLETED,
                )
                for df in done_futs:
                    ep_done = in_flight.pop(df)
                    try:
                        res_obj = df.result()
                    except BrokenProcessPool:
                        self._reset_broken_pool()
                        try:
                            res_obj = self._run_episode_worker(
                                ep_done["episode_uid"], list(ep_done["scripts"]), force=False
                            )
                            _finish_episode(ep_done, res_obj, already_persisted=True)
                        except Exception as retry_exc:
                            _record_episode_failure(ep_done, retry_exc)
                        continue
                    except Exception as exc:
                        _record_episode_failure(ep_done, exc)
                        continue
                    _finish_episode(ep_done, res_obj)
        finally:
            # Release semaphore slots to unblock prefetcher if cancelled early, then join cleanly
            for _ in range(window_size):
                window_sem.release()
            for rem_fut, rem_ep in list(in_flight.items()):
                try:
                    if not rem_fut.cancel():
                        res_rem = rem_fut.result(timeout=30.0)
                        if not job.cancel_requested:
                            _finish_episode(rem_ep, res_rem)
                except Exception as exc:
                    if not job.cancel_requested:
                        _record_episode_failure(rem_ep, exc)
            pf_thread.join(timeout=5.0)
            with self._lock:
                job.speed_bps = 0.0
                if failed_eps > 0 and not job.cancel_requested:
                    job.result_payload = {
                        "total": total_eps,
                        "succeeded": completed_eps - failed_eps,
                        "failed": failed_eps,
                        "errors": failed_errors[:30],
                    }
                    job.current_step = f"批量提取完成（成功 {completed_eps - failed_eps}/{total_eps}，失败 {failed_eps}）"
