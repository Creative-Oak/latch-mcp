// End-to-end checks against the built server (dist/). Run with: npm test
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, mock, test } from "node:test";
import { decodeJwt } from "jose";
import { createApp } from "../dist/app.js";
import { loadConfig } from "../dist/config.js";

const PASSPHRASE = "correct horse battery staple";
const REDIRECT_URI = "http://localhost:53682/callback";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "latch-mcp-test-"));
const workspace = path.join(tmp, "workspace");
fs.mkdirSync(workspace);

let server;
let base;

before(async () => {
  // PUBLIC_BASE_URL must match the real port (issuer/audience), so bind first, then attach the app.
  server = http.createServer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://localhost:${server.address().port}`;
  const app = createApp(
    loadConfig({
      PUBLIC_BASE_URL: base,
      ADMIN_PASSPHRASE: PASSPHRASE,
      JWT_SECRET: randomBytes(48).toString("base64url"),
      WORKSPACE_DIR: workspace,
      STATE_DIR: path.join(tmp, "state"),
    }),
  );
  server.on("request", app);
});

after(async () => {
  await new Promise((r) => server.close(r));
  fs.rmSync(tmp, { recursive: true, force: true });
});

const form = (obj) => new URLSearchParams(obj).toString();
const b64url = (buf) => buf.toString("base64url");

async function rpc(token, method, params, id = 1) {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  assert.equal(res.status, 200, `rpc ${method} status`);
  return res.json();
}

async function callTool(token, name, args) {
  const body = await rpc(token, "tools/call", { name, arguments: args });
  assert.ok(body.result, `tools/call ${name} returned a result: ${JSON.stringify(body)}`);
  return { text: body.result.content.map((c) => c.text).join(""), isError: body.result.isError === true };
}

