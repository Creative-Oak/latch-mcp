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

Give Gemini, Claude, or another MCP client a Linux workspace where it can explore repositories, follow a function across files, preview edits, and run tests while you keep working. Latch provides **21 tools** over one OAuth-protected endpoint. You can host it without an external identity provider.

> [!WARNING]
> **Security model:** Anyone who obtains a valid OAuth token can execute arbitrary commands as `devagent` with passwordless `sudo` inside the container.
> - Use a strong `ADMIN_PASSPHRASE`, keep `JWT_SECRET` private, and enable `ADMIN_TOTP_SECRET` (TOTP MFA).
> - Lock down `OAUTH_ALLOWED_REDIRECT_HOSTS` (and set `OAUTH_DISABLE_REGISTRATION=true` once your client is connected).
> - Always serve `latch-mcp` behind HTTPS, and never mount sensitive host directories or the Docker socket into the container unless you explicitly trust the agent with them.

**Contents:** [Features](#features) · [Quick Start](#quick-start) · [Production Hardening](#production-hardening) · [Connecting a Client](#connecting-an-mcp-client) · [Coolify](#deploying-on-coolify) · [Storage](#persistent-storage) · [Tools](#available-tools) · [Configuration](#configuration) · [Git Access](#using-github-and-forgejo--gitea) · [Troubleshooting](#troubleshooting) · [OAuth Details](#architecture--oauth-details) · [Development](#local-development)

## Features

- **Repository discovery and Git** — Find projects, inspect branches and working changes, and page through large diffs.
- **Code navigation** — Read one symbol with its documentation, trace definitions and references, and check diagnostics.
- **Editing and recovery** — Preview a multi-file change, guard against stale reads with SHA-256, run verification, and undo a batch by ID.
- **Background jobs** — Start a build or test suite, read new output as it arrives, and stop the process group when needed.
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

With Docker Compose (uses the included [`docker-compose.yml`](docker-compose.yml)):

```sh
docker compose up -d --build
```

Or with plain Docker:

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

### How the connection works

```mermaid
sequenceDiagram
    autonumber
    participant C as MCP client
    participant L as latch-mcp
    participant U as You (browser)

    C->>L: POST /mcp (no token)
    L-->>C: 401 + WWW-Authenticate: resource_metadata
    C->>L: GET /.well-known/oauth-protected-resource
    C->>L: GET /.well-known/oauth-authorization-server
    C->>L: POST /register (redirect_uris)
    L-->>C: client_id
    C->>U: Open /authorize (PKCE S256 challenge)
    U->>L: Passphrase (+ TOTP)
    L-->>C: Redirect with one-time code (60 s)
    C->>L: POST /token (code + code_verifier)
    L-->>C: Access token (1 h) + refresh token (30 d)
    C->>L: POST /mcp (Bearer token): tool calls
```

The client repeats steps 3–6 only on first connect. After that it refreshes tokens with `POST /token` and never needs the browser again, unless the client is revoked, its registration is lost, or `JWT_SECRET` changes.

### Gemini

`latch-mcp` is tested with Gemini.

1. Allow Google's OAuth redirect hosts before you connect:
   ```sh
   OAUTH_ALLOWED_REDIRECT_HOSTS=oauth-redirect.googleusercontent.com,oauth-redirect-sandbox.googleusercontent.com,oauth-redirect-test.googleusercontent.com
   ```
2. Add a custom MCP server in Gemini with the server URL `https://latch-mcp.yourdomain.com/mcp`.
3. Gemini opens the `latch-mcp` consent page. Check that the redirect host is a `googleusercontent.com` host, then sign in with your passphrase (and TOTP code).
4. Set `OAUTH_DISABLE_REGISTRATION=true` and redeploy. The existing registration stays valid.
5. Add the instructions from the [speed tip below](#tip-getting-the-fastest-results-from-cloud-clients-eg-gemini) to your Gem or system prompt.

Gemini calls the server from Google's servers, so it does not need CORS. You can set `CORS_ALLOWED_ORIGINS` to a non-wildcard value.

### Other clients

Any client that supports Streamable HTTP and OAuth 2.1 with dynamic client registration should work, but only Gemini is tested. Add the client's OAuth redirect host to `OAUTH_ALLOWED_REDIRECT_HOSTS`. If the connection fails, the consent page or the server log shows the rejected host (see [Troubleshooting](#troubleshooting)).

### Using a pre-configured (static) OAuth client

If your MCP client requires a fixed client ID instead of dynamic registration, set `OAUTH_CLIENT_ID`, `OAUTH_REDIRECT_URIS`, and optionally `OAUTH_CLIENT_SECRET` (along with `OAUTH_DISABLE_REGISTRATION=true`), then supply those same values to the client.

### Tip: getting the fastest results from cloud clients (e.g. Gemini)

Each tool call adds a round trip. Paste this into your Gem or system prompt to help the client choose the shortest path for each task.

```text
When using latch-mcp, choose the tools that fit the task.
- If the repo path is unknown, use discover_workspaces. Use inspect_workspace for a project overview.
- Check git_overview and git_diff before editing a working tree with existing changes.
- Use list_symbols and read_symbol for targeted reads. Use find_definition and find_references to trace a change.
- Combine independent reads and searches in batch_read.
- Use edit_files with dry_run and return_diff for a preview. Use expected_hash from read_file to guard against stale edits.
- Use get_diagnostics for quick feedback and verify for short tests. Check the exit code even when edits succeeded.
- Use start_process for long jobs. Pass process_id and the last next_cursor to read_process, with wait_ms to avoid busy polling.
```

After upgrading, refresh the client's tool list or start a new conversation if the new tools are missing. Adding tools requires no new OAuth scopes. Existing tokens still depend on the same public URL, signing secret and client registration.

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

Relative tool paths start at `WORKSPACE_DIR` (default `/home/devagent/workspace`). For `git_diff`, `paths` filters are relative to the directory selected by `path`. A trailing `?` marks an optional argument. All 21 tools advertise an MCP `outputSchema` and return text and `structuredContent` on success.

[Workspace and Git](#workspace-and-git) · [Files and search](#files-and-search) · [Code navigation](#code-navigation-and-diagnostics) · [Edits and undo](#edits-and-undo) · [Commands](#commands-and-background-jobs)

### Workspace and Git

| Tool | Parameters | Behavior |
| --- | --- | --- |
| `discover_workspaces` | `path?`, `max_depth?`, `max_workspaces?`, `include_git?` | Finds repositories and package roots, identifies package managers and lists project commands without running them. |
| `inspect_workspace` | `path?`, `max_depth?` | Single-call repo orientation: returns git branch/status/recent commits, bounded file tree (default depth 2), and key manifests/instructions (`AGENTS.md`, `CLAUDE.md`, `package.json`, `pyproject.toml`, `Cargo.toml`, `go.mod`, `Makefile`) under a ~32 KB budget. |
| `git_overview` | `path?`, `max_commits?`, `max_files?`, `include_remotes?` | Shows branch, upstream, changed files, recent commits, stash and operations in progress. |
| `git_diff` | `path?`, `scope?`, `base_ref?`, `head_ref?`, `paths?`, `context_lines?`, `name_only?`, `offset?`, `limit?`, `max_bytes?`, `patch_offset?` | Select unstaged, staged or all tracked changes, or compare refs. Continue with `next_offset` for files and `next_patch_offset` within large patches. |

### Files and search

| Tool | Parameters | Behavior |
| --- | --- | --- |
| `batch_read` | `operations` | Runs 1–25 read-only operations (`read`, `files`, `grep`) concurrently in a single tool call, preserving order under a ~128 KB aggregate budget with per-item inline errors. |
| `search_workspace` | `mode`, `path?`, `pattern?`, `max_depth?`, `glob?`, `context_lines?` | `mode="files"` lists files using `fd`/`rg` (respects `.gitignore`, skips `.git`, includes hidden files; capped at 1,000 files). `mode="grep"` searches contents with `rg` grouped by filename, optional `context_lines` (0–10), and a 64 KB cap. 30 s timeout. |
| `read_file` | `path`, `start_line?`, `end_line?` | Reads a UTF-8 text file with 1-based line numbers. Returns a full-file SHA-256 for use as `expected_hash` in either edit tool. Rejects binary files. Output is capped at ~64 KB and includes the next `start_line` to continue reading. |
| `write_file` | `path`, `content` | Creates parent directories as needed and writes atomically (temporary file + rename), preserving the permissions of existing files. |

### Code navigation and diagnostics

| Tool | Parameters | Behavior |
| --- | --- | --- |
| `list_symbols` | `path`, `query?`, `kinds?`, `exported_only?`, `include_children?`, `max_depth?`, `limit?` | Lists declarations in a file or directory using Tree-sitter. |
| `read_symbol` | `path`, `symbol`, `kind?`, `occurrence?`, `include_docs?`, `context_lines?`, `max_bytes?` | Reads a named declaration such as `ClassName.method` with numbered lines. |
| `find_definition` | `path?`, `line?`, `column?`, `symbol?`, `include_external?`, `include_declaration_preview?`, `limit?` | Locates definitions by name or source position. |
| `find_references` | `path?`, `line?`, `column?`, `symbol?`, `include_declarations?`, `limit?` | Finds uses and reports whether matches are semantic or syntactic. |
| `get_diagnostics` | `path?`, `severity?`, `include_suggestions?`, `max_depth?`, `limit?` | Reports syntax errors and, where enabled, TypeScript type errors. |

TypeScript and JavaScript navigation uses the server’s TypeScript 5.9 language service within the active project. For JavaScript type checks, enable `checkJs` or `// @ts-check`. Python, Go, Rust, Java, C/C++, C#, Ruby, PHP, Bash and CSS use Tree-sitter for syntactic matches and syntax diagnostics. Scans are limited to 250 files and 512 KiB per source file. Check `truncated` and narrow the path for large projects.

### Edits and undo

| Tool | Parameters | Behavior |
| --- | --- | --- |
| `edit_file` | `path`, `old_str`, `new_str`, `expected_hash?` | Replaces a single exact occurrence of `old_str`. On mismatch or ambiguity, returns candidate snippets/line previews so clients can self-correct without an extra read turn. |
| `edit_files` | `edits`, `expected_hashes?`, `dry_run?`, `return_diff?`, `verify?`, `rollback_on_failure?` | Validates 1–50 edits before writing. Use `dry_run` with `return_diff` to preview without running verification. On write failure, attempts to restore earlier writes. Failed verification keeps changes by default. Rollback restores edited files only and reports conflicts if their contents changed during verification. |
| `undo_edit` | `edit_id?`, `path?`, `dry_run?`, `return_diff?`, `force?` | Restores an entire edit batch. A path selects the latest batch touching that file. Later changes block undo unless forced. History is shared across clients, held in memory (50 entries or 16 MiB), and lost on restart. |

**Preview and verify a change**

For example, to change a retry limit, call `edit_files` with these arguments. The preview leaves the file untouched and skips verification.

```json
{
  "edits": [
    { "path": "src/config.ts", "old_str": "const retries = 2;", "new_str": "const retries = 3;" }
  ],
  "dry_run": true,
  "return_diff": true
}
```

To apply the change, remove `dry_run` and add `"verify": { "command": "npm test" }`. Set `"rollback_on_failure": true` to restore edited files if verification fails. Rollback cannot undo other side effects of the command. To undo a successful edit later, pass its `edit_id` to `undo_edit`. Using the ID matters when several clients share a workspace.

### Commands and background jobs

| Tool | Parameters | Behavior |
| --- | --- | --- |
| `run_shell` | `command`, `cwd?`, `timeout_ms?` | Executes `/bin/bash -c "<command>"` as `devagent` (passwordless `sudo` available). Default timeout 60 s, max 90 s (stays below Cloudflare's 100 s proxy timeout). Returns `exit_code` and non-empty `stdout`/`stderr` truncated to ~32 KB (head and tail preserved). Kills the full process group (including `sudo` children) on timeout. |
| `start_process` | `command`, `cwd?`, `name?`, `timeout_ms?` | Runs a noninteractive background job. Returns a process ID. Up to 8 simultaneous jobs, 30 minutes by default, 4 hours maximum. |
| `list_processes` | `status?` | Lists running and finished jobs shared across clients on this server. Keeps up to 32 jobs, expiring finished jobs after 15 minutes. Restarting clears jobs and logs. |
| `read_process` | `process_id`, `cursor?`, `max_bytes?`, `stream?`, `wait_ms?` | Keep a separate `next_cursor` for each stream. Wait up to 30 seconds for output. Each job retains the latest 512 KiB across both streams and reports skipped bytes. |
| `stop_process` | `process_id`, `force?`, `grace_ms?`, `remove?` | Stops the process group, escalating to SIGKILL after 2 seconds by default. Set `remove` to discard the log. |

Server-only environment variables (`ADMIN_PASSPHRASE`, `ADMIN_TOTP_SECRET`, `JWT_SECRET`, `OAUTH_CLIENT_SECRET`, `NODE_ENV`, `PORT`, and `HOST`) are stripped from processes launched by `start_process`, `run_shell`, `edit_files`, and `search_workspace`.

## Configuration

Only three variables are required. Everything else is optional; expand a group to see it.

| Variable | Description |
| --- | --- |
| `PUBLIC_BASE_URL` | Public HTTPS base URL (e.g. `https://latch-mcp.yourdomain.com`). `http://` is only permitted for `localhost`, `127.0.0.1`, or `[::1]`. Used as OAuth issuer and to construct the resource URL (`$PUBLIC_BASE_URL/mcp`). |
| `ADMIN_PASSPHRASE` | Passphrase for the OAuth login page (minimum 12 characters). |
| `JWT_SECRET` | HS256 signing key for access and refresh tokens (minimum 32 characters). Rotating this value revokes all active tokens. |

<details>
<summary><strong>OAuth & security</strong></summary>

| Variable | Default | Description |
| --- | --- | --- |
| `ADMIN_TOTP_SECRET` | — | Optional Base32 secret (minimum 16 characters) to require a 6-digit RFC 6238 authenticator code on `/authorize` and admin `/revoke`. |
| `OAUTH_ALLOWED_REDIRECT_HOSTS` | — | Optional comma-separated host allowlist for `/register` and `/authorize` (exact hosts or `*.domain.com` wildcards, e.g. `oauth-redirect.googleusercontent.com,claude.ai,localhost`). Strongly recommended in production. |
| `OAUTH_DISABLE_REGISTRATION` | `false` | Set to `true` to disable `POST /register` (and omit `registration_endpoint` from metadata) once your client is registered or when using `OAUTH_CLIENT_ID`. |
| `OAUTH_CLIENT_ID` | — | Pre-configured OAuth client ID (in addition to or instead of dynamic registration). |
| `OAUTH_CLIENT_SECRET` | — | Secret for the pre-configured client (`client_secret_post` or `client_secret_basic`). Omit for a public client. |
| `OAUTH_REDIRECT_URIS` | — | Comma-separated redirect URI allowlist for the pre-configured client. Required with `OAUTH_CLIENT_ID`. |

</details>

<details>
<summary><strong>Network & proxy</strong></summary>

| Variable | Default | Description |
| --- | --- | --- |
| `CORS_ALLOWED_ORIGINS` | `*` | Optional comma-separated origin allowlist for CORS headers (adds `Vary: Origin` and drops `*`). |
| `TRUST_PROXY` | `1` | Number of reverse-proxy hops (`0`–`10`) trusted for `req.ip` rate limiting and audit logs (e.g. `1` for Traefik/Coolify, `2` for Cloudflare → Traefik). |
| `TRUST_CF_CONNECTING_IP` | `false` | Set to `true` **only** when your firewall restricts ports 80/443 strictly to Cloudflare IPs; reads `CF-Connecting-IP` for accurate per-IP rate limiting and audit logs behind Cloudflare. |
| `PORT` | `8787` | Port the HTTP server listens on. |
| `HOST` | `0.0.0.0` | Network interface to bind. |

</details>

<details>
<summary><strong>Paths</strong></summary>

| Variable | Default | Description |
| --- | --- | --- |
| `WORKSPACE_DIR` | `/home/devagent/workspace` (`~/workspace` locally) | Default working directory and base for relative tool paths. |
| `STATE_DIR` | `/home/devagent/.latch-mcp` (`~/.latch-mcp` locally) | Directory where dynamically registered OAuth clients are stored. |

</details>

<details>
<summary><strong>Git (GitHub, Forgejo / Gitea)</strong></summary>

| Variable | Default | Description |
| --- | --- | --- |
| `GITHUB_TOKEN` / `GH_TOKEN` | — | GitHub personal access token (prefer a fine-grained PAT scoped to specific repos). Authenticates both `git` over HTTPS and the preinstalled `gh` CLI without writing credentials to disk. |
| `GITHUB_HOST` | `github.com` | Hostname for GitHub Enterprise Server when using `GITHUB_TOKEN` / `GH_TOKEN`. |
| `GIT_USER_NAME` | — | Sets `git config --global user.name` at container startup. |
| `GIT_USER_EMAIL` | — | Sets `git config --global user.email` at container startup. |
| `FORGEJO_URL` | — | Forgejo or Gitea base URL (e.g. `https://git.example.com`). When paired with `FORGEJO_TOKEN`, configures a `git` credential helper for HTTPS remotes on that host. |
| `FORGEJO_TOKEN` | — | Forgejo/Gitea access token. Read from the environment at runtime (never written to disk) and also available to shell commands as `$FORGEJO_TOKEN`. |
| `FORGEJO_USER` | `git` | Username passed with `FORGEJO_TOKEN` during HTTPS git operations. |

</details>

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

## Troubleshooting

Start with the server log. Every OAuth event and tool call is one JSON line:

```sh
docker logs --tail 100 latch-mcp
```

<details>
<summary><strong>The container exits right after start</strong></summary>

The configuration is invalid. The log names the problem, for example `Missing required environment variable JWT_SECRET`, `PUBLIC_BASE_URL must use https://`, `ADMIN_PASSPHRASE must be at least 12 characters`, or `JWT_SECRET must be at least 32 characters`.

</details>

<details>
<summary><strong>The client signs in, then gets <code>401 invalid_token</code> or loops back to sign-in</strong></summary>

Tokens are bound to `PUBLIC_BASE_URL`: it is the token issuer, and `$PUBLIC_BASE_URL/mcp` is the token audience. Make sure `PUBLIC_BASE_URL` is exactly the public URL that the client uses, with the same scheme and host and no trailing slash. A client that sends a different `resource` value gets `invalid_target: Unknown resource`.

</details>

<details>
<summary><strong><code>Redirect URI host is not in OAUTH_ALLOWED_REDIRECT_HOSTS</code></strong></summary>

The client uses a redirect host that is not in your allowlist. Add that host (or a `*.domain.com` wildcard) to `OAUTH_ALLOWED_REDIRECT_HOSTS`, redeploy, and connect again. Allow only hosts that you recognize as your client's.

</details>

<details>
<summary><strong>The client stopped working after a redeploy</strong></summary>

Every `/mcp` request checks that the token's client is still registered. Dynamic registrations are stored in `STATE_DIR` (`/home/devagent/.latch-mcp`). If that directory is not on a persistent volume, a redeploy deletes the registrations and all tokens become invalid. Changing `JWT_SECRET` has the same effect.

To fix it:

1. Mount a volume at `/home/devagent` (see [Persistent Storage](#persistent-storage)).
2. If `OAUTH_DISABLE_REGISTRATION=true`, set it to `false` and redeploy.
3. Remove and add the server again in the client, so it registers again.
4. Set `OAUTH_DISABLE_REGISTRATION=true` again.

</details>

<details>
<summary><strong><code>Too many failed attempts. Wait 15 minutes</code> on the first try</strong></summary>

Rate limits count requests per client IP. If `TRUST_PROXY` does not match the number of proxy hops, all requests seem to come from your proxy's IP and share one limit. Check the `ip` field in the log. If it shows a proxy address, correct `TRUST_PROXY` (and `TRUST_CF_CONNECTING_IP` behind Cloudflare).

</details>

<details>
<summary><strong>A command returns <code>timed_out: true</code></strong></summary>

The default `run_shell` timeout is 60 seconds and the maximum is 90 seconds. For a longer build, call `start_process` with these arguments.

```json
{ "command": "npm run build", "name": "build", "timeout_ms": 1800000 }
```

Copy the returned `process_id` into a `read_process` call.

```json
{ "process_id": "<returned ID>", "cursor": 0, "wait_ms": 10000 }
```

Use the returned `next_cursor` as the next `cursor`. Keep reading until the job has finished and `has_more` is false, then check `exit_code`. If `dropped_bytes` is positive, older output has already left the buffer. Use `list_processes` to recover a job ID or `stop_process` to cancel the job.

</details>

## Architecture & OAuth Details

<details>
<summary><strong>Endpoints</strong></summary>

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

</details>

<details>
<summary><strong>Security & token lifecycle</strong></summary>

- **PKCE:** Only `S256` is accepted (`code_verifier` must be 43–128 characters).
- **Redirect URIs:** Must use `https://`, or `http://` on loopback (`localhost`, `127.0.0.1`, `[::1]`, any port, per RFC 8252). When `OAUTH_ALLOWED_REDIRECT_HOSTS` is set, only matching hosts/wildcards are accepted at registration and authorization. Unknown clients or unregistered redirect URIs render an error page and never redirect.
- **Transport headers:** Emits `Strict-Transport-Security: max-age=31536000; includeSubDomains` whenever `PUBLIC_BASE_URL` uses `https://`, and strict CSP / `X-Frame-Options: DENY` / `Referrer-Policy: no-referrer` headers on `/authorize`.
- **Uniform auth errors:** `/token` returns uniform `invalid_client` errors so callers cannot enumerate valid `client_id`s.
- **Tokens:** Access tokens expire after **1 hour**; refresh tokens expire after **30 days** and rotate on every use (with a 30-second replay grace window for retried requests).
- **Revocation:** Revoke a single token or an entire client immediately via `POST /revoke` (every `/mcp` request verifies the client is still active and the token JTI is not revoked), or rotate `JWT_SECRET` and restart to invalidate all tokens globally.
- **Rate limits:** Failed logins/admin revocations are capped at 10 per IP and 50 globally per 15 minutes. `GET /authorize` requests are capped at 60 per IP and 300 globally per 15 minutes. Failed `/token` attempts are capped at 30 per IP and 150 globally per 15 minutes. Dynamic registrations are capped at 20 per IP and 200 globally per hour (maximum 200 stored dynamic clients).
- **Audit & timing logs:** Every OAuth event and `/mcp` tool call logs a single structured JSON line with `client_id`, `ip`, `method`, `tool`, latency (`ms` and `handler_ms`), and payload sizes (`bytes`, `wire_bytes`, `encoding`) — never logging secrets, tokens, or file contents.

</details>

## Local Development

Requires **Node.js 22+**, `ripgrep` (`rg`), and `fd` (`fd` or `fdfind`).

```sh
npm install
npm run build   # Compile TypeScript to dist/
npm test        # Build and run all test suites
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
