[Latch](../README.md) / [Documentation](../README.md#documentation)

# Connect an MCP client

Configure your remote MCP client with:

- **Server URL:** `https://latch-mcp.yourdomain.com/mcp`
- **Transport:** Streamable HTTP
- **Authentication:** OAuth 2.1

When the client connects, it receives a `401` challenge pointing to `/.well-known/oauth-protected-resource`, discovers the OAuth endpoints automatically, registers itself via `POST /register`, and opens the `/authorize` consent page in your browser. Verify the client name and redirect host shown on the page, then enter your `ADMIN_PASSPHRASE` (and 6-digit TOTP code if configured).

## Gemini

`latch-mcp` is tested with Gemini.

1. Allow Google's OAuth redirect hosts before you connect:
   ```sh
   OAUTH_ALLOWED_REDIRECT_HOSTS=oauth-redirect.googleusercontent.com,oauth-redirect-sandbox.googleusercontent.com,oauth-redirect-test.googleusercontent.com
   ```
2. Add a custom MCP server in Gemini with the server URL `https://latch-mcp.yourdomain.com/mcp`.
3. Gemini opens the `latch-mcp` consent page. Check that the redirect host is a `googleusercontent.com` host, then sign in with your passphrase (and TOTP code).
4. Set `OAUTH_DISABLE_REGISTRATION=true` and redeploy. The existing registration stays valid.
5. Add the instructions from the [suggested prompt](#suggested-prompt) to your Gem or system prompt.

Gemini calls the server from Google's servers, so it does not need CORS. You can set `CORS_ALLOWED_ORIGINS` to a non-wildcard value.

## Other clients

Any client that supports Streamable HTTP and OAuth 2.1 with dynamic client registration should work, but only Gemini is tested. Add the client's OAuth redirect host to `OAUTH_ALLOWED_REDIRECT_HOSTS`. If the connection fails, the consent page or the server log shows the rejected host (see [Troubleshooting](troubleshooting.md)).

## Using a pre-configured (static) OAuth client

If your MCP client requires a fixed client ID instead of dynamic registration, set `OAUTH_CLIENT_ID`, `OAUTH_REDIRECT_URIS`, and optionally `OAUTH_CLIENT_SECRET` (along with `OAUTH_DISABLE_REGISTRATION=true`), then supply those same values to the client.

## Suggested prompt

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

## How the connection works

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
