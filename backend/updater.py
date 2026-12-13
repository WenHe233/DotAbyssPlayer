from __future__ import annotations

import hashlib
import hmac
import json
import os
import platform
import re
import shlex
import shutil
import stat
import subprocess
import sys
import threading
import time
import urllib.parse
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

import httpx

from backend.config import ConfigManager

DEFAULT_UPDATE_REPO = "WenHe233/DotAbyssPlayer"
UPDATER_EXIT_CODE = 42

DIRECT_UPDATE_HOSTS = frozenset(
    {
        "api.github.com",
        "github.com",
        "objects.githubusercontent.com",
        "release-assets.githubusercontent.com",
    }
)

ALLOWED_UPDATE_HOSTS = DIRECT_UPDATE_HOSTS | frozenset({"gh-proxy.com"})

AUTO_APPLY_MODES = frozenset({"portable", "nsis", "macos_app", "appimage"})

ALLOWED_EXTENSIONS_BY_MODE: dict[str, frozenset[str]] = {
    "portable": frozenset({".zip"}),
    "nsis": frozenset({".exe"}),
    "macos_app": frozenset({".dmg"}),
    "appimage": frozenset({".appimage"}),
    "deb": frozenset({".deb"}),
    "dev": frozenset({".zip", ".exe", ".dmg", ".appimage", ".deb"}),
}

CREATE_BREAKAWAY_FROM_JOB = 0x01000000

_SEMVER_RE = re.compile(r"^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$", re.IGNORECASE)
_BUILD_TAG_RE = re.compile(r"^build-(\d+)$", re.IGNORECASE)
_SAFE_FILENAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$")
_SHA256_LINE_RE = re.compile(r"^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$")


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def validate_update_url(url: str, *, allow_proxy: bool = True) -> str:
    """
    Strictly validate an update URL against HTTPS + standard port (443) + domain allowlist (anti-SSRF).
    When `gh-proxy.com` is used (internal fallback only), the embedded target URL is recursively validated
    against direct trusted GitHub hosts so open-proxy tunneling to arbitrary domains is impossible.
    """
    raw = str(url or "").strip()
    if not raw or any(ch.isspace() or ord(ch) < 32 for ch in raw):
        raise ValueError("Update URL must be a non-empty URL without whitespace.")
    parsed = urllib.parse.urlsplit(raw)
    if parsed.scheme.lower() != "https":
        raise ValueError(f"Only HTTPS update URLs are allowed (got scheme={parsed.scheme!r}).")
    if parsed.username is not None or parsed.password is not None:
        raise ValueError("Update URL must not contain embedded credentials.")
    try:
        port = parsed.port
    except ValueError as exc:
        raise ValueError(f"Invalid port in update URL: {exc}") from exc
    if port not in (None, 443):
        raise ValueError(f"Only default HTTPS port 443 is allowed (got port={port!r}).")

    host = (parsed.hostname or "").strip().lower()
    if not host or host not in ALLOWED_UPDATE_HOSTS:
        raise ValueError(f"Update host {host!r} is not in the trusted allowlist.")
    if not parsed.path or parsed.path == "/":
        raise ValueError("Update URL path is missing.")

    if host == "gh-proxy.com":
        if not allow_proxy:
            raise ValueError("Direct proxy URLs are not permitted from untrusted input.")
        if parsed.fragment:
            raise ValueError("Proxy update URL must not contain a fragment.")
        inner = parsed.path.lstrip("/")
        if parsed.query:
            inner = f"{inner}?{parsed.query}"
        validate_update_url(inner, allow_proxy=False)
    return raw


def validate_asset_name(name: str) -> str:
    raw = str(name or "").strip()
    if not raw or "/" in raw or "\\" in raw or ":" in raw or ".." in raw or not _SAFE_FILENAME_RE.match(raw):
        raise ValueError(f"Invalid update asset filename: {name!r}")
    return raw


def validate_apply_urls(
    *,
    tag: str,
    asset_name: str,
    download_url: str,
    sha256_url: str,
    install_mode: str,
    repo: str = DEFAULT_UPDATE_REPO,
) -> tuple[str, str, str, str]:
    """
    Strict repository-locked validation for `/api/updater/apply` inputs:
      1. `download_url` and `sha256_url` must be direct `https://github.com/{repo}/releases/download/{tag}/{file}`
         on standard port 443 (never `gh-proxy.com`, `githubusercontent.com`, or third-party repos);
      2. `sha256_url` filename must be exactly `SHA256SUMS.txt`;
      3. `asset_name` must exactly match `download_url`'s final path segment and have an extension
         explicitly whitelisted for `install_mode`.
    """
    safe_tag = validate_asset_name(tag)
    safe_asset = validate_asset_name(asset_name)

    mode_key = (install_mode or "").strip().lower()
    allowed_exts = ALLOWED_EXTENSIONS_BY_MODE.get(mode_key, frozenset())
    asset_ext = Path(safe_asset).suffix.lower()
    if not asset_ext or asset_ext not in allowed_exts:
        raise ValueError(
            f"Asset extension {asset_ext!r} is not permitted for installMode={mode_key!r} "
            f"(allowed: {sorted(allowed_exts)})."
        )

    repo_parts = [p for p in str(repo or DEFAULT_UPDATE_REPO).strip("/").split("/") if p]
    if len(repo_parts) != 2:
        raise ValueError(f"Invalid configured update repository: {repo!r}")
    expected_owner, expected_repo = repo_parts[0].lower(), repo_parts[1].lower()

    def _check_github_release_url(raw_url: str, expected_filename: str, field_label: str) -> str:
        validated = validate_update_url(raw_url, allow_proxy=False)
        parsed = urllib.parse.urlsplit(validated)
        host = (parsed.hostname or "").strip().lower()
        if host != "github.com":
            raise ValueError(
                f"{field_label} must point directly to https://github.com/{repo}/releases/download/... "
                f"(got host={host!r})."
            )
        if parsed.query or parsed.fragment:
            raise ValueError(f"{field_label} must not contain query parameters or fragments.")
        lower_path = parsed.path.lower()
        if "\\" in parsed.path or "%2f" in lower_path or "%5c" in lower_path or ".." in parsed.path:
            raise ValueError(f"{field_label} contains disallowed path encoding or traversal.")
        segments = [seg for seg in parsed.path.split("/") if seg]
        if len(segments) != 6 or segments[2] != "releases" or segments[3] != "download":
            raise ValueError(
                f"{field_label} must match https://github.com/{repo}/releases/download/<tag>/<file>."
            )
        owner_seg, repo_seg = segments[0].lower(), segments[1].lower()
        if owner_seg != expected_owner or repo_seg != expected_repo:
            raise ValueError(
                f"{field_label} repository {segments[0]}/{segments[1]} does not match trusted repository {repo}."
            )
        url_tag = urllib.parse.unquote(segments[4])
        url_file = urllib.parse.unquote(segments[5])
        if url_tag != safe_tag:
            raise ValueError(f"{field_label} tag {url_tag!r} does not match requested tag {safe_tag!r}.")
        if url_file != expected_filename:
            raise ValueError(
                f"{field_label} filename {url_file!r} must exactly match {expected_filename!r}."
            )
        return validated

    valid_dl = _check_github_release_url(download_url, safe_asset, "downloadUrl")
    valid_sha = _check_github_release_url(sha256_url, "SHA256SUMS.txt", "sha256Url")
    return safe_tag, safe_asset, valid_dl, valid_sha


