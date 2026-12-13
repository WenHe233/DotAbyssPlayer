#!/usr/bin/env python3
"""
Unified cross-platform desktop packaging script for DotAbyssPlayer
(Windows x64 / macOS arm64 / Linux x64).

Chains all 5 packaging stages from a single source of truth:
  1. Frontend build   (`pnpm --dir frontend install` + `pnpm --dir frontend build`)
  2. .NET 8 publish   (self-contained single-file `DotAbyssClient[.exe]`)
  3. vgmstream bundle (optional `--fetch-vgmstream` from official GitHub Releases + copy to Tauri resources)
  4. PyInstaller      (`dist/DotAbyssBackend/` -> `desktop/src-tauri/resources/backend/`)
  5. Tauri v2 build   (Win: `nsis`, macOS: `dmg`, Linux: `appimage,deb`)
  6. Optional Windows portable zip (`--portable`) & artifact collection (`--collect-dir`)

Run from repository root:
  python build/build.py --fetch-vgmstream --portable --collect-dir dist-release
"""

from __future__ import annotations

import argparse
import json
import os
import platform
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import urllib.request
import zipfile
from datetime import datetime, timezone
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
BUILD_DIR = REPO_ROOT / "build"
FRONTEND_DIR = REPO_ROOT / "frontend"
TAURI_DIR = REPO_ROOT / "desktop" / "src-tauri"
RESOURCES_BIN = TAURI_DIR / "resources" / "bin"
RESOURCES_BACKEND = TAURI_DIR / "resources" / "backend"
TOOLS_VGMSTREAM = REPO_ROOT / "tools" / "bin" / "vgmstream"

VGMSTREAM_RELEASE_ASSETS: dict[str, str] = {
    "windows": "https://github.com/vgmstream/vgmstream/releases/latest/download/vgmstream-win64.zip",
    "macos": "https://github.com/vgmstream/vgmstream/releases/latest/download/vgmstream-mac.zip",
    "linux": "https://github.com/vgmstream/vgmstream/releases/latest/download/vgmstream-linux.zip",
}

SHARED_LIB_SUFFIXES = (".dll", ".dylib", ".so")


def detect_default_rid() -> str:
    machine = platform.machine().lower()
    if sys.platform == "win32":
        return "win-arm64" if machine in ("arm64", "aarch64") else "win-x64"
    if sys.platform == "darwin":
        return "osx-arm64" if machine in ("arm64", "aarch64") else "osx-x64"
    return "linux-arm64" if machine in ("arm64", "aarch64") else "linux-x64"


def rid_os(rid: str) -> str:
    lower = rid.lower()
    if lower.startswith("win"):
        return "windows"
    if lower.startswith("osx") or lower.startswith("mac"):
        return "macos"
    return "linux"


def log_step(title: str) -> None:
    print(f"\n== {title} ==", flush=True)


def run_cmd(
    cmd: list[str],
    *,
    cwd: Path | None = None,
    env: dict[str, str] | None = None,
) -> None:
    display = " ".join(cmd)
    print(f"  $ {display}", flush=True)
    subprocess.run(cmd, cwd=str(cwd or REPO_ROOT), env=env, check=True)


def resolve_executable(names: list[str]) -> str:
    for name in names:
        found = shutil.which(name)
        if found:
            return found
    raise FileNotFoundError(f"Required tool not found on PATH: {', '.join(names)}")


def resolve_python() -> str:
    candidates = [
        REPO_ROOT / ".venv" / "Scripts" / "python.exe",
        REPO_ROOT / ".venv" / "bin" / "python",
    ]
    for cand in candidates:
        if cand.is_file():
            return str(cand)
    return sys.executable


def chmod_executable(path: Path) -> None:
    if sys.platform == "win32" or not path.exists() or path.is_symlink():
        return
    try:
        mode = path.stat().st_mode
        path.chmod(mode | 0o755)
    except OSError:
        pass


