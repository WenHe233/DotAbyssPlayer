from __future__ import annotations

import argparse
import io
import json
import logging
import mimetypes
import multiprocessing
import os
import re
import sys
import threading
import traceback
import weakref
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Iterator

import UnityPy
import uvicorn
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse, Response, StreamingResponse

from backend.api import BackendContext
from backend.api.routes_events import router as events_router
from backend.api.routes_i18n import router as i18n_router
from backend.api.routes_jobs import router as jobs_router
from backend.api.routes_library import router as library_router
from backend.api.routes_play import router as play_router
from backend.api.routes_settings import router as settings_router
from backend.api.routes_updater import router as updater_router
from backend.config import ConfigManager, get_config
from backend.pipeline.extract_2d import collect_ui_pack_targets
from backend.pipeline.extract_dot3d import LazyUnityScope, _pptr_tuple, _save_image, restore_untrimmed_sprite


mimetypes.add_type("audio/ogg", ".ogg")
mimetypes.add_type("image/webp", ".webp")
mimetypes.add_type("application/octet-stream", ".moc3")
mimetypes.add_type("application/octet-stream", ".skel")
mimetypes.add_type("application/octet-stream", ".bin")
mimetypes.add_type("text/plain", ".atlas")


logger = logging.getLogger("dotabyss.main")

_UI_LAZY_LOCK = threading.Lock()
_UI_TARGET_MAP_CACHE: weakref.WeakKeyDictionary[Any, dict[str, str]] = weakref.WeakKeyDictionary()
_UI_FILE_LOCKS: dict[str, threading.Lock] = {}


def _get_ui_file_lock(dest_file: Path) -> threading.Lock:
    key = str(dest_file.resolve()).lower()
    with _UI_LAZY_LOCK:
        lk = _UI_FILE_LOCKS.get(key)
        if lk is None:
            lk = threading.Lock()
            _UI_FILE_LOCKS[key] = lk
        return lk


