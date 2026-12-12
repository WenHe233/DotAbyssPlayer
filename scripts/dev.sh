#!/usr/bin/env bash
# dev.sh — Launch the FastAPI backend (:8777) and Vite frontend HMR dev server on macOS / Linux.
#
# Usage:
#   bash scripts/dev.sh
#   bash scripts/dev.sh --backend-port 8777 --frontend-port 5173 --backend-only
set -euo pipefail

BACKEND_PORT="8777"
FRONTEND_PORT="5173"
DATA_DIR=""
BACKEND_ONLY=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --backend-port)
      BACKEND_PORT="${2:?--backend-port requires a value}"
      shift 2
      ;;
    --frontend-port)
      FRONTEND_PORT="${2:?--frontend-port requires a value}"
      shift 2
      ;;
    --data-dir)
      DATA_DIR="${2:?--data-dir requires a value}"
      shift 2
      ;;
    --backend-only)
      BACKEND_ONLY=1
      shift
      ;;
    -h|--help)
      echo "Usage: bash scripts/dev.sh [--backend-port 8777] [--frontend-port 5173] [--data-dir DIR] [--backend-only]"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

VENV_PY="$REPO_ROOT/.venv/bin/python"
if [[ ! -x "$VENV_PY" ]]; then
  echo "ERROR: .venv not found at $VENV_PY." >&2
  echo "Create it first with:" >&2
  echo "  uv venv --python 3.11 .venv && uv pip install --python .venv/bin/python -r requirements.txt" >&2
  exit 1
fi

if [[ -n "$DATA_DIR" ]]; then
  export DOTABYSS_DATA_DIR="$DATA_DIR"
fi

VG_BIN="$REPO_ROOT/tools/bin/vgmstream/vgmstream-cli"
if [[ -f "$VG_BIN" && -z "${DOTABYSS_VGMSTREAM:-}" ]]; then
  chmod +x "$VG_BIN" 2>/dev/null || true
  export DOTABYSS_VGMSTREAM="$VG_BIN"
fi

BACKEND_ARGS=(-m backend.main --host 127.0.0.1 --port "$BACKEND_PORT")
if [[ -n "$DATA_DIR" ]]; then
  BACKEND_ARGS+=(--data-dir "$DATA_DIR")
fi

echo "==> Starting DotAbyss FastAPI Backend on http://127.0.0.1:${BACKEND_PORT} ..."
if [[ "$BACKEND_ONLY" -eq 1 ]]; then
  exec "$VENV_PY" "${BACKEND_ARGS[@]}"
fi

"$VENV_PY" "${BACKEND_ARGS[@]}" &
BACKEND_PID=$!

cleanup() {
  if kill -0 "$BACKEND_PID" 2>/dev/null; then
    echo "==> Stopping backend process ($BACKEND_PID) ..."
    kill "$BACKEND_PID" 2>/dev/null || true
    wait "$BACKEND_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT INT TERM

sleep 1
echo "==> Starting Vite Frontend Dev Server on http://127.0.0.1:${FRONTEND_PORT} ..."
pnpm --dir frontend dev --host 127.0.0.1 --port "$FRONTEND_PORT"
