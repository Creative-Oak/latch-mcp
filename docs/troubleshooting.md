[Latch](../README.md) / [Documentation](../README.md#documentation)

# Troubleshooting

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

1. Mount a volume at `/home/devagent` (see [Persistent Storage](deployment.md#persistent-storage)).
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