def build_proxy_fallback_url(url: str) -> str | None:
    """Construct a gh-proxy.com mirror URL for a validated GitHub URL."""
    validated = validate_update_url(url, allow_proxy=False)
    host = (urllib.parse.urlsplit(validated).hostname or "").lower()
    if host in DIRECT_UPDATE_HOSTS:
        return f"https://gh-proxy.com/{validated}"
    return None


def detect_install_mode(app_root: Path | None = None) -> str:
    env_mode = (os.environ.get("DOTABYSS_INSTALL_MODE") or "").strip().lower()
    if env_mode in {"portable", "nsis", "macos_app", "appimage", "deb", "dev"}:
        return env_mode

    if not getattr(sys, "frozen", False):
        return "dev"

    exe_path = Path(os.environ.get("DOTABYSS_APP_EXE") or sys.executable).resolve()
    if sys.platform == "win32":
        for cand_dir in (exe_path.parent, exe_path.parent.parent, app_root):
            if cand_dir is not None and (cand_dir / "portable.txt").is_file():
                return "portable"
        return "nsis"
    if sys.platform == "darwin":
        if ".app/Contents/" in exe_path.as_posix():
            return "macos_app"
        return "dev"
    if os.environ.get("APPIMAGE"):
        return "appimage"
    return "deb"


def load_current_build_info(cfg: ConfigManager) -> dict[str, Any]:
    """Read build_info.json generated at packaging time, falling back to tauri.conf.json in dev."""
    info: dict[str, Any] = {}
    candidates = [
        cfg.app_root / "build_info.json",
        Path(sys.executable).resolve().parent / "build_info.json",
        Path(__file__).resolve().parent.parent / "desktop" / "src-tauri" / "resources" / "backend" / "build_info.json",
    ]
    for cand in candidates:
        if cand.is_file():
            try:
                loaded = json.loads(cand.read_text(encoding="utf-8"))
                if isinstance(loaded, dict):
                    info = loaded
                    break
            except Exception:
                pass

    app_version = str(info.get("appVersion") or "").strip()
    if not app_version:
        tauri_conf = Path(__file__).resolve().parent.parent / "desktop" / "src-tauri" / "tauri.conf.json"
        if tauri_conf.is_file():
            try:
                app_version = str(json.loads(tauri_conf.read_text(encoding="utf-8")).get("version") or "").strip()
            except Exception:
                pass
    if not app_version:
        app_version = "0.2.0"

    release_tag = str(info.get("releaseTag") or "").strip()
    build_number_raw = info.get("buildNumber")
    try:
        build_number = int(build_number_raw) if build_number_raw is not None and str(build_number_raw).strip() else 0
    except (TypeError, ValueError):
        build_number = 0
    if build_number == 0 and release_tag:
        bm = _BUILD_TAG_RE.match(release_tag)
        if bm:
            build_number = int(bm.group(1))

    git_sha = str(info.get("gitSha") or "").strip()
    built_at = str(info.get("builtAt") or "").strip()
    repo = str(info.get("repo") or DEFAULT_UPDATE_REPO).strip() or DEFAULT_UPDATE_REPO
    install_mode = detect_install_mode(cfg.app_root)

    return {
        "appVersion": app_version,
        "releaseTag": release_tag,
        "buildNumber": build_number,
        "gitSha": git_sha,
        "builtAt": built_at,
        "installMode": install_mode,
        "platform": sys.platform,
        "repo": repo,
    }


def parse_semver(version_str: str) -> tuple[int, int, int] | None:
    m = _SEMVER_RE.match(str(version_str or "").strip())
    if not m:
        return None
    return (int(m.group(1)), int(m.group(2)), int(m.group(3)))


def parse_build_number(tag: str) -> int | None:
    m = _BUILD_TAG_RE.match(str(tag or "").strip())
    return int(m.group(1)) if m else None


def _parse_iso_timestamp(value: Any) -> float:
    raw = str(value or "").strip()
    if not raw:
        return 0.0
    try:
        return datetime.fromisoformat(raw.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return 0.0


def select_latest_release_candidate(
    candidates: list[tuple[dict[str, Any], dict[str, Any], dict[str, Any] | None]],
) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any] | None] | None:
    """
    Explicitly pick the newest release from compatible candidates without trusting GitHub API's
    default list order (which can place older edited/recreated releases like `build-9` ahead of `build-10`).

    Uses a deterministic 2-stage selection:
      1. Best formal `vX.Y.Z` release by `(semver, published_at)`;
      2. Best `build-N` release by `(build_number, published_at)`;
      3. Best other-tagged release by `published_at`;
      4. Pick the overall newest finalist by `(published_at, is_formal_semver, semver, build_number)`.
    """
    if not candidates:
        return None

    best_semver: tuple[tuple[tuple[int, int, int], float], tuple[dict[str, Any], dict[str, Any], dict[str, Any] | None]] | None = None
    best_build: tuple[tuple[int, float], tuple[dict[str, Any], dict[str, Any], dict[str, Any] | None]] | None = None
    best_other: tuple[float, tuple[dict[str, Any], dict[str, Any], dict[str, Any] | None]] | None = None

    for item in candidates:
        rel = item[0]
        tag = str(rel.get("tag_name") or rel.get("tag") or "").strip()
        ts = _parse_iso_timestamp(rel.get("published_at") or rel.get("publishedAt") or rel.get("created_at"))
        sem = parse_semver(tag) if tag.lower().startswith("v") else None
        bld = parse_build_number(tag)

        if sem is not None:
            key = (sem, ts)
            if best_semver is None or key > best_semver[0]:
                best_semver = (key, item)
        elif bld is not None:
            key_b = (bld, ts)
            if best_build is None or key_b > best_build[0]:
                best_build = (key_b, item)
        else:
            if best_other is None or ts > best_other[0]:
                best_other = (ts, item)

    finalists: list[tuple[tuple[float, int, tuple[int, int, int], int], tuple[dict[str, Any], dict[str, Any], dict[str, Any] | None]]] = []
    if best_semver is not None:
        sem, ts = best_semver[0]
        is_formal = 0 if best_semver[1][0].get("prerelease") else 1
        finalists.append(((ts, is_formal, sem, 0), best_semver[1]))
    if best_build is not None:
        bld, ts = best_build[0]
        finalists.append(((ts, 0, (0, 0, 0), bld), best_build[1]))
    if best_other is not None:
        ts = best_other[0]
        finalists.append(((ts, 0, (0, 0, 0), 0), best_other[1]))

    return max(finalists, key=lambda entry: entry[0])[1]


