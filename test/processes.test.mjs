// Tests for background process management and MCP tools (dist/).
// Run with: npm run build && node --test test/processes.test.mjs
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { createApp } from "../dist/app.js";
import { loadConfig } from "../dist/config.js";
import { ChunkLog, ProcessManager, STRIPPED_ENV } from "../dist/processes.js";

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

async function waitForPidDead(pid, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return !isPidAlive(pid);
}

async function drainUntilFinished(mgr, processId, maxReads = 50) {
  let cursor = 0;
  let output = "";
  let last;
  for (let i = 0; i < maxReads; i++) {
    last = await mgr.read({ processId, cursor, waitMs: 5000 });
    output += last.text;
    cursor = last.nextCursor;
    if (last.process.status !== "running" && last.process.status !== "stopping" && !last.hasMore) {
      break;
    }
  }
  return { output, last };
}

function parseKv(text) {
  const map = {};
  const lines = text.split("\n");
  for (const line of lines) {
    if (line.startsWith("--- ") || line === "(no new output)") break;
    const idx = line.indexOf(": ");
    if (idx > 0) map[line.slice(0, idx)] = line.slice(idx + 2);
  }
  return map;
}

describe("ChunkLog", () => {
  test("paginates incrementally across chunks and preserves UTF-8 boundaries", () => {
    const log = new ChunkLog(1024);
    const payload = "héllo 🚀 世界\nsecond line\n";
    log.append("stdout", Buffer.from("héllo ", "utf8"));
    log.append("stdout", Buffer.from("🚀 世界\n", "utf8"));
    log.append("stdout", Buffer.from("second line\n", "utf8"));

    let cursor = 0;
    let reassembled = "";
    let pages = 0;
    while (true) {
      const page = log.read(cursor, 5, "combined");
      pages++;
      assert.ok(page.bytesReturned <= 5);
      assert.ok(!page.text.includes("\uFFFD"), `unexpected replacement char in page ${pages}: ${JSON.stringify(page.text)}`);
      reassembled += page.text;
      cursor = page.nextCursor;
      if (!page.hasMore) break;
      assert.ok(pages < 50, "pagination must make forward progress");
    }
    assert.equal(reassembled, payload);
    assert.equal(cursor, Buffer.byteLength(payload, "utf8"));

    // Forward progress even when maxBytes is smaller than a 4-byte character.
    const tiny = new ChunkLog(64);
    tiny.append("stdout", Buffer.from("🚀", "utf8"));
    const p1 = tiny.read(0, 2);
    assert.equal(p1.bytesReturned, 2);
    assert.equal(p1.nextCursor, 2);
    assert.equal(p1.hasMore, true);
    const p2 = tiny.read(p1.nextCursor, 2);
    assert.equal(p2.bytesReturned, 2);
    assert.equal(p2.nextCursor, 4);
    assert.equal(p2.hasMore, false);
  });

  test("enforces bounded retention, tracks droppedBytes, and handles oversized chunks", () => {
    const log = new ChunkLog(20);
    log.append("stdout", Buffer.from("0123456789")); // [0..10)
    log.append("stdout", Buffer.from("abcdefghij")); // [10..20)
    log.append("stdout", Buffer.from("KLMNO")); // [20..25), evicts [0..5)

    assert.equal(log.baseOffset, 5);
    assert.equal(log.endOffset, 25);
    assert.equal(log.retainedBytes, 20);

    const stale = log.read(0, 100);
    assert.equal(stale.requestedCursor, 0);
    assert.equal(stale.effectiveCursor, 5);
    assert.equal(stale.droppedBytes, 5);
    assert.equal(stale.text, "56789abcdefghijKLMNO");
    assert.equal(stale.nextCursor, 25);
    assert.equal(stale.hasMore, false);

    // Single chunk larger than maxBytes retains only its tail.
    log.append("stdout", Buffer.from("X".repeat(30) + "TAIL123456")); // +40 => end 65, base 45
    assert.equal(log.endOffset, 65);
    assert.equal(log.baseOffset, 45);
    assert.equal(log.retainedBytes, 20);
    const tail = log.read(25, 100);
    assert.equal(tail.droppedBytes, 20);
    assert.equal(tail.text, "XXXXXXXXXXTAIL123456");
  });

  test("filters stdout and stderr cleanly and rejects out-of-range cursors", () => {
    const log = new ChunkLog(256);
    log.append("stdout", Buffer.from("out-1\n"));
    log.append("stderr", Buffer.from("err-1\n"));
    log.append("stdout", Buffer.from("out-2\n"));
    log.append("stderr", Buffer.from("err-2\n"));

    const out1 = log.read(0, 6, "stdout");
    assert.equal(out1.text, "out-1\n");
    assert.equal(out1.hasMore, true);
    const out2 = log.read(out1.nextCursor, 64, "stdout");
    assert.equal(out2.text, "out-2\n");
    assert.equal(out2.hasMore, false);
    assert.equal(out2.nextCursor, log.endOffset);

    const err = log.read(0, 64, "stderr");
    assert.equal(err.text, "err-1\nerr-2\n");
    assert.equal(err.hasMore, false);

    assert.throws(() => log.read(-1, 10), /non-negative/);
    assert.throws(() => log.read(log.endOffset + 1, 10), /past end of log/);
  });
});

