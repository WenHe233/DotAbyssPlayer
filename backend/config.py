from __future__ import annotations

import json
import os
import shutil
import sys
import threading
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any


def get_repo_or_app_root() -> Path:
    env_root = os.environ.get("DOTABYSS_APP_ROOT")
    if env_root:
        return Path(env_root).resolve()
    if getattr(sys, "frozen", False):
        return Path(sys.executable).resolve().parent
    return Path(__file__).resolve().parent.parent


def get_default_data_dir() -> Path:
    env_data = os.environ.get("DOTABYSS_DATA_DIR")
    if env_data:
        return Path(env_data).resolve()
    return get_repo_or_app_root() / "data"


def get_default_client_dir() -> Path:
    """Default game client folder under current user profile (`~/dotabyss_x_cl`)."""
    return Path.home() / "dotabyss_x_cl"


def get_default_locallow_dir() -> Path:
    """Default Unity LocalLow folder for EXNOA LLC_ / ドットアビスX (Windows)."""
    user_profile = Path(os.environ.get("USERPROFILE") or str(Path.home()))
    return user_profile / "AppData" / "LocalLow" / "EXNOA LLC_" / "ドットアビスX"


def get_default_use_local_client() -> bool:
    """Windows defaults to local client cache reuse; macOS/Linux defaults to pure online mode."""
    return sys.platform == "win32"


VALID_TRANSLATION_SOURCES = frozenset({"ztztfdsf", "s88037zz", "custom"})
_STR_SETTINGS_FIELDS = frozenset(
    {
        "profile",
        "client_dir",
        "locallow_dir",
        "translation_source",
        "translation_repo_url",
        "language",
        "llm_api_base",
        "llm_api_key",
        "llm_model",
    }
)
_BOOL_SETTINGS_FIELDS = frozenset({"use_local_client", "sfw_mode", "hide_ntr", "only_translated"})
_INT_SETTINGS_BOUNDS: dict[str, tuple[int, int]] = {"download_concurrency": (1, 64)}


def validate_settings_patch(patch: dict[str, Any]) -> dict[str, Any]:
    """Validate and normalize a settings patch dict; raises ValueError on wrong types or enum violations."""
    if not isinstance(patch, dict):
        raise ValueError("Settings payload must be a JSON object.")
    out: dict[str, Any] = {}
    for k, v in patch.items():
        if v is None:
            continue
        if k in _STR_SETTINGS_FIELDS:
            if not isinstance(v, str):
                raise ValueError(f"Setting '{k}' must be a string.")
            if k == "translation_source":
                norm = v.strip().lower()
                if norm not in VALID_TRANSLATION_SOURCES:
                    raise ValueError(
                        f"Invalid translation_source: {v!r}. Allowed: ztztfdsf, s88037zz, custom."
                    )
                v = norm
            elif k == "translation_repo_url":
                v = v.strip()
            out[k] = v
        elif k in _BOOL_SETTINGS_FIELDS:
            if not isinstance(v, bool):
                raise ValueError(f"Setting '{k}' must be a boolean.")
            out[k] = v
        elif k in _INT_SETTINGS_BOUNDS:
            lo, hi = _INT_SETTINGS_BOUNDS[k]
            if not isinstance(v, int) or isinstance(v, bool) or not (lo <= v <= hi):
                raise ValueError(f"Setting '{k}' must be an integer between {lo} and {hi}.")
            out[k] = v
    return out


