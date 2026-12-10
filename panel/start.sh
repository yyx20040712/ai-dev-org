#!/usr/bin/env bash
# Keep Node selection in the wrapper; both desktop launchers share the Node entrypoint.
set -u
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NODE="${TROUPE_NODE:-node}"
if ! command -v "$NODE" >/dev/null 2>&1; then
  printf 'DevTroupe 面板启动器找不到 Node：%s\n' "$NODE" >&2
  exit 1
fi
# A desktop double-click has no live ZCode session to inject the builtin model config:
# fall back to the sanitized snapshot the last ZCode-session start persisted, so the
# strict capability policy stays intact instead of silently bypassing it.
SNAPSHOT="${TROUPE_MODEL_CATALOG:-$HOME/.zcode/dev-troupe/panel/model-catalog.json}"
if [ -z "${TROUPE_MODEL_CATALOG:-}" ] && [ -f "$SNAPSHOT" ]; then
  export TROUPE_MODEL_CATALOG="$SNAPSHOT"
fi
exec "$NODE" "$DIR/../src/panel-launcher.mjs" "$@"