describe("latch-mcp", () => {
  let tokens;

  test("GET /health returns 200", async () => {
    const res = await fetch(`${base}/health`);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).status, "ok");
  });

  test("protected resource metadata (RFC 9728)", async () => {
    const res = await fetch(`${base}/.well-known/oauth-protected-resource`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.resource, `${base}/mcp`);
    assert.deepEqual(body.authorization_servers, [base]);
  });

  test("authorization server metadata (RFC 8414)", async () => {
    const res = await fetch(`${base}/.well-known/oauth-authorization-server`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.issuer, base);
    assert.equal(body.authorization_endpoint, `${base}/authorize`);
    assert.equal(body.token_endpoint, `${base}/token`);
    assert.equal(body.registration_endpoint, `${base}/register`);
    assert.deepEqual(body.code_challenge_methods_supported, ["S256"]);
    assert.deepEqual(body.grant_types_supported, ["authorization_code", "refresh_token"]);
    assert.deepEqual(body.response_types_supported, ["code"]);
  });

  test("unauthenticated POST /mcp returns 401 with WWW-Authenticate", async () => {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(res.status, 401);
    assert.equal(
      res.headers.get("www-authenticate"),
      `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"`,
    );
  });

  test("invalid bearer token returns 401", async () => {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { authorization: "Bearer not-a-jwt", "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(res.status, 401);
    assert.match(res.headers.get("www-authenticate"), /resource_metadata=.*error="invalid_token"/);
  });

  test("full OAuth 2.1 PKCE flow mints a valid JWT", async () => {
    // 1. register
    const reg = await fetch(`${base}/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "test client", redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: "none" }),
    });
    assert.equal(reg.status, 201);
    const client = await reg.json();
    assert.ok(client.client_id);

    const verifier = b64url(randomBytes(32));
    const challenge = b64url(createHash("sha256").update(verifier).digest());
    const params = {
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: REDIRECT_URI,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "xyz-state",
      scope: "mcp",
      resource: `${base}/mcp`,
    };

    // 2a. GET /authorize renders the login page
    const page = await fetch(`${base}/authorize?${form(params)}`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /name="passphrase"/);
    // No form-action: it would block the redirect chain after the POST.
    assert.doesNotMatch(page.headers.get("content-security-policy") ?? "", /form-action/);

    // 2b. wrong passphrase is refused
    const wrong = await fetch(`${base}/authorize`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form({ ...params, passphrase: "nope" }),
      redirect: "manual",
    });
    assert.equal(wrong.status, 401);

    // 2c. correct passphrase redirects with code + state
    const ok = await fetch(`${base}/authorize`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form({ ...params, passphrase: PASSPHRASE }),
      redirect: "manual",
    });
    assert.equal(ok.status, 303);
    const location = new URL(ok.headers.get("location"));
    assert.equal(`${location.origin}${location.pathname}`, REDIRECT_URI);
    assert.equal(location.searchParams.get("state"), "xyz-state");
    const code = location.searchParams.get("code");
    assert.ok(code);

    // 3a. wrong verifier fails (and burns the code)
    const bad = await fetch(`${base}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form({ grant_type: "authorization_code", code, redirect_uri: REDIRECT_URI, client_id: client.client_id, code_verifier: b64url(randomBytes(32)) }),
    });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error, "invalid_grant");

    // 3b. get a fresh code and exchange it properly
    const ok2 = await fetch(`${base}/authorize`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form({ ...params, passphrase: PASSPHRASE }),
      redirect: "manual",
    });
    const code2 = new URL(ok2.headers.get("location")).searchParams.get("code");
    const tok = await fetch(`${base}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form({ grant_type: "authorization_code", code: code2, redirect_uri: REDIRECT_URI, client_id: client.client_id, code_verifier: verifier }),
    });
    assert.equal(tok.status, 200);
    tokens = await tok.json();
    assert.equal(tokens.token_type, "Bearer");
    assert.equal(tokens.expires_in, 3600);
    const claims = decodeJwt(tokens.access_token);
    assert.equal(claims.iss, base);
    assert.equal(claims.aud, `${base}/mcp`);
    assert.equal(claims.exp - claims.iat, 3600);
    const refreshClaims = decodeJwt(tokens.refresh_token);
    assert.equal(refreshClaims.exp - refreshClaims.iat, 30 * 24 * 3600);

    // 3c. code reuse fails
    const reuse = await fetch(`${base}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form({ grant_type: "authorization_code", code: code2, redirect_uri: REDIRECT_URI, client_id: client.client_id, code_verifier: verifier }),
    });
    assert.equal(reuse.status, 400);

    // 4. refresh_token grant rotates; a replay inside the 30 s grace gets the same tokens, later it is refused
    const ref = await fetch(`${base}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id }),
    });
    assert.equal(ref.status, 200);
    const refreshed = await ref.json();
    assert.ok(refreshed.access_token);
    const replay = await fetch(`${base}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id }),
    });
    assert.equal(replay.status, 200);
    assert.deepEqual(await replay.json(), refreshed);
    mock.timers.enable({ apis: ["Date"], now: Date.now() + 31_000 });
    try {
      const late = await fetch(`${base}/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: form({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id }),
      });
      assert.equal(late.status, 400);
    } finally {
      mock.timers.reset();
    }
    tokens = refreshed;

    // a refresh token is not accepted as an access token
    const misuse = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${tokens.refresh_token}`, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(misuse.status, 401);
  });

  test("unregistered redirect_uri shows an error page and does not redirect", async () => {
    const reg = await (await fetch(`${base}/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: "none" }),
    })).json();
    const res = await fetch(`${base}/authorize?${form({
      response_type: "code", client_id: reg.client_id, redirect_uri: "https://evil.example/cb",
      code_challenge: "a".repeat(43), code_challenge_method: "S256",
    })}`, { redirect: "manual" });
    assert.equal(res.status, 400);
  });

  test("authenticated tools/list returns all 5 tools", async () => {
    assert.ok(tokens, "OAuth flow must run first");
    const init = await rpc(tokens.access_token, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "verify", version: "1.0.0" },
    });
    assert.equal(init.result.serverInfo.name, "latch-mcp");
    const body = await rpc(tokens.access_token, "tools/list", {}, 2);
    const names = body.result.tools.map((t) => t.name).sort();
    assert.deepEqual(names, ["edit_file", "read_file", "run_shell", "search_workspace", "write_file"]);
  });

  test("GET and DELETE /mcp return 405 for an authenticated client", async () => {
    for (const method of ["GET", "DELETE"]) {
      const res = await fetch(`${base}/mcp`, {
        method,
        headers: { authorization: `Bearer ${tokens.access_token}`, accept: "text/event-stream" },
      });
      assert.equal(res.status, 405, method);
      await res.body?.cancel();
    }
  });

  test("CORS preflight works on /register and /token", async () => {
    for (const p of ["/register", "/token"]) {
      const res = await fetch(`${base}${p}`, {
        method: "OPTIONS",
        headers: { origin: "https://example.com", "access-control-request-method": "POST" },
      });
      assert.equal(res.status, 204, p);
      assert.equal(res.headers.get("access-control-allow-origin"), "*", p);
    }
  });

  test("malformed Basic client auth returns 401, not 500", async () => {
    const res = await fetch(`${base}/token`, {
      method: "POST",
      headers: { authorization: "basic Zm9vOiVaWg==", "content-type": "application/x-www-form-urlencoded" },
      body: form({ grant_type: "refresh_token", refresh_token: "x" }),
    });
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error, "invalid_client");
  });

  test("tools work end to end", async () => {
    const t = tokens.access_token;

    const shell = await callTool(t, "run_shell", { command: "echo hello; echo oops >&2; exit 3" });
    assert.match(shell.text, /exit_code: 3/);
    assert.match(shell.text, /hello/);
    assert.match(shell.text, /oops/);

    const big = await callTool(t, "run_shell", { command: "head -c 200000 /dev/zero | tr '\\0' 'x'; echo END" });
    assert.match(big.text, /bytes truncated/);
    assert.match(big.text, /END/);
    assert.ok(big.text.length < 40_000, `output capped (${big.text.length})`);

    const slow = await callTool(t, "run_shell", { command: "sleep 5", timeout_ms: 300 });
    assert.equal(slow.isError, true);
    assert.match(slow.text, /timed_out: true/);

    const w = await callTool(t, "write_file", { path: "src/demo.txt", content: "alpha\nbeta\ngamma\nbeta\n" });
    assert.equal(w.isError, false);

    const r = await callTool(t, "read_file", { path: "src/demo.txt", start_line: 2, end_line: 3 });
    assert.match(r.text, /2\tbeta\n3\tgamma/);

    const multi = await callTool(t, "edit_file", { path: "src/demo.txt", old_str: "beta", new_str: "BETA" });
    assert.equal(multi.isError, true);
    assert.match(multi.text, /matches 2 locations/);

    const missing = await callTool(t, "edit_file", { path: "src/demo.txt", old_str: "delta", new_str: "x" });
    assert.equal(missing.isError, true);
    assert.match(missing.text, /not found/);

    const e = await callTool(t, "edit_file", { path: "src/demo.txt", old_str: "gamma", new_str: "GAMMA" });
    assert.equal(e.isError, false);
    assert.equal(fs.readFileSync(path.join(workspace, "src/demo.txt"), "utf8"), "alpha\nbeta\nGAMMA\nbeta\n");

    // stdout + stderr over the budget: both tails survive
    const both = await callTool(t, "run_shell", {
      command: "head -c 20000 /dev/zero | tr '\\0' 'o'; echo OUT_END; head -c 20000 /dev/zero | tr '\\0' 'e' >&2; echo ERR_END >&2",
    });
    assert.match(both.text, /OUT_END/);
    assert.match(both.text, /ERR_END/);

    // server secrets and NODE_ENV do not leak into commands
    const env = await callTool(t, "run_shell", { command: "echo \"[${ADMIN_PASSPHRASE:-unset}][${JWT_SECRET:-unset}][${NODE_ENV:-unset}]\"" });
    assert.match(env.text, /\[unset\]\[unset\]\[unset\]/);

    // a single huge line is capped
    await callTool(t, "write_file", { path: "big.min.js", content: "x".repeat(300_000) });
    const long = await callTool(t, "read_file", { path: "big.min.js" });
    assert.ok(long.text.length < 70_000, `read_file capped (${long.text.length})`);
    assert.match(long.text, /line 1 truncated/);

    const pathGlob = await callTool(t, "search_workspace", { mode: "files", glob: "src/**/*.txt" });
    assert.match(pathGlob.text, /src\/demo\.txt/);
    const grepPathGlob = await callTool(t, "search_workspace", { mode: "grep", pattern: "GAMMA", glob: "src/**/*.txt" });
    assert.match(grepPathGlob.text, /src\/demo\.txt:3:GAMMA/);

    const files = await callTool(t, "search_workspace", { mode: "files", glob: "*.txt" });
    assert.match(files.text, /src\/demo\.txt/);

    const grep = await callTool(t, "search_workspace", { mode: "grep", pattern: "GAM+A" });
    assert.match(grep.text, /src\/demo\.txt:3:GAMMA/);
  });

  test("POST /mcp compresses large responses (br and gzip) and handles concurrent calls", async () => {
    const t = tokens.access_token;
    await callTool(t, "write_file", { path: "compressible.txt", content: "hello latch-mcp performance\n".repeat(200) });

    for (const enc of ["br", "gzip"]) {
      const res = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${t}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "accept-encoding": enc,
          "mcp-protocol-version": "2025-06-18",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read_file", arguments: { path: "compressible.txt" } } }),
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("content-encoding"), enc);
      assert.match(res.headers.get("vary") ?? "", /Accept-Encoding/i);
      const body = await res.json();
      assert.match(body.result.content[0].text, /hello latch-mcp performance/);
    }

    const parallel = await Promise.all(
      Array.from({ length: 8 }, () => callTool(t, "read_file", { path: "compressible.txt", start_line: 1, end_line: 5 })),
    );
    assert.equal(parallel.length, 8);
    for (const r of parallel) {
      assert.equal(r.isError, false);
      assert.match(r.text, /1\thello latch-mcp performance/);
    }
  });
});
