# PyInstaller spec for the DotAbyss modular FastAPI desktop backend sidecar.
# Build:  pyinstaller build/backend.spec  (run from repo root)
# Output: dist/DotAbyssBackend/  (onedir) -> copied into the Tauri bundle by build/build.py
#
# Bundles the compiled frontend (`frontend/dist`), FastAPI/uvicorn server, SQLite taxonomy
# indexer, and UnityPy/soundfile extraction pipeline into a self-contained sidecar
# across Windows (x64), macOS (arm64), and Linux (x64).
import ctypes.util
import glob
import os
import sys
from PyInstaller.utils.hooks import collect_all, collect_submodules

REPO = os.path.abspath(os.getcwd())

_datas, _bins, _hidden = [], [], []
for pkg in (
    "UnityPy",
    "soundfile",
    "_soundfile_data",
    "archspec",
    "etcpak",
    "lz4",
    "numpy",
    "msgpack",
    "opencc",
    "fastapi",
    "uvicorn",
    "starlette",
    "httpx",
    "anyio",
    "PIL",
):
    try:
        d, b, h = collect_all(pkg)
        _datas += d
        _bins += b
        _hidden += h
    except Exception:
        pass

datas = []
_frontend_dist = os.path.join(REPO, "frontend", "dist")
if os.path.isdir(_frontend_dist):
    datas.append((_frontend_dist, os.path.join("frontend", "dist")))

datas += _datas

# Ensure archspec CPU JSON files are explicitly present for UnityPy/etcpak import time.
try:
    import archspec  # noqa: E402
    _arch_json = os.path.join(os.path.dirname(archspec.__file__), "json")
    if os.path.isdir(_arch_json):
        datas.append((_arch_json, os.path.join("archspec", "json")))
except Exception:
    pass

# On Linux, soundfile loads system libsndfile.so.1 dynamically; bundle it if present so
# AppImage/deb works even on minimal distros without libsndfile1 preinstalled.
if sys.platform.startswith("linux"):
    try:
        _snd = ctypes.util.find_library("sndfile")
        if _snd:
            _candidates = []
            for _lib_dir in ("/usr/lib/x86_64-linux-gnu", "/usr/lib64", "/usr/lib", "/lib/x86_64-linux-gnu"):
                _candidates.extend(glob.glob(os.path.join(_lib_dir, "libsndfile.so*")))
            for _so in sorted(set(_candidates)):
                if os.path.isfile(_so):
                    _bins.append((_so, "."))
    except Exception:
        pass

hiddenimports = (
    collect_submodules("backend")
    + [
        "uvicorn.logging",
        "uvicorn.loops",
        "uvicorn.loops.auto",
        "uvicorn.protocols",
        "uvicorn.protocols.http",
        "uvicorn.protocols.http.auto",
        "uvicorn.protocols.websockets",
        "uvicorn.protocols.websockets.auto",
        "uvicorn.lifespan",
        "uvicorn.lifespan.on",
    ]
    + _hidden
)

a = Analysis(
    [os.path.join(REPO, "backend", "main.py")],
    pathex=[REPO],
    binaries=_bins,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    runtime_hooks=[],
    excludes=["tkinter", "matplotlib", "pytest"],
    noarchive=False,
)
pyz = PYZ(a.pure)
exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="DotAbyssBackend",
    console=True,
    disable_windowed_traceback=False,
    contents_directory=".",
)
coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    name="DotAbyssBackend",
)
