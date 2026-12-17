[Latch](../README.md) / [Documentation](../README.md#documentation)

# Install Latch with Docker

Run these commands from the repository root. You’ll need Docker and a domain that points to your server. For Coolify, follow the [deployment guide](deployment.md).

The Ubuntu 24.04 image includes Node.js 22, Git, the GitHub CLI, ripgrep, fd, jq, curl, build-essential, openssh-client and tini. See [Git credentials](configuration.md#github-forgejo-and-gitea) to clone private repositories.

## 1. Create a `.env` file

Copy the example configuration and generate strong secrets:

```sh
cp .env.example .env
openssl rand -base64 32   # paste into ADMIN_PASSPHRASE
openssl rand -base64 48   # paste into JWT_SECRET
```

Set `PUBLIC_BASE_URL` in `.env` to the public HTTPS URL where the server will be reachable (for example, `https://latch-mcp.yourdomain.com`, without a trailing slash).

Before starting the container, [restrict redirects and enable two-factor authentication](security.md). If your reverse proxy runs on this host, bind the port to `127.0.0.1:8787:8787` in Compose or the Docker command below.

## 2. Build and run with Docker

With Docker Compose (uses the included [`docker-compose.yml`](../docker-compose.yml)):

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

## 3. Put behind HTTPS and verify

Terminate TLS in front of port `8787` using your reverse proxy (Caddy, Traefik, Nginx, Cloudflare, etc.). Set `TRUST_PROXY` to match your proxy hops (`1` for Traefik/Coolify, `2` for Cloudflare → Traefik) so rate limiting and audit logs see real client IPs.

Confirm the server is healthy:

```sh
curl https://latch-mcp.yourdomain.com/health
# {"status":"ok"}
```

Once the health check succeeds, [connect your MCP client](connecting-clients.md).
