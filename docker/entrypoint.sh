#!/bin/sh
# Bind mounts can arrive owned by root. Hand them back to devagent before the server starts.
set -e
for dir in /home/devagent "${WORKSPACE_DIR:-/home/devagent/workspace}" /home/devagent/.cache "${STATE_DIR:-/home/devagent/.dev-mcp}"; do
  mkdir -p "$dir" 2>/dev/null || sudo mkdir -p "$dir"
  if [ ! -w "$dir" ]; then
    sudo chown devagent:devagent "$dir"
  fi
done
exec "$@"
