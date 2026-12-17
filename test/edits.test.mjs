// Safe-editing tests (unit + MCP end-to-end) against dist/. Run with: npm run build && node --test test/edits.test.mjs
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { createApp } from "../dist/app.js";
import { loadConfig } from "../dist/config.js";
import {
  atomicWrite,
  EditHistory,
  executeEditBatch,
  executeUndoEdit,
  generateUnifiedDiff,
  hashContent,
  normalizeExpectedHash,
  writeFilesWithRestore,
} from "../dist/edits.js";

const PASSPHRASE = "correct horse battery staple";
const REDIRECT_URI = "http://localhost:53682/callback";

const sha256 = (s) => createHash("sha256").update(s, "utf8").digest("hex");
const form = (obj) => new URLSearchParams(obj).toString();
const b64url = (buf) => buf.toString("base64url");

describe("safe editing unit tests (dist/edits.js)", () => {
  let tmp;

  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "latch-edits-unit-"));
  });

  after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test("hashContent and normalizeExpectedHash handle raw, uppercase, and sha256:-prefixed digests", () => {
    const h = hashContent("hello\n");
    assert.equal(h, sha256("hello\n"));
    assert.equal(normalizeExpectedHash(h), h);
    assert.equal(normalizeExpectedHash(`SHA256: ${h.toUpperCase()} `), h);
  });

  test("writeFilesWithRestore restores earlier files on partial write failure and skips remaining files", async () => {
    const f1 = path.join(tmp, "p1.txt");
    const f2 = path.join(tmp, "p2.txt");
    const f3 = path.join(tmp, "p3.txt");
    fs.writeFileSync(f1, "orig-1\n");
    fs.writeFileSync(f2, "orig-2\n");
    fs.writeFileSync(f3, "orig-3\n");

    const calls = [];
    const flakyWrite = async (file, content) => {
      calls.push(file);
      if (file === f2 && content === "new-2\n") {
        const err = new Error("simulated disk full");
        err.code = "ENOSPC";
        throw err;
      }
      await atomicWrite(file, content);
    };

    const res = await writeFilesWithRestore(
      [
        { file: f1, beforeContent: "orig-1\n", afterContent: "new-1\n" },
        { file: f2, beforeContent: "orig-2\n", afterContent: "new-2\n" },
        { file: f3, beforeContent: "orig-3\n", afterContent: "new-3\n" },
      ],
      flakyWrite,
    );

    assert.equal(res.ok, false);
    assert.equal(res.failedFile, f2);
    assert.match(res.writeError, /ENOSPC/);
    assert.deepEqual(res.restoredFiles, [f1]);
    assert.deepEqual(res.restoreErrors, []);
    assert.ok(!calls.includes(f3), "file 3 must not be written after file 2 fails");
    assert.equal(fs.readFileSync(f1, "utf8"), "orig-1\n");
    assert.equal(fs.readFileSync(f2, "utf8"), "orig-2\n");
    assert.equal(fs.readFileSync(f3, "utf8"), "orig-3\n");
  });

  test("writeFilesWithRestore reports restore errors explicitly if rollback write also fails", async () => {
    const f1 = path.join(tmp, "r1.txt");
    const f2 = path.join(tmp, "r2.txt");
    fs.writeFileSync(f1, "orig-1\n");
    fs.writeFileSync(f2, "orig-2\n");

    const doubleFailWrite = async (file, content) => {
      if (file === f2) throw Object.assign(new Error("write fail"), { code: "EIO" });
      if (file === f1 && content === "orig-1\n") throw Object.assign(new Error("restore fail"), { code: "EROFS" });
      await atomicWrite(file, content);
    };

    const res = await writeFilesWithRestore(
      [
        { file: f1, beforeContent: "orig-1\n", afterContent: "new-1\n" },
        { file: f2, beforeContent: "orig-2\n", afterContent: "new-2\n" },
      ],
      doubleFailWrite,
    );

    assert.equal(res.ok, false);
    assert.deepEqual(res.restoredFiles, []);
    assert.equal(res.restoreErrors.length, 1);
    assert.equal(res.restoreErrors[0].file, f1);
    assert.match(res.restoreErrors[0].error, /EROFS/);
  });

  test("writeFilesWithRestore removes newly created file if beforeContent is null and later write fails", async () => {
    const f1 = path.join(tmp, "new1.txt");
    const f2 = path.join(tmp, "new2.txt");
    const failSecond = async (file, content) => {
      if (file === f2) throw new Error("boom");
      await atomicWrite(file, content);
    };
    const res = await writeFilesWithRestore(
      [
        { file: f1, beforeContent: null, afterContent: "created\n" },
        { file: f2, beforeContent: null, afterContent: "created-2\n" },
      ],
      failSecond,
    );
    assert.equal(res.ok, false);
    assert.equal(fs.existsSync(f1), false);
    assert.deepEqual(res.restoredFiles, [f1]);
  });

  test("EditHistory bounds entries by count and byte size and reclaims bytes on undo", () => {
    const byCount = new EditHistory({ maxEntries: 2, maxBytes: 10_000 });
    const mkFile = (name, before, after) => ({
      file: path.join(tmp, name),
      beforeContent: before,
      afterContent: after,
      beforeHash: hashContent(before),
      afterHash: hashContent(after),
    });

    const e1 = byCount.record({ tool: "edit_files", editCount: 1, files: [mkFile("a", "1", "2")] }).entry;
    const e2 = byCount.record({ tool: "edit_files", editCount: 1, files: [mkFile("a", "2", "3")] }).entry;
    const e3 = byCount.record({ tool: "edit_files", editCount: 1, files: [mkFile("a", "3", "4")] }).entry;
    assert.equal(byCount.stats().activeEntries, 2);
    assert.equal(byCount.findTarget({ editId: e1.id }).ok, false);
    assert.equal(byCount.findTarget({ editId: e2.id }).ok, true);
    assert.equal(byCount.findTarget({ editId: e3.id }).ok, true);

    byCount.markUndone(e3.id);
    assert.equal(byCount.stats().activeEntries, 1);
    const repeat = byCount.findTarget({ editId: e3.id });
    assert.equal(repeat.ok, false);
    assert.match(repeat.error, /already been undone/);

    // Byte-bounded eviction & oversized entry skip
    const byBytes = new EditHistory({ maxEntries: 10, maxBytes: 100 });
    const b1 = byBytes.record({ tool: "edit_file", editCount: 1, files: [mkFile("b", "x".repeat(30), "y".repeat(30))] });
    assert.ok(b1.entry);
    assert.equal(byBytes.stats().totalBytes, 60);

    // Adding another 60-byte entry evicts b1 to stay <= 100 bytes
    const b2 = byBytes.record({ tool: "edit_file", editCount: 1, files: [mkFile("b", "y".repeat(30), "z".repeat(30))] });
    assert.ok(b2.entry);
    assert.equal(byBytes.stats().activeEntries, 1);
    assert.equal(byBytes.stats().totalBytes, 60);
    assert.equal(byBytes.findTarget({ editId: b1.entry.id }).ok, false);

    // Entry > maxBytes is skipped without wiping b2
    const huge = byBytes.record({ tool: "edit_file", editCount: 1, files: [mkFile("b", "a".repeat(80), "b".repeat(80))] });
    assert.equal(huge.entry, undefined);
    assert.match(huge.skippedReason ?? "", /exceeds history byte limit/);
    assert.equal(byBytes.stats().activeEntries, 1);
    assert.equal(byBytes.findTarget({ editId: b2.entry.id }).ok, true);
  });

  test("generateUnifiedDiff works with git diff --no-index, diff -u fallback, and enforces maxBytes cap", async () => {
    const file = path.join(tmp, "src/sample.ts");
    const before = "line1\nline2\nline3\n";
    const after = "line1\nLINE_TWO\nline3\n";

    // With git
    const gitRes = await generateUnifiedDiff([{ file, beforeContent: before, afterContent: after }], {
      workspaceDir: tmp,
      gitBin: "git",
    });
    assert.equal(gitRes.truncated, false);
    assert.match(gitRes.diff, /^--- a\/src\/sample\.ts\n\+\+\+ b\/src\/sample\.ts\n@@ /);
    assert.match(gitRes.diff, /\n-line2\n\+LINE_TWO\n/);

    // Fallback with diff -u (no gitBin)
    const fallbackRes = await generateUnifiedDiff([{ file, beforeContent: before, afterContent: after }], {
      workspaceDir: tmp,
      diffBin: "diff",
    });
    assert.match(fallbackRes.diff, /^--- a\/src\/sample\.ts\n\+\+\+ b\/src\/sample\.ts\n@@ /);
    assert.match(fallbackRes.diff, /\n-line2\n\+LINE_TWO\n/);

    // Unchanged content yields empty diff
    const noopRes = await generateUnifiedDiff([{ file, beforeContent: before, afterContent: before }], {
      workspaceDir: tmp,
      gitBin: "git",
    });
    assert.equal(noopRes.diff, "");

    // Truncation cap
    const bigBefore = Array.from({ length: 200 }, (_, i) => `old-line-${i}`).join("\n") + "\n";
    const bigAfter = Array.from({ length: 200 }, (_, i) => `new-line-${i}`).join("\n") + "\n";
    const capped = await generateUnifiedDiff([{ file, beforeContent: bigBefore, afterContent: bigAfter }], {
      workspaceDir: tmp,
      gitBin: "git",
      maxBytes: 300,
    });
    assert.equal(capped.truncated, true);
    assert.match(capped.diff, /diff truncated at 300 bytes/);
  });

  test("executeEditBatch restores on injected partial write failure and rolls back if verify throws", async () => {
    const ws = fs.mkdtempSync(path.join(tmp, "batch-"));
    const a = path.join(ws, "a.txt");
    const b = path.join(ws, "b.txt");
    fs.writeFileSync(a, "a=1\n");
    fs.writeFileSync(b, "b=1\n");

    const history = new EditHistory();
    const partialRes = await executeEditBatch(
      {
        edits: [
          { path: "a.txt", old_str: "a=1", new_str: "a=2" },
          { path: "b.txt", old_str: "b=1", new_str: "b=2" },
        ],
      },
      {
        workspaceDir: ws,
        history,
        runVerify: async () => ({ exitCode: 0, signal: null, timedOut: false, formatted: "exit_code: 0" }),
        writeFile: async (file, content) => {
          if (file === b && content === "b=2\n") {
            throw Object.assign(new Error("permission denied"), { code: "EACCES" });
          }
          await atomicWrite(file, content);
        },
      },
    );

    assert.equal(partialRes.isError, true);
    assert.match(partialRes.text, /restored 1 previously written file/);
    assert.equal(fs.readFileSync(a, "utf8"), "a=1\n");
    assert.equal(fs.readFileSync(b, "utf8"), "b=1\n");
    assert.equal(history.stats().activeEntries, 0);

    // If verify throws (e.g. bad cwd) and rollback_on_failure=true, files roll back
    const verifyThrowRes = await executeEditBatch(
      {
        edits: [{ path: "a.txt", old_str: "a=1", new_str: "a=9" }],
        rollback_on_failure: true,
        verify: { command: "true" },
      },
      {
        workspaceDir: ws,
        history,
        runVerify: async () => {
          throw Object.assign(new Error("bad cwd"), { code: "ENOENT" });
        },
      },
    );
    assert.equal(verifyThrowRes.isError, true);
    assert.match(verifyThrowRes.text, /rolled back 1 edit across 1 file/);
    assert.match(verifyThrowRes.text, /ENOENT/);
    assert.equal(fs.readFileSync(a, "utf8"), "a=1\n");
    assert.equal(history.stats().activeEntries, 0);
  });

  test("executeUndoEdit handles partial write failure without marking entry undone", async () => {
    const ws = fs.mkdtempSync(path.join(tmp, "undo-fail-"));
    const a = path.join(ws, "a.txt");
    const b = path.join(ws, "b.txt");
    fs.writeFileSync(a, "a=1\n");
    fs.writeFileSync(b, "b=1\n");
    const history = new EditHistory();

    const applyRes = await executeEditBatch(
      {
        edits: [
          { path: "a.txt", old_str: "a=1", new_str: "a=2" },
          { path: "b.txt", old_str: "b=1", new_str: "b=2" },
        ],
      },
      {
        workspaceDir: ws,
        history,
        runVerify: async () => ({ exitCode: 0, signal: null, timedOut: false, formatted: "exit_code: 0" }),
      },
    );
    assert.equal(applyRes.isError, false);

    const undoFail = await executeUndoEdit(
      {},
      {
        workspaceDir: ws,
        history,
        writeFile: async (file, content) => {
          if (file === b && content === "b=1\n") throw Object.assign(new Error("io error"), { code: "EIO" });
          await atomicWrite(file, content);
        },
      },
    );
    assert.equal(undoFail.isError, true);
    assert.match(undoFail.text, /restored 1 previously written file/);
    assert.equal(fs.readFileSync(a, "utf8"), "a=2\n");
    assert.equal(fs.readFileSync(b, "utf8"), "b=2\n");
    assert.equal(history.stats().activeEntries, 1, "entry stays active so undo can be retried");
  });
});