describe("ProcessManager", () => {
  let tmp;
  let workspace;

  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "latch-proc-unit-"));
    workspace = path.join(tmp, "workspace");
    fs.mkdirSync(path.join(workspace, "sub"), { recursive: true });
    fs.writeFileSync(path.join(workspace, "not-a-dir.txt"), "hi");
  });

  after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test("strips server secrets from env and resolves cwd like run_shell", async () => {
    const fakeEnv = {
      ...process.env,
      ADMIN_PASSPHRASE: "secret-passphrase",
      ADMIN_TOTP_SECRET: "JBSWY3DPEHPK3PXP",
      JWT_SECRET: "secret-jwt-key-value",
      OAUTH_CLIENT_SECRET: "secret-oauth",
      NODE_ENV: "production",
      PORT: "8787",
      HOST: "0.0.0.0",
      LATCH_SAFE_TEST_VAR: "visible-value",
    };
    const mgr = new ProcessManager({ workspaceDir: workspace, env: fakeEnv, cleanupIntervalMs: 0 });
    try {
      const checks = STRIPPED_ENV.map((k) => `\${${k}:-unset}`).join("|");
      const info = await mgr.start({
        command: `pwd; echo "${checks}|\${LATCH_SAFE_TEST_VAR:-unset}"`,
      });
      const { output, last: finalRes } = await drainUntilFinished(mgr, info.id);
      assert.equal(finalRes.process.status, "exited");
      assert.equal(finalRes.process.exitCode, 0);
      assert.match(output, new RegExp(fs.realpathSync(workspace).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
      assert.match(output, /unset\|unset\|unset\|unset\|unset\|unset\|unset\|visible-value/);

      // Relative cwd resolves against workspaceDir.
      const sub = await mgr.start({ command: "pwd", cwd: "sub" });
      const { output: subOut } = await drainUntilFinished(mgr, sub.id);
      assert.match(subOut.trim(), /\/sub$/);

      // Missing or non-directory cwd fails immediately before spawning.
      await assert.rejects(() => mgr.start({ command: "echo nope", cwd: "does-not-exist" }), /ENOENT/);
      await assert.rejects(() => mgr.start({ command: "echo nope", cwd: "not-a-dir.txt" }), /not a directory/);
    } finally {
      await mgr.dispose({ force: true });
    }
  });

  test("supports incremental waitMs reads, stream filtering, and bounded log eviction", async () => {
    const mgr = new ProcessManager({
      workspaceDir: workspace,
      maxLogBytes: 256,
      cleanupIntervalMs: 0,
    });
    try {
      const p = await mgr.start({
        command: 'echo "out-one"; sleep 0.15; echo "err-one" >&2; sleep 0.15; echo "out-two"',
      });

      const t0 = Date.now();
      const r1 = await mgr.read({ processId: p.id, cursor: 0, stream: "combined", waitMs: 5000 });
      assert.ok(r1.text.includes("out-one") || r1.bytesReturned > 0);
      assert.ok(Date.now() - t0 < 2500, "waitMs should return promptly when output arrives");

      // Drain until finished.
      let cursor = r1.nextCursor;
      let combined = r1.text;
      let status = r1.process.status;
      for (let i = 0; i < 20 && (status === "running" || status === "stopping"); i++) {
        const next = await mgr.read({ processId: p.id, cursor, stream: "combined", waitMs: 2000 });
        combined += next.text;
        cursor = next.nextCursor;
        status = next.process.status;
      }
      assert.equal(status, "exited");
      assert.ok(combined.includes("out-one"));
      assert.ok(combined.includes("err-one"));
      assert.ok(combined.includes("out-two"));

      const onlyStdErr = await mgr.read({ processId: p.id, cursor: 0, stream: "stderr" });
      assert.equal(onlyStdErr.text, "err-one\n");
      const onlyStdOut = await mgr.read({ processId: p.id, cursor: 0, stream: "stdout" });
      assert.equal(onlyStdOut.text, "out-one\nout-two\n");

      // Bounded log eviction under noisy output.
      const noisy = await mgr.start({
        command: "head -c 2000 /dev/zero | tr '\\0' 'A'; echo FINAL_TAIL",
      });
      await drainUntilFinished(mgr, noisy.id);
      const tailRead = await mgr.read({ processId: noisy.id, cursor: 0 });
      assert.equal(tailRead.process.status, "exited");
      assert.ok(tailRead.process.retainedBytes <= 256);
      assert.ok(tailRead.droppedBytes > 1500);
      assert.equal(tailRead.effectiveCursor, tailRead.droppedBytes);
      assert.match(tailRead.text, /FINAL_TAIL/);
    } finally {
      await mgr.dispose({ force: true });
    }
  });

  test("cancels entire process group, escalates SIGTERM->SIGKILL, and supports force/idempotent stop", async () => {
    const mgr = new ProcessManager({
      workspaceDir: workspace,
      defaultKillGraceMs: 150,
      settleGraceMs: 300,
      cleanupIntervalMs: 0,
    });
    try {
      // 1. Process spawning a grandchild sleep: stopping kills both parent and grandchild.
      const tree = await mgr.start({
        command: 'sleep 30 & child=$!; echo "CHILD_PID=$child"; wait',
      });
      let childPid = null;
      let cursor = 0;
      for (let i = 0; i < 20 && childPid === null; i++) {
        const r = await mgr.read({ processId: tree.id, cursor, waitMs: 2000 });
        cursor = r.nextCursor;
        const m = /CHILD_PID=(\d+)/.exec(r.text);
        if (m) childPid = Number(m[1]);
      }
      assert.ok(childPid && Number.isInteger(childPid), "grandchild pid should be captured");
      assert.equal(isPidAlive(childPid), true, "grandchild should be alive before stop");

      const stopped = await mgr.stop({ processId: tree.id });
      assert.equal(stopped.alreadyFinished, false);
      assert.equal(stopped.process.status, "stopped");
      assert.equal(stopped.removed, false);
      assert.equal(await waitForPidDead(childPid), true, "grandchild must be killed with process group");

      // Idempotent second stop, then stop with remove=true.
      const again = await mgr.stop({ processId: tree.id });
      assert.equal(again.alreadyFinished, true);
      assert.equal(again.removed, false);

      const removed = await mgr.stop({ processId: tree.id, remove: true });
      assert.equal(removed.alreadyFinished, true);
      assert.equal(removed.removed, true);
      await assert.rejects(() => mgr.read({ processId: tree.id }), /Process not found/);

      // 2. SIGTERM-ignoring process escalates to SIGKILL after graceMs.
      const stubborn = await mgr.start({
        command: 'trap "" TERM; echo READY; sleep 30',
      });
      let ready = false;
      cursor = 0;
      for (let i = 0; i < 20 && !ready; i++) {
        const r = await mgr.read({ processId: stubborn.id, cursor, waitMs: 2000 });
        cursor = r.nextCursor;
        if (r.text.includes("READY")) ready = true;
      }
      assert.equal(ready, true);
      const tStart = Date.now();
      const killed = await mgr.stop({ processId: stubborn.id, graceMs: 150 });
      assert.equal(killed.process.status, "stopped");
      assert.equal(killed.process.signal, "SIGKILL");
      assert.ok(Date.now() - tStart >= 100, "should wait for graceMs before SIGKILL");

      // 3. force=true sends SIGKILL immediately.
      const forced = await mgr.start({
        command: 'trap "" TERM; echo READY; sleep 30',
      });
      ready = false;
      cursor = 0;
      for (let i = 0; i < 20 && !ready; i++) {
        const r = await mgr.read({ processId: forced.id, cursor, waitMs: 2000 });
        cursor = r.nextCursor;
        if (r.text.includes("READY")) ready = true;
      }
      assert.equal(ready, true);
      const forceStop = await mgr.stop({ processId: forced.id, force: true });
      assert.equal(forceStop.process.status, "stopped");
      assert.equal(forceStop.process.signal, "SIGKILL");
    } finally {
      await mgr.dispose({ force: true });
    }
  });

  test("enforces concurrency limits, maxTotalProcesses eviction, runtime timeout, and TTL cleanup", async () => {
    let fakeNow = 1_700_000_000_000;
    const mgr = new ProcessManager({
      workspaceDir: workspace,
      maxRunningProcesses: 2,
      maxTotalProcesses: 3,
      finishedTtlMs: 1000,
      defaultKillGraceMs: 100,
      cleanupIntervalMs: 0,
      now: () => fakeNow,
    });
    try {
      // Concurrency limit = 2
      const p1 = await mgr.start({ command: "sleep 30", name: "p1" });
      const p2 = await mgr.start({ command: "sleep 30", name: "p2" });
      await assert.rejects(() => mgr.start({ command: "sleep 30" }), /Maximum concurrent background processes \(2\)/);

      // Stop p1 -> slot opens
      await mgr.stop({ processId: p1.id, force: true });
      fakeNow += 100;
      const p3 = await mgr.start({ command: "echo done-3", name: "p3" });
      const { last: last3 } = await drainUntilFinished(mgr, p3.id);
      assert.equal(last3.process.status, "exited");
      assert.equal(mgr.list().totalCount, 3); // p1 (stopped), p2 (running), p3 (exited)

      // Starting p4 when maxTotalProcesses=3 evicts oldest finished (p1), keeps p2 (running) and p3.
      fakeNow += 100;
      const p4 = await mgr.start({ command: "echo done-4", name: "p4" });
      const { last: last4 } = await drainUntilFinished(mgr, p4.id);
      assert.equal(last4.process.status, "exited");
      const listed = mgr.list();
      assert.equal(listed.totalCount, 3);
      assert.deepEqual(
        listed.processes.map((p) => p.name).sort(),
        ["p2", "p3", "p4"],
      );

      // TTL cleanup removes expired finished processes (p3, p4) while retaining running p2.
      fakeNow += 2000;
      const removedCount = mgr.cleanup();
      assert.equal(removedCount, 2);
      const afterTtl = mgr.list();
      assert.equal(afterTtl.totalCount, 1);
      assert.equal(afterTtl.processes[0].id, p2.id);

      // Runtime timeout auto-terminates process and its group.
      const timed = await mgr.start({
        command: 'sleep 30 & echo "GRAND=$!"; wait',
        timeoutMs: 250,
      });
      let grandPid = null;
      let cursor = 0;
      let tStatus = timed.status;
      for (let i = 0; i < 20 && (tStatus === "running" || tStatus === "stopping"); i++) {
        const r = await mgr.read({ processId: timed.id, cursor, waitMs: 2000 });
        cursor = r.nextCursor;
        const m = /GRAND=(\d+)/.exec(r.text);
        if (m) grandPid = Number(m[1]);
        tStatus = r.process.status;
      }
      assert.equal(tStatus, "timed_out");
      if (grandPid) {
        assert.equal(await waitForPidDead(grandPid), true, "timed out process group grandchild must be dead");
      }
    } finally {
      await mgr.dispose({ force: true });
    }
  });

  test("dispose stops active process groups and rejects further starts; force escalates in-flight stop", async () => {
    const mgr = new ProcessManager({
      workspaceDir: workspace,
      defaultKillGraceMs: 5000,
      cleanupIntervalMs: 0,
    });
    const stubborn = await mgr.start({
      command: 'trap "" TERM; echo READY; sleep 30',
    });
    let cursor = 0;
    for (let i = 0; i < 20; i++) {
      const r = await mgr.read({ processId: stubborn.id, cursor, waitMs: 2000 });
      cursor = r.nextCursor;
      if (r.text.includes("READY")) break;
    }

    // Start a graceful stop with long 5s grace, then escalate immediately with force=true.
    const t0 = Date.now();
    const graceful = mgr.stop({ processId: stubborn.id, graceMs: 5000 });
    await new Promise((r) => setTimeout(r, 40));
    const escalated = mgr.stop({ processId: stubborn.id, force: true });
    const [r1, r2] = await Promise.all([graceful, escalated]);
    assert.ok(Date.now() - t0 < 2000, "force=true should escalate without waiting full 5s grace");
    assert.equal(r1.process.status, "stopped");
    assert.equal(r2.process.status, "stopped");

    // dispose() stops running child process group and blocks future start() calls.
    const bg = await mgr.start({ command: 'sleep 30 & echo "BG=$!"; wait' });
    let bgPid = null;
    cursor = 0;
    for (let i = 0; i < 20 && bgPid === null; i++) {
      const r = await mgr.read({ processId: bg.id, cursor, waitMs: 2000 });
      cursor = r.nextCursor;
      const m = /BG=(\d+)/.exec(r.text);
      if (m) bgPid = Number(m[1]);
    }
    assert.ok(bgPid);
    await mgr.dispose();
    assert.equal(await waitForPidDead(bgPid), true, "dispose must terminate running process groups");
    await assert.rejects(() => mgr.start({ command: "echo nope" }), /shut down/);
  });
});