@dataclass
class AppSettings:
    profile: str = "windows-dmm-r18"
    use_local_client: bool = field(default_factory=get_default_use_local_client)
    client_dir: str = field(default_factory=lambda: str(get_default_client_dir()))
    locallow_dir: str = field(default_factory=lambda: str(get_default_locallow_dir()))
    translation_source: str = "ztztfdsf"  # ztztfdsf | s88037zz | custom
    translation_repo_url: str = ""
    language: str = "zh-CN"  # zh-CN | zh-TW | ja
    sfw_mode: bool = False
    hide_ntr: bool = False
    only_translated: bool = False
    download_concurrency: int = 8
    llm_api_base: str = ""
    llm_api_key: str = ""
    llm_model: str = "gpt-4o-mini"

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> AppSettings:
        """Defensively hydrate AppSettings from persisted JSON, discarding malformed types to defaults."""
        if not isinstance(raw, dict):
            return cls()
        defaults = asdict(cls())
        clean: dict[str, Any] = {}
        for k, default_val in defaults.items():
            if k not in raw or raw[k] is None:
                continue
            v = raw[k]
            if k in _STR_SETTINGS_FIELDS:
                if not isinstance(v, str):
                    continue
                if k == "translation_source":
                    norm = v.strip().lower()
                    clean[k] = norm if norm in VALID_TRANSLATION_SOURCES else default_val
                elif k == "translation_repo_url":
                    clean[k] = v.strip()
                else:
                    clean[k] = v
            elif k in _BOOL_SETTINGS_FIELDS:
                if isinstance(v, bool):
                    clean[k] = v
            elif k in _INT_SETTINGS_BOUNDS:
                lo, hi = _INT_SETTINGS_BOUNDS[k]
                if isinstance(v, int) and not isinstance(v, bool):
                    clean[k] = max(lo, min(hi, v))
        return cls(**clean)

    def resolved_client_dir(self) -> Path | None:
        if not self.use_local_client or not self.client_dir.strip():
            return None
        return Path(self.client_dir).expanduser()

    def resolved_caches_dir(self) -> Path | None:
        cdir = self.resolved_client_dir()
        if cdir is None:
            return None
        direct = cdir / "ドットアビスX_Data" / "Caches"
        if direct.is_dir():
            return direct
        if (cdir / "Caches").is_dir():
            return cdir / "Caches"
        if cdir.name == "Caches" and cdir.is_dir():
            return cdir
        return direct

    def resolved_locallow_dir(self) -> Path | None:
        if not self.use_local_client or not self.locallow_dir.strip():
            return None
        return Path(self.locallow_dir).expanduser()

    def client_status(self) -> dict[str, Any]:
        cdir = self.resolved_client_dir()
        caches_dir = self.resolved_caches_dir()
        ll_dir = self.resolved_locallow_dir()
        client_exists = bool(cdir and cdir.is_dir())
        caches_exists = bool(caches_dir and caches_dir.is_dir())
        locallow_exists = bool(ll_dir and ll_dir.is_dir())

        cached_bundle_dirs = 0
        if caches_exists and caches_dir is not None:
            try:
                with os.scandir(caches_dir) as it:
                    cached_bundle_dirs = sum(1 for e in it if e.is_dir() and not e.name.startswith("__"))
            except OSError:
                cached_bundle_dirs = 0

        has_local_catalog = False
        has_local_master = False
        if locallow_exists and ll_dir is not None:
            aa_dir = ll_dir / "com.unity.addressables"
            dl_dir = ll_dir / "DownloadCache"
            has_local_catalog = bool(aa_dir.is_dir() and any(aa_dir.glob("*.bin")))
            has_local_master = bool(dl_dir.is_dir() and any(dl_dir.glob("*.dat")))

        return {
            "use_local_client": self.use_local_client,
            "client_dir": self.client_dir,
            "default_client_dir": str(get_default_client_dir()),
            "client_exists": client_exists,
            "caches_dir": str(caches_dir) if caches_dir else "",
            "caches_exists": caches_exists,
            "cached_bundle_group_count": cached_bundle_dirs,
            "locallow_dir": self.locallow_dir,
            "locallow_exists": locallow_exists,
            "has_local_catalog": has_local_catalog,
            "has_local_master": has_local_master,
            "platform": sys.platform,
        }


