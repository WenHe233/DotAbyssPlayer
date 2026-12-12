from __future__ import annotations

import sys
import threading
from pathlib import Path
from typing import Any

from fastapi import Request

from backend.config import ConfigManager, get_config
from backend.db.i18n_mapper import I18nMapper
from backend.db.master_indexer import build_library_database, run_dotabyss_sync_meta
from backend.db.sqlite_store import SQLiteStore
from backend.pipeline.scheduler import ExtractionScheduler, SseBroker


def format_translation_stats(raw: dict[str, Any]) -> dict[str, Any]:
    """Return dual camelCase (frontend contracts.ts) + snake_case (backend) stats payload."""
    source = raw.get("source") or "ztztfdsf"
    repo_url = raw.get("repo_url") or raw.get("repoUrl") or ""
    native_lang = raw.get("native_lang") or raw.get("nativeLang") or "zh-Hans"
    novel_count = int(raw.get("novel_count") or raw.get("novelCount") or 0)
    static_table_count = int(raw.get("static_table_count") or raw.get("staticTableCount") or 0)
    names_count = int(raw.get("names_count") or raw.get("namesCount") or 0)
    synced_at = raw.get("synced_at") if "synced_at" in raw else raw.get("syncedAt")
    return {
        "source": source,
        "repoUrl": repo_url,
        "repo_url": repo_url,
        "nativeLang": native_lang,
        "native_lang": native_lang,
        "novelCount": novel_count,
        "novel_count": novel_count,
        "staticTableCount": static_table_count,
        "static_table_count": static_table_count,
        "namesCount": names_count,
        "names_count": names_count,
        "syncedAt": synced_at,
        "synced_at": synced_at,
    }


class BackendContext:
    def __init__(
        self,
        cfg: ConfigManager | None = None,
        use_subprocess_pool: bool | None = None,
    ) -> None:
        self.cfg = cfg or get_config()
        self.store = SQLiteStore(self.cfg.db_path)
        self.sse = SseBroker()
        self.scheduler = ExtractionScheduler(
            cfg=self.cfg,
            store=self.store,
            sse=self.sse,
            use_subprocess_pool=use_subprocess_pool,
        )
        self._init_lock = threading.Lock()
        self._init_attempted = False
        self._stats_lock = threading.Lock()
        self._cached_stats: dict[str, Any] | None = None
        self._cached_stats_stamp: tuple[Any, ...] | None = None

    def ensure_initialized(self) -> None:
        if self.store.is_populated():
            return
        with self._init_lock:
            if self.store.is_populated() or self._init_attempted:
                return
            self._init_attempted = True
            try:
                # If meta doesn't exist and no LocalLow cache exists, try running DotAbyssClient sync-meta
                st = self.cfg.settings.client_status()
                has_meta = (self.cfg.meta_dir / "masterdata.msgpack").is_file()
                if not has_meta and not st["has_local_master"]:
                    run_dotabyss_sync_meta(self.cfg, force_online=not self.cfg.settings.use_local_client)
                build_library_database(
                    cfg=self.cfg,
                    store=self.store,
                    accessor=self.scheduler.get_accessor(reload=True),
                    sync_translations=True,
                )
                self.invalidate_translation_stats()
            except Exception:
                # Keep server responsive even if offline without local cache; /api/sync can retry later
                pass

    def invalidate_translation_stats(self) -> None:
        with self._stats_lock:
            self._cached_stats = None
            self._cached_stats_stamp = None

    def get_translation_stats(self, force_refresh: bool = False) -> dict[str, Any]:
        meta_file = self.cfg.translations_dir / ".source_meta.json"
        meta_stamp: tuple[float, int] | None = None
        if meta_file.is_file():
            try:
                mst = meta_file.stat()
                meta_stamp = (mst.st_mtime, mst.st_size)
            except OSError:
                meta_stamp = None

        ai_dir = self.cfg.translations_dir / "ai_novels"
        ai_stamp: tuple[float, int] | None = None
        if ai_dir.is_dir():
            try:
                ast = ai_dir.stat()
                ai_json_count = sum(1 for p in ai_dir.iterdir() if p.is_file() and p.suffix.lower() == ".json")
                ai_stamp = (ast.st_mtime, ai_json_count)
            except OSError:
                ai_stamp = None

        stamp: tuple[Any, ...] = (meta_stamp, ai_stamp)

        with self._stats_lock:
            if not force_refresh and self._cached_stats is not None and self._cached_stats_stamp == stamp:
                return dict(self._cached_stats)

        raw_stats = I18nMapper(self.cfg.translations_dir).get_stats()
        formatted = format_translation_stats(raw_stats)
        with self._stats_lock:
            self._cached_stats = formatted
            self._cached_stats_stamp = stamp
        return dict(formatted)

    def format_settings_response(self) -> dict[str, Any]:
        s = self.cfg.settings
        st = s.client_status()
        tstats = self.get_translation_stats()
        return {
            "profile": s.profile,
            "platform": sys.platform,
            "useLocalClient": s.use_local_client,
            "use_local_client": s.use_local_client,
            "localClientDir": s.client_dir,
            "client_dir": s.client_dir,
            "defaultClientDir": st["default_client_dir"],
            "localClientDetected": bool(st["caches_exists"] or st["client_exists"]),
            "localClientCachedBundles": int(st["cached_bundle_group_count"]),
            "translationSource": s.translation_source,
            "translation_source": s.translation_source,
            "translationRepoUrl": s.translation_repo_url,
            "translation_repo_url": s.translation_repo_url,
            "translationStats": tstats,
            "translation_stats": tstats,
            "sfwMode": s.sfw_mode,
            "sfw_mode": s.sfw_mode,
            "hideNtr": s.hide_ntr,
            "hide_ntr": s.hide_ntr,
            "onlyTranslated": s.only_translated,
            "downloadConcurrency": s.download_concurrency,
            "download_concurrency": s.download_concurrency,
            "language": s.language,
            "llmApiBase": s.llm_api_base,
            "llmApiKey": s.llm_api_key,
            "llmModel": s.llm_model,
            "client_status": st,
        }

    def shutdown(self) -> None:
        self.scheduler.shutdown()


def get_ctx(request: Request) -> BackendContext:
    return request.app.state.ctx