def ad_hoc_codesign(path: Path) -> None:
    """Apply an ad-hoc code signature on macOS so Apple Silicon does not reject bundled binaries."""
    if sys.platform != "darwin" or not path.is_file() or path.is_symlink():
        return
    codesign = shutil.which("codesign")
    if not codesign:
        return
    run_cmd([codesign, "--force", "--sign", "-", str(path)])


def is_shared_lib(path: Path) -> bool:
    name = path.name.lower()
    if any(name.endswith(s) for s in SHARED_LIB_SUFFIXES):
        return True
    return ".so." in name or ".dylib." in name


def clear_directory_contents(directory: Path, *, keep_gitkeep: bool = True) -> None:
    directory.mkdir(parents=True, exist_ok=True)
    for item in list(directory.iterdir()):
        if keep_gitkeep and item.name == ".gitkeep":
            continue
        if item.is_symlink() or item.is_file():
            item.unlink()
        elif item.is_dir():
            shutil.rmtree(item)
    if keep_gitkeep:
        gitkeep = directory / ".gitkeep"
        if not gitkeep.exists():
            gitkeep.touch()


def copy_tree_contents(src: Path, dst: Path, *, preserve_symlinks: bool = True) -> None:
    dst.mkdir(parents=True, exist_ok=True)
    for item in src.iterdir():
        target = dst / item.name
        if preserve_symlinks and item.is_symlink():
            if target.exists() or target.is_symlink():
                target.unlink()
            os.symlink(os.readlink(item), target)
        elif item.is_dir():
            shutil.copytree(item, target, symlinks=preserve_symlinks, dirs_exist_ok=True)
        else:
            shutil.copy2(item, target)


def extract_zip_preserving_symlinks(zip_path: Path, dest_dir: Path) -> None:
    dest_dir.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(zip_path, "r") as zf:
        for info in zf.infolist():
            member_path = dest_dir / info.filename
            # Prevent Zip Slip
            if not member_path.resolve().is_relative_to(dest_dir.resolve()):
                raise ValueError(f"Unsafe zip member path: {info.filename}")

            unix_mode = (info.external_attr >> 16) & 0o170000
            if unix_mode == stat.S_IFLNK and sys.platform != "win32":
                link_target = zf.read(info).decode("utf-8")
                member_path.parent.mkdir(parents=True, exist_ok=True)
                if member_path.exists() or member_path.is_symlink():
                    member_path.unlink()
                os.symlink(link_target, member_path)
            elif info.is_dir():
                member_path.mkdir(parents=True, exist_ok=True)
            else:
                member_path.parent.mkdir(parents=True, exist_ok=True)
                with zf.open(info, "r") as src_f, open(member_path, "wb") as dst_f:
                    shutil.copyfileobj(src_f, dst_f)
                perm = (info.external_attr >> 16) & 0o777
                if perm and sys.platform != "win32":
                    try:
                        member_path.chmod(perm)
                    except OSError:
                        pass


def download_with_retries(url: str, dest: Path, retries: int = 3) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    headers = {"User-Agent": "DotAbyssPlayer-Build/2.0"}
    token = os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN")
    if token and "github.com" in url:
        headers["Authorization"] = f"Bearer {token}"

    last_err: Exception | None = None
    for attempt in range(1, retries + 1):
        try:
            print(f"  downloading {url} (attempt {attempt}/{retries})", flush=True)
            req = urllib.request.Request(url, headers=headers)
            with urllib.request.urlopen(req, timeout=120) as resp, open(dest, "wb") as out:
                shutil.copyfileobj(resp, out)
            return
        except Exception as exc:
            last_err = exc
            if attempt < retries:
                time.sleep(2 * attempt)
    raise RuntimeError(f"Failed to download {url}: {last_err}") from last_err


