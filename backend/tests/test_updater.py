from __future__ import annotations

import hashlib
import importlib.util
import json
import sys
import time
import zipfile
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend.api import BackendContext
from backend.api.routes_updater import router as updater_router
from backend.config import ConfigManager
from backend.updater import (
    CREATE_BREAKAWAY_FROM_JOB,
    AppUpdaterManager,
    _fetch_text_validated,
    build_proxy_fallback_url,
    check_for_updates,
    generate_portable_windows_helper_script,
    is_newer_release,
    load_current_build_info,
    parse_sha256sums,
    safe_extract_zip,
    select_release_asset,
    validate_apply_urls,
    validate_asset_name,
    validate_update_url,
    verify_file_sha256,
)


def test_version_comparison_semver_build_and_sha() -> None:
    cur_build10 = {
        "appVersion": "0.2.0",
        "releaseTag": "build-10",
        "buildNumber": 10,
        "gitSha": "dc5e543",
        "builtAt": "2026-12-12T10:00:00Z",
    }
    assert is_newer_release(cur_build10, {"tag_name": "build-11", "name": "build-11 (aaaa111)"}) is True
    assert is_newer_release(cur_build10, {"tag_name": "build-10", "name": "build-10 (dc5e543)"}) is False
    assert is_newer_release(cur_build10, {"tag_name": "build-9", "name": "build-9 (1111111)"}) is False
    # Same git SHA in title/body should be treated as already up-to-date
    assert is_newer_release(cur_build10, {"tag_name": "build-12", "name": "DotAbyssPlayer build-12 (dc5e543)"}) is False
    # Formal release v0.2.0 beats prerelease build-10 of 0.2.0
    assert is_newer_release(cur_build10, {"tag_name": "v0.2.0", "name": "v0.2.0"}) is True
    assert is_newer_release(cur_build10, {"tag_name": "v0.3.0", "name": "v0.3.0"}) is True
    assert is_newer_release(cur_build10, {"tag_name": "v0.1.9", "name": "v0.1.9"}) is False

    cur_v020 = {
        "appVersion": "0.2.0",
        "releaseTag": "v0.2.0",
        "buildNumber": 0,
        "gitSha": "abcdef1",
        "builtAt": "2026-12-12T10:00:00Z",
    }
    assert is_newer_release(cur_v020, {"tag_name": "v0.2.0"}) is False
    assert is_newer_release(cur_v020, {"tag_name": "v0.2.1"}) is True
    assert is_newer_release(cur_v020, {"tag_name": "v0.1.99"}) is False
    assert is_newer_release(
        cur_v020,
        {"tag_name": "build-15", "published_at": "2026-12-13T10:00:00Z"},
    ) is True
    assert is_newer_release(
        cur_v020,
        {"tag_name": "build-9", "published_at": "2026-12-11T10:00:00Z"},
    ) is False


def test_select_release_asset_for_all_install_modes() -> None:
    assets = [
        {"name": "DotAbyssPlayer_0.2.0_x64-setup.exe", "size": 100, "browser_download_url": "https://github.com/a/b/releases/download/build-11/setup.exe"},
        {"name": "DotAbyssPlayer-windows-x64-portable.zip", "size": 120, "browser_download_url": "https://github.com/a/b/releases/download/build-11/portable.zip"},
        {"name": "DotAbyssPlayer_0.2.0_aarch64.dmg", "size": 130, "browser_download_url": "https://github.com/a/b/releases/download/build-11/mac.dmg"},
        {"name": "DotAbyssPlayer_0.2.0_amd64.AppImage", "size": 140, "browser_download_url": "https://github.com/a/b/releases/download/build-11/linux.AppImage"},
        {"name": "DotAbyssPlayer_0.2.0_amd64.deb", "size": 110, "browser_download_url": "https://github.com/a/b/releases/download/build-11/linux.deb"},
        {"name": "SHA256SUMS.txt", "size": 50, "browser_download_url": "https://github.com/a/b/releases/download/build-11/SHA256SUMS.txt"},
    ]
    a, sha = select_release_asset(assets, "portable", "win32", "AMD64")
    assert a and a["name"].endswith("-portable.zip")
    assert sha and sha["name"] == "SHA256SUMS.txt"

    a, _ = select_release_asset(assets, "nsis", "win32", "AMD64")
    assert a and a["name"].endswith("-setup.exe")

    a, _ = select_release_asset(assets, "macos_app", "darwin", "arm64")
    assert a and a["name"].endswith(".dmg")

    a, _ = select_release_asset(assets, "appimage", "linux", "x86_64")
    assert a and a["name"].endswith(".AppImage")

    a, _ = select_release_asset(assets, "deb", "linux", "x86_64")
    assert a and a["name"].endswith(".deb")