describe("MCP background process tools end-to-end", () => {
  const PASSPHRASE = "correct horse battery staple";
  const REDIRECT_URI = "http://localhost:53683/callback";
  let tmp;
  let workspace;
  let server;
  let base;
  let accessToken;

  const form = (obj) => new URLSearchParams(obj).toString();
  const b64url = (buf) => buf.toString("base64url");

  async function rpc(method, params, id = 1) {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    assert.equal(res.status, 200, `rpc ${method} status`);
    return res.json();
  }

  async function callTool(name, args = {}) {
    const body = await rpc("tools/call", { name, arguments: args });
    assert.ok(body.result, `tools/call ${name} returned result: ${JSON.stringify(body)}`);
    return { text: body.result.content.map((c) => c.text).join(""), isError: body.result.isError === true };
  }

  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "latch-proc-e2e-"));
    workspace = path.join(tmp, "workspace");
    fs.mkdirSync(path.join(workspace, "nested"), { recursive: true });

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

    // Mint OAuth token via PKCE flow.
    const reg = await (
      await fetch(`${base}/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: "none" }),
      })
    ).json();
    const verifier = b64url(randomBytes(32));
    const challenge = b64url(createHash("sha256").update(verifier).digest());
    const authRes = await fetch(`${base}/authorize`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form({
        response_type: "code",
        client_id: reg.client_id,
        redirect_uri: REDIRECT_URI,
        code_challenge: challenge,
        code_challenge_method: "S256",
        state: "s",
        resource: `${base}/mcp`,
        passphrase: PASSPHRASE,
      }),
    });
    const code = new URL(authRes.headers.get("location")).searchParams.get("code");
    const tok = await (
      await fetch(`${base}/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: form({
          grant_type: "authorization_code",
          code,
          redirect_uri: REDIRECT_URI,
          client_id: reg.client_id,
          code_verifier: verifier,
        }),
      })
    ).json();
    accessToken = tok.access_token;
    assert.ok(accessToken);
  });

  after(async () => {
    await new Promise((r) => server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test("full start_process -> list_processes -> read_process -> stop_process lifecycle preserves run_shell", async () => {
    // Start a background job in nested cwd that emits multiple chunks and stays alive.
    const started = await callTool("start_process", {
      name: "demo-bg",
      cwd: "nested",
      command: 'pwd; echo "[${ADMIN_PASSPHRASE:-unset}][${JWT_SECRET:-unset}][${NODE_ENV:-unset}]"; echo "line-1"; echo "err-1" >&2; sleep 30',
    });
    assert.equal(started.isError, false, started.text);
    const startMeta = parseKv(started.text);
    assert.match(startMeta.process_id, /^proc_[0-9a-f]{12}$/);
    assert.equal(startMeta.status, "running");
    assert.equal(startMeta.name, "demo-bg");
    assert.match(startMeta.cwd, /\/nested$/);

    // Synchronous run_shell continues to work normally while background process runs.
    const syncRes = await callTool("run_shell", { command: "echo sync-ok" });
    assert.equal(syncRes.isError, false);
    assert.match(syncRes.text, /exit_code: 0[\s\S]*sync-ok/);

    // list_processes shows our running job across stateless HTTP requests.
    const listed = await callTool("list_processes", { status: "running" });
    assert.equal(listed.isError, false);
    assert.match(listed.text, new RegExp(`${startMeta.process_id} \\[running\\]`));
    assert.match(listed.text, /name="demo-bg"/);

    // Paginated read_process with small max_bytes + wait_ms.
    let cursor = 0;
    let output = "";
    for (let i = 0; i < 30; i++) {
      const page = await callTool("read_process", {
        process_id: startMeta.process_id,
        cursor,
        max_bytes: 24,
        wait_ms: 2000,
      });
      assert.equal(page.isError, false, page.text);
      const meta = parseKv(page.text);
      const sepIdx = page.text.indexOf("--- output ---\n");
      if (sepIdx >= 0) output += page.text.slice(sepIdx + "--- output ---\n".length);
      cursor = Number(meta.next_cursor);
      if (output.includes("err-1") && meta.has_more === "false") break;
    }
    assert.match(output, /\/nested/);
    assert.match(output, /\[unset\]\[unset\]\[unset\]/);
    assert.match(output, /line-1/);
    assert.match(output, /err-1/);

    // Invalid cursor past end returns error.
    const badCursor = await callTool("read_process", { process_id: startMeta.process_id, cursor: 999999 });
    assert.equal(badCursor.isError, true);
    assert.match(badCursor.text, /past end of log/);

    // stop_process terminates process cleanly; record remains readable until removed.
    const stopped = await callTool("stop_process", { process_id: startMeta.process_id });
    assert.equal(stopped.isError, false, stopped.text);
    const stopMeta = parseKv(stopped.text);
    assert.equal(stopMeta.status, "stopped");
    assert.equal(stopMeta.already_finished, "false");
    assert.equal(stopMeta.removed, "false");

    const afterStopRead = await callTool("read_process", { process_id: startMeta.process_id, cursor });
    assert.equal(afterStopRead.isError, false);
    assert.equal(parseKv(afterStopRead.text).status, "stopped");

    const finishedList = await callTool("list_processes", { status: "finished" });
    assert.equal(finishedList.isError, false);
    assert.match(finishedList.text, new RegExp(`${startMeta.process_id} \\[stopped\\]`));

    // Remove finished record via stop_process(remove=true).
    const removed = await callTool("stop_process", { process_id: startMeta.process_id, remove: true });
    assert.equal(removed.isError, false);
    assert.equal(parseKv(removed.text).removed, "true");

    const missing = await callTool("read_process", { process_id: startMeta.process_id });
    assert.equal(missing.isError, true);
    assert.match(missing.text, /Process not found/);
  });
});
