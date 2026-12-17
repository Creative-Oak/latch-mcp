<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/latch-mcp-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/latch-mcp-light.svg" />
    <img alt="latch-mcp" src="./assets/latch-mcp-light.svg" width="380" />
  </picture>
</p>

<p align="center">
  A stateless Streamable HTTP <a href="https://modelcontextprotocol.io">MCP</a> server giving remote clients developer access inside an isolated Ubuntu 24.04 container, protected by OAuth 2.1 (PKCE).
</p>

Connect cloud or desktop MCP clients (such as Gemini, Claude, or custom agents) to your own containerized Linux workspace to orient on repos, read and search files in batches, apply atomic multi-file edits with verification, and run shell commands — with no external identity provider or sticky session infrastructure required.

> [!WARNING]
> **Security model:** Anyone who obtains a valid OAuth token can execute arbitrary commands as `devagent` with passwordless `sudo` inside the container.
> - Use a strong `ADMIN_PASSPHRASE`, keep `JWT_SECRET` private, and enable `ADMIN_TOTP_SECRET` (TOTP MFA).
> - Lock down `OAUTH_ALLOWED_REDIRECT_HOSTS` (and set `OAUTH_DISABLE_REGISTRATION=true` once your client is connected).
> - Always serve `latch-mcp` behind HTTPS, and never mount sensitive host directories or the Docker socket into the container unless you explicitly trust the agent with them.

## Features

- **Eight round-trip-optimized developer tools:** `inspect_workspace`, `batch_read`, `edit_files` (with optional `verify`), `run_shell`, `read_file`, `write_file`, `edit_file`, and `search_workspace` — designed to minimize LLM turns and serialized MCP round-trips.
- **Hardened OAuth 2.1 (PKCE S256):** Implements RFC 9728 protected resource metadata, RFC 8414 authorization server metadata, RFC 7591 dynamic client registration, and RFC 7009 token/client revocation — with optional TOTP MFA, redirect host allowlisting, registration lock-down, rate limiting, and static client credentials.
- **Stateless & fast Streamable HTTP transport:** Handles each `POST /mcp` independently with Brotli/gzip compression (for responses ≥ 1 KB), tuned keep-alive timeouts, HSTS on HTTPS, and structured JSON audit/timing logs. Container restarts never leave clients with dead sessions.
- **Ready-to-use Ubuntu 24.04 sandbox:** Preinstalled with Node.js 22 LTS, `git`, GitHub CLI (`gh`), `ripgrep`, `fd`, `jq`, `curl`, `build-essential`, `openssh-client`, and `tini`. Server secrets are automatically stripped from tool subprocess environments.
- **GitHub & Forgejo/Gitea integration:** Pass `GITHUB_TOKEN` (or `GH_TOKEN`) or `FORGEJO_URL` + `FORGEJO_TOKEN` to authenticate `git` over HTTPS and `gh` without writing credentials to disk — or store SSH keys in `/home/devagent/.ssh`.

## Quick Start

### 1. Create a `.env` file

Copy the example configuration and generate strong secrets:

```sh
cp .env.example .env
openssl rand -base64 32   # paste into ADMIN_PASSPHRASE
openssl rand -base64 48   # paste into JWT_SECRET
```

Set `PUBLIC_BASE_URL` in `.env` to the public HTTPS URL where the server will be reachable (for example, `https://latch-mcp.yourdomain.com`, without a trailing slash).

### 2. Build and run with Docker

```sh
docker build -t latch-mcp .
docker run -d --name latch-mcp \
  -p 8787:8787 \
  --env-file .env \
  -v latch-mcp-home:/home/devagent \
  latch-mcp
```

### 3. Put behind HTTPS and verify

Terminate TLS in front of port `8787` using your reverse proxy (Caddy, Traefik, Nginx, Cloudflare, etc.). Set `TRUST_PROXY` to match your proxy hops (`1` for Traefik/Coolify, `2` for Cloudflare → Traefik) so rate limiting and audit logs see real client IPs.

Confirm the server is healthy:

```sh
curl https://latch-mcp.yourdomain.com/health
# {"status":"ok"}
```

## Production Hardening

Before exposing `latch-mcp` on the public internet, enable these built-in protections:

1. **Restrict redirect hosts (`OAUTH_ALLOWED_REDIRECT_HOSTS`):**
   Allow only the redirect hostnames your MCP client actually uses (for example, Gemini Cloud uses `oauth-redirect.googleusercontent.com,oauth-redirect-sandbox.googleusercontent.com,oauth-redirect-test.googleusercontent.com`).