def test_domain_allowlist_and_ssrf_blocking() -> None:
    assert validate_update_url("https://api.github.com/repos/WenHe233/DotAbyssPlayer/releases")
    assert validate_update_url("https://github.com/WenHe233/DotAbyssPlayer/releases/download/build-10/a.zip")
    assert validate_update_url("https://objects.githubusercontent.com/github-production-release-asset/123")
    assert validate_update_url("https://release-assets.githubusercontent.com/file.bin")
    assert validate_update_url("https://gh-proxy.com/https://github.com/WenHe233/DotAbyssPlayer/releases/download/v1/a.zip")
    assert build_proxy_fallback_url("https://github.com/WenHe233/DotAbyssPlayer/releases/download/v1/a.zip") == (
        "https://gh-proxy.com/https://github.com/WenHe233/DotAbyssPlayer/releases/download/v1/a.zip"
    )

    bad_urls = [
        "",
        "http://github.com/WenHe233/DotAbyssPlayer/releases",
        "https://evil.example.com/payload.zip",
        "https://github.com.evil.com/payload.zip",
        "https://127.0.0.1:8777/api/settings",
        "https://169.254.169.254/latest/meta-data/",
        "file:///C:/Windows/win.ini",
        "https://user:pass@github.com/WenHe233/DotAbyssPlayer/releases",
        "https://github.com:8443/WenHe233/DotAbyssPlayer/releases/download/build-10/a.zip",
        "https://gh-proxy.com/http://evil.com/evil.exe",
        "https://gh-proxy.com/https://evil.com/evil.exe",
        "https://gh-proxy.com/https://github.com:8443/WenHe233/DotAbyssPlayer/releases/download/v1/a.zip",
    ]
    for bad in bad_urls:
        with pytest.raises(ValueError):
            validate_update_url(bad)

    # Calling with allow_proxy=False must block even valid gh-proxy.com URLs
    with pytest.raises(ValueError):
        validate_update_url(
            "https://gh-proxy.com/https://github.com/WenHe233/DotAbyssPlayer/releases/download/v1/a.zip",
            allow_proxy=False,
        )

    for bad_name in ("", "../evil.zip", "a/b.zip", "a\\b.zip", "C:evil.zip"):
        with pytest.raises(ValueError):
            validate_asset_name(bad_name)


