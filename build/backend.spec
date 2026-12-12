# PyInstaller spec for the DotAbyss modular FastAPI desktop backend sidecar.
# Build:  pyinstaller build/backend.spec  (run from repo root)
# Output: dist/DotAbyssBackend/  (onedir) -> copied into the Tauri bundle by build/build.py
#
# Bundles the compiled frontend (`frontend/dist`), FastAPI/uvicorn server, SQLite taxonomy
# indexer, and UnityPy/fmod_toolkit/texture2ddecoder/etcpak/astc_encoder/soundfile extraction
# pipeline into a self-contained sidecar across Windows (x64), macOS (arm64), and Linux (x64).
import ctypes.util
import glob
import os
import sys
from PyInstaller.utils.hooks import collect_all, collect_submodules

REPO = os.path.abspath(os.getcwd())

# Pre-seed PYFMODEX_DLL_PATH before `collect_all("pyfmodex")` imports pyfmodex so it never fails
# with `RuntimeError: Pyfmodex could not find the fmod library` at PyInstaller analysis time.
try:
    import fmod_toolkit.importer as _fmod_importer

    _fmod_lib_path = _fmod_importer.get_fmod_path_for_system()
    if _fmod_lib_path:
        os.environ.setdefault("PYFMODEX_DLL_PATH", _fmod_lib_path)
except Exception:
    pass


def _is_debug_junk(path: str) -> bool:
    low = path.lower()
    return low.endswith((".iobj", ".ipdb"))


_datas, _bins, _hidden = [], [], []
for pkg in (
    "UnityPy",
    "fmod_toolkit",
    "pyfmodex",
    "texture2ddecoder",
    "etcpak",
    "astc_encoder",
    "certifi",
    "soundfile",
    "_soundfile_data",
    "archspec",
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
        _datas += [item for item in d if not _is_debug_junk(item[0])]
        _bins += [item for item in b if not _is_debug_junk(item[0])]
        _hidden += h
    except Exception:
        pass

# Explicitly collect all CPU-variant native extensions (*.pyd / *.so / *.dylib, e.g. avx2/avx512/sse41/neon/none)
# from etcpak and astc_encoder so dynamic SIMD dispatch works across every target CPU/OS.
for _native_pkg in ("etcpak", "astc_encoder"):
    try:
        _mod = __import__(_native_pkg)
        _pkg_dir = os.path.dirname(_mod.__file__)
        for _entry in os.listdir(_pkg_dir):
            _full = os.path.join(_pkg_dir, _entry)
            if not os.path.isfile(_full) or _is_debug_junk(_full):
                continue
            _low = _entry.lower()
            if _low.endswith((".pyd", ".so", ".dylib")) or ".so." in _low:
                _bins.append((_full, _native_pkg))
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
        "fmod_toolkit",
        "fmod_toolkit.importer",
        "pyfmodex",
        "texture2ddecoder",
        "etcpak",
        "astc_encoder",
        "certifi",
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

# Final defensive strip of MSVC debug artifacts (*.iobj / *.ipdb) from collected entries.
a.datas = [item for item in a.datas if not _is_debug_junk(item[0]) and not _is_debug_junk(item[1])]
a.binaries = [item for item in a.binaries if not _is_debug_junk(item[0]) and not _is_debug_junk(item[1])]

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
