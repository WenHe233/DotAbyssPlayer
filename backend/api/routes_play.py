from __future__ import annotations

import asyncio
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel

from backend.api import BackendContext, get_ctx


router = APIRouter()


class PrepareRequest(BaseModel):
    force: bool = False


@router.post("/api/episodes/{episode_uid}/prepare")
async def api_prepare_episode(
    episode_uid: str,
    wait: bool = Query(default=False),
    body: PrepareRequest | None = None,
    ctx: BackendContext = Depends(get_ctx),
) -> dict[str, Any]:
    ctx.ensure_initialized()
    ep = ctx.store.get_episode(episode_uid)
    if ep is None:
        raise HTTPException(status_code=404, detail=f"Episode not found: {episode_uid}")

    force = bool(body.force) if body else False
    uid = ep["episode_uid"]
    scripts = ep["scripts"]

    if not force:
        cached = ctx.scheduler.load_cached_episode_bundle(uid, scripts)
        if cached is not None:
            manifest, parts = cached
            if not ep.get("is_cached"):
                ctx.store.mark_episode_cached(uid, is_cached=True)
                ep["is_cached"] = True
            ep["manifest"] = manifest
            ep["compiled_parts"] = parts
            return {
                "episode_uid": uid,
                "ready": True,
                "job_id": None,
                "episode": ep,
                "parts": parts,
                "manifest": manifest,
            }

    job = ctx.scheduler.enqueue_prepare_episode(ep, force=force)
    if wait:
        try:
            finished = await asyncio.to_thread(job.done_event.wait, 180.0)
        except Exception as exc:
            raise HTTPException(status_code=500, detail=f"Wait interrupted: {exc}") from exc
        if not finished:
            raise HTTPException(status_code=504, detail=f"Episode extraction timed out for {uid}")
        if job.status == "failed":
            raise HTTPException(status_code=500, detail=job.error or "Episode extraction failed")
        cached = ctx.scheduler.load_cached_episode_bundle(uid, scripts)
        if cached is not None:
            manifest, parts = cached
            fresh_ep = ctx.store.get_episode(uid) or ep
            fresh_ep["manifest"] = manifest
            fresh_ep["compiled_parts"] = parts
            return {
                "episode_uid": uid,
                "ready": True,
                "job_id": job.job_id,
                "episode": fresh_ep,
                "parts": parts,
                "manifest": manifest,
            }
        raise HTTPException(status_code=500, detail=job.error or f"Manifest missing after preparing {uid}")

    return {
        "episode_uid": uid,
        "ready": False,
        "job_id": job.job_id,
        "episode": ep,
    }
