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
# Optional GitHub access (github.com or GitHub Enterprise via GITHUB_HOST):
# git and `gh` read the token from the environment, so it is never written to disk.
if [ -n "${GITHUB_TOKEN:-${GH_TOKEN:-}}" ]; then
  gh_host="${GITHUB_HOST:-github.com}"
  gh_host="${gh_host#https://}"
  gh_host="${gh_host#http://}"
  gh_host="${gh_host%/}"
  git config --global --replace-all "credential.https://${gh_host}.helper" \
    '!f() { test "$1" = get && echo "username=x-access-token" && echo "password=${GITHUB_TOKEN:-$GH_TOKEN}"; }; f'
fi
# Optional git author identity so commits work out of the box in fresh containers.
if [ -n "${GIT_USER_NAME:-}" ]; then
  git config --global user.name "$GIT_USER_NAME"
fi
if [ -n "${GIT_USER_EMAIL:-}" ]; then
  git config --global user.email "$GIT_USER_EMAIL"
fi
exec "$@"