def fetch_vgmstream(target_os: str) -> None:
    url = VGMSTREAM_RELEASE_ASSETS[target_os]
    tmp_dir = BUILD_DIR / "_vgmstream_tmp"
    if tmp_dir.exists():
        shutil.rmtree(tmp_dir)
    tmp_dir.mkdir(parents=True, exist_ok=True)

    zip_path = tmp_dir / "vgmstream.zip"
    extract_dir = tmp_dir / "extracted"
    download_with_retries(url, zip_path)
    extract_zip_preserving_symlinks(zip_path, extract_dir)

    cli_name = "vgmstream-cli.exe" if target_os == "windows" else "vgmstream-cli"
    cli_matches = [
        p for p in extract_dir.rglob("*")
        if p.name.lower() == cli_name.lower() and (p.is_file() or p.is_symlink())
    ]
    if not cli_matches:
        raise FileNotFoundError(f"Could not locate {cli_name} inside {url}")

    cli_path = cli_matches[0]
    cli_parent = cli_path.parent

    # Collect vgmstream-cli plus all sibling libraries (and any shared libs anywhere in the archive)
    files_to_stage: dict[str, Path] = {cli_name: cli_path}
    for p in cli_parent.iterdir():
        if p.is_dir():
            continue
        if p.name.lower() == cli_name.lower() or is_shared_lib(p):
            files_to_stage.setdefault(p.name, p)
    for p in extract_dir.rglob("*"):
        if p.is_dir():
            continue
        if is_shared_lib(p):
            files_to_stage.setdefault(p.name, p)

    # Atomically refresh tools/bin/vgmstream only after successful extraction
    clear_directory_contents(TOOLS_VGMSTREAM, keep_gitkeep=False)
    for name, src_path in sorted(files_to_stage.items()):
        dst_path = TOOLS_VGMSTREAM / name
        if src_path.is_symlink() and sys.platform != "win32":
            os.symlink(os.readlink(src_path), dst_path)
        else:
            shutil.copy2(src_path, dst_path)
            chmod_executable(dst_path)

    chmod_executable(TOOLS_VGMSTREAM / cli_name)
    ad_hoc_codesign(TOOLS_VGMSTREAM / cli_name)
    print(f"  staged {len(files_to_stage)} vgmstream files into {TOOLS_VGMSTREAM}", flush=True)
    shutil.rmtree(tmp_dir, ignore_errors=True)


def stage_frontend() -> None:
    log_step("[1/5] Frontend bundle (Vite + Preact + TS)")
    pnpm = resolve_executable(["pnpm.cmd", "pnpm"] if sys.platform == "win32" else ["pnpm"])
    lockfile = FRONTEND_DIR / "pnpm-lock.yaml"
    install_cmd = [pnpm, "--dir", "frontend", "install"]
    if lockfile.is_file():
        install_cmd.append("--frozen-lockfile")
    else:
        install_cmd.append("--no-frozen-lockfile")
    run_cmd(install_cmd)
    run_cmd([pnpm, "--dir", "frontend", "build"])


def stage_downloader(rid: str, target_os: str) -> None:
    log_step(f"[2/5] .NET 8 downloader (DotAbyssClient, {rid})")
    dotnet = resolve_executable(["dotnet.exe", "dotnet"] if sys.platform == "win32" else ["dotnet"])
    publish_dir = BUILD_DIR / "_downloader"
    if publish_dir.exists():
        shutil.rmtree(publish_dir)

    run_cmd(
        [
            dotnet,
            "publish",
            "src/DotAbyssClient",
            "-c",
            "Release",
            "-r",
            rid,
            "--self-contained",
            "-p:PublishSingleFile=true",
            "-p:IncludeNativeLibrariesForSelfExtract=true",
            "-o",
            str(publish_dir),
        ]
    )

    exe_name = "DotAbyssClient.exe" if target_os == "windows" else "DotAbyssClient"
    src_exe = publish_dir / exe_name
    if not src_exe.is_file():
        raise FileNotFoundError(f"Expected published binary not found: {src_exe}")

    RESOURCES_BIN.mkdir(parents=True, exist_ok=True)
    dst_exe = RESOURCES_BIN / exe_name
    shutil.copy2(src_exe, dst_exe)
    chmod_executable(dst_exe)
    ad_hoc_codesign(dst_exe)
    print(f"  copied {src_exe} -> {dst_exe}", flush=True)


