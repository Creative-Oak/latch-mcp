#!/bin/sh
# Bind mounts can arrive owned by root. Hand them back to devagent before the server starts.
set -e
for dir in /home/devagent "${WORKSPACE_DIR:-/home/devagent/workspace}" /home/devagent/.cache "${STATE_DIR:-/home/devagent/.latch-mcp}"; do
  mkdir -p "$dir" 2>/dev/null || sudo mkdir -p "$dir"
  if [ ! -w "$dir" ]; then
    sudo chown devagent:devagent "$dir"
  fi
done
# Optional Forgejo/Gitea access: git reads the token from the environment, so it is never written to disk.
if [ -n "${FORGEJO_URL:-}" ] && [ -n "${FORGEJO_TOKEN:-}" ]; then
  git config --global --replace-all "credential.${FORGEJO_URL%/}.helper" \
    '!f() { test "$1" = get && echo "username=${FORGEJO_USER:-git}" && echo "password=$FORGEJO_TOKEN"; }; f'
fi
exec "$@"
