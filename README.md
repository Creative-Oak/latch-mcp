# dev-mcp

A Streamable HTTP [MCP](https://modelcontextprotocol.io) server that gives a remote MCP client (for example Gemini Cloud MCP) developer access inside an isolated Ubuntu 24.04 container. The container user `devagent` has passwordless `sudo`. A built-in single-user OAuth 2.1 (PKCE) server protects the endpoint.

> **Warning:** Anyone who gets a token has root in this container. Use a long `ADMIN_PASSPHRASE`, keep `JWT_SECRET` private, and do not mount host paths or the Docker socket that you do not want the agent to control.

## Tools

| Tool | Input | What it does |
| --- | --- | --- |
| `run_shell` | `command`, `cwd?`, `timeout_ms?` | Runs `/bin/bash -lc "<command>"` as `devagent`. Default cwd `/home/devagent/workspace`, default timeout 60 s, max 120 s. Returns `exit_code`, `stdout`, `stderr`. Combined output is cut to ~32 KB (head and tail kept). On timeout the whole process group is killed. |
| `read_file` | `path`, `start_line?`, `end_line?` | Returns lines with 1-based numbers. Output is capped at ~64 KB and says where to continue. |
| `write_file` | `path`, `content` | Creates parent directories and writes atomically (temp file + rename). Keeps the mode of an existing file. |
| `edit_file` | `path`, `old_str`, `new_str` | Replaces one exact match. Fails with the line numbers when `old_str` matches 0 or more than 1 time. |
| `search_workspace` | `mode`, `path?`, `pattern?`, `max_depth?`, `glob?` | `files`: lists files with `fdfind`/`fd` (respects `.gitignore`, max 1000). `grep`: `rg` with line numbers, max 200 matches. |

Relative paths resolve against `/home/devagent/workspace`.

## Endpoints

| Method and path | Purpose |
| --- | --- |
| `GET /health` | Liveness check (no auth). |
| `GET /.well-known/oauth-protected-resource` | RFC 9728 resource metadata. Also served at `…/oauth-protected-resource/mcp`. |
| `GET /.well-known/oauth-authorization-server` | RFC 8414 authorization server metadata. |
| `POST /register` | RFC 7591 dynamic client registration. |
| `GET /authorize`, `POST /authorize` | Passphrase login page. Issues a single-use code (60 s TTL). |
| `POST /token` | `authorization_code` (PKCE S256) and `refresh_token` grants. HS256 JWTs: access 1 h, refresh 30 d, refresh tokens rotate. |
| `POST /mcp` | MCP Streamable HTTP. Needs `Authorization: Bearer <access_token>`. |
| `GET /mcp`, `DELETE /mcp` | Return `405` (after the bearer check): the server is stateless (see below). |

### Transport mode

The server runs the SDK's `StreamableHTTPServerTransport` in **stateless** mode with JSON responses. Each `POST /mcp` gets a fresh server instance and no `Mcp-Session-Id`. A reconnect or a container restart can never leave a client with a dead session. The MCP spec allows a server to answer `GET` (standalone SSE stream) and `DELETE` (end session) with `405 Method Not Allowed`; clients then continue with `POST` only.

### OAuth details

- Only `S256` PKCE is accepted. `code_verifier` must be 43–128 characters.
- Redirect URIs must be `https://`, or `http://` on `localhost`/`127.0.0.1`/`[::1]` (any port, RFC 8252).
- An unknown client or an unregistered `redirect_uri` shows an error page and never redirects.
- The login page shows the client name and the redirect host. Check them before you enter the passphrase.
- Failed logins are limited to 10 per IP and 50 in total per 15 minutes.
- Registered clients are saved to `$STATE_DIR/clients.json`, so they survive restarts when that path is on a volume.
- Used refresh tokens are tracked in memory only. To revoke every token, change `JWT_SECRET` and redeploy.

## Environment variables

| Variable | Required | Description |
| --- | --- | --- |
| `PUBLIC_BASE_URL` | yes | Public HTTPS URL, e.g. `https://dev-mcp.yourdomain.com`. Used as issuer and to build `resource` (`$PUBLIC_BASE_URL/mcp`). |
| `ADMIN_PASSPHRASE` | yes | Login secret, at least 12 characters. |
| `JWT_SECRET` | yes | HS256 key, at least 32 characters. |
| `OAUTH_CLIENT_ID` | no | Pre-configured client ID. |
| `OAUTH_CLIENT_SECRET` | no | Secret for that client (`client_secret_post` or `client_secret_basic`). Leave empty for a public client. |
| `OAUTH_REDIRECT_URIS` | with `OAUTH_CLIENT_ID` | Comma-separated redirect URI allowlist for the pre-configured client. |
| `PORT` | no | Default `8787`. |
| `HOST` | no | Default `0.0.0.0`. |
| `WORKSPACE_DIR` | no | Default `/home/devagent/workspace`. |
| `STATE_DIR` | no | Default `/home/devagent/.dev-mcp`. |
| `FORGEJO_URL` | no | Forgejo or Gitea base URL, e.g. `https://git.example.com`. With `FORGEJO_TOKEN`, git over HTTPS to that host uses the token. |
| `FORGEJO_TOKEN` | no | Forgejo access token. Commands see it as `$FORGEJO_TOKEN` (also for API calls); it is not written to disk. |
| `FORGEJO_USER` | no | Username sent with the token. Default `git`; Forgejo takes the user from the token. |

Generate secrets:

```sh
openssl rand -base64 32   # ADMIN_PASSPHRASE
openssl rand -base64 48   # JWT_SECRET
```

## Deploy on Coolify

1. Push this repository to a Git provider that Coolify can read.
2. In Coolify, select **+ New → Application**, pick the repository, and set **Build Pack** to **Dockerfile**.
3. Under **General**, set **Domains** to `https://dev-mcp.yourdomain.com` and **Ports Exposes** to `8787`.
4. Under **Environment Variables**, add `PUBLIC_BASE_URL` (the same domain), `ADMIN_PASSPHRASE` and `JWT_SECRET`. Mark the two secrets as secret.
5. Under **Persistent Storage**, add volumes (see below).
6. Click **Deploy**. Coolify uses the Docker `HEALTHCHECK` (`GET /health`).
7. Open `https://dev-mcp.yourdomain.com/health` and confirm `{"status":"ok",…}`.

### Persistent volumes

| Container path | Holds |
| --- | --- |
| `/home/devagent/workspace` | Your repositories and worktrees. |
| `/home/devagent/.cache` | Shared build caches (`CARGO_TARGET_DIR`, `GOCACHE`, `npm_config_cache`). |
| `/home/devagent/.dev-mcp` | Registered OAuth clients. |

Simpler option: mount one volume at `/home/devagent`. It covers the three paths above and also keeps `~/.ssh`, `~/.gitconfig` and shell history. The entrypoint gives root-owned bind mounts back to `devagent` at start.

Packages that you install with `sudo apt-get` live in the container layer. A redeploy removes them. Add permanent tools to the `Dockerfile`.

## Connect Gemini (or another MCP client)

- **Server URL:** `https://dev-mcp.yourdomain.com/mcp`
- **Transport:** Streamable HTTP
- **Auth:** OAuth. The client finds the metadata from the `401` response, registers itself at `/register`, and opens `/authorize`. Enter `ADMIN_PASSPHRASE` on the login page.

If the client needs a fixed client ID instead of dynamic registration, set `OAUTH_CLIENT_ID`, `OAUTH_REDIRECT_URIS` and (optionally) `OAUTH_CLIENT_SECRET`, then give the same values to the client.

## Development

```sh
npm install
npm run build     # tsc → dist/
npm test          # builds, then runs test/verify.test.mjs against an in-process server
```

Run locally (needs `rg` and `fd`):

```sh
PUBLIC_BASE_URL=http://localhost:8787 \
ADMIN_PASSPHRASE='a long local passphrase' \
JWT_SECRET="$(openssl rand -base64 48)" \
WORKSPACE_DIR="$PWD" STATE_DIR=/tmp/dev-mcp-state \
npm start
```

Build and run the image:

```sh
docker build -t dev-mcp .
docker run --rm -p 8787:8787 --env-file .env -v dev-mcp-home:/home/devagent dev-mcp
```