def stage_vgmstream(target_os: str, should_fetch: bool) -> None:
    log_step("[3/5] vgmstream audio decoder")
    if should_fetch:
        fetch_vgmstream(target_os)

    dst_vg = RESOURCES_BIN / "vgmstream"
    if TOOLS_VGMSTREAM.is_dir() and any(TOOLS_VGMSTREAM.iterdir()):
        if dst_vg.exists():
            shutil.rmtree(dst_vg)
        shutil.copytree(TOOLS_VGMSTREAM, dst_vg, symlinks=(sys.platform != "win32"))
        for item in dst_vg.iterdir():
            if item.name.lower().startswith("vgmstream-cli") or is_shared_lib(item):
                chmod_executable(item)
                ad_hoc_codesign(item)
        print(f"  copied {TOOLS_VGMSTREAM} -> {dst_vg}", flush=True)
    else:
        print(
            f"  WARNING: {TOOLS_VGMSTREAM} not found or empty — pass --fetch-vgmstream or place vgmstream-cli there before shipping.",
            file=sys.stderr,
            flush=True,
        )


def write_build_info(rid: str, dest_dir: Path) -> Path:
    """Inject build_info.json into the frozen backend directory for runtime self-update checks."""
    app_version = "0.2.0"
    tauri_conf = TAURI_DIR / "tauri.conf.json"
    if tauri_conf.is_file():
        try:
            app_version = str(json.loads(tauri_conf.read_text(encoding="utf-8")).get("version") or app_version)
        except Exception:
            pass

    run_num_raw = (os.environ.get("GITHUB_RUN_NUMBER") or "").strip()
    build_number = int(run_num_raw) if run_num_raw.isdigit() else 0

    gh_ref = (os.environ.get("GITHUB_REF") or "").strip()
    gh_ref_name = (os.environ.get("GITHUB_REF_NAME") or "").strip()
    if gh_ref.startswith("refs/tags/") and gh_ref_name:
        release_tag = gh_ref_name
    elif build_number > 0:
        release_tag = f"build-{build_number}"
    else:
        release_tag = ""

    git_sha = (os.environ.get("GITHUB_SHA") or "").strip()
    if not git_sha:
        try:
            proc = subprocess.run(
                ["git", "rev-parse", "--short=7", "HEAD"],
                cwd=str(REPO_ROOT),
                capture_output=True,
                text=True,
                timeout=10,
            )
            if proc.returncode == 0:
                git_sha = proc.stdout.strip()
        except Exception:
            git_sha = ""
    if len(git_sha) > 7:
        git_sha = git_sha[:7]

    repo = (os.environ.get("GITHUB_REPOSITORY") or "").strip() or "WenHe233/DotAbyssPlayer"
    built_at = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")

    payload = {
        "appVersion": app_version,
        "releaseTag": release_tag,
        "buildNumber": build_number,
        "gitSha": git_sha,
        "builtAt": built_at,
        "rid": rid,
        "repo": repo,
    }
    dest_dir.mkdir(parents=True, exist_ok=True)
    out_path = dest_dir / "build_info.json"
    out_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"  wrote build metadata -> {out_path} ({release_tag or app_version}, sha={git_sha or 'local'})", flush=True)
    return out_path


