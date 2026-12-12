from __future__ import annotations

import argparse
import mimetypes
import multiprocessing
import os
import re
import threading
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Iterator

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
from backend.config import ConfigManager, get_config
from backend.pipeline.extract_2d import collect_ui_pack_targets
from backend.pipeline.extract_dot3d import LazyUnityScope, _pptr_tuple, _save_image, restore_untrimmed_sprite


mimetypes.add_type("audio/ogg", ".ogg")
mimetypes.add_type("image/webp", ".webp")
mimetypes.add_type("application/octet-stream", ".moc3")
mimetypes.add_type("application/octet-stream", ".skel")
mimetypes.add_type("application/octet-stream", ".bin")
mimetypes.add_type("text/plain", ".atlas")


_UI_LAZY_LOCK = threading.Lock()
_UI_TARGET_MAP_CACHE: dict[int, dict[str, str]] = {}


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

    acc_id = id(acc)
    with _UI_LAZY_LOCK:
        target_map = _UI_TARGET_MAP_CACHE.get(acc_id)
        if target_map is None:
            pairs = collect_ui_pack_targets(acc, ctx.cfg.shared_dir)
            target_map = {
                out_p.relative_to(ctx.cfg.data_dir).as_posix().lower(): pk
                for pk, out_p in pairs
            }
            _UI_TARGET_MAP_CACHE[acc_id] = target_map

    pk = target_map.get(norm.lower())
    if pk is None:
        return False

    with _UI_LAZY_LOCK:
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
        except Exception:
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


def main() -> None:
    multiprocessing.freeze_support()
    parser = argparse.ArgumentParser(description="DotAbyssPlayer FastAPI Backend v2")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8777)
    parser.add_argument("--data-dir", default=os.environ.get("DOTABYSS_DATA_DIR", ""))
    args = parser.parse_args()

    data_dir = Path(args.data_dir).resolve() if args.data_dir else None
    if data_dir is not None:
        os.environ["DOTABYSS_DATA_DIR"] = str(data_dir)
    app = create_app(data_dir=data_dir)
    uvicorn.run(app, host=args.host, port=args.port, log_level="info")


if __name__ == "__main__":
    main()