def is_newer_release(current: dict[str, Any], release: dict[str, Any]) -> bool:
    """
    Compare current build info against a GitHub release dict (`tag_name`, `name`, `body`, `prerelease`, `published_at`).
    Supports `vX.Y.Z` semver releases, `build-N` prerelease builds, and `gitSha` deduplication.
    """
    cand_tag = str(release.get("tag_name") or release.get("tag") or "").strip()
    if not cand_tag:
        return False

    cur_tag = str(current.get("releaseTag") or "").strip()
    cur_sha = str(current.get("gitSha") or "").strip().lower()
    cur_sha_short = cur_sha[:7] if len(cur_sha) >= 7 else ""
    cur_build = int(current.get("buildNumber") or 0)
    cur_semver = parse_semver(cur_tag) if cur_tag.lower().startswith("v") else parse_semver(str(current.get("appVersion") or ""))
    cur_is_vtag = cur_tag.lower().startswith("v") and parse_semver(cur_tag) is not None

    # Identical release tag is never newer
    if cur_tag and cand_tag.lower() == cur_tag.lower():
        return False

    # Same git commit SHA already running (check title / structured commit line / hex target_commitish)
    cand_name = str(release.get("name") or "").lower()
    cand_body = str(release.get("body") or "").lower()
    cand_commit = str(release.get("target_commitish") or "").strip().lower()
    is_hex_commit = len(cand_commit) >= 7 and all(c in "0123456789abcdef" for c in cand_commit)
    if cur_sha_short:
        sha_pat = re.escape(cur_sha_short)
        commit_match = is_hex_commit and (cand_commit.startswith(cur_sha_short) or cur_sha.startswith(cand_commit))
        name_match = bool(re.search(rf"(?<![0-9a-f]){sha_pat}[0-9a-f]{{0,33}}(?![0-9a-f])", cand_name))
        body_match = (
            f"({cur_sha_short})" in cand_body
            or f"`{cur_sha_short}`" in cand_body
            or bool(re.search(rf"(?:提交|commit)\s*[:：]?\s*`?{sha_pat}[0-9a-f]{{0,33}}`?", cand_body))
        )
        if commit_match or name_match or body_match:
            return False

    cand_semver = parse_semver(cand_tag) if cand_tag.lower().startswith("v") else None
    cand_build = parse_build_number(cand_tag)

    # Case 1: Candidate is a formal semver tag (`v*`)
    if cand_semver is not None:
        if cur_semver is None:
            return True
        if cand_semver > cur_semver:
            return True
        if cand_semver < cur_semver:
            return False
        # Equal semver: formal vX.Y.Z beats an unlabeled dev/build-N prerelease of the same version
        return not cur_is_vtag

    # Case 2: Candidate is a CI build prerelease (`build-N`)
    if cand_build is not None:
        if cur_build > 0:
            return cand_build > cur_build
        # If running a formal `v*` tag and user opted into prereleases, compare publish time against builtAt
        cur_built = str(current.get("builtAt") or "").strip()
        cand_pub = str(release.get("published_at") or release.get("publishedAt") or "").strip()
        if cur_is_vtag and cur_built and cand_pub:
            try:
                cur_dt = datetime.fromisoformat(cur_built.replace("Z", "+00:00"))
                cand_dt = datetime.fromisoformat(cand_pub.replace("Z", "+00:00"))
                return cand_dt > cur_dt
            except ValueError:
                pass
        return True

    # Fallback: compare published_at > builtAt
    cur_built = str(current.get("builtAt") or "").strip()
    cand_pub = str(release.get("published_at") or release.get("publishedAt") or "").strip()
    if cur_built and cand_pub:
        try:
            cur_dt = datetime.fromisoformat(cur_built.replace("Z", "+00:00"))
            cand_dt = datetime.fromisoformat(cand_pub.replace("Z", "+00:00"))
            return cand_dt > cur_dt
        except ValueError:
            pass
    return False


def select_release_asset(
    assets: list[dict[str, Any]],
    install_mode: str,
    plat: str | None = None,
    machine: str | None = None,
) -> tuple[dict[str, Any] | None, dict[str, Any] | None]:
    """
    Pick the matching installer/archive asset and `SHA256SUMS.txt` for the given install mode & platform.
    Returns `(selected_asset, sha256_asset)`.
    """
    plat_norm = (plat or sys.platform).lower()
    mach_norm = (machine or platform.machine()).lower()
    is_arm = mach_norm in ("arm64", "aarch64")

    sha_asset: dict[str, Any] | None = None
    for a in assets:
        if str(a.get("name") or "").strip().lower() == "sha256sums.txt":
            sha_asset = a
            break

    def _find(pred: Callable[[str], bool]) -> dict[str, Any] | None:
        matches = [a for a in assets if pred(str(a.get("name") or "").lower())]
        if not matches:
            return None
        if len(matches) > 1:
            if is_arm:
                arm_m = [a for a in matches if "arm64" in a["name"].lower() or "aarch64" in a["name"].lower()]
                if arm_m:
                    return arm_m[0]
            else:
                x64_m = [a for a in matches if "x64" in a["name"].lower() or "amd64" in a["name"].lower() or "x86_64" in a["name"].lower()]
                if x64_m:
                    return x64_m[0]
        return matches[0]

    mode = install_mode.lower()
    picked: dict[str, Any] | None = None
    if mode == "portable":
        picked = _find(lambda n: n.endswith("-portable.zip") or ("portable" in n and n.endswith(".zip")))
    elif mode == "nsis":
        picked = _find(lambda n: n.endswith("-setup.exe")) or _find(lambda n: n.endswith(".exe"))
    elif mode == "macos_app":
        picked = _find(lambda n: n.endswith(".dmg"))
    elif mode == "appimage":
        picked = _find(lambda n: n.endswith(".appimage"))
    elif mode == "deb":
        picked = _find(lambda n: n.endswith(".deb"))
    else:
        # dev mode: pick native platform asset for manual download preview
        if plat_norm.startswith("win"):
            picked = _find(lambda n: n.endswith("-portable.zip")) or _find(lambda n: n.endswith("-setup.exe")) or _find(lambda n: n.endswith(".exe"))
        elif plat_norm == "darwin":
            picked = _find(lambda n: n.endswith(".dmg"))
        else:
            picked = _find(lambda n: n.endswith(".appimage")) or _find(lambda n: n.endswith(".deb"))

    return picked, sha_asset


