<#
  build.ps1 — Windows PowerShell entrypoint forwarding to build/build.py.

  Run from the repo root:
    powershell -ExecutionPolicy Bypass -File build/build.ps1
    powershell -ExecutionPolicy Bypass -File build/build.ps1 -Portable -FetchVgmstream
#>
[CmdletBinding()]
param(
  [switch]$SkipFrontend,
  [switch]$SkipDownloader,
  [switch]$SkipBackend,
  [switch]$SkipShell,
  [switch]$Portable,
  [switch]$FetchVgmstream,
  [string]$Rid = "",
  [string]$CollectDir = ""
)

$ErrorActionPreference = "Stop"
$Repo = (Resolve-Path "$PSScriptRoot/..").Path
Set-Location $Repo

$VenvPy = Join-Path $Repo ".venv/Scripts/python.exe"
if (Test-Path $VenvPy) {
  $Py = $VenvPy
} elseif (Get-Command python -ErrorAction SilentlyContinue) {
  $Py = (Get-Command python).Source
} elseif (Get-Command py -ErrorAction SilentlyContinue) {
  $Py = (Get-Command py).Source
} else {
  throw "Python 3.11+ not found. Create .venv or install Python first."
}

$pyArgs = @((Join-Path $Repo "build/build.py"))
if ($SkipFrontend)   { $pyArgs += "--skip-frontend" }
if ($SkipDownloader) { $pyArgs += "--skip-downloader" }
if ($SkipBackend)    { $pyArgs += "--skip-backend" }
if ($SkipShell)      { $pyArgs += "--skip-shell" }
if ($Portable)       { $pyArgs += "--portable" }
if ($FetchVgmstream) { $pyArgs += "--fetch-vgmstream" }
if ($Rid -ne "")     { $pyArgs += @("--rid", $Rid) }
if ($CollectDir -ne "") { $pyArgs += @("--collect-dir", $CollectDir) }

& $Py @pyArgs
exit $LASTEXITCODE
