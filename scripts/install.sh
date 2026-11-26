#!/usr/bin/env bash
# Standalone installer for opencode-tasks systemd user service & timer.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CLI="$ROOT/dist/cli.js"
BUN_BIN="${BUN_BIN:-$(command -v bun || true)}"

if [ -z "$BUN_BIN" ]; then
  echo "Error: bun not found in PATH" >&2
  exit 1
fi

if [ ! -f "$CLI" ]; then
  (cd "$ROOT" && "$BUN_BIN" install && "$BUN_BIN" run build)
fi

if [ "${1:-}" = "--enable" ]; then
  exec "$BUN_BIN" "$CLI" install --enable
else
  exec "$BUN_BIN" "$CLI" install
fi
