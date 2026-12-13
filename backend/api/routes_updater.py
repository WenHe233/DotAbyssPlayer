from __future__ import annotations

import threading
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel

from backend.api import BackendContext, get_ctx
from backend.updater import (
    AppUpdaterManager,
    check_for_updates,
    open_local_folder,
)

router = APIRouter(prefix="/api/updater", tags=["updater"])

_MANAGER_LOCK = threading.Lock()
_MANAGERS: dict[int, AppUpdaterManager] = {}


def _get_manager(ctx: BackendContext) -> AppUpdaterManager:
    key = id(ctx)
    with _MANAGER_LOCK:
        mgr = _MANAGERS.get(key)
        if mgr is None:
            mgr = AppUpdaterManager(cfg=ctx.cfg, sse=ctx.sse)
            _MANAGERS[key] = mgr
        return mgr


class UpdaterApplyRequest(BaseModel):
    tag: str
    assetName: str
    downloadUrl: str
    sha256Url: str | None = ""


class OpenFolderRequest(BaseModel):
    filePath: str | None = None


@router.get("/check")
def api_updater_check(
    include_prerelease: bool | None = Query(default=None),
    ctx: BackendContext = Depends(get_ctx),
) -> dict[str, Any]:
    return check_for_updates(ctx.cfg, include_prerelease=include_prerelease)


@router.get("/status")
def api_updater_status(ctx: BackendContext = Depends(get_ctx)) -> dict[str, Any]:
    return _get_manager(ctx).get_status()


@router.post("/apply")
def api_updater_apply(
    body: UpdaterApplyRequest,
    ctx: BackendContext = Depends(get_ctx),
) -> dict[str, Any]:
    mgr = _get_manager(ctx)
    try:
        return mgr.start_apply(
            tag=body.tag,
            asset_name=body.assetName,
            download_url=body.downloadUrl,
            sha256_url=body.sha256Url or "",
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.post("/open-folder")
def api_updater_open_folder(
    body: OpenFolderRequest | None = None,
    ctx: BackendContext = Depends(get_ctx),
) -> dict[str, Any]:
    updates_root = (ctx.cfg.data_dir / "updates").resolve()
    updates_root.mkdir(parents=True, exist_ok=True)

    target = updates_root
    req_path = (body.filePath if body else None) or _get_manager(ctx).get_status().get("filePath")
    if req_path:
        cand = Path(str(req_path)).resolve()
        if not cand.is_relative_to(updates_root):
            raise HTTPException(status_code=403, detail="Path outside updates directory")
        target = cand.parent if cand.is_file() else cand
        if not target.exists():
            target = updates_root

    try:
        open_local_folder(target)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Failed to open folder: {exc}") from exc
    return {"ok": True, "path": str(target)}
