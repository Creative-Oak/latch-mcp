[Latch](../README.md) / [Documentation](../README.md#documentation)

# Security and OAuth

> [!WARNING]
> **Security model:** Anyone who obtains a valid OAuth token can execute arbitrary commands as `devagent` with passwordless `sudo` inside the container.
> - Use a strong `ADMIN_PASSPHRASE`, keep `JWT_SECRET` private, and enable `ADMIN_TOTP_SECRET` (TOTP MFA).
> - Lock down `OAUTH_ALLOWED_REDIRECT_HOSTS` (and set `OAUTH_DISABLE_REGISTRATION=true` once your client is connected).
> - Always serve `latch-mcp` behind HTTPS, and never mount sensitive host directories or the Docker socket into the container unless you explicitly trust the agent with them.

## Before going public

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

## OAuth and HTTP endpoints

Latch handles each Streamable HTTP request independently. It uses Brotli or gzip for responses of at least 1 KiB when the client supports compression. HTTPS responses include HSTS. The server logs timing and request metadata as JSON.

Clients discover the protected resource (RFC 9728) and authorization server (RFC 8414), then use dynamic registration (RFC 7591) or a configured client ID. Authorization uses PKCE with S256. Token revocation follows RFC 7009.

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
