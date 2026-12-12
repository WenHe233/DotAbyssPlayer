from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel

from backend.api import BackendContext, get_ctx
from backend.db.master_indexer import build_library_database, run_dotabyss_sync_meta


router = APIRouter()


class SyncRequest(BaseModel):
    sync_translations: bool = True
    force_online: bool = False


class UserStateRequest(BaseModel):
    episode_uid: str
    is_favorite: bool | None = None
    is_read: bool | None = None
    last_part_index: int | None = None
    last_line_index: int | None = None


@router.get("/api/bootstrap")
def api_bootstrap(ctx: BackendContext = Depends(get_ctx)) -> dict[str, Any]:
    ctx.ensure_initialized()
    overview = ctx.store.get_overview(ui_pack_ready=ctx.scheduler.is_ui_pack_ready())
    return {
        "overview": overview,
        "settings": ctx.format_settings_response(),
        "active_jobs": ctx.scheduler.list_jobs(active_only=True),
    }


@router.post("/api/sync")
def api_sync(body: SyncRequest | None = None, ctx: BackendContext = Depends(get_ctx)) -> dict[str, Any]:
    req = body or SyncRequest()
    sync_cli_info = {}
    if req.force_online or not (ctx.cfg.meta_dir / "masterdata.msgpack").is_file():
        try:
            sync_cli_info = run_dotabyss_sync_meta(ctx.cfg, force_online=req.force_online)
        except Exception as exc:
            sync_cli_info = {"error": str(exc)}

    acc = ctx.scheduler.get_accessor(reload=True)
    stats = build_library_database(
        cfg=ctx.cfg,
        store=ctx.store,
        accessor=acc,
        sync_translations=req.sync_translations,
    )
    ctx.sse.publish({"type": "meta_synced", "message": "MasterData 与汉化索引已同步"})
    overview = ctx.store.get_overview(ui_pack_ready=ctx.scheduler.is_ui_pack_ready())
    return {"ok": True, "stats": stats, "cli": sync_cli_info, "overview": overview}


@router.get("/api/library/overview")
def api_library_overview(ctx: BackendContext = Depends(get_ctx)) -> dict[str, Any]:
    ctx.ensure_initialized()
    return ctx.store.get_overview(ui_pack_ready=ctx.scheduler.is_ui_pack_ready())


@router.get("/api/library/episodes")
def api_list_episodes(
    section: str | None = None,
    collection_id: str | None = None,
    sub_type: str | None = None,
    character_id: int | None = None,
    is_r18: bool | None = None,
    sfw_mode: bool | None = None,
    hide_ntr: bool | None = None,
    only_translated: bool = False,
    only_cached: bool = False,
    only_favorites: bool = False,
    q: str | None = None,
    limit: int = Query(default=1000, ge=1, le=2000),
    offset: int = Query(default=0, ge=0),
    ctx: BackendContext = Depends(get_ctx),
) -> dict[str, Any]:
    ctx.ensure_initialized()
    eff_sfw = ctx.cfg.settings.sfw_mode if sfw_mode is None else sfw_mode
    eff_hide_ntr = ctx.cfg.settings.hide_ntr if hide_ntr is None else hide_ntr
    items, total = ctx.store.query_episodes(
        section=section,
        collection_id=collection_id,
        sub_type=sub_type,
        character_id=character_id,
        is_r18=is_r18,
        sfw_mode=eff_sfw,
        hide_ntr=eff_hide_ntr,
        only_translated=only_translated,
        only_cached=only_cached,
        only_favorites=only_favorites,
        q=q,
        limit=limit,
        offset=offset,
    )
    return {"items": items, "total": total}


@router.get("/api/library/episodes/{episode_uid:path}")
def api_get_episode(episode_uid: str, ctx: BackendContext = Depends(get_ctx)) -> dict[str, Any]:
    ctx.ensure_initialized()
    ep = ctx.store.get_episode(episode_uid)
    if ep is None:
        raise HTTPException(status_code=404, detail=f"Episode not found: {episode_uid}")

    cached_bundle = ctx.scheduler.load_cached_episode_bundle(ep["episode_uid"], ep["scripts"])
    if cached_bundle is not None:
        manifest, parts = cached_bundle
        ep["is_cached"] = True
        ep["manifest"] = manifest
        ep["compiled_parts"] = parts
    else:
        ep["manifest"] = None
        ep["compiled_parts"] = None
    return ep


@router.get("/api/library/characters")
def api_list_characters(
    union_id: int | None = None,
    element_id: int | None = None,
    rarity: int | None = None,
    has_r18: bool = False,
    has_skin_story: bool = False,
    only_translated: bool = False,
    sfw_mode: bool | None = None,
    q: str | None = None,
    ctx: BackendContext = Depends(get_ctx),
) -> dict[str, Any]:
    ctx.ensure_initialized()
    eff_sfw = ctx.cfg.settings.sfw_mode if sfw_mode is None else sfw_mode
    items = ctx.store.query_characters(
        union_id=union_id,
        element_id=element_id,
        rarity=rarity,
        has_r18=has_r18,
        has_skin_story=has_skin_story,
        only_translated=only_translated,
        sfw_mode=eff_sfw,
        q=q,
    )
    return {"items": items, "total": len(items)}


@router.get("/api/library/characters/{character_id}")
def api_get_character(
    character_id: int,
    sfw_mode: bool | None = None,
    hide_ntr: bool | None = None,
    ctx: BackendContext = Depends(get_ctx),
) -> dict[str, Any]:
    ctx.ensure_initialized()
    eff_sfw = ctx.cfg.settings.sfw_mode if sfw_mode is None else sfw_mode
    eff_hide_ntr = ctx.cfg.settings.hide_ntr if hide_ntr is None else hide_ntr
    detail = ctx.store.get_character_detail(character_id, sfw_mode=eff_sfw, hide_ntr=eff_hide_ntr)
    if detail is None:
        raise HTTPException(status_code=404, detail=f"Character not found: {character_id}")
    return detail


@router.get("/api/library/lore")
def api_list_lore(
    category: str | None = None,
    q: str | None = None,
    ctx: BackendContext = Depends(get_ctx),
) -> dict[str, Any]:
    ctx.ensure_initialized()
    items = ctx.store.query_lore(category=category, q=q)
    return {"items": items, "total": len(items)}


@router.get("/api/library/search")
def api_search_library(
    q: str = "",
    sfw_mode: bool | None = None,
    hide_ntr: bool | None = None,
    limit: int = Query(default=60, ge=1, le=200),
    ctx: BackendContext = Depends(get_ctx),
) -> dict[str, Any]:
    ctx.ensure_initialized()
    eff_sfw = ctx.cfg.settings.sfw_mode if sfw_mode is None else sfw_mode
    eff_hide_ntr = ctx.cfg.settings.hide_ntr if hide_ntr is None else hide_ntr
    items = ctx.store.search_all(q=q, sfw_mode=eff_sfw, hide_ntr=eff_hide_ntr, limit=limit)
    return {"items": items, "total": len(items)}


@router.post("/api/library/user-state")
def api_save_user_state(body: UserStateRequest, ctx: BackendContext = Depends(get_ctx)) -> dict[str, Any]:
    ctx.ensure_initialized()
    return ctx.store.upsert_user_state(body.model_dump(exclude_none=True))