def _try_lazy_extract_single_ui_icon(ctx: BackendContext, rel_path: str, dest_file: Path) -> bool:
    """
    On-demand single-icon fallback for `/data/shared/ui/...`:
    Even before the user runs the 50MB `ui_pack` batch job, any chapter cover, event banner,
    character avatar, emblem, element badge, or R18 Story_S thumbnail visible on screen is
    extracted from L1/L2/L3 in ~15ms and cached permanently on disk!
    """
    norm = rel_path.replace("\\", "/").lstrip("/")
    if not norm.startswith("shared/ui/") or not norm.lower().endswith(".png"):
        return False

    try:
        acc = ctx.scheduler.get_accessor()
    except Exception:
        return False

    with _UI_LAZY_LOCK:
        target_map = _UI_TARGET_MAP_CACHE.get(acc)
        if target_map is None:
            pairs = collect_ui_pack_targets(acc, ctx.cfg.shared_dir)
            target_map = {
                out_p.relative_to(ctx.cfg.data_dir).as_posix().lower(): pk
                for pk, out_p in pairs
            }
            _UI_TARGET_MAP_CACHE[acc] = target_map

    pk = target_map.get(norm.lower())
    if pk is None:
        return False

    file_lock = _get_ui_file_lock(dest_file)
    with file_lock:
        if dest_file.is_file() and dest_file.stat().st_size > 0:
            return True
        try:
            raw = acc.get_bundle_bytes_by_key(pk)
            if not raw:
                return False
            stem_low = dest_file.stem.lower()
            if pk.lower().endswith(".prefab"):
                scope = LazyUnityScope(acc, primary_key=pk)
                best_img = None
                best_area = 0
                for p_obj in scope.primary_objects:
                    if p_obj.type.name in ("Texture2D", "Sprite"):
                        im = (
                            restore_untrimmed_sprite(p_obj, scope=scope)[0]
                            if p_obj.type.name == "Sprite"
                            else p_obj.read().image
                        )
                        if im and im.width * im.height > best_area:
                            best_img, best_area = im, im.width * im.height
                    elif p_obj.type.name == "MonoBehaviour":
                        try:
                            tt = p_obj.read_typetree()
                        except Exception:
                            continue
                        for fk in ("m_Sprite", "m_Texture"):
                            if fk in tt:
                                ref = scope.resolve_pptr(tt[fk], p_obj)
                                if ref is not None and ref.type.name in ("Sprite", "Texture2D"):
                                    im = (
                                        restore_untrimmed_sprite(ref, scope=scope)[0]
                                        if ref.type.name == "Sprite"
                                        else ref.read().image
                                    )
                                    if im and im.width * im.height > best_area:
                                        best_img, best_area = im, im.width * im.height
                if best_img is not None:
                    _save_image(best_img, dest_file, fmt="PNG")
                    return True
                return False

            scope_single = LazyUnityScope(acc, primary_key=pk)
            best_img = None
            best_score = -1
            for obj in scope_single.primary_objects:
                if obj.type.name not in ("Texture2D", "Sprite"):
                    continue
                if obj.type.name == "Sprite":
                    im, sp_meta = restore_untrimmed_sprite(obj, scope=scope_single)
                    nm = str(sp_meta.get("name") or "").lower()
                else:
                    d = obj.read()
                    nm = str(getattr(d, "m_Name", None) or getattr(d, "name", "") or "").lower()
                    im = d.image
                if im is None:
                    continue
                score = im.width * im.height
                if nm == stem_low:
                    score += 10_000_000_000 if obj.type.name == "Texture2D" else 5_000_000_000
                if score > best_score:
                    best_score = score
                    best_img = im
            if best_img is not None:
                _save_image(best_img, dest_file, fmt="PNG")
                return True
        except Exception as exc:
            msg = f"[ui-lazy-extract] failed for {rel_path} (pk={pk}): {exc!r}"
            logger.warning(msg)
            print(msg, file=sys.stderr, flush=True)
            return False
    return False


def _iter_file_range(file_path: Path, start: int, length: int, chunk_size: int = 131072) -> Iterator[bytes]:
    with file_path.open("rb") as fh:
        fh.seek(start)
        remaining = length
        while remaining > 0:
            data = fh.read(min(chunk_size, remaining))
            if not data:
                break
            remaining -= len(data)
            yield data


def _serve_file_with_range(request: Request, file_path: Path) -> Response:
    stat = file_path.stat()
    file_size = stat.st_size
    content_type, _ = mimetypes.guess_type(str(file_path))
    media_type = content_type or "application/octet-stream"
    etag = f'"{stat.st_mtime_ns:x}-{file_size:x}"'

    range_header = request.headers.get("range") or request.headers.get("Range")
    common_headers = {
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-cache",
        "ETag": etag,
    }
    if not range_header:
        inm = request.headers.get("if-none-match")
        if inm:
            candidates = [tok.strip() for tok in inm.split(",") if tok.strip()]
            if "*" in candidates or any(tok.removeprefix("W/") == etag for tok in candidates):
                return Response(status_code=304, headers=common_headers)
        return FileResponse(file_path, media_type=media_type, headers=common_headers)

    m = re.match(r"bytes=(\d*)-(\d*)", range_header.strip())
    if not m:
        return FileResponse(file_path, media_type=media_type, headers=common_headers)

    start_s, end_s = m.group(1), m.group(2)
    if start_s == "" and end_s != "":
        suffix_len = int(end_s)
        start = max(0, file_size - suffix_len)
        end = file_size - 1
    else:
        start = int(start_s) if start_s else 0
        end = int(end_s) if end_s else file_size - 1

    if start >= file_size or start < 0 or end < start:
        return Response(
            status_code=416,
            headers={**common_headers, "Content-Range": f"bytes */{file_size}"},
        )
    end = min(end, file_size - 1)
    content_len = end - start + 1
    headers = {
        **common_headers,
        "Content-Range": f"bytes {start}-{end}/{file_size}",
        "Content-Length": str(content_len),
    }
    return StreamingResponse(
        _iter_file_range(file_path, start, content_len),
        status_code=206,
        media_type=media_type,
        headers=headers,
    )


def _locate_frontend_dist(cfg: ConfigManager) -> Path | None:
    candidates = [
        cfg.app_root / "frontend" / "dist",
        cfg.app_root / "frontend_dist",
        Path(__file__).resolve().parent.parent / "frontend" / "dist",
    ]
    for c in candidates:
        if (c / "index.html").is_file():
            return c.resolve()
    return None


def create_app(
    data_dir: Path | None = None,
    use_subprocess_pool: bool | None = None,
) -> FastAPI:
    cfg = ConfigManager(data_dir=data_dir) if data_dir is not None else get_config()
    ctx = BackendContext(cfg=cfg, use_subprocess_pool=use_subprocess_pool)

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        yield
        ctx.shutdown()

    app = FastAPI(title="DotAbyssPlayer Backend v2", version="2.0.0", lifespan=lifespan)
    app.state.ctx = ctx

    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_methods=["*"],
        allow_headers=["*"],
    )

    @app.get("/healthz")
    def healthz():
        return {"ok": True, "version": "2.0.0"}

    app.include_router(library_router)
    app.include_router(play_router)
    app.include_router(jobs_router)
    app.include_router(events_router)
    app.include_router(i18n_router)
    app.include_router(settings_router)
    app.include_router(updater_router)

    @app.api_route("/data/{rel_path:path}", methods=["GET", "HEAD"])
    def serve_data_asset(rel_path: str, request: Request):
        base = ctx.cfg.data_dir.resolve()
        target = (base / rel_path).resolve()
        if not target.is_relative_to(base):
            raise HTTPException(status_code=403, detail="Forbidden path")

        if not target.is_file():
            _try_lazy_extract_single_ui_icon(ctx, rel_path, target)

        if not target.is_file():
            raise HTTPException(status_code=404, detail=f"Asset not found: {rel_path}")
        return _serve_file_with_range(request, target)

    @app.get("/{spa_path:path}")
    def serve_frontend_spa(spa_path: str, request: Request):
        if spa_path.startswith(("api/", "data/")):
            raise HTTPException(status_code=404, detail="Not found")
        dist_dir = _locate_frontend_dist(ctx.cfg)
        if dist_dir is None:
            return HTMLResponse(
                "<h3>DotAbyssPlayer Backend v2 Running</h3><p>Build frontend (`pnpm --dir frontend build`) or open Vite dev server.</p>",
                status_code=200,
            )
        if spa_path:
            dist_resolved = dist_dir.resolve()
            asset_cand = (dist_resolved / spa_path).resolve()
            if asset_cand.is_relative_to(dist_resolved) and asset_cand.is_file():
                return _serve_file_with_range(request, asset_cand)
        return FileResponse(dist_dir / "index.html", media_type="text/html")

    return app