def stage_backend(target_os: str, rid: str) -> None:
    log_step("[4/5] PyInstaller modular FastAPI backend")
    py = resolve_python()

    # Ensure PyInstaller is available
    probe = subprocess.run(
        [py, "-m", "PyInstaller", "--version"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    if probe.returncode != 0:
        run_cmd([py, "-m", "pip", "install", "--quiet", "--upgrade", "pyinstaller"])

    run_cmd(
        [
            py,
            "-m",
            "PyInstaller",
            "--noconfirm",
            "--clean",
            "--workpath",
            str(BUILD_DIR / "_pyinstaller"),
            "build/backend.spec",
        ]
    )

    dist_backend = REPO_ROOT / "dist" / "DotAbyssBackend"
    if not dist_backend.is_dir():
        raise FileNotFoundError(f"PyInstaller output directory not found: {dist_backend}")

    clear_directory_contents(RESOURCES_BACKEND, keep_gitkeep=True)
    copy_tree_contents(dist_backend, RESOURCES_BACKEND, preserve_symlinks=(sys.platform != "win32"))
    write_build_info(rid, RESOURCES_BACKEND)

    backend_exe = RESOURCES_BACKEND / ("DotAbyssBackend.exe" if target_os == "windows" else "DotAbyssBackend")
    chmod_executable(backend_exe)
    ad_hoc_codesign(backend_exe)
    print(f"  copied {dist_backend} -> {RESOURCES_BACKEND}", flush=True)

    # Hard gate: verify frozen backend can import fmod_toolkit/UnityPy, decode BC7/DXT5/ASTC,
    # encode PNG/WebP, load libsndfile/OpenCC/certifi, and locate bundled frontend/dist/index.html.
    print("  running frozen backend --self-test gate...", flush=True)
    with tempfile.TemporaryDirectory(prefix="dotabyss_selftest_") as tmp_data:
        test_env = os.environ.copy()
        test_env["DOTABYSS_DATA_DIR"] = tmp_data
        run_cmd([str(backend_exe), "--self-test"], cwd=RESOURCES_BACKEND, env=test_env)


def resolve_tauri_cmd(env: dict[str, str]) -> list[str]:
    """Locate Tauri v2 CLI: repo node_modules -> global npm `@tauri-apps/cli` -> cargo tauri."""
    local_tauri = FRONTEND_DIR / "node_modules" / ".bin" / ("tauri.cmd" if sys.platform == "win32" else "tauri")
    if local_tauri.is_file():
        return [str(local_tauri)]

    global_tauri = shutil.which("tauri.cmd" if sys.platform == "win32" else "tauri")
    if global_tauri:
        return [global_tauri]

    cargo = resolve_executable(["cargo.exe", "cargo"] if sys.platform == "win32" else ["cargo"])
    if shutil.which("cargo-tauri") is None:
        run_cmd([cargo, "install", "tauri-cli", "--version", "^2", "--locked"], env=env)
    return [cargo, "tauri"]


def build_macos_dmg_fallback(tauri_base_cmd: list[str], env: dict[str, str]) -> Path:
    """Create macOS DMG via `hdiutil` directly when headless Finder/AppleScript bundling flakes."""
    macos_bundle_dir = TAURI_DIR / "target" / "release" / "bundle" / "macos"
    app_bundles = sorted(macos_bundle_dir.glob("*.app")) if macos_bundle_dir.is_dir() else []
    if not app_bundles:
        print("  .app bundle missing; running `tauri build --bundles app` first...", flush=True)
        run_cmd([*tauri_base_cmd, "build", "--bundles", "app"], cwd=TAURI_DIR, env=env)
        app_bundles = sorted(macos_bundle_dir.glob("*.app")) if macos_bundle_dir.is_dir() else []
    if not app_bundles:
        raise FileNotFoundError(f"Expected macOS .app bundle not found in {macos_bundle_dir}")

    app_bundle = app_bundles[0]
    version = "0.2.0"
    tauri_conf = TAURI_DIR / "tauri.conf.json"
    if tauri_conf.is_file():
        try:
            version = str(json.loads(tauri_conf.read_text(encoding="utf-8")).get("version") or version)
        except Exception:
            pass

    arch = "aarch64" if platform.machine().lower() in ("arm64", "aarch64") else "x64"
    dmg_dir = TAURI_DIR / "target" / "release" / "bundle" / "dmg"
    dmg_dir.mkdir(parents=True, exist_ok=True)
    out_dmg = dmg_dir / f"DotAbyssPlayer_{version}_{arch}.dmg"
    if out_dmg.exists():
        out_dmg.unlink()

    stage_dir = BUILD_DIR / "_dmg_stage"
    if stage_dir.exists():
        shutil.rmtree(stage_dir)
    stage_dir.mkdir(parents=True, exist_ok=True)
    try:
        shutil.copytree(app_bundle, stage_dir / app_bundle.name, symlinks=True)
        os.symlink("/Applications", stage_dir / "Applications")
        run_cmd(
            [
                "hdiutil",
                "create",
                "-volname",
                "DotAbyssPlayer",
                "-srcfolder",
                str(stage_dir),
                "-ov",
                "-format",
                "UDZO",
                str(out_dmg),
            ],
            env=env,
        )
    finally:
        shutil.rmtree(stage_dir, ignore_errors=True)

    print(f"  fallback macOS DMG created -> {out_dmg}", flush=True)
    return out_dmg


def stage_shell(target_os: str) -> None:
    bundles = {
        "windows": "nsis",
        "macos": "dmg",
        "linux": "appimage,deb",
    }[target_os]
    log_step(f"[5/5] Tauri v2 desktop shell ({target_os}: --bundles {bundles})")

    env = os.environ.copy()
    if target_os == "linux":
        env.setdefault("APPIMAGE_EXTRACT_AND_RUN", "1")
        env.setdefault("NO_STRIP", "true")

    tauri_base = resolve_tauri_cmd(env)
    cmd = [*tauri_base, "build", "--bundles", bundles]

    if target_os == "macos":
        max_attempts = 3
        for attempt in range(1, max_attempts + 1):
            try:
                run_cmd(cmd, cwd=TAURI_DIR, env=env)
                return
            except subprocess.CalledProcessError as exc:
                print(
                    f"  WARNING: macOS `tauri build --bundles dmg` attempt {attempt}/{max_attempts} failed (exit {exc.returncode}).",
                    file=sys.stderr,
                    flush=True,
                )
                if attempt < max_attempts:
                    time.sleep(3)
        print("  Falling back to direct `hdiutil create` DMG packaging...", flush=True)
        build_macos_dmg_fallback(tauri_base, env)
        return

    run_cmd(cmd, cwd=TAURI_DIR, env=env)


def build_windows_portable_zip() -> Path:
    log_step("Windows portable archive")
    release_dir = TAURI_DIR / "target" / "release"
    shell_exe = release_dir / "dotabyss-desktop.exe"
    if not shell_exe.is_file():
        raise FileNotFoundError(f"Expected Tauri release binary not found: {shell_exe}")

    stage_root = BUILD_DIR / "_portable"
    stage_dir = stage_root / "DotAbyssPlayer"
    if stage_root.exists():
        shutil.rmtree(stage_root)
    stage_dir.mkdir(parents=True, exist_ok=True)

    shutil.copy2(shell_exe, stage_dir / "DotAbyssPlayer.exe")
    shutil.copytree(RESOURCES_BACKEND, stage_dir / "backend", ignore=shutil.ignore_patterns(".gitkeep"))
    shutil.copytree(RESOURCES_BIN, stage_dir / "bin", ignore=shutil.ignore_patterns(".gitkeep"))
    (stage_dir / "portable.txt").write_text("", encoding="utf-8")

    out_zip = BUILD_DIR / "DotAbyssPlayer-windows-x64-portable.zip"
    if out_zip.exists():
        out_zip.unlink()

    with zipfile.ZipFile(out_zip, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        for file_path in sorted(stage_dir.rglob("*")):
            if file_path.is_file():
                arcname = file_path.relative_to(stage_root).as_posix()
                zf.write(file_path, arcname)

    size_mb = out_zip.stat().st_size / (1024 * 1024)
    print(f"  portable archive -> {out_zip} ({size_mb:.1f} MiB)", flush=True)
    return out_zip


def collect_artifacts(collect_dir: Path, portable_zip: Path | None) -> None:
    log_step(f"Collecting release artifacts -> {collect_dir}")
    collect_dir.mkdir(parents=True, exist_ok=True)
    bundle_dir = TAURI_DIR / "target" / "release" / "bundle"
    bundle_patterns = [
        ("nsis", "*.exe"),
        ("msi", "*.msi"),
        ("dmg", "*.dmg"),
        ("appimage", "*.AppImage"),
        ("deb", "*.deb"),
    ]

    collected: list[Path] = []
    if bundle_dir.is_dir():
        for sub, pattern in bundle_patterns:
            sub_dir = bundle_dir / sub
            if not sub_dir.is_dir():
                continue
            for file_path in sorted(sub_dir.glob(pattern)):
                if not file_path.is_file():
                    continue
                dst = collect_dir / file_path.name
                shutil.copy2(file_path, dst)
                collected.append(dst)

    if portable_zip is not None and portable_zip.is_file():
        dst = collect_dir / portable_zip.name
        shutil.copy2(portable_zip, dst)
        collected.append(dst)

    if not collected:
        print("  WARNING: No bundle artifacts found to collect.", file=sys.stderr, flush=True)
    else:
        for item in collected:
            size_mb = item.stat().st_size / (1024 * 1024)
            print(f"  + {item.name} ({size_mb:.1f} MiB)", flush=True)


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Build DotAbyssPlayer desktop packages across Windows, macOS, and Linux.")
    parser.add_argument("--skip-frontend", action="store_true", help="Skip Vite frontend build.")
    parser.add_argument("--skip-downloader", action="store_true", help="Skip .NET 8 DotAbyssClient publish.")
    parser.add_argument("--skip-backend", action="store_true", help="Skip PyInstaller backend freeze.")
    parser.add_argument("--skip-shell", action="store_true", help="Skip Tauri v2 desktop shell bundling.")
    parser.add_argument("--portable", action="store_true", help="Also build Windows portable zip archive.")
    parser.add_argument("--fetch-vgmstream", action="store_true", help="Download latest official vgmstream-cli release.")
    parser.add_argument(
        "--rid",
        default=detect_default_rid(),
        help="Target .NET Runtime Identifier (win-x64, osx-arm64, linux-x64). Auto-detected by default.",
    )
    parser.add_argument("--collect-dir", default="", help="Copy final installers/archives into this directory.")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    target_os = rid_os(args.rid)
    print(f"DotAbyssPlayer build: target_os={target_os}, rid={args.rid}, host={sys.platform}", flush=True)

    RESOURCES_BIN.mkdir(parents=True, exist_ok=True)
    RESOURCES_BACKEND.mkdir(parents=True, exist_ok=True)

    if not args.skip_frontend:
        stage_frontend()
    if not args.skip_downloader:
        stage_downloader(args.rid, target_os)

    stage_vgmstream(target_os, args.fetch_vgmstream)

    if not args.skip_backend:
        stage_backend(target_os, args.rid)
    elif RESOURCES_BACKEND.is_dir() and not (RESOURCES_BACKEND / "build_info.json").is_file():
        write_build_info(args.rid, RESOURCES_BACKEND)
    if not args.skip_shell:
        stage_shell(target_os)

    portable_zip: Path | None = None
    if args.portable:
        if target_os == "windows":
            portable_zip = build_windows_portable_zip()
        else:
            print(f"  --portable is Windows-only; skipping on {target_os}.", flush=True)

    if args.collect_dir:
        collect_dir = Path(args.collect_dir)
        if not collect_dir.is_absolute():
            collect_dir = REPO_ROOT / collect_dir
        collect_artifacts(collect_dir, portable_zip)

    print("\nBuild complete.", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
