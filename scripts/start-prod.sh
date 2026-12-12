#!/usr/bin/env bash
set -euo pipefail

# Ergon Production Startup & Git Sync Script
# Designed to run from a detached-HEAD prod worktree (e.g., /Users/nutty/agy/ergon-prod).
# Syncs safely with origin/main when online, rebuilds only when needed, and degrades
# gracefully offline by launching the last built dist/ bundle.

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_DIR"

NODE_BIN="${NODE_BIN:-/opt/homebrew/bin/node}"
NPM_BIN="${NPM_BIN:-/opt/homebrew/bin/npm}"
GIT_BIN="${GIT_BIN:-/usr/bin/git}"

PREV_SHA="$("$GIT_BIN" rev-parse HEAD 2>/dev/null || echo "")"
NEEDS_INSTALL=0
NEEDS_BUILD=0

if [ ! -d "$REPO_DIR/node_modules" ]; then
  NEEDS_INSTALL=1
fi

if [ ! -f "$REPO_DIR/dist/index.html" ]; then
  NEEDS_BUILD=1
fi

echo "[Ergon Prod] Checking origin/main for updates..."
if "$GIT_BIN" fetch --quiet origin main; then
  TARGET_SHA="$("$GIT_BIN" rev-parse origin/main)"
  if [ "$PREV_SHA" != "$TARGET_SHA" ]; then
    echo "[Ergon Prod] Updating ${PREV_SHA:0:7} -> ${TARGET_SHA:0:7}"
    if [ -n "$PREV_SHA" ] && ! "$GIT_BIN" diff --quiet "$PREV_SHA" "$TARGET_SHA" -- package-lock.json; then
      NEEDS_INSTALL=1
    fi
    "$GIT_BIN" reset --hard --quiet origin/main
    NEEDS_BUILD=1
  else
    echo "[Ergon Prod] Already up to date at ${PREV_SHA:0:7}"
  fi
else
  echo "[Ergon Prod] Offline or unable to reach origin; starting existing local build."
fi

if [ "$NEEDS_INSTALL" -eq 1 ]; then
  echo "[Ergon Prod] Installing dependencies via npm ci..."
  "$NPM_BIN" ci --no-audit --no-fund
fi

if [ "$NEEDS_BUILD" -eq 1 ]; then
  echo "[Ergon Prod] Building production bundle..."
  "$NPM_BIN" run build
fi

export NODE_ENV=production
export PORT="${PORT:-4173}"

echo "[Ergon Prod] Starting server on http://127.0.0.1:${PORT} (DB: ${ERGON_DB_PATH:-data/ergon.db})"
exec "$NODE_BIN" --no-warnings=ExperimentalWarning --import tsx src/server/index.ts