def run_self_test() -> dict[str, Any]:
    """
    Verify all critical native libraries, image decoders (BC7/DXT5/ASTC), encoders (PNG/WebP),
    audio backend (libsndfile), OpenCC, CA bundle, and frozen frontend assets.
    """
    import astc_encoder
    import certifi
    import etcpak
    import fmod_toolkit
    import fmod_toolkit.importer
    import opencc
    import soundfile
    import texture2ddecoder
    from PIL import Image
    from UnityPy.enums import TextureFormat
    from UnityPy.export import Texture2DConverter

    fmod_lib_path = Path(fmod_toolkit.importer.get_fmod_path_for_system())
    if not fmod_lib_path.is_file():
        raise RuntimeError(f"fmod_toolkit native library missing: {fmod_lib_path}")
    fmod_toolkit.importer.import_pyfmodex()

    libsndfile_ver = str(getattr(soundfile, "__libsndfile_version__", "") or "").strip()
    if not libsndfile_ver:
        raise RuntimeError("soundfile.__libsndfile_version__ is empty")

    converted = opencc.OpenCC("s2t").convert("简体")
    if converted != "簡體":
        raise RuntimeError(f"OpenCC s2t mismatch: expected '簡體', got {converted!r}")

    ca_bundle = Path(certifi.where())
    if not ca_bundle.is_file():
        raise RuntimeError(f"certifi CA bundle missing: {ca_bundle}")

    decoded_formats: list[str] = []
    synthetic_block = b"\x00" * 16
    for fmt in (TextureFormat.BC7, TextureFormat.DXT5, TextureFormat.ASTC_RGBA_4x4):
        img = Texture2DConverter.parse_image_data(synthetic_block, 4, 4, fmt, (6000, 3, 8, 1), 0)
        if not isinstance(img, Image.Image) or img.size != (4, 4) or img.mode != "RGBA":
            raise RuntimeError(
                f"Unexpected decoded image for {fmt.name}: type={type(img).__name__}, "
                f"size={getattr(img, 'size', None)}, mode={getattr(img, 'mode', None)}"
            )

        png_buf = io.BytesIO()
        img.save(png_buf, format="PNG")
        png_bytes = png_buf.getvalue()
        if not png_bytes.startswith(b"\x89PNG\r\n\x1a\n"):
            raise RuntimeError(f"Invalid PNG header produced for {fmt.name}")

        webp_buf = io.BytesIO()
        img.save(webp_buf, format="WEBP")
        webp_bytes = webp_buf.getvalue()
        if not (webp_bytes.startswith(b"RIFF") and webp_bytes[8:12] == b"WEBP"):
            raise RuntimeError(f"Invalid WEBP header produced for {fmt.name}")

        decoded_formats.append(fmt.name)

    frozen = bool(getattr(sys, "frozen", False))
    frontend_dist = _locate_frontend_dist(get_config())
    if frozen and (frontend_dist is None or not (frontend_dist / "index.html").is_file()):
        raise RuntimeError(f"Frozen build missing frontend/dist/index.html (resolved={frontend_dist})")

    return {
        "ok": True,
        "frozen": frozen,
        "unitypy": str(getattr(UnityPy, "__version__", "")),
        "fmod_path": str(fmod_toolkit.importer.get_fmod_path_for_system() or ""),
        "modules": [
            fmod_toolkit.__name__,
            texture2ddecoder.__name__,
            etcpak.__name__,
            astc_encoder.__name__,
        ],
        "libsndfile": libsndfile_ver,
        "opencc": converted,
        "certifi": str(ca_bundle),
        "decoded_formats": decoded_formats,
        "frontend_dist": str(frontend_dist) if frontend_dist else None,
    }


def main() -> None:
    multiprocessing.freeze_support()
    parser = argparse.ArgumentParser(description="DotAbyssPlayer FastAPI Backend v2")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8777)
    parser.add_argument("--data-dir", default=os.environ.get("DOTABYSS_DATA_DIR", ""))
    parser.add_argument(
        "--self-test",
        action="store_true",
        help="Run bundled native codec / UnityPy / soundfile / OpenCC / frontend self-test and exit.",
    )
    args = parser.parse_args()

    data_dir = Path(args.data_dir).resolve() if args.data_dir else None
    if data_dir is not None:
        os.environ["DOTABYSS_DATA_DIR"] = str(data_dir)

    if args.self_test:
        try:
            summary = run_self_test()
            print(json.dumps(summary, ensure_ascii=True, indent=2), flush=True)
            sys.exit(0)
        except Exception:
            traceback.print_exc(file=sys.stderr)
            sys.exit(1)

    app = create_app(data_dir=data_dir)
    uvicorn.run(app, host=args.host, port=args.port, log_level="info")


if __name__ == "__main__":
    main()
