#!/usr/bin/env bash
# Keep Node selection in the wrapper; both desktop launchers share the Node entrypoint.
set -u
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NODE="${TROUPE_NODE:-node}"
if ! command -v "$NODE" >/dev/null 2>&1; then
  printf 'DevTroupe 面板启动器找不到 Node：%s\n' "$NODE" >&2
  exit 1
fi
exec "$NODE" "$DIR/../src/panel-launcher.mjs" "$@"
