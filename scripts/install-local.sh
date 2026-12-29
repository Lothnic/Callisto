#!/usr/bin/env bash
# Build this checkout and register its stable launcher with a local MCP host.
set -euo pipefail
backend=${1:-}
host=${2:-}
case "$backend" in chromium|zen|firefox) ;; *) echo 'Usage: bash scripts/install-local.sh <chromium|zen|firefox> <codex|claude|opencode>' >&2; exit 2;; esac
case "$host" in codex|claude|opencode) ;; *) echo 'Choose codex, claude or opencode as the MCP host.' >&2; exit 2;; esac
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
need() { command -v "$1" >/dev/null || { echo "Install $1 first: it is not on PATH." >&2; exit 1; }; }
need "$host"; need node
node -e 'if(Number(process.versions.node.split(".")[0])<20)process.exit(1)' || { echo 'Node.js 20+ is required.' >&2; exit 1; }
if [ "$backend" = chromium ]; then
  need npm
  npm --prefix "$root/packages/mini" ci --no-audit --no-fund
  npm --prefix "$root/packages/mini" run build
else
  need cargo
  cargo build --locked --release --manifest-path "$root/packages/firefox-rs/Cargo.toml" --bin callisto-firefox-tab-mcp
fi
node "$root/scripts/callisto.mjs" setup "$backend" "$host"