def test_apply_url_repo_lock_extension_and_route_rejection(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    cfg = ConfigManager(data_dir=tmp_path / "data")
    ctx = BackendContext(cfg=cfg, use_subprocess_pool=False)
    app = FastAPI()
    app.state.ctx = ctx
    app.include_router(updater_router)
    client = TestClient(app)

    valid_sha_url = "https://github.com/WenHe233/DotAbyssPlayer/releases/download/build-11/SHA256SUMS.txt"

    # Valid portable zip on trusted repo passes
    tag, asset, dl, sha = validate_apply_urls(
        tag="build-11",
        asset_name="DotAbyssPlayer-windows-x64-portable.zip",
        download_url="https://github.com/WenHe233/DotAbyssPlayer/releases/download/build-11/DotAbyssPlayer-windows-x64-portable.zip",
        sha256_url=valid_sha_url,
        install_mode="portable",
        repo="WenHe233/DotAbyssPlayer",
    )
    assert (tag, asset) == ("build-11", "DotAbyssPlayer-windows-x64-portable.zip")
    assert dl.startswith("https://github.com/WenHe233/DotAbyssPlayer/releases/download/")
    assert sha.endswith("/SHA256SUMS.txt")

    monkeypatch.setenv("DOTABYSS_INSTALL_MODE", "nsis")
    attack_payloads = [
        # 1. Attacker repository RCE attempt
        {
            "tag": "build-11",
            "assetName": "evil-setup.exe",
            "downloadUrl": "https://github.com/attacker/evil/releases/download/build-11/evil-setup.exe",
            "sha256Url": "https://github.com/attacker/evil/releases/download/build-11/SHA256SUMS.txt",
        },
        # 2. gh-proxy.com direct submission (open proxy / untrusted caller bypass)
        {
            "tag": "build-11",
            "assetName": "DotAbyssPlayer_0.2.0_x64-setup.exe",
            "downloadUrl": "https://gh-proxy.com/https://github.com/WenHe233/DotAbyssPlayer/releases/download/build-11/DotAbyssPlayer_0.2.0_x64-setup.exe",
            "sha256Url": valid_sha_url,
        },
        # 3. gh-proxy.com arbitrary external URL
        {
            "tag": "build-11",
            "assetName": "evil.exe",
            "downloadUrl": "https://gh-proxy.com/http://evil.com/evil.exe",
            "sha256Url": valid_sha_url,
        },
        # 4. Non-443 port
        {
            "tag": "build-11",
            "assetName": "DotAbyssPlayer_0.2.0_x64-setup.exe",
            "downloadUrl": "https://github.com:8443/WenHe233/DotAbyssPlayer/releases/download/build-11/DotAbyssPlayer_0.2.0_x64-setup.exe",
            "sha256Url": valid_sha_url,
        },
        # 5. Dangerous .bat suffix in NSIS mode
        {
            "tag": "build-11",
            "assetName": "evil.bat",
            "downloadUrl": "https://github.com/WenHe233/DotAbyssPlayer/releases/download/build-11/evil.bat",
            "sha256Url": valid_sha_url,
        },
        # 6. Mismatched extension (.zip in nsis mode)
        {
            "tag": "build-11",
            "assetName": "DotAbyssPlayer-windows-x64-portable.zip",
            "downloadUrl": "https://github.com/WenHe233/DotAbyssPlayer/releases/download/build-11/DotAbyssPlayer-windows-x64-portable.zip",
            "sha256Url": valid_sha_url,
        },
        # 7. Missing / null sha256Url
        {
            "tag": "build-11",
            "assetName": "DotAbyssPlayer_0.2.0_x64-setup.exe",
            "downloadUrl": "https://github.com/WenHe233/DotAbyssPlayer/releases/download/build-11/DotAbyssPlayer_0.2.0_x64-setup.exe",
            "sha256Url": None,
        },
        # 8. sha256Url pointing to wrong filename
        {
            "tag": "build-11",
            "assetName": "DotAbyssPlayer_0.2.0_x64-setup.exe",
            "downloadUrl": "https://github.com/WenHe233/DotAbyssPlayer/releases/download/build-11/DotAbyssPlayer_0.2.0_x64-setup.exe",
            "sha256Url": "https://github.com/WenHe233/DotAbyssPlayer/releases/download/build-11/FAKE_SUMS.txt",
        },
        # 9. Direct release-assets.githubusercontent.com URL bypass
        {
            "tag": "build-11",
            "assetName": "DotAbyssPlayer_0.2.0_x64-setup.exe",
            "downloadUrl": "https://release-assets.githubusercontent.com/WenHe233/DotAbyssPlayer/releases/download/build-11/DotAbyssPlayer_0.2.0_x64-setup.exe",
            "sha256Url": valid_sha_url,
        },
    ]
    for payload in attack_payloads:
        resp = client.post("/api/updater/apply", json=payload)
        assert resp.status_code == 400, f"Expected HTTP 400 for payload={payload}, got {resp.status_code}: {resp.text}"
    ctx.shutdown()


def test_check_for_updates_sorts_out_of_order_releases_and_dedupes_sha(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app_root = tmp_path / "app"
    app_root.mkdir()
    # Local build with same commit SHA as build-10 (no releaseTag, simulating local build_info.json)
    (app_root / "build_info.json").write_text(
        json.dumps(
            {
                "appVersion": "0.2.0",
                "releaseTag": "",
                "buildNumber": 0,
                "gitSha": "dc5e543",
                "builtAt": "2026-12-13T00:00:00Z",
                "repo": "WenHe233/DotAbyssPlayer",
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setenv("DOTABYSS_APP_ROOT", str(app_root))
    monkeypatch.setenv("DOTABYSS_INSTALL_MODE", "portable")

    # Simulate exact GitHub API order where build-9 appears BEFORE build-10!
    fake_releases = [
        {
            "tag_name": "build-9",
            "name": "DotAbyssPlayer build-9 (67daa0f)",
            "body": "- 提交：`67daa0f`",
            "prerelease": True,
            "draft": False,
            "published_at": "2026-12-12T10:26:41Z",
            "html_url": "https://github.com/WenHe233/DotAbyssPlayer/releases/tag/build-9",
            "assets": [
                {
                    "name": "DotAbyssPlayer-windows-x64-portable.zip",
                    "size": 80_000_000,
                    "browser_download_url": "https://github.com/WenHe233/DotAbyssPlayer/releases/download/build-9/DotAbyssPlayer-windows-x64-portable.zip",
                },
                {
                    "name": "SHA256SUMS.txt",
                    "size": 500,
                    "browser_download_url": "https://github.com/WenHe233/DotAbyssPlayer/releases/download/build-9/SHA256SUMS.txt",
                },
            ],
        },
        {
            "tag_name": "build-10",
            "name": "DotAbyssPlayer build-10 (dc5e543)",
            "body": "- 提交：`dc5e543`",
            "prerelease": True,
            "draft": False,
            "published_at": "2026-12-12T14:06:50Z",
            "html_url": "https://github.com/WenHe233/DotAbyssPlayer/releases/tag/build-10",
            "assets": [
                {
                    "name": "DotAbyssPlayer-windows-x64-portable.zip",
                    "size": 84_700_000,
                    "browser_download_url": "https://github.com/WenHe233/DotAbyssPlayer/releases/download/build-10/DotAbyssPlayer-windows-x64-portable.zip",
                },
                {
                    "name": "SHA256SUMS.txt",
                    "size": 500,
                    "browser_download_url": "https://github.com/WenHe233/DotAbyssPlayer/releases/download/build-10/SHA256SUMS.txt",
                },
            ],
        },
    ]
    monkeypatch.setattr("backend.updater._fetch_text_validated", lambda url, timeout=15.0: json.dumps(fake_releases))

    cfg = ConfigManager(data_dir=tmp_path / "data")
    res_same_sha = check_for_updates(cfg, include_prerelease=True)
    assert res_same_sha["latest"] is not None
    assert res_same_sha["latest"]["tag"] == "build-10"
    assert res_same_sha["hasUpdate"] is False

    # Running older build-9 -> must pick build-10 and report hasUpdate=True
    (app_root / "build_info.json").write_text(
        json.dumps(
            {
                "appVersion": "0.2.0",
                "releaseTag": "build-9",
                "buildNumber": 9,
                "gitSha": "67daa0f",
                "builtAt": "2026-12-12T10:26:41Z",
                "repo": "WenHe233/DotAbyssPlayer",
            }
        ),
        encoding="utf-8",
    )
    res_older = check_for_updates(cfg, include_prerelease=True)
    assert res_older["latest"] is not None
    assert res_older["latest"]["tag"] == "build-10"
    assert res_older["hasUpdate"] is True


def test_windows_ps1_utf8_bom_breakaway_and_proxy_error_preservation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # 1. Portable update worker writes .ps1 with UTF-8 BOM (EF BB BF) for CJK paths + breakaway launch
    cjk_dir = tmp_path / "中文安装目录_ドットアビス"
    cjk_dir.mkdir()
    zip_bytes_path = tmp_path / "sample.zip"
    with zipfile.ZipFile(zip_bytes_path, "w") as zf:
        zf.writestr("DotAbyssPlayer/DotAbyssPlayer.exe", b"MZ-new")
        zf.writestr("DotAbyssPlayer/backend/DotAbyssBackend.exe", b"MZ-be")
        zf.writestr("DotAbyssPlayer/bin/DotAbyssClient.exe", b"MZ-cl")
    zip_payload = zip_bytes_path.read_bytes()
    zip_sha = hashlib.sha256(zip_payload).hexdigest()

    def _fake_download(url: str, dest: Path, progress_cb=None, timeout=30.0) -> Path:
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(zip_payload)
        if progress_cb:
            progress_cb(len(zip_payload), len(zip_payload), 2048.0)
        return dest

    launched_scripts: list[Path] = []
    exit_codes: list[int] = []
    real_launch_ps = AppUpdaterManager._launch_detached_windows_ps
    monkeypatch.setattr("backend.updater.sys.platform", "win32")
    monkeypatch.setenv("DOTABYSS_INSTALL_MODE", "portable")
    monkeypatch.setenv("DOTABYSS_APP_EXE", str(cjk_dir / "DotAbyssPlayer.exe"))
    monkeypatch.setattr("backend.updater._http_stream_download_validated", _fake_download)
    monkeypatch.setattr(
        "backend.updater._fetch_text_validated",
        lambda url, timeout=20.0: f"{zip_sha}  DotAbyssPlayer-windows-x64-portable.zip\n",
    )
    monkeypatch.setattr(AppUpdaterManager, "_launch_detached_windows_ps", staticmethod(lambda p: launched_scripts.append(p)))

    cfg = ConfigManager(data_dir=tmp_path / "data_cjk")
    mgr = AppUpdaterManager(cfg=cfg, sse=None)
    mgr.start_apply(
        tag="build-12",
        asset_name="DotAbyssPlayer-windows-x64-portable.zip",
        download_url="https://github.com/WenHe233/DotAbyssPlayer/releases/download/build-12/DotAbyssPlayer-windows-x64-portable.zip",
        sha256_url="https://github.com/WenHe233/DotAbyssPlayer/releases/download/build-12/SHA256SUMS.txt",
        exit_callback=lambda code: exit_codes.append(code),
    )
    for _ in range(80):
        if exit_codes or mgr.get_status()["stage"] == "error":
            break
        time.sleep(0.05)

    assert exit_codes == [42]
    assert len(launched_scripts) == 1
    ps1_bytes = launched_scripts[0].read_bytes()
    assert ps1_bytes.startswith(b"\xef\xbb\xbf"), "PowerShell .ps1 must include UTF-8 BOM for CJK paths on PS 5.1"
    assert "中文安装目录_ドットアビス" in ps1_bytes.decode("utf-8-sig")

    # 2. _launch_detached_windows_ps uses CREATE_BREAKAWAY_FROM_JOB and falls back gracefully on PermissionError
    seen_flags: list[int] = []

    def _fake_popen(cmd, *, creationflags=0, close_fds=True):
        seen_flags.append(creationflags)
        if creationflags & CREATE_BREAKAWAY_FROM_JOB:
            raise PermissionError("Access denied by outer Job Object")
        return object()

    monkeypatch.setattr("backend.updater.subprocess.Popen", _fake_popen)
    real_launch_ps(launched_scripts[0])
    assert len(seen_flags) == 2
    assert bool(seen_flags[0] & CREATE_BREAKAWAY_FROM_JOB) is True
    assert bool(seen_flags[1] & CREATE_BREAKAWAY_FROM_JOB) is False

    # 3. _fetch_text_validated preserves primary direct error when proxy fallback also fails
    call_idx = {"n": 0}

    def _fail_both(client, url, *, headers, max_redirects=6, allow_proxy=False):
        call_idx["n"] += 1
        if call_idx["n"] == 1:
            raise RuntimeError("Direct GitHub 403 rate limit")
        raise RuntimeError("Proxy 502 bad gateway")

    monkeypatch.setattr("backend.updater._http_get_with_allowlisted_redirects", _fail_both)
    with pytest.raises(RuntimeError) as exc_info:
        _fetch_text_validated("https://api.github.com/repos/WenHe233/DotAbyssPlayer/releases")
    msg = str(exc_info.value)
    assert "Direct GitHub 403 rate limit" in msg
    assert "Proxy 502 bad gateway" in msg


def test_sha256_verification_pass_and_tamper(tmp_path: Path) -> None:
    payload = b"DotAbyssPlayer-release-binary-payload-v2"
    good_file = tmp_path / "DotAbyssPlayer-windows-x64-portable.zip"
    good_file.write_bytes(payload)
    good_sha = hashlib.sha256(payload).hexdigest()

    sums = parse_sha256sums(f"{good_sha}  DotAbyssPlayer-windows-x64-portable.zip\n")
    assert sums["DotAbyssPlayer-windows-x64-portable.zip"] == good_sha
    assert verify_file_sha256(good_file, sums["DotAbyssPlayer-windows-x64-portable.zip"]) is True

    # Tamper 1 byte -> must fail
    good_file.write_bytes(payload[:-1] + b"X")
    assert verify_file_sha256(good_file, good_sha) is False


def test_safe_extract_zip_blocks_zip_slip_colon_and_symlink(tmp_path: Path) -> None:
    # 1. Classic ../ Zip Slip
    z1 = tmp_path / "slip.zip"
    with zipfile.ZipFile(z1, "w") as zf:
        zf.writestr("../../escaped.txt", "pwned")
    with pytest.raises(ValueError):
        safe_extract_zip(z1, tmp_path / "out1")

    # 2. Windows drive-relative / colon ADS
    z2 = tmp_path / "drive.zip"
    with zipfile.ZipFile(z2, "w") as zf:
        zf.writestr("C:../pwned/a.txt", "pwned")
    with pytest.raises(ValueError):
        safe_extract_zip(z2, tmp_path / "out2")

    # 3. Unix symlink member
    z3 = tmp_path / "symlink.zip"
    with zipfile.ZipFile(z3, "w") as zf:
        zi = zipfile.ZipInfo("DotAbyssPlayer/evil_link")
        zi.external_attr = (0o120777 << 16)
        zf.writestr(zi, "/etc/passwd")
    with pytest.raises(ValueError):
        safe_extract_zip(z3, tmp_path / "out3")

    # 4. Valid portable zip unwraps single root folder cleanly
    z4 = tmp_path / "good.zip"
    with zipfile.ZipFile(z4, "w") as zf:
        zf.writestr("DotAbyssPlayer/DotAbyssPlayer.exe", b"MZ-new")
        zf.writestr("DotAbyssPlayer/backend/DotAbyssBackend.exe", b"MZ-be")
        zf.writestr("DotAbyssPlayer/bin/DotAbyssClient.exe", b"MZ-cl")
    root = safe_extract_zip(z4, tmp_path / "out4")
    assert (root / "DotAbyssPlayer.exe").read_bytes() == b"MZ-new"
    assert (root / "backend" / "DotAbyssBackend.exe").is_file()


def test_portable_helper_script_preserves_data_store_and_portable_txt(tmp_path: Path) -> None:
    script = generate_portable_windows_helper_script(
        install_dir=tmp_path / "install",
        staged_dir=tmp_path / "staged",
        app_exe_name="DotAbyssPlayer.exe",
        wait_pids=[1234, 5678],
        log_path=tmp_path / "updater.log",
    )
    assert "$Targets = @($AppExeName, 'backend', 'bin')" in script
    assert ".bak" in script
    assert "Rolling back" in script
    # Must NEVER target data-store or portable.txt for deletion/overwrite
    assert "Remove-Item" in script
    for line in script.splitlines():
        if "Remove-Item" in line or "Move-Item" in line or "Copy-Item" in line:
            assert "data-store" not in line
            assert "portable.txt" not in line


def test_updater_routes_ssrf_tamper_and_manual_flow(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    cfg = ConfigManager(data_dir=tmp_path / "data")
    ctx = BackendContext(cfg=cfg, use_subprocess_pool=False)

    app = FastAPI()
    app.state.ctx = ctx
    app.include_router(updater_router)
    client = TestClient(app)

    # 1. SSRF attempt via /api/updater/apply -> HTTP 400
    resp = client.post(
        "/api/updater/apply",
        json={
            "tag": "build-99",
            "assetName": "evil.zip",
            "downloadUrl": "https://evil.example.com/evil.zip",
            "sha256Url": "https://github.com/WenHe233/DotAbyssPlayer/releases/download/build-99/SHA256SUMS.txt",
        },
    )
    assert resp.status_code == 400

    # 2. Path traversal via /api/updater/open-folder -> HTTP 403
    resp_open = client.post("/api/updater/open-folder", json={"filePath": str(tmp_path)})
    assert resp_open.status_code == 403

    # 3. Mocked download + tampered SHA-256 -> deletes tampered file & stage="error"
    events: list[dict[str, Any]] = []

    class _FakeSse:
        def publish(self, evt: dict[str, Any]) -> None:
            events.append(evt)

    payload = b"valid-deb-package-bytes"
    good_sha = hashlib.sha256(payload).hexdigest()
    bad_sha = "0" * 64

    def _fake_download(url: str, dest: Path, progress_cb=None, timeout=30.0) -> Path:
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(payload)
        if progress_cb:
            progress_cb(len(payload), len(payload), 1024.0)
        return dest

    monkeypatch.setenv("DOTABYSS_INSTALL_MODE", "deb")
    monkeypatch.setattr("backend.updater._http_stream_download_validated", _fake_download)
    monkeypatch.setattr(
        "backend.updater._fetch_text_validated",
        lambda url, timeout=20.0: f"{bad_sha}  DotAbyssPlayer_0.2.0_amd64.deb\n",
    )

    mgr = AppUpdaterManager(cfg=cfg, sse=_FakeSse())
    mgr.start_apply(
        tag="build-11",
        asset_name="DotAbyssPlayer_0.2.0_amd64.deb",
        download_url="https://github.com/WenHe233/DotAbyssPlayer/releases/download/build-11/DotAbyssPlayer_0.2.0_amd64.deb",
        sha256_url="https://github.com/WenHe233/DotAbyssPlayer/releases/download/build-11/SHA256SUMS.txt",
    )
    for _ in range(50):
        if not mgr.get_status()["running"]:
            break
        time.sleep(0.05)
    assert mgr.get_status()["stage"] == "error"
    assert not (cfg.data_dir / "updates" / "build-11" / "DotAbyssPlayer_0.2.0_amd64.deb").exists()

    # 4. Valid SHA-256 in deb mode -> emits manual stage with filePath
    events.clear()
    monkeypatch.setattr(
        "backend.updater._fetch_text_validated",
        lambda url, timeout=20.0: f"{good_sha}  DotAbyssPlayer_0.2.0_amd64.deb\n",
    )
    mgr.start_apply(
        tag="build-11",
        asset_name="DotAbyssPlayer_0.2.0_amd64.deb",
        download_url="https://github.com/WenHe233/DotAbyssPlayer/releases/download/build-11/DotAbyssPlayer_0.2.0_amd64.deb",
        sha256_url="https://github.com/WenHe233/DotAbyssPlayer/releases/download/build-11/SHA256SUMS.txt",
    )
    for _ in range(50):
        if not mgr.get_status()["running"]:
            break
        time.sleep(0.05)
    st = mgr.get_status()
    assert st["stage"] == "manual"
    assert st["progress"] == 100.0
    assert st["filePath"] and Path(st["filePath"]).is_file()
    updater_evts = [e for e in events if e.get("type") == "updater_progress"]
    assert updater_evts[-1]["stage"] == "manual"
    assert updater_evts[-1]["progress"] == 100.0
    ctx.shutdown()


def test_build_info_injection_and_loading(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    repo = Path(__file__).resolve().parent.parent.parent
    spec = importlib.util.spec_from_file_location("build_script", repo / "build" / "build.py")
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)

    monkeypatch.setenv("GITHUB_RUN_NUMBER", "42")
    monkeypatch.setenv("GITHUB_REF", "refs/heads/master")
    monkeypatch.setenv("GITHUB_REF_NAME", "master")
    monkeypatch.setenv("GITHUB_SHA", "1234567890abcdef1234567890abcdef12345678")
    monkeypatch.setenv("GITHUB_REPOSITORY", "WenHe233/DotAbyssPlayer")

    out_dir = tmp_path / "app_root"
    info_path = mod.write_build_info("win-x64", out_dir)
    assert info_path.is_file()
    raw = json.loads(info_path.read_text(encoding="utf-8"))
    assert raw["releaseTag"] == "build-42"
    assert raw["buildNumber"] == 42
    assert raw["gitSha"] == "1234567"
    assert raw["rid"] == "win-x64"
    assert raw["repo"] == "WenHe233/DotAbyssPlayer"

    monkeypatch.setenv("DOTABYSS_APP_ROOT", str(out_dir))
    monkeypatch.setenv("DOTABYSS_INSTALL_MODE", "portable")
    cfg = ConfigManager(data_dir=tmp_path / "data")
    loaded = load_current_build_info(cfg)
    assert loaded["releaseTag"] == "build-42"
    assert loaded["buildNumber"] == 42
    assert loaded["gitSha"] == "1234567"
    assert loaded["installMode"] == "portable"
