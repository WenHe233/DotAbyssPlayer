from __future__ import annotations

import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Body, Depends, HTTPException

from backend.api import BackendContext, get_ctx
from backend.config import validate_settings_patch


router = APIRouter()


def _normalize_incoming_settings(raw: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    key_aliases = {
        "profile": "profile",
        "useLocalClient": "use_local_client",
        "use_local_client": "use_local_client",
        "localClientDir": "client_dir",
        "client_dir": "client_dir",
        "locallowDir": "locallow_dir",
        "locallow_dir": "locallow_dir",
        "translationSource": "translation_source",
        "translation_source": "translation_source",
        "translationRepoUrl": "translation_repo_url",
        "translation_repo_url": "translation_repo_url",
        "sfwMode": "sfw_mode",
        "sfw_mode": "sfw_mode",
        "hideNtr": "hide_ntr",
        "hide_ntr": "hide_ntr",
        "onlyTranslated": "only_translated",
        "only_translated": "only_translated",
        "language": "language",
        "downloadConcurrency": "download_concurrency",
        "download_concurrency": "download_concurrency",
        "llmApiBase": "llm_api_base",
        "llm_api_base": "llm_api_base",
        "llmApiKey": "llm_api_key",
        "llm_api_key": "llm_api_key",
        "llmModel": "llm_model",
        "llm_model": "llm_model",
    }
    for k, v in raw.items():
        mapped = key_aliases.get(k)
        if mapped and v is not None:
            out[mapped] = v
    try:
        return validate_settings_patch(out)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/api/settings")
def api_get_settings(ctx: BackendContext = Depends(get_ctx)) -> dict[str, Any]:
    return ctx.format_settings_response()


@router.put("/api/settings")
@router.post("/api/settings")
def api_update_settings(
    patch: dict[str, Any] = Body(default_factory=dict),
    ctx: BackendContext = Depends(get_ctx),
) -> dict[str, Any]:
    if not isinstance(patch, dict):
        raise HTTPException(status_code=400, detail="Settings payload must be a JSON object.")
    mapped = _normalize_incoming_settings(patch)
    try:
        updated = ctx.cfg.update_settings(mapped)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    # Refresh BundleAccessor's L1 cache path immediately when client_dir / use_local_client changes
    if "client_dir" in mapped or "use_local_client" in mapped or "profile" in mapped:
        try:
            acc = ctx.scheduler.get_accessor(reload=("profile" in mapped))
            acc.provider.configure_client_cache(updated.resolved_caches_dir(), updated.use_local_client)
        except Exception:
            pass
    if "translation_source" in mapped or "translation_repo_url" in mapped:
        ctx.invalidate_translation_stats()
    return ctx.format_settings_response()


def _open_native_folder_dialog(initial_dir: str) -> str:
    prompt_text = "选择《ドットアビスX》游戏客户端所在目录 (含 ドットアビスX_Data)"
    if sys.platform == "win32":
        safe_init = initial_dir.replace("'", "''")
        ps_script = (
            "Add-Type -AssemblyName System.Windows.Forms; "
            "$dlg = New-Object System.Windows.Forms.FolderBrowserDialog; "
            f"$dlg.Description = '{prompt_text}'; "
            "$dlg.ShowNewFolderButton = $false; "
            f"if (Test-Path -LiteralPath '{safe_init}') {{ $dlg.SelectedPath = '{safe_init}' }}; "
            "$res = $dlg.ShowDialog(); "
            "if ($res -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($dlg.SelectedPath) }"
        )
        run_kwargs: dict[str, Any] = {"capture_output": True, "text": True, "timeout": 180}
        if hasattr(subprocess, "CREATE_NO_WINDOW"):
            run_kwargs["creationflags"] = subprocess.CREATE_NO_WINDOW
        proc = subprocess.run(["powershell.exe", "-NoProfile", "-Sta", "-Command", ps_script], **run_kwargs)
        return (proc.stdout or "").strip()

    if sys.platform == "darwin":
        script = f'POSIX path of (choose folder with prompt "{prompt_text}")'
        try:
            proc = subprocess.run(
                ["osascript", "-e", script],
                capture_output=True,
                text=True,
                timeout=180,
            )
            if proc.returncode == 0:
                return (proc.stdout or "").strip().rstrip("/")
        except Exception:
            return ""
        return ""

    # Linux / BSD desktop environments: prefer zenity, fallback to kdialog
    init_path = Path(initial_dir).expanduser() if initial_dir.strip() else Path.home()
    init_arg = str(init_path if init_path.is_dir() else Path.home())

    zenity = shutil.which("zenity")
    if zenity:
        try:
            proc = subprocess.run(
                [zenity, "--file-selection", "--directory", f"--title={prompt_text}", f"--filename={init_arg}/"],
                capture_output=True,
                text=True,
                timeout=180,
            )
            if proc.returncode == 0:
                return (proc.stdout or "").strip()
        except Exception:
            pass

    kdialog = shutil.which("kdialog")
    if kdialog:
        try:
            proc = subprocess.run(
                [kdialog, "--getexistingdirectory", init_arg, "--title", prompt_text],
                capture_output=True,
                text=True,
                timeout=180,
            )
            if proc.returncode == 0:
                return (proc.stdout or "").strip()
        except Exception:
            pass

    return ""


@router.post("/api/settings/pick-client-dir")
def api_pick_client_dir(ctx: BackendContext = Depends(get_ctx)) -> dict[str, Any]:
    initial = ctx.cfg.settings.client_dir
    chosen = _open_native_folder_dialog(initial)
    if not chosen:
        return {"cancelled": True, "settings": ctx.format_settings_response()}

    updated = ctx.cfg.update_settings({"client_dir": chosen, "use_local_client": True})
    try:
        acc = ctx.scheduler.get_accessor()
        acc.provider.configure_client_cache(updated.resolved_caches_dir(), updated.use_local_client)
    except Exception:
        pass
    return {
        "cancelled": False,
        "path": chosen,
        "settings": ctx.format_settings_response(),
    }
