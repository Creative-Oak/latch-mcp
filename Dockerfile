# syntax=docker/dockerfile:1

# ---------- base: Ubuntu 24.04 + developer tooling + Node.js 22 LTS ----------
FROM ubuntu:24.04 AS base

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      sudo git curl ca-certificates gnupg ripgrep fd-find jq build-essential openssh-client tini \
 && ln -s "$(command -v fdfind)" /usr/local/bin/fd \
 && install -dm 755 /etc/apt/keyrings \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli-archive-keyring.gpg \
 && chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
 && curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
 && apt-get install -y --no-install-recommends nodejs gh \
 && rm -rf /var/lib/apt/lists/*

# ---------- build: compile TypeScript, keep production deps only ----------
FROM base AS build
WORKDIR /opt/latch-mcp
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# ---------- runtime ----------
FROM base

# Ubuntu 24.04 ships a default "ubuntu" user with UID 1000; give that UID to devagent instead.
RUN userdel -r ubuntu 2>/dev/null || true \
 && useradd --create-home --home-dir /home/devagent --shell /bin/bash --uid 1000 devagent \
 && echo "devagent ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/devagent \
 && chmod 0440 /etc/sudoers.d/devagent \
 && mkdir -p /home/devagent/workspace /home/devagent/.cache /home/devagent/.latch-mcp \
 && chown -R devagent:devagent /home/devagent

# Shared caches, so git worktrees do not each build their own copy.
ENV PATH=/home/devagent/.local/bin:/home/devagent/.cargo/bin:/home/devagent/bin:/usr/local/go/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    CARGO_TARGET_DIR=/home/devagent/.cache/cargo-target \
    GOCACHE=/home/devagent/.cache/go-build \
    npm_config_cache=/home/devagent/.cache/npm \
    WORKSPACE_DIR=/home/devagent/workspace \
    STATE_DIR=/home/devagent/.latch-mcp \
    PORT=8787

WORKDIR /opt/latch-mcp
COPY --from=build --chown=root:root /opt/latch-mcp/dist ./dist
COPY --from=build --chown=root:root /opt/latch-mcp/node_modules ./node_modules
COPY --chown=root:root package.json ./
COPY --chmod=0755 docker/entrypoint.sh /usr/local/bin/latch-mcp-entrypoint

USER devagent
WORKDIR /home/devagent/workspace
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${PORT:-8787}/health" || exit 1

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/latch-mcp-entrypoint"]
# NODE_ENV is set for the server only: commands run by the agent must not inherit it (npm would skip devDependencies).
CMD ["env", "NODE_ENV=production", "node", "/opt/latch-mcp/dist/index.js"]
