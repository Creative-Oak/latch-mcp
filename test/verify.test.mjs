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
import { generateTotp } from "../dist/oauth.js";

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

  test("GET /health returns 200 without leaking version", async () => {
    const res = await fetch(`${base}/health`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: "ok" });
    assert.equal(res.headers.get("strict-transport-security"), null);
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

  test("authenticated tools/list returns all registered tools", async () => {
    assert.ok(tokens, "OAuth flow must run first");
    const init = await rpc(tokens.access_token, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "verify", version: "1.0.0" },
    });
    assert.equal(init.result.serverInfo.name, "latch-mcp");
    const body = await rpc(tokens.access_token, "tools/list", {}, 2);
    const names = body.result.tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      "batch_read",
      "discover_workspaces",
      "edit_file",
      "edit_files",
      "find_definition",
      "find_references",
      "get_diagnostics",
      "git_diff",
      "git_overview",
      "inspect_workspace",
      "list_processes",
      "list_symbols",
      "read_file",
      "read_process",
      "read_symbol",
      "run_shell",
      "search_workspace",
      "start_process",
      "stop_process",
      "undo_edit",
      "write_file",
    ]);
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
    assert.match(multi.text, /around line 2/);

    const missing = await callTool(t, "edit_file", { path: "src/demo.txt", old_str: "delta", new_str: "x" });
    assert.equal(missing.isError, true);
    assert.match(missing.text, /not found/);

    const nearMiss = await callTool(t, "edit_file", { path: "src/demo.txt", old_str: "  gamma  ", new_str: "GAMMA" });
    assert.equal(nearMiss.isError, true);
    assert.match(nearMiss.text, /Closest candidate/);
    assert.match(nearMiss.text, /3\tgamma/);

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

    // empty stderr section is omitted to keep output compact
    const clean = await callTool(t, "run_shell", { command: "echo only-stdout" });
    assert.match(clean.text, /--- stdout ---/);
    assert.doesNotMatch(clean.text, /--- stderr ---/);

    const pathGlob = await callTool(t, "search_workspace", { mode: "files", glob: "src/**/*.txt" });
    assert.match(pathGlob.text, /src\/demo\.txt/);
    const grepPathGlob = await callTool(t, "search_workspace", { mode: "grep", pattern: "GAMMA", glob: "src/**/*.txt" });
    assert.match(grepPathGlob.text, /src\/demo\.txt\n3:GAMMA/);

    const grepCtx = await callTool(t, "search_workspace", { mode: "grep", pattern: "GAMMA", context_lines: 1 });
    assert.match(grepCtx.text, /src\/demo\.txt\n2-beta\n3:GAMMA\n4-beta/);

    const files = await callTool(t, "search_workspace", { mode: "files", glob: "*.txt" });
    assert.match(files.text, /src\/demo\.txt/);

    const grep = await callTool(t, "search_workspace", { mode: "grep", pattern: "GAM+A" });
    assert.match(grep.text, /src\/demo\.txt\n3:GAMMA/);
  });

  test("inspect_workspace, batch_read, and edit_files with verify work end to end", async () => {
    const t = tokens.access_token;
    await callTool(t, "write_file", { path: "package.json", content: '{"name":"demo-ws","scripts":{"check":"echo verified"}}\n' });
    await callTool(t, "write_file", { path: "src/a.ts", content: "export const a = 1;\nexport const b = 2;\n" });
    await callTool(t, "write_file", { path: "src/b.ts", content: "export const c = 3;\n" });

    const inspect = await callTool(t, "inspect_workspace", { max_depth: 2 });
    assert.equal(inspect.isError, false);
    assert.match(inspect.text, /=== files \(max_depth=2\) ===/);
    assert.match(inspect.text, /=== package\.json ===/);
    assert.match(inspect.text, /"name":"demo-ws"/);

    const batch = await callTool(t, "batch_read", {
      operations: [
        { type: "read", path: "src/a.ts" },
        { type: "read", path: "src/does-not-exist.ts" },
        { type: "files", glob: "src/*.ts" },
        { type: "grep", pattern: "export const c", context_lines: 0 },
      ],
    });
    assert.equal(batch.isError, false);
    assert.match(batch.text, /=== \[1\] read src\/a\.ts ===[\s\S]*1\texport const a = 1;/);
    assert.match(batch.text, /=== \[2\] read src\/does-not-exist\.ts ===[\s\S]*Error:/);
    assert.match(batch.text, /=== \[3\] files ===[\s\S]*src\/a\.ts/);
    assert.match(batch.text, /=== \[4\] grep \/export const c\/ ===[\s\S]*src\/b\.ts\n1:export const c = 3;/);

    // Atomic abort: if edit #2 fails, edit #1 must NOT be written
    const aborted = await callTool(t, "edit_files", {
      edits: [
        { path: "src/a.ts", old_str: "a = 1", new_str: "a = 10" },
        { path: "src/b.ts", old_str: "does not exist", new_str: "nope" },
      ],
      verify: { command: "echo should-not-run" },
    });
    assert.equal(aborted.isError, true);
    assert.match(aborted.text, /0 files modified/);
    assert.doesNotMatch(aborted.text, /should-not-run/);
    assert.equal(fs.readFileSync(path.join(workspace, "src/a.ts"), "utf8"), "export const a = 1;\nexport const b = 2;\n");

    // Multi-hunk + multi-file edit + passing verify
    const ok = await callTool(t, "edit_files", {
      edits: [
        { path: "src/a.ts", old_str: "a = 1", new_str: "a = 10" },
        { path: "src/a.ts", old_str: "b = 2", new_str: "b = 20" },
        { path: "src/b.ts", old_str: "c = 3", new_str: "c = 30" },
      ],
      verify: { command: "echo verify-ok" },
    });
    assert.equal(ok.isError, false);
    assert.match(ok.text, /Applied 3 edits across 2 files/);
    assert.match(ok.text, /--- verify ---[\s\S]*exit_code: 0[\s\S]*verify-ok/);
    assert.equal(fs.readFileSync(path.join(workspace, "src/a.ts"), "utf8"), "export const a = 10;\nexport const b = 20;\n");
    assert.equal(fs.readFileSync(path.join(workspace, "src/b.ts"), "utf8"), "export const c = 30;\n");

    // Failing verify still preserves applied edits
    const verifyFail = await callTool(t, "edit_files", {
      edits: [{ path: "src/b.ts", old_str: "c = 30", new_str: "c = 31" }],
      verify: { command: "echo test-failed >&2; exit 1" },
    });
    assert.equal(verifyFail.isError, false);
    assert.match(verifyFail.text, /Applied 1 edit across 1 file/);
    assert.match(verifyFail.text, /exit_code: 1[\s\S]*test-failed/);
    assert.equal(fs.readFileSync(path.join(workspace, "src/b.ts"), "utf8"), "export const c = 31;\n");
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

describe("latch-mcp security hardening", () => {
  const TOTP_SECRET = "JBSWY3DPEHPK3PXP"; // standard RFC 4648 Base32 test secret
  let secServer;
  let secBase;
  let secTmp;

  before(async () => {
    secTmp = fs.mkdtempSync(path.join(os.tmpdir(), "latch-mcp-sec-"));
    const secWorkspace = path.join(secTmp, "workspace");
    fs.mkdirSync(secWorkspace);
    secServer = http.createServer();
    await new Promise((r) => secServer.listen(0, "127.0.0.1", r));
    secBase = `http://localhost:${secServer.address().port}`;
    const app = createApp(
      loadConfig({
        PUBLIC_BASE_URL: secBase,
        ADMIN_PASSPHRASE: PASSPHRASE,
        ADMIN_TOTP_SECRET: TOTP_SECRET,
        JWT_SECRET: randomBytes(48).toString("base64url"),
        OAUTH_ALLOWED_REDIRECT_HOSTS: "*.google.com,localhost",
        CORS_ALLOWED_ORIGINS: "https://allowed.example",
        WORKSPACE_DIR: secWorkspace,
        STATE_DIR: path.join(secTmp, "state"),
      }),
    );
    secServer.on("request", app);
  });

  after(async () => {
    await new Promise((r) => secServer.close(r));
    fs.rmSync(secTmp, { recursive: true, force: true });
  });

  test("OAUTH_ALLOWED_REDIRECT_HOSTS blocks disallowed hosts and suffix bypasses", async () => {
    for (const badUri of ["https://evil.example.com/cb", "https://evilgoogle.com/cb", "https://google.com/cb"]) {
      const res = await fetch(`${secBase}/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ redirect_uris: [badUri], token_endpoint_auth_method: "none" }),
      });
      assert.equal(res.status, 400, badUri);
      assert.equal((await res.json()).error, "invalid_redirect_uri");
    }

    const ok = await fetch(`${secBase}/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["https://gemini.google.com/cb"], token_endpoint_auth_method: "none" }),
    });
    assert.equal(ok.status, 201);
  });

  test("CORS_ALLOWED_ORIGINS reflects allowed origins and omits disallowed ones", async () => {
    const ok = await fetch(`${secBase}/mcp`, {
      method: "OPTIONS",
      headers: { origin: "https://allowed.example", "access-control-request-method": "POST" },
    });
    assert.equal(ok.status, 204);
    assert.equal(ok.headers.get("access-control-allow-origin"), "https://allowed.example");

    const blocked = await fetch(`${secBase}/mcp`, {
      method: "OPTIONS",
      headers: { origin: "https://evil.example", "access-control-request-method": "POST" },
    });
    assert.equal(blocked.status, 204);
    assert.equal(blocked.headers.get("access-control-allow-origin"), null);
  });

  test("ADMIN_TOTP_SECRET requires valid TOTP, and POST /revoke invalidates tokens and clients immediately", async () => {
    const reg = await (
      await fetch(`${secBase}/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: "none" }),
      })
    ).json();

    const verifier = b64url(randomBytes(32));
    const challenge = b64url(createHash("sha256").update(verifier).digest());
    const authParams = {
      response_type: "code",
      client_id: reg.client_id,
      redirect_uri: REDIRECT_URI,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "st1",
      resource: `${secBase}/mcp`,
    };

    // Consent page renders TOTP field
    const getPage = await fetch(`${secBase}/authorize?${form(authParams)}`);
    assert.equal(getPage.status, 200);
    assert.match(await getPage.text(), /name="totp"/);

    // Right passphrase + wrong TOTP is rejected
    const badTotp = await fetch(`${secBase}/authorize`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form({ ...authParams, passphrase: PASSPHRASE, totp: "000000" }),
    });
    assert.equal(badTotp.status, 401);

    // Right passphrase + valid TOTP issues code -> mints tokens
    const goodAuth = await fetch(`${secBase}/authorize`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form({ ...authParams, passphrase: PASSPHRASE, totp: generateTotp(TOTP_SECRET) }),
    });
    assert.equal(goodAuth.status, 303);
    const code = new URL(goodAuth.headers.get("location")).searchParams.get("code");

    const tok = await (
      await fetch(`${secBase}/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: form({ grant_type: "authorization_code", code, client_id: reg.client_id, redirect_uri: REDIRECT_URI, code_verifier: verifier }),
      })
    ).json();
    assert.ok(tok.access_token);

    // Access token works on /mcp
    const mcpCall = (token) =>
      fetch(`${secBase}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-06-18",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
    assert.equal((await mcpCall(tok.access_token)).status, 200);

    // RFC 7009 client token revocation kills that access token immediately
    const revTok = await fetch(`${secBase}/revoke`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form({ client_id: reg.client_id, token: tok.access_token }),
    });
    assert.equal(revTok.status, 200);
    assert.equal((await mcpCall(tok.access_token)).status, 401);

    // Refresh still works until client itself is revoked
    const tok2 = await (
      await fetch(`${secBase}/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: form({ grant_type: "refresh_token", refresh_token: tok.refresh_token, client_id: reg.client_id }),
      })
    ).json();
    assert.equal((await mcpCall(tok2.access_token)).status, 200);

    // Admin client revocation kills both access and refresh tokens immediately
    const revClient = await fetch(`${secBase}/revoke`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ passphrase: PASSPHRASE, totp: generateTotp(TOTP_SECRET), client_id: reg.client_id }),
    });
    assert.equal(revClient.status, 200);
    assert.equal((await mcpCall(tok2.access_token)).status, 401);

    // Uniform /token error for unknown vs invalid client (no client_id enumeration)
    const unknownRes = await fetch(`${secBase}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form({ grant_type: "refresh_token", refresh_token: "x", client_id: "does-not-exist" }),
    });
    assert.equal(unknownRes.status, 401);
    assert.equal((await unknownRes.json()).error_description, "Client authentication failed");
  });

  test("OAUTH_DISABLE_REGISTRATION=true disables POST /register and omits registration_endpoint", async () => {
    const srv = http.createServer();
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const url = `http://localhost:${srv.address().port}`;
    srv.on(
      "request",
      createApp(
        loadConfig({
          PUBLIC_BASE_URL: url,
          ADMIN_PASSPHRASE: PASSPHRASE,
          JWT_SECRET: randomBytes(48).toString("base64url"),
          OAUTH_DISABLE_REGISTRATION: "true",
          WORKSPACE_DIR: path.join(secTmp, "workspace"),
          STATE_DIR: path.join(secTmp, "state-disabled"),
        }),
      ),
    );
    try {
      const meta = await (await fetch(`${url}/.well-known/oauth-authorization-server`)).json();
      assert.equal(meta.registration_endpoint, undefined);
      assert.equal(meta.revocation_endpoint, `${url}/revoke`);

      const reg = await fetch(`${url}/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: "none" }),
      });
      assert.equal(reg.status, 403);
      assert.equal((await reg.json()).error, "registration_disabled");
    } finally {
      await new Promise((r) => srv.close(r));
    }
  });

  test("HTTPS publicBaseUrl sets HSTS and GET /authorize is rate limited", async () => {
    const srv = http.createServer();
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${srv.address().port}`;
    srv.on(
      "request",
      createApp(
        loadConfig({
          PUBLIC_BASE_URL: "https://latch.example.com",
          ADMIN_PASSPHRASE: PASSPHRASE,
          JWT_SECRET: randomBytes(48).toString("base64url"),
          TRUST_PROXY: "2",
          TRUST_CF_CONNECTING_IP: "true",
          WORKSPACE_DIR: path.join(secTmp, "workspace"),
          STATE_DIR: path.join(secTmp, "state-hsts"),
        }),
      ),
    );
    try {
      const health = await fetch(`${url}/health`);
      assert.equal(health.status, 200);
      assert.equal(health.headers.get("strict-transport-security"), "max-age=31536000; includeSubDomains");

      let saw429 = false;
      for (let i = 0; i < 62; i++) {
        const res = await fetch(`${url}/authorize?client_id=missing`, {
          headers: { "cf-connecting-ip": "203.0.113.10" },
        });
        if (res.status === 429) {
          saw429 = true;
          assert.equal(res.headers.get("retry-after"), "900");
          break;
        }
        assert.equal(res.status, 400);
      }
      assert.equal(saw429, true, "expected GET /authorize to return 429 after 60 requests");

      // A distinct CF-Connecting-IP gets its own per-IP rate-limit bucket
      const otherIp = await fetch(`${url}/authorize?client_id=missing`, {
        headers: { "cf-connecting-ip": "203.0.113.11" },
      });
      assert.equal(otherIp.status, 400);
    } finally {
      await new Promise((r) => srv.close(r));
    }
  });
});
