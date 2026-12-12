from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from backend.api import BackendContext, get_ctx


router = APIRouter()


class CreateJobRequest(BaseModel):
    kind: str
    section: str | None = None
    collection_id: str | None = None
    character_id: int | None = None
    episode_uids: list[str] | None = None
    force: bool = False
    force_online: bool = False
    title: str | None = None


@router.get("/api/jobs")
def api_list_jobs(ctx: BackendContext = Depends(get_ctx)) -> dict[str, Any]:
    return {"items": ctx.scheduler.list_jobs(active_only=False)}


@router.post("/api/jobs")
def api_create_job(body: CreateJobRequest, ctx: BackendContext = Depends(get_ctx)) -> dict[str, Any]:
    ctx.ensure_initialized()
    job = ctx.scheduler.create_p1_job(body.model_dump(exclude_none=True))
    return job.to_dict()


@router.post("/api/jobs/{job_id}/cancel")
def api_cancel_job(job_id: str, ctx: BackendContext = Depends(get_ctx)) -> dict[str, Any]:
    res = ctx.scheduler.cancel_job(job_id)
    if res is None:
        raise HTTPException(status_code=404, detail=f"Job not found: {job_id}")
    return res