class ConfigManager:
    def __init__(self, data_dir: Path | None = None) -> None:
        self._lock = threading.RLock()
        self.app_root = get_repo_or_app_root()
        self.data_dir = (data_dir or get_default_data_dir()).resolve()
        self.meta_dir = self.data_dir / "meta"
        self.cas_dir = self.data_dir / "cas"
        self.shared_dir = self.data_dir / "shared"
        self.stories_dir = self.data_dir / "stories"
        self.translations_dir = self.data_dir / "translations"
        self.tmp_dir = self.data_dir / "_tmp"
        self.db_path = self.data_dir / "library.db"
        self.settings_path = self.data_dir / "settings.json"
        self.ensure_dirs()
        self._settings = self._load_settings()

    def ensure_dirs(self) -> None:
        for d in (
            self.data_dir,
            self.meta_dir,
            self.cas_dir,
            self.shared_dir,
            self.stories_dir,
            self.translations_dir,
            self.tmp_dir,
        ):
            d.mkdir(parents=True, exist_ok=True)

    def _load_settings(self) -> AppSettings:
        if self.settings_path.is_file():
            try:
                raw = json.loads(self.settings_path.read_text(encoding="utf-8"))
                return AppSettings.from_dict(raw)
            except Exception:
                pass
        s = AppSettings()
        self._save_settings(s)
        return s

    def _save_settings(self, s: AppSettings) -> None:
        tmp = self.settings_path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(asdict(s), ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(self.settings_path)

    @property
    def settings(self) -> AppSettings:
        with self._lock:
            return self._settings

    def update_settings(self, patch: dict[str, Any]) -> AppSettings:
        validated = validate_settings_patch(patch)
        with self._lock:
            cur = asdict(self._settings)
            cur.update(validated)
            self._settings = AppSettings(**cur)
            self._save_settings(self._settings)
            return self._settings

    def find_vgmstream_cli(self) -> Path | None:
        env_vgm = os.environ.get("DOTABYSS_VGMSTREAM")
        if env_vgm and Path(env_vgm).is_file():
            return Path(env_vgm).resolve()

        bin_names = ("vgmstream-cli.exe", "vgmstream-cli") if sys.platform == "win32" else ("vgmstream-cli", "vgmstream-cli.exe")
        search_dirs = [
            self.app_root / "tools" / "bin" / "vgmstream",
            self.app_root / "bin" / "vgmstream",
            self.app_root / "resources" / "bin" / "vgmstream",
            self.app_root,
        ]
        for d in search_dirs:
            for name in bin_names:
                cand = d / name
                if cand.is_file():
                    return cand.resolve()

        for name in bin_names:
            which_hit = shutil.which(name)
            if which_hit and Path(which_hit).is_file():
                return Path(which_hit).resolve()
        return None

    def find_dotabyss_client(self) -> tuple[str, list[str]] | None:
        env_cli = os.environ.get("DOTABYSS_CLIENT_EXE") or os.environ.get("DOTABYSS_DOWNLOADER")
        if env_cli and Path(env_cli).is_file():
            p = Path(env_cli).resolve()
            if p.suffix.lower() == ".dll":
                return ("dotnet", [str(p)])
            return (str(p), [])

        bin_names = ("DotAbyssClient.exe", "DotAbyssClient") if sys.platform == "win32" else ("DotAbyssClient", "DotAbyssClient.exe")
        native_dirs = [
            self.app_root / "bin",
            self.app_root / "resources" / "bin",
            self.app_root,
            self.app_root / "src" / "DotAbyssClient" / "bin" / "Release" / "net8.0",
            self.app_root / "src" / "DotAbyssClient" / "bin" / "Debug" / "net8.0",
        ]
        for d in native_dirs:
            for name in bin_names:
                cand = d / name
                if cand.is_file():
                    return (str(cand.resolve()), [])

        dll_candidates = [
            self.app_root / "bin" / "DotAbyssClient.dll",
            self.app_root / "src" / "DotAbyssClient" / "bin" / "Release" / "net8.0" / "DotAbyssClient.dll",
            self.app_root / "src" / "DotAbyssClient" / "bin" / "Debug" / "net8.0" / "DotAbyssClient.dll",
        ]
        for dll in dll_candidates:
            if dll.is_file():
                return ("dotnet", [str(dll.resolve())])

        csproj = self.app_root / "src" / "DotAbyssClient" / "DotAbyssClient.csproj"
        if csproj.is_file():
            return ("dotnet", ["run", "--project", str(csproj.resolve()), "--"])
        return None


_default_config: ConfigManager | None = None
_config_lock = threading.Lock()


def get_config(data_dir: Path | None = None) -> ConfigManager:
    global _default_config
    with _config_lock:
        if _default_config is None or (data_dir is not None and _default_config.data_dir != data_dir.resolve()):
            _default_config = ConfigManager(data_dir=data_dir)
        return _default_config
