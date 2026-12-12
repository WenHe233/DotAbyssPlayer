<#
  dev.ps1 — Launch the FastAPI backend (:8777) and Vite frontend HMR dev server together.

  Usage:
    powershell -ExecutionPolicy Bypass -File scripts/dev.ps1
    powershell -ExecutionPolicy Bypass -File scripts/dev.ps1 -BackendPort 8777 -FrontendPort 5173 -BackendOnly
#>
[CmdletBinding()]
param(
  [int]$BackendPort = 8777,
  [int]$FrontendPort = 5173,
  [string]$DataDir = "",
  [switch]$BackendOnly
)

$ErrorActionPreference = "Stop"
$Repo = (Resolve-Path "$PSScriptRoot/..").Path
Set-Location $Repo

$VenvPy = Join-Path $Repo ".venv/Scripts/python.exe"
if (-not (Test-Path $VenvPy)) {
  throw ".venv not found at $VenvPy. Create it first with: uv venv --python 3.11 .venv; uv pip install --python .venv/Scripts/python.exe -r requirements.txt"
}

if ($DataDir -ne "") {
  $env:DOTABYSS_DATA_DIR = $DataDir
}

$vg = Join-Path $Repo "tools/bin/vgmstream/vgmstream-cli.exe"
if ((Test-Path $vg) -and (-not $env:DOTABYSS_VGMSTREAM)) {
  $env:DOTABYSS_VGMSTREAM = $vg
}

Write-Host "==> Starting DotAbyss FastAPI Backend on http://127.0.0.1:$BackendPort ..." -ForegroundColor Cyan
$backendArgs = @("-m", "backend.main", "--host", "127.0.0.1", "--port", "$BackendPort")
if ($DataDir -ne "") {
  $backendArgs += @("--data-dir", $DataDir)
}

if ($BackendOnly) {
  & $VenvPy @backendArgs
  exit $LASTEXITCODE
}

$backendProc = Start-Process -FilePath $VenvPy -ArgumentList $backendArgs -WorkingDirectory $Repo -NoNewWindow -PassThru
try {
  Start-Sleep -Seconds 1
  Write-Host "==> Starting Vite Frontend Dev Server on http://127.0.0.1:$FrontendPort ..." -ForegroundColor Green
  pnpm --dir frontend dev --host 127.0.0.1 --port $FrontendPort
} finally {
  if ($backendProc -and -not $backendProc.HasExited) {
    Write-Host "==> Stopping backend process ($($backendProc.Id)) ..." -ForegroundColor Yellow
    Stop-Process -Id $backendProc.Id -Force -ErrorAction SilentlyContinue
  }
}
