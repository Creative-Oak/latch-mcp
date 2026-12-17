<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/latch-mcp-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/latch-mcp-light.svg" />
    <img alt="latch-mcp" src="./assets/latch-mcp-light.svg" width="380" />
  </picture>
</p>

<p align="center">
  A self-hosted <a href="https://modelcontextprotocol.io">MCP</a> server for working on code in a Docker container.
</p>

Latch gives your coding agent a Linux workspace on your own server. Clone a repo once, connect Gemini, and ask it to trace a bug, make a change, or run the tests. Your files stay there when you close the chat.

Here’s a first request to try with a repo you’ve already cloned.

> Find where we handle expired tokens. Show me which tests cover that code, then run them and report any failures. Leave the files alone.

Latch has [21 tools](docs/tools.md). Your agent can look up a function by name, follow references across files, preview a patch, or check on a long build without keeping a request open.

> [!WARNING]
> Anyone with a valid token can run shell commands with passwordless `sudo` inside the container. Connected clients share the same files and credentials. Keep the Docker socket and sensitive host directories out of the container. Read the [security guide](docs/security.md) before exposing Latch to the internet.

## Quick start

You’ll need Docker Compose and an HTTPS reverse proxy. If you use Coolify, follow the [Coolify guide](docs/deployment.md).

```sh
git clone https://github.com/Creative-Oak/latch-mcp.git
cd latch-mcp
cp .env.example .env
openssl rand -base64 32
openssl rand -base64 48
```

Open `.env` and set these three values.

| Setting | Value |
| --- | --- |
| `PUBLIC_BASE_URL` | Your public URL, such as `https://latch.example.com`, without `/mcp` |
| `ADMIN_PASSPHRASE` | The first OpenSSL result. You’ll use it to sign in. |
| `JWT_SECRET` | The second result. Keep it across redeploys to preserve existing tokens. |

Set the [redirect hosts for your client](docs/connecting-clients.md) and [enable two-factor authentication](docs/security.md). Point your reverse proxy at port `8787` and restrict direct access to that port.

```sh
docker compose up -d --build
curl -fsS https://latch.example.com/health
```

Replace the example domain with yours. Once you get `{"status":"ok"}`, add `https://latch.example.com/mcp` to your client as a **Streamable HTTP** server and sign in. Latch handles OAuth 2.1 itself.

The [Compose file](docker-compose.yml) keeps your workspace and client registrations in a Docker volume. Running jobs, logs and undo history are held in memory and disappear when the server restarts.

## Documentation

| Guide | What it covers |
| --- | --- |
| [Installation](docs/installation.md) | Docker Compose, plain Docker, HTTPS and health checks |
| [Connecting a client](docs/connecting-clients.md) | Gemini setup, redirect hosts, other MCP clients and a sample prompt |
| [Tools](docs/tools.md) | Arguments, examples, limits and undo behavior |
| [Deployment](docs/deployment.md) | Coolify and persistent storage |
| [Configuration](docs/configuration.md) | Environment variables and Git access for GitHub, Forgejo and Gitea |
| [Security](docs/security.md) | Two-factor authentication, OAuth endpoints and token revocation |
| [Troubleshooting](docs/troubleshooting.md) | Sign-in failures, redeploys, rate limits and long builds |
| [Development](docs/development.md) | Running the server and tests locally |

## License

[MIT](LICENSE) © Creative Oak ApS