2. **Enable 6-digit TOTP MFA (`ADMIN_TOTP_SECRET`):**
   Generate a Base32 secret and add it to your authenticator app (Time-based, 6 digits, 30 s, SHA-1):
   ```sh
   python3 -c 'import base64, os; print(base64.b32encode(os.urandom(20)).decode().rstrip("="))'
   ```
   Or import via URI: `otpauth://totp/latch-mcp:admin?secret=YOUR_SECRET&issuer=latch-mcp`.
3. **Disable open registration once connected (`OAUTH_DISABLE_REGISTRATION=true`):**
   After your MCP client completes its initial OAuth registration, flip `OAUTH_DISABLE_REGISTRATION=true` and redeploy so `POST /register` returns `403` to everyone.
4. **Restrict CORS (`CORS_ALLOWED_ORIGINS`):**
   Set `CORS_ALLOWED_ORIGINS` to explicit origins if you don't need wildcard `*` (server-to-server clients like Gemini Cloud don't need CORS).
5. **Shield your origin behind Cloudflare + Cloud Firewall (optional):**
   Proxy the domain through Cloudflare (**Full (strict)** SSL), firewall ports `80`/`443` on your VPS strictly to [Cloudflare's IP ranges](https://www.cloudflare.com/ips/), restrict SSH (`:22`) to your IP or Tailscale, and set `TRUST_PROXY=2` and `TRUST_CF_CONNECTING_IP=true`.
6. **Revoke a compromised client immediately (`POST /revoke`):**
   ```sh
   curl -X POST https://latch-mcp.yourdomain.com/revoke \
     -H "Content-Type: application/json" \
     -d '{"passphrase":"YOUR_PASSPHRASE","totp":"123456","client_id":"CLIENT_ID"}'
   ```
   This deletes the client and immediately invalidates all of its access and refresh tokens on the next `/mcp` call.

## Connecting an MCP Client

Configure your remote MCP client with:

- **Server URL:** `https://latch-mcp.yourdomain.com/mcp`
- **Transport:** Streamable HTTP
- **Authentication:** OAuth 2.1

When the client connects, it receives a `401` challenge pointing to `/.well-known/oauth-protected-resource`, discovers the OAuth endpoints automatically, registers itself via `POST /register`, and opens the `/authorize` consent page in your browser. Verify the client name and redirect host shown on the page, then enter your `ADMIN_PASSPHRASE` (and 6-digit TOTP code if configured).

### Using a pre-configured (static) OAuth client

If your MCP client requires a fixed client ID instead of dynamic registration, set `OAUTH_CLIENT_ID`, `OAUTH_REDIRECT_URIS`, and optionally `OAUTH_CLIENT_SECRET` (along with `OAUTH_DISABLE_REGISTRATION=true`), then supply those same values to the client.

### Tip: getting the fastest results from cloud clients (e.g. Gemini)

Cloud MCP clients incur network + LLM round-trip latency on every tool call (and some enforce a per-turn tool-call cap). Adding a short instruction to your client's Gem / system prompt dramatically speeds up multi-file work:

```text
When using latch-mcp, conserve tool calls:
1. Start unfamiliar repos with one `inspect_workspace` call.
2. Combine multiple file reads, listings, and greps into a single `batch_read` call.
3. Apply multi-file edits and run tests/builds in a single `edit_files` call using `verify`.
4. Chain related shell commands with `&&` in one `run_shell` call.
```

## Deploying on Coolify

`latch-mcp` includes a multi-stage `Dockerfile` and built-in `HEALTHCHECK` (`GET /health`) ready for Coolify:

1. Push this repository to a Git provider accessible from Coolify.
2. Select **+ New → Application**, choose the repository, and set **Build Pack** to **Dockerfile**.
3. Under **General**, set **Domains** to `https://latch-mcp.yourdomain.com` and **Ports Exposes** to `8787`.
4. Under **Environment Variables**, add `PUBLIC_BASE_URL`, `ADMIN_PASSPHRASE`, and `JWT_SECRET` (plus recommended hardening vars like `OAUTH_ALLOWED_REDIRECT_HOSTS`, `ADMIN_TOTP_SECRET`, `CORS_ALLOWED_ORIGINS`, and `TRUST_PROXY=2` + `TRUST_CF_CONNECTING_IP=true` if behind Cloudflare). Mark secrets as secret.
5. Under **Persistent Storage**, attach volumes (see [Persistent Storage](#persistent-storage)).
6. Click **Deploy**, verify `https://latch-mcp.yourdomain.com/health`, connect your client, and then optionally set `OAUTH_DISABLE_REGISTRATION=true` and redeploy.

## Persistent Storage

Mounting a single volume at `/home/devagent` is the simplest setup — it preserves your workspace, caches, OAuth client registrations, `~/.ssh`, `~/.gitconfig`, and shell history across redeploys.

If you prefer separate mounts:

| Container path | Contents |
| --- | --- |
| `/home/devagent/workspace` | Git repositories and worktrees. |
| `/home/devagent/.cache` | Shared build caches (`CARGO_TARGET_DIR`, `GOCACHE`, `npm_config_cache`). |
| `/home/devagent/.latch-mcp` | Dynamically registered OAuth clients (`clients.json`). |

The container entrypoint automatically fixes ownership if bind mounts arrive owned by `root`.

> [!NOTE]
> System packages installed at runtime with `sudo apt-get` live in the ephemeral container layer and are lost on redeploy. Add permanent system dependencies to the [`Dockerfile`](Dockerfile).

## Available Tools

All relative paths resolve against `WORKSPACE_DIR` (default `/home/devagent/workspace`).

| Tool | Parameters | Behavior |
| --- | --- | --- |
| `inspect_workspace` | `path?`, `max_depth?` | Single-call repo orientation: returns git branch/status/recent commits, bounded file tree (default depth 2), and key manifests/instructions (`AGENTS.md`, `CLAUDE.md`, `package.json`, `pyproject.toml`, `Cargo.toml`, `go.mod`, `Makefile`) under a ~32 KB budget. |
| `batch_read` | `operations` | Runs 1–25 read-only operations (`read`, `files`, `grep`) concurrently in a single tool call, preserving order under a ~128 KB aggregate budget with per-item inline errors. |
| `edit_files` | `edits`, `verify?` | Applies 1–50 exact edits across one or more files atomically (validated in memory first; zero files modified on any failure). Optionally runs a `verify` shell command after writing and returns both results in one turn. |
| `run_shell` | `command`, `cwd?`, `timeout_ms?` | Executes `/bin/bash -c "<command>"` as `devagent` (passwordless `sudo` available). Default timeout 60 s, max 90 s (stays below Cloudflare's 100 s proxy timeout). Returns `exit_code` and non-empty `stdout`/`stderr` truncated to ~32 KB (head and tail preserved). Kills the full process group (including `sudo` children) on timeout. |
| `read_file` | `path`, `start_line?`, `end_line?` | Reads a UTF-8 text file with 1-based line numbers. Rejects binary files. Output is capped at ~64 KB and includes the next `start_line` to continue reading. |
| `write_file` | `path`, `content` | Creates parent directories as needed and writes atomically (temporary file + rename), preserving the permissions of existing files. |
| `edit_file` | `path`, `old_str`, `new_str` | Replaces a single exact occurrence of `old_str`. On mismatch or ambiguity, returns candidate snippets/line previews so clients can self-correct without an extra read turn. |
| `search_workspace` | `mode`, `path?`, `pattern?`, `max_depth?`, `glob?`, `context_lines?` | `mode="files"` lists files using `fd`/`rg` (respects `.gitignore`, skips `.git`, includes hidden files; capped at 1,000 files). `mode="grep"` searches contents with `rg` grouped by filename, optional `context_lines` (0–10), and a 64 KB cap. 30 s timeout. |

Server-only environment variables (`ADMIN_PASSPHRASE`, `ADMIN_TOTP_SECRET`, `JWT_SECRET`, `OAUTH_CLIENT_SECRET`, `NODE_ENV`, `PORT`, and `HOST`) are stripped from processes launched by `run_shell`, `edit_files`, and `search_workspace`.

## Configuration

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `PUBLIC_BASE_URL` | Yes | — | Public HTTPS base URL (e.g. `https://latch-mcp.yourdomain.com`). `http://` is only permitted for `localhost`, `127.0.0.1`, or `[::1]`. Used as OAuth issuer and to construct the resource URL (`$PUBLIC_BASE_URL/mcp`). |
| `ADMIN_PASSPHRASE` | Yes | — | Passphrase for the OAuth login page (minimum 12 characters). |
| `ADMIN_TOTP_SECRET` | No | — | Optional Base32 secret (minimum 16 characters) to require a 6-digit RFC 6238 authenticator code on `/authorize` and admin `/revoke`. |
| `JWT_SECRET` | Yes | — | HS256 signing key for access and refresh tokens (minimum 32 characters). Rotating this value revokes all active tokens. |
| `OAUTH_ALLOWED_REDIRECT_HOSTS` | No | — | Optional comma-separated host allowlist for `/register` and `/authorize` (exact hosts or `*.domain.com` wildcards, e.g. `oauth-redirect.googleusercontent.com,claude.ai,localhost`). Strongly recommended in production. |
| `OAUTH_DISABLE_REGISTRATION` | No | `false` | Set to `true` to disable `POST /register` (and omit `registration_endpoint` from metadata) once your client is registered or when using `OAUTH_CLIENT_ID`. |
| `CORS_ALLOWED_ORIGINS` | No | `*` | Optional comma-separated origin allowlist for CORS headers (adds `Vary: Origin` and drops `*`). |
| `TRUST_PROXY` | No | `1` | Number of reverse-proxy hops (`0`–`10`) trusted for `req.ip` rate limiting and audit logs (e.g. `1` for Traefik/Coolify, `2` for Cloudflare → Traefik). |
| `TRUST_CF_CONNECTING_IP` | No | `false` | Set to `true` **only** when your firewall restricts ports 80/443 strictly to Cloudflare IPs; reads `CF-Connecting-IP` for accurate per-IP rate limiting and audit logs behind Cloudflare. |
| `OAUTH_CLIENT_ID` | No | — | Pre-configured OAuth client ID (in addition to or instead of dynamic registration). |
| `OAUTH_CLIENT_SECRET` | No | — | Secret for the pre-configured client (`client_secret_post` or `client_secret_basic`). Omit for a public client. |
| `OAUTH_REDIRECT_URIS` | With `OAUTH_CLIENT_ID` | — | Comma-separated redirect URI allowlist for the pre-configured client. |
| `PORT` | No | `8787` | Port the HTTP server listens on. |
| `HOST` | No | `0.0.0.0` | Network interface to bind. |
| `WORKSPACE_DIR` | No | `/home/devagent/workspace` (`~/workspace` locally) | Default working directory and base for relative tool paths. |
| `STATE_DIR` | No | `/home/devagent/.latch-mcp` (`~/.latch-mcp` locally) | Directory where dynamically registered OAuth clients are stored. |
| `GITHUB_TOKEN` / `GH_TOKEN` | No | — | GitHub personal access token (prefer a fine-grained PAT scoped to specific repos). Authenticates both `git` over HTTPS and the preinstalled `gh` CLI without writing credentials to disk. |
| `GITHUB_HOST` | No | `github.com` | Hostname for GitHub Enterprise Server when using `GITHUB_TOKEN` / `GH_TOKEN`. |
| `GIT_USER_NAME` | No | — | Sets `git config --global user.name` at container startup. |
| `GIT_USER_EMAIL` | No | — | Sets `git config --global user.email` at container startup. |
| `FORGEJO_URL` | No | — | Forgejo or Gitea base URL (e.g. `https://git.example.com`). When paired with `FORGEJO_TOKEN`, configures a `git` credential helper for HTTPS remotes on that host. |
| `FORGEJO_TOKEN` | No | — | Forgejo/Gitea access token. Read from the environment at runtime (never written to disk) and also available to shell commands as `$FORGEJO_TOKEN`. |
| `FORGEJO_USER` | No | `git` | Username passed with `FORGEJO_TOKEN` during HTTPS git operations. |

## Using GitHub (and Forgejo / Gitea)

`latch-mcp` supports three ways to work with Git repositories inside the container:

1. **GitHub Fine-grained Personal Access Token (recommended for HTTPS + `gh` CLI):**
   Set `GITHUB_TOKEN` (or `GH_TOKEN`) as a secret environment variable, optionally along with `GIT_USER_NAME` and `GIT_USER_EMAIL`.
   - On startup, the entrypoint configures an environment-backed `git` credential helper for `https://github.com` (or `GITHUB_HOST` for GitHub Enterprise) — **the token is never written to `~/.gitconfig` or disk**.
   - The preinstalled GitHub CLI (`gh`) reads `GITHUB_TOKEN` / `GH_TOKEN` automatically, so the agent can run `gh repo clone`, `gh pr create`, `gh pr checks`, `gh issue list`, and `gh api` immediately.
   - Scope the token as a **fine-grained PAT** limited only to the repositories you want the agent to access (with **Contents** and **Pull requests** read/write as needed), since shell commands inside the container can read `$GITHUB_TOKEN`.
2. **SSH keys / deploy keys:**
   Mount `/home/devagent` on a persistent volume and place a dedicated SSH key (or repo-scoped GitHub deploy key) in `/home/devagent/.ssh`. `openssh-client` is preinstalled.
3. **Self-hosted Forgejo / Gitea:**
   Set `FORGEJO_URL` and `FORGEJO_TOKEN` (and optionally `FORGEJO_USER`). HTTPS git operations read `$FORGEJO_TOKEN` from the environment without writing it to disk.

## Architecture & OAuth Details

### Endpoints

| Method & Path | Purpose |
| --- | --- |
| `GET /health` | Unauthenticated liveness probe returning `{"status":"ok"}`. |
| `GET /.well-known/oauth-protected-resource` | RFC 9728 protected resource metadata (also served at `…/oauth-protected-resource/mcp`). |
| `GET /.well-known/oauth-authorization-server` | RFC 8414 authorization server metadata. |
| `POST /register` | RFC 7591 dynamic client registration (can be disabled via `OAUTH_DISABLE_REGISTRATION=true`). |
| `GET /authorize`, `POST /authorize` | Passphrase (+ optional TOTP) consent page; issues single-use authorization codes (60 s TTL). |
| `POST /token` | Exchanges `authorization_code` (PKCE S256) or `refresh_token` grants for HS256 JWTs. |
| `POST /revoke` | RFC 7009 token revocation, plus admin revocation (`passphrase` + `client_id` and optional `totp`) to immediately invalidate all tokens for a client. |
| `POST /mcp` | Stateless MCP Streamable HTTP endpoint (`Authorization: Bearer <access_token>`). Compresses responses ≥ 1 KB with `br` or `gzip` and logs JSON request audit/timing (`client_id`, `ip`, `method`, `tool`, `ms`, `handler_ms`, `bytes`, `wire_bytes`). |
| `GET /mcp`, `DELETE /mcp` | Return `405 Method Not Allowed` (after bearer check), as permitted by the MCP spec for stateless servers. |

### Security & token lifecycle

- **PKCE:** Only `S256` is accepted (`code_verifier` must be 43–128 characters).
- **Redirect URIs:** Must use `https://`, or `http://` on loopback (`localhost`, `127.0.0.1`, `[::1]`, any port, per RFC 8252). When `OAUTH_ALLOWED_REDIRECT_HOSTS` is set, only matching hosts/wildcards are accepted at registration and authorization. Unknown clients or unregistered redirect URIs render an error page and never redirect.
- **Transport headers:** Emits `Strict-Transport-Security: max-age=31536000; includeSubDomains` whenever `PUBLIC_BASE_URL` uses `https://`, and strict CSP / `X-Frame-Options: DENY` / `Referrer-Policy: no-referrer` headers on `/authorize`.
- **Uniform auth errors:** `/token` returns uniform `invalid_client` errors so callers cannot enumerate valid `client_id`s.
- **Tokens:** Access tokens expire after **1 hour**; refresh tokens expire after **30 days** and rotate on every use (with a 30-second replay grace window for retried requests).
- **Revocation:** Revoke a single token or an entire client immediately via `POST /revoke` (every `/mcp` request verifies the client is still active and the token JTI is not revoked), or rotate `JWT_SECRET` and restart to invalidate all tokens globally.
- **Rate limits:** Failed logins/admin revocations are capped at 10 per IP and 50 globally per 15 minutes. `GET /authorize` requests are capped at 60 per IP and 300 globally per 15 minutes. Failed `/token` attempts are capped at 30 per IP and 150 globally per 15 minutes. Dynamic registrations are capped at 20 per IP and 200 globally per hour (maximum 200 stored dynamic clients).
- **Audit & timing logs:** Every OAuth event and `/mcp` tool call logs a single structured JSON line with `client_id`, `ip`, `method`, `tool`, latency (`ms` and `handler_ms`), and payload sizes (`bytes`, `wire_bytes`, `encoding`) — never logging secrets, tokens, or file contents.

## Local Development

Requires **Node.js 22+**, `ripgrep` (`rg`), and `fd` (`fd` or `fdfind`).

```sh
npm install
npm run build   # Compile TypeScript to dist/
npm test        # Build and run the 19 end-to-end tests in test/verify.test.mjs
```

Run the server directly on your machine:

```sh
PUBLIC_BASE_URL=http://localhost:8787 \
ADMIN_PASSPHRASE='replace-with-a-long-local-passphrase' \
JWT_SECRET="$(openssl rand -base64 48)" \
WORKSPACE_DIR="$PWD" \
STATE_DIR=/tmp/latch-mcp-state \
npm start
```

## License

[MIT](LICENSE) © Creative Oak ApS
