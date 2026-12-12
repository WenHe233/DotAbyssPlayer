#!/usr/bin/env bash
# build.sh — macOS / Linux entrypoint forwarding to build/build.py.
#
# Run from repo root:
#   bash build/build.sh
#   bash build/build.sh --fetch-vgmstream --collect-dir dist-release
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

if [[ -x "$REPO_ROOT/.venv/bin/python" ]]; then
  PY="$REPO_ROOT/.venv/bin/python"
elif command -v python3 >/dev/null 2>&1; then
  PY="$(command -v python3)"
elif command -v python >/dev/null 2>&1; then
  PY="$(command -v python)"
else
  echo "ERROR: python3 not found. Create .venv or install Python 3.11+." >&2
  exit 1
fi

exec "$PY" "$REPO_ROOT/build/build.py" "$@"
