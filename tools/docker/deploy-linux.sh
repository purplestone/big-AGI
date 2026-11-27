#!/usr/bin/env bash
# Updates a Big-AGI container built from this repo's Dockerfile with a release zip produced by
# tools/docker/release-windows.ps1. Copies only .next/ (BUILD_ID, top-level *.json, static, server)
# and public/ into the container; `next start` does not use src/.
#
# Usage:
#   bash tools/docker/deploy-linux.sh <release.zip> <container> [options]
#
# Options:
#   --app-dir DIR   Container app directory (default: /app)
#   --clean         Remove .next/server and .next/static in the container before copying
#   --no-restart    Copy into the running container and leave it running (restart it yourself)
#   -h, --help      Show this help
#
# Example:
#   scp big-agi-update-*.zip user@server:/tmp/
#   ssh user@server
#   bash /tmp/deploy-linux.sh /tmp/big-agi-update-*.zip big-agi
#
set -euo pipefail

usage() {
  cat <<'EOF'
Updates a Big-AGI container built from this repo's Dockerfile with a release zip produced by
tools/docker/release-windows.ps1. Copies only .next/ (BUILD_ID, top-level *.json, static, server)
and public/ into the container; `next start` does not use src/.

Usage:
  bash tools/docker/deploy-linux.sh <release.zip> <container> [options]

Options:
  --app-dir DIR   Container app directory (default: /app)
  --clean         Remove .next/server and .next/static in the container before copying
  --no-restart    Copy into the running container and leave it running (restart it yourself)
  -h, --help      Show this help

Example:
  scp big-agi-update-*.zip user@server:/tmp/
  ssh user@server
  bash /tmp/deploy-linux.sh /tmp/big-agi-update-*.zip big-agi
EOF
}

if [ "${1:-}" = '-h' ] || [ "${1:-}" = '--help' ]; then
  usage
  exit 0
fi

ZIP="${1:-}"
CONTAINER="${2:-}"
APP_DIR='/app'
CLEAN=0
RESTART=1

if [ "$#" -ge 2 ]; then shift 2; else shift "$#"; fi
while [ "$#" -gt 0 ]; do
  case "$1" in
    --app-dir)    APP_DIR="${2:?missing value for --app-dir}"; shift 2 ;;
    --clean)      CLEAN=1; shift ;;
    --no-restart) RESTART=0; shift ;;
    -h|--help)    usage; exit 0 ;;
    *)            echo "unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

[ -n "$ZIP" ] && [ -n "$CONTAINER" ] || { usage >&2; exit 2; }
[ -f "$ZIP" ] || { echo "ERROR: zip not found: $ZIP" >&2; exit 1; }
command -v docker >/dev/null 2>&1 || { echo "ERROR: docker not found" >&2; exit 1; }
docker inspect "$CONTAINER" >/dev/null 2>&1 || { echo "ERROR: no such container: $CONTAINER" >&2; exit 1; }


# -- extract and validate ---------------------------------------------------------------------------

TMP_DIR="$(mktemp -d)"
cleanup() { rm -rf "$TMP_DIR"; }

echo "==> extracting $ZIP"
if command -v unzip >/dev/null 2>&1; then
  unzip -q -o "$ZIP" -d "$TMP_DIR"
elif command -v python3 >/dev/null 2>&1; then
  python3 -m zipfile -e "$ZIP" "$TMP_DIR"
else
  echo "ERROR: need unzip or python3 to extract the release" >&2
  exit 1
fi

for path in .next/BUILD_ID .next/required-server-files.json .next/server .next/static; do
  [ -e "$TMP_DIR/$path" ] || { echo "ERROR: invalid release: missing $path" >&2; exit 1; }
done

# Windows zips carry no Unix modes; make sure the nextjs user can read what we copy in
chmod -R a+rX "$TMP_DIR" 2>/dev/null || true
BUILD_ID="$(tr -d '[:space:]' < "$TMP_DIR/.next/BUILD_ID")"

[ -f "$TMP_DIR/RELEASE.txt" ] && sed 's/^/    /' "$TMP_DIR/RELEASE.txt"


# -- update -----------------------------------------------------------------------------------------

is_running() { [ "$(docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null)" = "true" ]; }

ORIG_RUNNING=0
is_running && ORIG_RUNNING=1

restore_state() {
  if [ "$RESTART" = 1 ]; then
    if [ "$ORIG_RUNNING" = 1 ]; then
      is_running || docker start "$CONTAINER" >/dev/null
    else
      is_running && docker stop "$CONTAINER" >/dev/null
    fi
  fi
}
trap 'restore_state; cleanup' EXIT

if [ "$CLEAN" = 1 ]; then
  echo "==> removing .next/server and .next/static in $CONTAINER"
  is_running || docker start "$CONTAINER" >/dev/null
  docker exec -u 0 "$CONTAINER" sh -c "rm -rf '$APP_DIR/.next/server' '$APP_DIR/.next/static'"
fi

echo "==> copying build $BUILD_ID into $CONTAINER:$APP_DIR"
if [ "$RESTART" = 1 ] && is_running; then
  docker stop "$CONTAINER" >/dev/null
fi

docker cp "$TMP_DIR/.next/." "$CONTAINER:$APP_DIR/.next/"
if [ -d "$TMP_DIR/public" ]; then
  docker cp "$TMP_DIR/public/." "$CONTAINER:$APP_DIR/public/"
fi

if [ "$RESTART" = 1 ]; then
  if [ "$ORIG_RUNNING" = 1 ]; then
    echo "==> starting $CONTAINER"
    docker start "$CONTAINER" >/dev/null
  else
    echo "==> container was stopped before the update; left stopped"
  fi
else
  echo "==> --no-restart: restart $CONTAINER yourself before testing"
fi

echo "==> done: $CONTAINER now serves build $BUILD_ID"