def parse_sha256sums(text: str) -> dict[str, str]:
    """Parse standard `sha256sum` output (`<hex>  <filename>` or `<hex> *<filename>`)."""
    out: dict[str, str] = {}
    for line in text.splitlines():
        m = _SHA256_LINE_RE.match(line.strip())
        if not m:
            continue
        digest = m.group(1).lower()
        fname = Path(m.group(2).strip()).name
        if fname:
            out[fname] = digest
            out[fname.lower()] = digest
    return out


def verify_file_sha256(file_path: Path, expected_hex: str) -> bool:
    expected = str(expected_hex or "").strip().lower()
    if len(expected) != 64 or any(c not in "0123456789abcdef" for c in expected):
        return False
    h = hashlib.sha256()
    with file_path.open("rb") as fh:
        while True:
            chunk = fh.read(256 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return hmac.compare_digest(h.hexdigest().lower(), expected)


def safe_extract_zip(zip_path: Path, dest_dir: Path) -> Path:
    """
    Safely extract a zip archive into `dest_dir`, blocking Zip Slip (`..`), drive/ADS colons (`:`),
    absolute paths, and Unix symlink entries.
    """
    dest_dir.mkdir(parents=True, exist_ok=True)
    base_resolved = dest_dir.resolve()

    with zipfile.ZipFile(zip_path, "r") as zf:
        for info in zf.infolist():
            raw_name = info.filename
            if not raw_name:
                continue
            unix_mode = (info.external_attr >> 16) & 0o170000
            if unix_mode == stat.S_IFLNK:
                raise ValueError(f"Refusing symlink member in update archive: {raw_name!r}")

            norm = raw_name.replace("\\", "/")
            if norm.startswith("/") or norm.startswith("\\"):
                raise ValueError(f"Refusing absolute path in update archive: {raw_name!r}")
            parts = [p for p in norm.split("/") if p]
            if not parts:
                continue
            if any(p in (".", "..") or ":" in p for p in parts):
                raise ValueError(f"Refusing unsafe path traversal / drive member in update archive: {raw_name!r}")

            target = (base_resolved.joinpath(*parts)).resolve()
            if not target.is_relative_to(base_resolved):
                raise ValueError(f"Zip Slip detected for member: {raw_name!r}")

            if info.is_dir() or raw_name.endswith("/"):
                target.mkdir(parents=True, exist_ok=True)
            else:
                target.parent.mkdir(parents=True, exist_ok=True)
                with zf.open(info, "r") as src_f, target.open("wb") as dst_f:
                    shutil.copyfileobj(src_f, dst_f)

    # Unwrap single top-level directory (e.g. DotAbyssPlayer/...)
    children = [p for p in dest_dir.iterdir()]
    if len(children) == 1 and children[0].is_dir():
        return children[0]
    return dest_dir


def _http_get_with_allowlisted_redirects(
    client: httpx.Client,
    url: str,
    *,
    headers: dict[str, str],
    max_redirects: int = 6,
    allow_proxy: bool = False,
) -> httpx.Response:
    current_url = validate_update_url(url, allow_proxy=allow_proxy)
    for _ in range(max_redirects + 1):
        resp = client.get(current_url, headers=headers, follow_redirects=False)
        if resp.status_code in (301, 302, 303, 307, 308):
            loc = resp.headers.get("location")
            resp.close()
            if not loc:
                raise RuntimeError(f"Redirect without Location header from {current_url}")
            next_url = urllib.parse.urljoin(current_url, loc)
            current_url = validate_update_url(next_url, allow_proxy=allow_proxy)
            continue
        return resp
    raise RuntimeError(f"Too many redirects fetching {url}")


def _http_stream_download_validated(
    url: str,
    dest_path: Path,
    *,
    progress_cb: Callable[[int, int, float], None] | None = None,
    timeout: float = 30.0,
) -> Path:
    """Stream-download an allowlisted URL (with automatic gh-proxy.com fallback) atomically to `dest_path`."""
    direct_url = validate_update_url(url, allow_proxy=False)
    candidates: list[tuple[str, bool]] = [(direct_url, False)]
    proxy_url = build_proxy_fallback_url(direct_url)
    if proxy_url:
        candidates.append((proxy_url, True))

    dest_path.parent.mkdir(parents=True, exist_ok=True)
    part_path = dest_path.with_name(f"{dest_path.name}.{os.getpid()}.part")
    headers = {"User-Agent": "DotAbyssPlayer-Updater/2.0"}
    first_err: Exception | None = None
    last_err: Exception | None = None

    for cand, cand_is_proxy in candidates:
        try:
            current_url = validate_update_url(cand, allow_proxy=cand_is_proxy)
            with httpx.Client(timeout=httpx.Timeout(timeout, read=120.0)) as client:
                for _ in range(7):
                    with client.stream("GET", current_url, headers=headers, follow_redirects=False) as resp:
                        if resp.status_code in (301, 302, 303, 307, 308):
                            loc = resp.headers.get("location")
                            if not loc:
                                raise RuntimeError("Redirect missing Location header")
                            current_url = validate_update_url(
                                urllib.parse.urljoin(current_url, loc),
                                allow_proxy=cand_is_proxy,
                            )
                            continue
                        resp.raise_for_status()
                        total = int(resp.headers.get("content-length") or 0)
                        downloaded = 0
                        t0 = time.monotonic()
                        last_emit = t0
                        with part_path.open("wb") as out:
                            for chunk in resp.iter_bytes(chunk_size=65536):
                                if not chunk:
                                    continue
                                out.write(chunk)
                                downloaded += len(chunk)
                                now = time.monotonic()
                                if progress_cb and (now - last_emit >= 0.25 or (total > 0 and downloaded >= total)):
                                    elapsed = max(0.001, now - t0)
                                    progress_cb(downloaded, total, downloaded / elapsed)
                                    last_emit = now
                        if progress_cb:
                            elapsed = max(0.001, time.monotonic() - t0)
                            progress_cb(downloaded, total or downloaded, downloaded / elapsed)
                        os.replace(part_path, dest_path)
                        return dest_path
                raise RuntimeError("Too many redirects during update download")
        except Exception as exc:
            if first_err is None:
                first_err = exc
            last_err = exc
            if part_path.exists():
                try:
                    part_path.unlink()
                except OSError:
                    pass
            continue

    if first_err is not None and first_err is not last_err:
        raise RuntimeError(f"Failed to download update asset: {first_err} (proxy fallback also failed: {last_err})")
    raise RuntimeError(f"Failed to download update asset: {last_err}")


def _fetch_text_validated(url: str, timeout: float = 20.0) -> str:
    direct_url = validate_update_url(url, allow_proxy=False)
    candidates: list[tuple[str, bool]] = [(direct_url, False)]
    proxy_url = build_proxy_fallback_url(direct_url)
    if proxy_url:
        candidates.append((proxy_url, True))

    headers = {
        "User-Agent": "DotAbyssPlayer-Updater/2.0",
        "Accept": "application/vnd.github+json, text/plain, */*",
    }
    first_err: Exception | None = None
    last_err: Exception | None = None
    for cand, cand_is_proxy in candidates:
        try:
            with httpx.Client(timeout=timeout) as client:
                resp = _http_get_with_allowlisted_redirects(
                    client,
                    cand,
                    headers=headers,
                    allow_proxy=cand_is_proxy,
                )
                try:
                    resp.raise_for_status()
                    return resp.text
                finally:
                    resp.close()
        except Exception as exc:
            if first_err is None:
                first_err = exc
            last_err = exc
            continue
    if first_err is not None and first_err is not last_err:
        raise RuntimeError(f"Failed to fetch {url}: {first_err} (proxy fallback also failed: {last_err})")
    raise RuntimeError(f"Failed to fetch {url}: {last_err}")


def check_for_updates(
    cfg: ConfigManager,
    *,
    include_prerelease: bool | None = None,
) -> dict[str, Any]:
    """Query GitHub Releases for the latest compatible update for the current platform/installMode."""
    current = load_current_build_info(cfg)
    checked_at = _utc_now_iso()
    install_mode = current["installMode"]
    can_auto_apply = install_mode in AUTO_APPLY_MODES

    if include_prerelease is None:
        # Default to prerelease channel when running a `build-N` prerelease or dev build
        include_prerelease = not str(current.get("releaseTag") or "").lower().startswith("v")

    repo = current["repo"]
    api_url = f"https://api.github.com/repos/{repo}/releases?per_page=20"
    try:
        raw_text = _fetch_text_validated(api_url, timeout=15.0)
        releases = json.loads(raw_text)
        if not isinstance(releases, list):
            raise ValueError("Unexpected GitHub releases response format.")
    except Exception as exc:
        return {
            "current": current,
            "hasUpdate": False,
            "canAutoApply": can_auto_apply,
            "latest": None,
            "checkedAt": checked_at,
            "error": str(exc),
        }

    compatible_candidates: list[tuple[dict[str, Any], dict[str, Any], dict[str, Any] | None]] = []
    for rel in releases:
        if not isinstance(rel, dict) or rel.get("draft"):
            continue
        if rel.get("prerelease") and not include_prerelease:
            continue
        assets = rel.get("assets") if isinstance(rel.get("assets"), list) else []
        asset, sha_asset = select_release_asset(assets, install_mode, current["platform"])
        if asset is None:
            continue
        compatible_candidates.append((rel, asset, sha_asset))

    picked = select_latest_release_candidate(compatible_candidates)
    if picked is None:
        return {
            "current": current,
            "hasUpdate": False,
            "canAutoApply": can_auto_apply,
            "latest": None,
            "checkedAt": checked_at,
        }
    chosen_release, chosen_asset, chosen_sha = picked

    has_update = is_newer_release(current, chosen_release)
    latest_payload = {
        "tag": str(chosen_release.get("tag_name") or ""),
        "name": str(chosen_release.get("name") or chosen_release.get("tag_name") or ""),
        "body": str(chosen_release.get("body") or ""),
        "isPrerelease": bool(chosen_release.get("prerelease")),
        "publishedAt": str(chosen_release.get("published_at") or ""),
        "htmlUrl": str(chosen_release.get("html_url") or ""),
        "assetName": str(chosen_asset.get("name") or ""),
        "assetSize": int(chosen_asset.get("size") or 0),
        "downloadUrl": str(chosen_asset.get("browser_download_url") or ""),
        "sha256Url": str(chosen_sha.get("browser_download_url") or "") if chosen_sha else "",
    }
    return {
        "current": current,
        "hasUpdate": has_update,
        "canAutoApply": can_auto_apply,
        "latest": latest_payload,
        "checkedAt": checked_at,
    }


def generate_portable_windows_helper_script(
    *,
    install_dir: Path,
    staged_dir: Path,
    app_exe_name: str,
    wait_pids: list[int],
    log_path: Path,
) -> str:
    """
    Generate a PowerShell update helper script for Windows portable installs.
    Strictly preserves `data-store` and `portable.txt`; backs up only app binaries (`exe`, `backend`, `bin`)
    to `*.bak` and rolls back automatically on failure.
    """
    pids_literal = ", ".join(str(int(p)) for p in wait_pids if int(p) > 0)

    def _ps_quote(value: str) -> str:
        return "'" + value.replace("'", "''") + "'"

    return f"""$ErrorActionPreference = 'Stop'
$InstallDir = {_ps_quote(str(install_dir))}
$StagedDir = {_ps_quote(str(staged_dir))}
$AppExeName = {_ps_quote(app_exe_name)}
$LogPath = {_ps_quote(str(log_path))}
$WaitPids = @({pids_literal})

function Write-Log([string]$Text) {{
    $ts = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
    Add-Content -Path $LogPath -Value "[$ts] $Text" -Encoding UTF8
}}

Write-Log "Portable updater started. InstallDir=$InstallDir StagedDir=$StagedDir"

# 1. Wait up to 30 seconds for app shell & backend processes to exit cleanly
$deadline = (Get-Date).AddSeconds(30)
while ((Get-Date) -lt $deadline) {{
    $alive = $false
    foreach ($pidVal in $WaitPids) {{
        if (Get-Process -Id $pidVal -ErrorAction SilentlyContinue) {{
            $alive = $true
        }}
    }}
    if (-not $alive) {{ break }}
    Start-Sleep -Milliseconds 300
}}
Start-Sleep -Milliseconds 400

# 2. Only replace application binaries (exe, backend, bin); NEVER touch data-store or portable.txt!
$Targets = @($AppExeName, 'backend', 'bin')
$BackedUp = @()

try {{
    foreach ($rel in $Targets) {{
        $src = Join-Path $StagedDir $rel
        $dst = Join-Path $InstallDir $rel
        $bak = "$dst.bak"
        if (-not (Test-Path $src)) {{
            throw "Staged payload missing required entry: $src"
        }}
        if (Test-Path $bak) {{
            Remove-Item -Path $bak -Recurse -Force
        }}
        if (Test-Path $dst) {{
            Move-Item -Path $dst -Destination $bak -Force
            $BackedUp += $rel
        }}
    }}

    foreach ($rel in $Targets) {{
        $src = Join-Path $StagedDir $rel
        $dst = Join-Path $InstallDir $rel
        Copy-Item -Path $src -Destination $dst -Recurse -Force
    }}

    # Clean up backups after atomic replacement succeeds
    foreach ($rel in $BackedUp) {{
        $bak = Join-Path $InstallDir "$rel.bak"
        if (Test-Path $bak) {{
            Remove-Item -Path $bak -Recurse -Force -ErrorAction SilentlyContinue
        }}
    }}
    Write-Log "Portable replacement succeeded (data-store & portable.txt preserved)."
}} catch {{
    Write-Log "ERROR during replacement: $($_.Exception.Message). Rolling back..."
    foreach ($rel in $BackedUp) {{
        $dst = Join-Path $InstallDir $rel
        $bak = "$dst.bak"
        if (Test-Path $dst) {{
            Remove-Item -Path $dst -Recurse -Force -ErrorAction SilentlyContinue
        }}
        if (Test-Path $bak) {{
            Move-Item -Path $bak -Destination $dst -Force -ErrorAction SilentlyContinue
        }}
    }}
    Write-Log "Rollback complete."
    exit 1
}}

$LaunchExe = Join-Path $InstallDir $AppExeName
if (Test-Path $LaunchExe) {{
    Write-Log "Relaunching $LaunchExe"
    Start-Process -FilePath $LaunchExe -WorkingDirectory $InstallDir
}}
"""


def generate_nsis_windows_helper_script(
    *,
    installer_exe: Path,
    relaunch_exe: Path | None,
    wait_pids: list[int],
    log_path: Path,
) -> str:
    pids_literal = ", ".join(str(int(p)) for p in wait_pids if int(p) > 0)

    def _ps_quote(value: str) -> str:
        return "'" + value.replace("'", "''") + "'"

    relaunch_str = str(relaunch_exe) if relaunch_exe else ""
    return f"""$ErrorActionPreference = 'Stop'
$Installer = {_ps_quote(str(installer_exe))}
$RelaunchExe = {_ps_quote(relaunch_str)}
$LogPath = {_ps_quote(str(log_path))}
$WaitPids = @({pids_literal})

function Write-Log([string]$Text) {{
    $ts = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
    Add-Content -Path $LogPath -Value "[$ts] $Text" -Encoding UTF8
}}

Write-Log "NSIS updater started. Installer=$Installer"
$deadline = (Get-Date).AddSeconds(30)
while ((Get-Date) -lt $deadline) {{
    $alive = $false
    foreach ($pidVal in $WaitPids) {{
        if (Get-Process -Id $pidVal -ErrorAction SilentlyContinue) {{ $alive = $true }}
    }}
    if (-not $alive) {{ break }}
    Start-Sleep -Milliseconds 300
}}
Start-Sleep -Milliseconds 400

Write-Log "Running silent installer: $Installer /S"
Start-Process -FilePath $Installer -ArgumentList '/S' -Wait
Start-Sleep -Milliseconds 500
if ($RelaunchExe -ne '' -and (Test-Path $RelaunchExe)) {{
    Write-Log "Relaunching $RelaunchExe"
    Start-Process -FilePath $RelaunchExe -WorkingDirectory (Split-Path -Parent $RelaunchExe)
}}
"""


def generate_macos_helper_script(
    *,
    dmg_path: Path,
    app_bundle: Path,
    wait_pids: list[int],
    log_path: Path,
) -> str:
    pids_str = " ".join(str(int(p)) for p in wait_pids if int(p) > 0)
    return f"""#!/usr/bin/env bash
set -euo pipefail
DMG={shlex.quote(str(dmg_path))}
APP={shlex.quote(str(app_bundle))}
LOG={shlex.quote(str(log_path))}
MNT="$(mktemp -d /tmp/dotabyss_dmg_XXXXXX)"
BAK="${{APP}}.bak"

exec >>"$LOG" 2>&1
echo "[$(date -u +%FT%TZ)] macOS updater started: DMG=$DMG APP=$APP"

for _ in $(seq 1 60); do
  ALIVE=0
  for P in {pids_str}; do
    if kill -0 "$P" 2>/dev/null; then ALIVE=1; fi
  done
  if [[ "$ALIVE" -eq 0 ]]; then break; fi
  sleep 0.5
done

cleanup() {{
  hdiutil detach "$MNT" -force >/dev/null 2>&1 || true
  rmdir "$MNT" >/dev/null 2>&1 || true
}}
trap cleanup EXIT

hdiutil attach "$DMG" -nobrowse -readonly -mountpoint "$MNT"
NEW_APP="$(find "$MNT" -maxdepth 1 -name '*.app' -print -quit)"
if [[ -z "$NEW_APP" ]]; then
  echo "ERROR: No .app bundle found inside $DMG"
  exit 1
fi

rm -rf "$BAK"
mv "$APP" "$BAK"
if ditto "$NEW_APP" "$APP"; then
  rm -rf "$BAK"
  echo "Replaced $APP successfully"
else
  echo "ERROR: ditto failed; rolling back"
  rm -rf "$APP"
  mv "$BAK" "$APP"
  exit 1
fi

open "$APP"
"""


def generate_appimage_helper_script(
    *,
    new_appimage: Path,
    target_appimage: Path,
    wait_pids: list[int],
    log_path: Path,
) -> str:
    pids_str = " ".join(str(int(p)) for p in wait_pids if int(p) > 0)
    return f"""#!/usr/bin/env bash
set -euo pipefail
NEW_IMG={shlex.quote(str(new_appimage))}
TARGET={shlex.quote(str(target_appimage))}
LOG={shlex.quote(str(log_path))}
BAK="${{TARGET}}.bak"

exec >>"$LOG" 2>&1
echo "[$(date -u +%FT%TZ)] AppImage updater started: TARGET=$TARGET"

for _ in $(seq 1 60); do
  ALIVE=0
  for P in {pids_str}; do
    if kill -0 "$P" 2>/dev/null; then ALIVE=1; fi
  done
  if [[ "$ALIVE" -eq 0 ]]; then break; fi
  sleep 0.5
done

chmod +x "$NEW_IMG"
cp -f "$TARGET" "$BAK" 2>/dev/null || true
if mv -f "$NEW_IMG" "$TARGET"; then
  rm -f "$BAK"
  chmod +x "$TARGET"
  nohup "$TARGET" >/dev/null 2>&1 &
else
  if [[ -f "$BAK" ]]; then mv -f "$BAK" "$TARGET"; fi
  exit 1
fi
"""


def open_local_folder(path: Path) -> None:
    target = path if path.is_dir() else path.parent
    if sys.platform == "win32":
        os.startfile(str(target))  # type: ignore[attr-defined]
    elif sys.platform == "darwin":
        subprocess.Popen(["open", str(target)])
    else:
        subprocess.Popen(["xdg-open", str(target)])


class AppUpdaterManager:
    """Coordinates single-flight app update downloads, SHA-256 verification, helper launch, and SSE telemetry."""

    def __init__(self, cfg: ConfigManager, sse: Any | None = None) -> None:
        self.cfg = cfg
        self.sse = sse
        self._lock = threading.Lock()
        self._running = False
        self._status: dict[str, Any] = {
            "stage": "idle",
            "progress": 0.0,
            "bytesDownloaded": 0,
            "totalBytes": 0,
            "speedBps": 0.0,
            "message": "",
            "filePath": None,
            "installMode": detect_install_mode(cfg.app_root),
            "running": False,
        }

    def get_status(self) -> dict[str, Any]:
        with self._lock:
            return dict(self._status)

    def _emit(
        self,
        *,
        stage: str,
        progress: float,
        message: str,
        bytes_downloaded: int = 0,
        total_bytes: int = 0,
        speed_bps: float = 0.0,
        file_path: str | None = None,
        running: bool | None = None,
    ) -> None:
        with self._lock:
            if running is not None:
                self._running = running
            self._status = {
                "stage": stage,
                "progress": round(max(0.0, min(100.0, float(progress))), 2),
                "bytesDownloaded": int(bytes_downloaded),
                "totalBytes": int(total_bytes),
                "speedBps": round(float(speed_bps), 2),
                "message": message,
                "filePath": file_path,
                "installMode": self._status.get("installMode") or detect_install_mode(self.cfg.app_root),
                "running": self._running,
            }
            payload = {
                "type": "updater_progress",
                "stage": self._status["stage"],
                "progress": self._status["progress"],
                "bytesDownloaded": self._status["bytesDownloaded"],
                "totalBytes": self._status["totalBytes"],
                "speedBps": self._status["speedBps"],
                "message": self._status["message"],
            }
            if file_path:
                payload["filePath"] = file_path

        if self.sse is not None:
            try:
                self.sse.publish(payload)
            except Exception:
                pass

    def start_apply(
        self,
        *,
        tag: str,
        asset_name: str,
        download_url: str,
        sha256_url: str,
        exit_callback: Callable[[int], None] | None = None,
    ) -> dict[str, Any]:
        install_mode = detect_install_mode(self.cfg.app_root)
        repo = load_current_build_info(self.cfg)["repo"]
        safe_tag, safe_asset, valid_dl_url, valid_sha_url = validate_apply_urls(
            tag=tag,
            asset_name=asset_name,
            download_url=download_url,
            sha256_url=sha256_url,
            install_mode=install_mode,
            repo=repo,
        )

        with self._lock:
            if self._running:
                raise RuntimeError("An update is already in progress.")
            self._running = True
            self._status["installMode"] = install_mode

        self._emit(
            stage="downloading",
            progress=0.0,
            message=f"正在准备下载 {safe_asset}...",
            running=True,
        )

        worker = threading.Thread(
            target=self._run_apply_worker,
            kwargs={
                "tag": safe_tag,
                "asset_name": safe_asset,
                "download_url": valid_dl_url,
                "sha256_url": valid_sha_url,
                "install_mode": install_mode,
                "exit_callback": exit_callback or os._exit,
            },
            daemon=True,
            name="dotabyss-updater",
        )
        worker.start()
        return {"ok": True, "started": True, "installMode": install_mode}

    def _run_apply_worker(
        self,
        *,
        tag: str,
        asset_name: str,
        download_url: str,
        sha256_url: str,
        install_mode: str,
        exit_callback: Callable[[int], None],
    ) -> None:
        updates_root = (self.cfg.data_dir / "updates" / tag).resolve()
        updates_root.mkdir(parents=True, exist_ok=True)
        asset_path = updates_root / asset_name
        last_bytes = 0
        last_total = 0

        try:
            def _on_dl_progress(dl: int, total: int, bps: float) -> None:
                nonlocal last_bytes, last_total
                last_bytes = dl
                last_total = total
                pct = ((dl / total) * 100.0) if total > 0 else 0.0
                self._emit(
                    stage="downloading",
                    progress=pct,
                    bytes_downloaded=dl,
                    total_bytes=total,
                    speed_bps=bps,
                    message=f"正在下载 {asset_name}...",
                    running=True,
                )

            _http_stream_download_validated(download_url, asset_path, progress_cb=_on_dl_progress)
            file_size = asset_path.stat().st_size
            last_bytes = file_size
            last_total = file_size

            # Mandatory SHA256SUMS.txt verification
            self._emit(
                stage="verifying",
                progress=100.0,
                bytes_downloaded=file_size,
                total_bytes=file_size,
                message="正在校验 SHA-256 完整性...",
                running=True,
            )
            sums_text = _fetch_text_validated(sha256_url, timeout=20.0)
            sums_map = parse_sha256sums(sums_text)
            expected_sha = sums_map.get(asset_name) or sums_map.get(asset_name.lower())
            if not expected_sha:
                asset_path.unlink(missing_ok=True)
                raise RuntimeError(f"SHA256SUMS.txt 未包含目标文件校验值: {asset_name}")
            if not verify_file_sha256(asset_path, expected_sha):
                asset_path.unlink(missing_ok=True)
                raise RuntimeError(f"文件 SHA-256 校验失败（可能损坏或被篡改）: {asset_name}")

            # Dispatch install strategy by installMode
            wait_pids = [os.getpid()]
            app_pid_str = os.environ.get("DOTABYSS_APP_PID", "").strip()
            if app_pid_str.isdigit():
                wait_pids.append(int(app_pid_str))
            app_exe_env = os.environ.get("DOTABYSS_APP_EXE", "").strip()
            app_exe_path = Path(app_exe_env).resolve() if app_exe_env else None
            log_path = self.cfg.data_dir / "updater.log"

            if install_mode == "portable" and sys.platform == "win32":
                self._emit(
                    stage="extracting",
                    progress=50.0,
                    bytes_downloaded=file_size,
                    total_bytes=file_size,
                    message="正在安全解压便携版更新包...",
                    running=True,
                )
                stage_dir = updates_root / "_staged"
                if stage_dir.exists():
                    shutil.rmtree(stage_dir)
                payload_root = safe_extract_zip(asset_path, stage_dir)

                install_dir = app_exe_path.parent if app_exe_path else self.cfg.app_root.parent
                app_exe_name = app_exe_path.name if app_exe_path else "DotAbyssPlayer.exe"
                helper_ps1 = updates_root / "apply_portable_update.ps1"
                helper_ps1.write_text(
                    generate_portable_windows_helper_script(
                        install_dir=install_dir,
                        staged_dir=payload_root,
                        app_exe_name=app_exe_name,
                        wait_pids=wait_pids,
                        log_path=log_path,
                    ),
                    encoding="utf-8-sig",
                )
                self._launch_detached_windows_ps(helper_ps1)
                self._finish_and_restart(exit_callback, file_size, "更新包已就绪，正在重启以应用新版本...")
                return

            if install_mode == "nsis" and sys.platform == "win32":
                helper_ps1 = updates_root / "apply_nsis_update.ps1"
                helper_ps1.write_text(
                    generate_nsis_windows_helper_script(
                        installer_exe=asset_path,
                        relaunch_exe=app_exe_path,
                        wait_pids=wait_pids,
                        log_path=log_path,
                    ),
                    encoding="utf-8-sig",
                )
                self._launch_detached_windows_ps(helper_ps1)
                self._finish_and_restart(exit_callback, file_size, "校验通过，正在启动静默安装程序并重启...")
                return

            if install_mode == "macos_app" and sys.platform == "darwin":
                app_bundle = self._resolve_macos_app_bundle(app_exe_path)
                if app_bundle is not None and os.access(app_bundle.parent, os.W_OK):
                    helper_sh = updates_root / "apply_macos_update.sh"
                    helper_sh.write_text(
                        generate_macos_helper_script(
                            dmg_path=asset_path,
                            app_bundle=app_bundle,
                            wait_pids=wait_pids,
                            log_path=log_path,
                        ),
                        encoding="utf-8",
                    )
                    helper_sh.chmod(0o755)
                    subprocess.Popen(["/bin/bash", str(helper_sh)], start_new_session=True)
                    self._finish_and_restart(exit_callback, file_size, "校验通过，正在挂载 DMG 并自动替换应用...")
                    return
                # No write permission to /Applications -> mount/open DMG for manual drag-drop
                subprocess.Popen(["open", str(asset_path)])
                self._emit(
                    stage="manual",
                    progress=100.0,
                    bytes_downloaded=file_size,
                    total_bytes=file_size,
                    message="下载与校验已完成，已为您打开 DMG 镜像，请将应用拖入「应用程序」文件夹。",
                    file_path=str(asset_path),
                    running=False,
                )
                return

            if install_mode == "appimage" and sys.platform.startswith("linux"):
                appimage_env = os.environ.get("APPIMAGE", "").strip()
                target_img = Path(appimage_env).resolve() if appimage_env else app_exe_path
                if target_img is not None and target_img.is_file() and os.access(target_img.parent, os.W_OK):
                    helper_sh = updates_root / "apply_appimage_update.sh"
                    helper_sh.write_text(
                        generate_appimage_helper_script(
                            new_appimage=asset_path,
                            target_appimage=target_img,
                            wait_pids=wait_pids,
                            log_path=log_path,
                        ),
                        encoding="utf-8",
                    )
                    helper_sh.chmod(0o755)
                    subprocess.Popen(["/bin/bash", str(helper_sh)], start_new_session=True)
                    self._finish_and_restart(exit_callback, file_size, "校验通过，正在替换 AppImage 并重启...")
                    return

            # deb / dev / non-writable fallback -> manual completion with folder path
            self._emit(
                stage="manual",
                progress=100.0,
                bytes_downloaded=file_size,
                total_bytes=file_size,
                message=f"安装包已下载并通过 SHA-256 校验，请手动打开目录安装：{asset_path.name}",
                file_path=str(asset_path),
                running=False,
            )
        except Exception as exc:
            self._emit(
                stage="error",
                progress=0.0,
                bytes_downloaded=last_bytes,
                total_bytes=last_total,
                message=f"更新失败：{exc}",
                running=False,
            )

    def _finish_and_restart(self, exit_callback: Callable[[int], None], file_size: int, message: str) -> None:
        self._emit(
            stage="restarting",
            progress=100.0,
            bytes_downloaded=file_size,
            total_bytes=file_size,
            message=message,
            running=False,
        )
        time.sleep(0.4)
        exit_callback(UPDATER_EXIT_CODE)

    @staticmethod
    def _launch_detached_windows_ps(script_path: Path) -> None:
        base_flags = (
            getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200)
            | getattr(subprocess, "DETACHED_PROCESS", 0x00000008)
            | getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
        )
        breakaway_flag = getattr(subprocess, "CREATE_BREAKAWAY_FROM_JOB", CREATE_BREAKAWAY_FROM_JOB)
        cmd = ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(script_path)]
        try:
            subprocess.Popen(cmd, creationflags=base_flags | breakaway_flag, close_fds=True)
        except OSError:
            # Outer host Job Object (e.g. dev terminal / CI runner) may disallow breakaway; retry without it
            subprocess.Popen(cmd, creationflags=base_flags, close_fds=True)

    @staticmethod
    def _resolve_macos_app_bundle(exe_path: Path | None) -> Path | None:
        if exe_path is None:
            return None
        for parent in [exe_path, *exe_path.parents]:
            if parent.name.endswith(".app"):
                return parent
        return None