describe("safe editing MCP end-to-end", () => {
  let tmp;
  let workspace;
  let server;
  let base;
  let token;

  async function rpc(method, params, id = 1) {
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

  async function callTool(name, args) {
    const body = await rpc("tools/call", { name, arguments: args });
    assert.ok(body.result, `tools/call ${name} returned result: ${JSON.stringify(body)}`);
    return { text: body.result.content.map((c) => c.text).join(""), isError: body.result.isError === true };
  }

  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "latch-edits-e2e-"));
    workspace = path.join(tmp, "workspace");
    fs.mkdirSync(workspace);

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

    // Mint an access token via OAuth PKCE
    const reg = await (
      await fetch(`${base}/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_name: "edits-test", redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: "none" }),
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
        state: "s1",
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
    token = tok.access_token;
  });

  after(async () => {
    await new Promise((r) => server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test("read_file exposes sha256 digest usable as expected_hash", async () => {
    const content = "alpha\nbeta\ngamma\n";
    await callTool("write_file", { path: "hash.txt", content });
    const read = await callTool("read_file", { path: "hash.txt" });
    assert.equal(read.isError, false);
    const match = read.text.match(/sha256:([0-9a-f]{64})/);
    assert.ok(match, `expected sha256 in read_file footer: ${read.text}`);
    assert.equal(match[1], sha256(content));
  });

  test("edit_files dry_run validates without modifying files, skips verify, and supports return_diff", async () => {
    await callTool("write_file", { path: "dry/a.ts", content: "export const x = 1;\nexport const y = 2;\n" });
    await callTool("write_file", { path: "dry/b.ts", content: "export const z = 3;\n" });

    const dry = await callTool("edit_files", {
      edits: [
        { path: "dry/a.ts", old_str: "x = 1", new_str: "x = 100" },
        { path: "dry/b.ts", old_str: "z = 3", new_str: "z = 300" },
      ],
      dry_run: true,
      return_diff: true,
      verify: { command: "touch should-not-exist.flag" },
    });

    assert.equal(dry.isError, false);
    assert.match(dry.text, /Dry run: validated 2 edits across 2 files \(0 files modified\)/);
    assert.match(dry.text, /verify: skipped \(dry_run\)/);
    assert.match(dry.text, /--- diff ---/);
    assert.match(dry.text, /--- a\/dry\/a\.ts\n\+\+\+ b\/dry\/a\.ts/);
    assert.match(dry.text, /-export const x = 1;\n\+export const x = 100;/);
    assert.match(dry.text, /--- a\/dry\/b\.ts\n\+\+\+ b\/dry\/b\.ts/);
    assert.match(dry.text, /-export const z = 3;\n\+export const z = 300;/);

    // Neither file modified, verify command not executed
    assert.equal(fs.readFileSync(path.join(workspace, "dry/a.ts"), "utf8"), "export const x = 1;\nexport const y = 2;\n");
    assert.equal(fs.readFileSync(path.join(workspace, "dry/b.ts"), "utf8"), "export const z = 3;\n");
    assert.equal(fs.existsSync(path.join(workspace, "should-not-exist.flag")), false);

    // dry_run still fails on bad edit
    const badDry = await callTool("edit_files", {
      edits: [{ path: "dry/a.ts", old_str: "missing", new_str: "nope" }],
      dry_run: true,
    });
    assert.equal(badDry.isError, true);
    assert.match(badDry.text, /0 files modified/);
  });

  test("edit_files return_diff defaults to false and emits unified diff when true", async () => {
    await callTool("write_file", { path: "diff/file.txt", content: "one\ntwo\nthree\n" });

    const noDiff = await callTool("edit_files", {
      edits: [{ path: "diff/file.txt", old_str: "two", new_str: "TWO" }],
    });
    assert.equal(noDiff.isError, false);
    assert.doesNotMatch(noDiff.text, /--- diff ---/);

    const withDiff = await callTool("edit_files", {
      edits: [{ path: "diff/file.txt", old_str: "TWO", new_str: "2" }],
      return_diff: true,
    });
    assert.equal(withDiff.isError, false);
    assert.match(withDiff.text, /--- diff ---/);
    assert.match(withDiff.text, /--- a\/diff\/file\.txt\n\+\+\+ b\/diff\/file\.txt/);
    assert.match(withDiff.text, /-TWO\n\+2/);
  });

  test("expected_hash per edit, expected_hashes per file, and edit_file expected_hash guard stale writes", async () => {
    const aOrig = "const a = 1;\nconst b = 2;\n";
    const bOrig = "const c = 3;\n";
    await callTool("write_file", { path: "hashes/a.ts", content: aOrig });
    await callTool("write_file", { path: "hashes/b.ts", content: bOrig });
    const aHash = sha256(aOrig);
    const bHash = sha256(bOrig);
    const badHash = "0".repeat(64);

    // Mismatched per-edit expected_hash aborts entire batch (0 files modified)
    const badPerEdit = await callTool("edit_files", {
      edits: [
        { path: "hashes/a.ts", old_str: "a = 1", new_str: "a = 9", expected_hash: aHash },
        { path: "hashes/b.ts", old_str: "c = 3", new_str: "c = 9", expected_hash: badHash },
      ],
    });
    assert.equal(badPerEdit.isError, true);
    assert.match(badPerEdit.text, /0 files modified/);
    assert.match(badPerEdit.text, /expected_hash mismatch/);
    assert.equal(fs.readFileSync(path.join(workspace, "hashes/a.ts"), "utf8"), aOrig);
    assert.equal(fs.readFileSync(path.join(workspace, "hashes/b.ts"), "utf8"), bOrig);

    // Mismatched top-level expected_hashes aborts entire batch
    const badPerFile = await callTool("edit_files", {
      edits: [{ path: "hashes/a.ts", old_str: "a = 1", new_str: "a = 9" }],
      expected_hashes: { "hashes/a.ts": badHash },
    });
    assert.equal(badPerFile.isError, true);
    assert.match(badPerFile.text, /expected_hash mismatch/);
    assert.equal(fs.readFileSync(path.join(workspace, "hashes/a.ts"), "utf8"), aOrig);

    // Matching per-edit + per-file expected_hash (including sha256: prefix and multiple edits to same file) succeeds
    const good = await callTool("edit_files", {
      edits: [
        { path: "hashes/a.ts", old_str: "a = 1", new_str: "a = 10", expected_hash: `sha256:${aHash}` },
        { path: "hashes/a.ts", old_str: "b = 2", new_str: "b = 20", expected_hash: aHash },
      ],
      expected_hashes: { "hashes/b.ts": bHash },
    });
    assert.equal(good.isError, false);
    const aAfter = "const a = 10;\nconst b = 20;\n";
    assert.equal(fs.readFileSync(path.join(workspace, "hashes/a.ts"), "utf8"), aAfter);
    assert.match(good.text, new RegExp(sha256(aAfter)));

    // Single edit_file expected_hash mismatch aborts, matching succeeds
    const efBad = await callTool("edit_file", {
      path: "hashes/a.ts",
      old_str: "a = 10",
      new_str: "a = 11",
      expected_hash: aHash, // stale!
    });
    assert.equal(efBad.isError, true);
    assert.match(efBad.text, /expected_hash mismatch/);
    assert.equal(fs.readFileSync(path.join(workspace, "hashes/a.ts"), "utf8"), aAfter);

    const efGood = await callTool("edit_file", {
      path: "hashes/a.ts",
      old_str: "a = 10",
      new_str: "a = 11",
      expected_hash: sha256(aAfter),
    });
    assert.equal(efGood.isError, false);
    assert.equal(fs.readFileSync(path.join(workspace, "hashes/a.ts"), "utf8"), "const a = 11;\nconst b = 20;\n");
  });

  test("rollback preserves changes made during verification and restores unaffected files", async () => {
    const paths = ["changed.txt", "unchanged.txt"];
    for (const file of paths) await callTool("write_file", { path: file, content: "original" });
    const result = await callTool("edit_files", {
      edits: paths.map(path => ({ path, old_str: "original", new_str: "edited" })),
      verify: { command: "printf newer > changed.txt && exit 1" },
      rollback_on_failure: true,
    });
    assert.equal(result.isError, true);
    assert.match(result.text, /changed\.txt: Error: Rollback conflict/);
    assert.equal(fs.readFileSync(path.join(workspace, paths[0]), "utf8"), "newer");
    assert.equal(fs.readFileSync(path.join(workspace, paths[1]), "utf8"), "original");
  });

  test("rollback_on_failure rolls back on nonzero verify exit and verify timeout, while preserving default keep-on-fail", async () => {
    const fileA = path.join(workspace, "rb/a.sh");
    const fileB = path.join(workspace, "rb/b.txt");
    await callTool("write_file", { path: "rb/a.sh", content: "#!/bin/sh\necho v1\n" });
    await callTool("write_file", { path: "rb/b.txt", content: "status=ok\n" });
    fs.chmodSync(fileA, 0o755);

    // Nonzero exit with rollback_on_failure: true restores both files & preserves 0o755 mode
    const failExit = await callTool("edit_files", {
      edits: [
        { path: "rb/a.sh", old_str: "echo v1", new_str: "echo v2" },
        { path: "rb/b.txt", old_str: "status=ok", new_str: "status=broken" },
      ],
      rollback_on_failure: true,
      return_diff: true,
      verify: { command: "grep -q status=broken rb/b.txt && echo failing >&2 && exit 2" },
    });
    assert.equal(failExit.isError, true);
    assert.match(failExit.text, /rolled back 2 edits across 2 files/);
    assert.match(failExit.text, /exit_code: 2/);
    assert.match(failExit.text, /--- diff \(rolled back\) ---/);
    assert.equal(fs.readFileSync(fileA, "utf8"), "#!/bin/sh\necho v1\n");
    assert.equal(fs.readFileSync(fileB, "utf8"), "status=ok\n");
    assert.equal(fs.statSync(fileA).mode & 0o777, 0o755);

    // Rolled-back edits must not leave stale entries in undo history
    const noHistory = await callTool("undo_edit", { path: "rb/a.sh" });
    assert.equal(noHistory.isError, true);
    assert.match(noHistory.text, /no active edit history/);

    // Timeout with rollback_on_failure: true restores files
    const failTimeout = await callTool("edit_files", {
      edits: [{ path: "rb/b.txt", old_str: "status=ok", new_str: "status=timeout" }],
      rollback_on_failure: true,
      verify: { command: "sleep 5", timeout_ms: 250 },
    });
    assert.equal(failTimeout.isError, true);
    assert.match(failTimeout.text, /timed out/);
    assert.match(failTimeout.text, /rolled back 1 edit across 1 file/);
    assert.equal(fs.readFileSync(fileB, "utf8"), "status=ok\n");

    // Passing verify with rollback_on_failure: true keeps edits
    const pass = await callTool("edit_files", {
      edits: [{ path: "rb/b.txt", old_str: "status=ok", new_str: "status=v2" }],
      rollback_on_failure: true,
      verify: { command: "grep -q status=v2 rb/b.txt" },
    });
    assert.equal(pass.isError, false);
    assert.match(pass.text, /Applied 1 edit across 1 file/);
    assert.equal(fs.readFileSync(fileB, "utf8"), "status=v2\n");

    // Default rollback_on_failure (omitted / false) still keeps edits on nonzero verify
    const defaultKeep = await callTool("edit_files", {
      edits: [{ path: "rb/b.txt", old_str: "status=v2", new_str: "status=v3" }],
      verify: { command: "exit 1" },
    });
    assert.equal(defaultKeep.isError, false);
    assert.match(defaultKeep.text, /Applied 1 edit across 1 file/);
    assert.equal(fs.readFileSync(fileB, "utf8"), "status=v3\n");
  });

  test("undo_edit reverts edits, supports sequential/targeted undo, dry_run, return_diff, and conflict detection", async () => {
    await callTool("write_file", { path: "undo/a.txt", content: "v0\n" });
    await callTool("write_file", { path: "undo/b.txt", content: "b0\n" });

    // Edit 1 (multi-file via edit_files)
    const e1 = await callTool("edit_files", {
      edits: [
        { path: "undo/a.txt", old_str: "v0", new_str: "v1" },
        { path: "undo/b.txt", old_str: "b0", new_str: "b1" },
      ],
    });
    assert.equal(e1.isError, false);
    const id1 = e1.text.match(/edit_id: (edit-\d+)/)?.[1];
    assert.ok(id1, `expected edit_id in output: ${e1.text}`);

    // Edit 2 (single file via edit_file)
    const e2 = await callTool("edit_file", { path: "undo/a.txt", old_str: "v1", new_str: "v2" });
    assert.equal(e2.isError, false);
    const id2 = e2.text.match(/edit_id: (edit-\d+)/)?.[1];
    assert.ok(id2, `expected edit_id in edit_file output: ${e2.text}`);

    // Out-of-order undo of id1 detects conflict on undo/a.txt (modified by id2) and modifies 0 files
    const outOfOrder = await callTool("undo_edit", { edit_id: id1 });
    assert.equal(outOfOrder.isError, true);
    assert.match(outOfOrder.text, /Undo aborted.*0 files modified.*conflict/);
    assert.equal(fs.readFileSync(path.join(workspace, "undo/a.txt"), "utf8"), "v2\n");
    assert.equal(fs.readFileSync(path.join(workspace, "undo/b.txt"), "utf8"), "b1\n");

    // Dry-run undo of latest (id2) with diff does not mutate files or consume history
    const undoDry = await callTool("undo_edit", { dry_run: true, return_diff: true });
    assert.equal(undoDry.isError, false);
    assert.match(undoDry.text, new RegExp(`Dry run: would undo ${id2}`));
    assert.match(undoDry.text, /-v2\n\+v1/);
    assert.equal(fs.readFileSync(path.join(workspace, "undo/a.txt"), "utf8"), "v2\n");

    // Undo latest (id2)
    const u2 = await callTool("undo_edit", {});
    assert.equal(u2.isError, false);
    assert.match(u2.text, new RegExp(`Undid ${id2}`));
    assert.equal(fs.readFileSync(path.join(workspace, "undo/a.txt"), "utf8"), "v1\n");

    // Double undo of id2 is rejected
    const u2Again = await callTool("undo_edit", { edit_id: id2 });
    assert.equal(u2Again.isError, true);
    assert.match(u2Again.text, /already been undone/);

    // Now id1 matches on-disk hashes for both files -> undo by path filter works
    const u1 = await callTool("undo_edit", { path: "undo/b.txt", return_diff: true });
    assert.equal(u1.isError, false);
    assert.match(u1.text, new RegExp(`Undid ${id1}`));
    assert.match(u1.text, /-v1\n\+v0/);
    assert.match(u1.text, /-b1\n\+b0/);
    assert.equal(fs.readFileSync(path.join(workspace, "undo/a.txt"), "utf8"), "v0\n");
    assert.equal(fs.readFileSync(path.join(workspace, "undo/b.txt"), "utf8"), "b0\n");

    // External modification conflict + force=true override
    const e3 = await callTool("edit_files", {
      edits: [{ path: "undo/a.txt", old_str: "v0", new_str: "v3" }],
    });
    const id3 = e3.text.match(/edit_id: (edit-\d+)/)?.[1];
    assert.ok(id3);

    // Externally overwrite file
    await callTool("write_file", { path: "undo/a.txt", content: "external-change\n" });

    const conflict = await callTool("undo_edit", { edit_id: id3 });
    assert.equal(conflict.isError, true);
    assert.match(conflict.text, /conflict/);
    assert.equal(fs.readFileSync(path.join(workspace, "undo/a.txt"), "utf8"), "external-change\n");

    const forced = await callTool("undo_edit", { edit_id: id3, force: true });
    assert.equal(forced.isError, false);
    assert.match(forced.text, /Overridden conflicts \(force=true\)/);
    assert.equal(fs.readFileSync(path.join(workspace, "undo/a.txt"), "utf8"), "v0\n");

    // Deleted file conflict + force=true restores pre-edit content
    const e4 = await callTool("edit_files", {
      edits: [{ path: "undo/a.txt", old_str: "v0", new_str: "v4" }],
    });
    const id4 = e4.text.match(/edit_id: (edit-\d+)/)?.[1];
    assert.ok(id4);
    fs.rmSync(path.join(workspace, "undo/a.txt"));

    const deletedConflict = await callTool("undo_edit", { edit_id: id4 });
    assert.equal(deletedConflict.isError, true);
    assert.match(deletedConflict.text, /unreadable or deleted/);
    assert.equal(fs.existsSync(path.join(workspace, "undo/a.txt")), false);

    const restoredDeleted = await callTool("undo_edit", { edit_id: id4, force: true });
    assert.equal(restoredDeleted.isError, false);
    assert.equal(fs.readFileSync(path.join(workspace, "undo/a.txt"), "utf8"), "v0\n");
  });

  test("partial write failure on real read-only directory restores earlier files (non-root)", async (t) => {
    if (typeof process.getuid === "function" && process.getuid() === 0) {
      t.skip("root bypasses directory write permissions");
      return;
    }
    await callTool("write_file", { path: "perm/ok/a.txt", content: "ok-1\n" });
    await callTool("write_file", { path: "perm/ro/b.txt", content: "ro-1\n" });
    const roDir = path.join(workspace, "perm/ro");
    fs.chmodSync(roDir, 0o555);
    try {
      const res = await callTool("edit_files", {
        edits: [
          { path: "perm/ok/a.txt", old_str: "ok-1", new_str: "ok-2" },
          { path: "perm/ro/b.txt", old_str: "ro-1", new_str: "ro-2" },
        ],
      });
      assert.equal(res.isError, true);
      assert.match(res.text, /restored 1 previously written file/);
      assert.equal(fs.readFileSync(path.join(workspace, "perm/ok/a.txt"), "utf8"), "ok-1\n");
      assert.equal(fs.readFileSync(path.join(workspace, "perm/ro/b.txt"), "utf8"), "ro-1\n");
    } finally {
      fs.chmodSync(roDir, 0o755);
    }
  });
});
