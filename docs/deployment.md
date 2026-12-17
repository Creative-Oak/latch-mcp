[Latch](../README.md) / [Documentation](../README.md#documentation)

# Deploy on Coolify

Coolify builds the included [Dockerfile](../Dockerfile). The image checks `GET /health` on port `8787`.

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
> System packages installed at runtime with `sudo apt-get` live in the ephemeral container layer and are lost on redeploy. Add permanent system dependencies to the [`Dockerfile`](../Dockerfile).
