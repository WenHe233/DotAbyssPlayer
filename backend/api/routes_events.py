from __future__ import annotations

import asyncio
import json
import time

from fastapi import APIRouter, Depends, Request
from fastapi.responses import StreamingResponse

from backend.api import BackendContext, get_ctx


router = APIRouter()


@router.get("/api/events")
async def api_sse_events(request: Request, ctx: BackendContext = Depends(get_ctx)) -> StreamingResponse:
    sub_queue = ctx.sse.subscribe()

    async def event_generator():
        try:
            init_evt = json.dumps({"type": "ping", "timestamp": int(time.time() * 1000)}, ensure_ascii=False)
            yield f"data: {init_evt}\n\n"
            while True:
                if await request.is_disconnected():
                    break
                try:
                    evt = await asyncio.wait_for(sub_queue.get(), timeout=15.0)
                    data_str = json.dumps(evt, ensure_ascii=False)
                    yield f"data: {data_str}\n\n"
                except asyncio.TimeoutError:
                    ping = json.dumps({"type": "ping", "timestamp": int(time.time() * 1000)}, ensure_ascii=False)
                    yield f"data: {ping}\n\n"
        finally:
            ctx.sse.unsubscribe(sub_queue)

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )
