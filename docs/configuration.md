[Latch](../README.md) / [Documentation](../README.md#documentation)

# Configuration

Only three variables are required. Expand a group below for optional settings.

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

## GitHub, Forgejo and Gitea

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
