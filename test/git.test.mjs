// Tests for Latch v0.4: structuredContent on existing tools, git_overview, git_diff, and discover_workspaces.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { createApp } from "../dist/app.js";
import { loadConfig } from "../dist/config.js";
import { parseNameStatusZ, parseNumstatZ, parsePorcelainV2, redactUrlCredentials } from "../dist/git.js";

const PASSPHRASE = "correct horse battery staple";
const REDIRECT_URI = "http://localhost:53683/callback";

const form = (obj) => new URLSearchParams(obj).toString();
const b64url = (buf) => buf.toString("base64url");

function git(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test Dev",
      GIT_AUTHOR_EMAIL: "dev@example.test",
      GIT_COMMITTER_NAME: "Test Dev",
      GIT_COMMITTER_EMAIL: "dev@example.test",
    },
  });
}

function initRepo(dir, branch = "main") {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-b", branch);
  git(dir, "config", "user.name", "Test Dev");
  git(dir, "config", "user.email", "dev@example.test");
}

async function mintToken(base) {
  const reg = await (
    await fetch(`${base}/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "git-test-client",
        redirect_uris: [REDIRECT_URI],
        token_endpoint_auth_method: "none",
      }),
    })
  ).json();

  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const params = {
    response_type: "code",
    client_id: reg.client_id,
    redirect_uri: REDIRECT_URI,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "st-git",
    scope: "mcp",
    resource: `${base}/mcp`,
  };
  const auth = await fetch(`${base}/authorize`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form({ ...params, passphrase: PASSPHRASE }),
    redirect: "manual",
  });
  assert.equal(auth.status, 303);
  const code = new URL(auth.headers.get("location")).searchParams.get("code");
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
  return tok.access_token;
}

describe("git pure helpers", () => {
  test("redactUrlCredentials redacts embedded tokens and userinfo", () => {
    assert.equal(
      redactUrlCredentials("https://ghp_secretToken123@github.com/org/repo.git"),
      "https://***@github.com/org/repo.git",
    );
    assert.equal(
      redactUrlCredentials("https://user:s3cr3t@forge.example.com/team/app.git"),
      "https://***@forge.example.com/team/app.git",
    );
    assert.equal(
      redactUrlCredentials("https://github.com/org/repo.git"),
      "https://github.com/org/repo.git",
    );
    assert.equal(
      redactUrlCredentials("git@github.com:org/repo.git"),
      "git@github.com:org/repo.git",
    );
  });

  test("parsePorcelainV2 handles branch metadata, renames with spaces, unmerged, and untracked", () => {
    const sample = [
      "# branch.oid abc1234567890",
      "# branch.head feature/x",
      "# branch.upstream origin/feature/x",
      "# branch.ab +2 -1",
      "1 MM N... 100644 100644 100644 aaa bbb src/both.ts",
      "2 R. N... 100644 100644 100644 aaa bbb R95 new name.ts",
      "old name.ts",
      "u UU N... 100644 100644 100644 100644 aaa bbb ccc conflict.ts",
      "? untracked file.txt",
      "",
    ].join("\0");
    const parsed = parsePorcelainV2(sample);
    assert.equal(parsed.branch, "feature/x");
    assert.equal(parsed.head_sha, "abc1234567890");
    assert.equal(parsed.upstream, "origin/feature/x");
    assert.equal(parsed.ahead, 2);
    assert.equal(parsed.behind, 1);
    assert.equal(parsed.detached, false);
    assert.equal(parsed.unborn, false);
    assert.deepEqual(parsed.staged, [
      { path: "src/both.ts", status: "M" },
      { path: "new name.ts", orig_path: "old name.ts", status: "R" },
    ]);
    assert.deepEqual(parsed.unstaged, [{ path: "src/both.ts", status: "M" }]);
    assert.deepEqual(parsed.conflicted, [{ path: "conflict.ts", status: "UU" }]);
    assert.deepEqual(parsed.untracked, ["untracked file.txt"]);
  });

  test("parseNumstatZ and parseNameStatusZ handle renames and binaries", () => {
    const numstat = ["10\t2\tsrc/a.ts", "-\t-\timg.png", "3\t1\t", "old name.ts", "new name.ts", ""].join("\0");
    const map = parseNumstatZ(numstat);
    assert.deepEqual(map.get("src/a.ts"), { insertions: 10, deletions: 2, binary: false });
    assert.deepEqual(map.get("img.png"), { insertions: null, deletions: null, binary: true });
    assert.deepEqual(map.get("new name.ts"), {
      insertions: 3,
      deletions: 1,
      binary: false,
      orig_path: "old name.ts",
    });

    const ns = ["M", "src/a.ts", "A", "img.png", "R088", "old name.ts", "new name.ts", ""].join("\0");
    assert.deepEqual(parseNameStatusZ(ns), [
      { status: "M", path: "src/a.ts" },
      { status: "A", path: "img.png" },
      { status: "R", path: "new name.ts", orig_path: "old name.ts" },
    ]);
  });
});

describe("Latch v0.4 MCP tools end to end", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "latch-v04-test-"));
  const workspace = path.join(tmp, "workspace");
  fs.mkdirSync(workspace);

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

  async function callTool(name, args = {}) {
    const body = await rpc("tools/call", { name, arguments: args });
    assert.ok(body.result, `tools/call ${name} returned result: ${JSON.stringify(body)}`);
    return {
      text: body.result.content.map((c) => c.text).join(""),
      structured: body.result.structuredContent,
      isError: body.result.isError === true,
    };
  }

  before(async () => {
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
    token = await mintToken(base);
  });

  after(async () => {
    await new Promise((r) => server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test("tools/list advertises outputSchema on every tool", async () => {
    const body = await rpc("tools/list", {});
    const tools = body.result.tools;
    for (const t of tools) {
      assert.ok(t.outputSchema, `tool ${t.name} must define outputSchema`);
      assert.equal(t.outputSchema.type, "object", `tool ${t.name} outputSchema must be object`);
    }
  });

  test("existing tools return meaningful structuredContent alongside unchanged text", async () => {
    const scratch = path.join(workspace, "structured-check");
    fs.mkdirSync(scratch, { recursive: true });

    // write_file: create then overwrite
    const w1 = await callTool("write_file", {
      path: "structured-check/sample.ts",
      content: "export const one = 1;\nexport const two = 2;\nexport const three = 3;\n",
    });
    assert.equal(w1.isError, false);
    assert.match(w1.text, /^Wrote \d+ bytes to /);
    assert.deepEqual(w1.structured, {
      path: path.join(scratch, "sample.ts"),
      bytes_written: Buffer.byteLength("export const one = 1;\nexport const two = 2;\nexport const three = 3;\n", "utf8"),
      lines: 3,
      created: true,
    });

    const w2 = await callTool("write_file", {
      path: "structured-check/sample.ts",
      content: "export const one = 1;\nexport const two = 2;\nexport const three = 3;\n",
    });
    assert.equal(w2.structured.created, false);

    // read_file: slice
    const r = await callTool("read_file", { path: "structured-check/sample.ts", start_line: 2, end_line: 3 });
    assert.equal(r.isError, false);
    assert.match(r.text, /2\texport const two = 2;\n3\texport const three = 3;/);
    assert.equal(r.structured.start_line, 2);
    assert.equal(r.structured.end_line, 3);
    assert.equal(r.structured.total_lines, 3);
    assert.equal(r.structured.truncated, false);
    assert.equal(r.structured.next_start_line, null);
    assert.equal(r.structured.line_truncated, false);
    assert.equal(r.structured.content, "export const two = 2;\nexport const three = 3;");

    // read_file: multi-line byte budget truncation sets truncated=true and next_start_line
    const manyLines = Array.from({ length: 1200 }, (_, i) => `line_${i + 1}_${"z".repeat(70)}`).join("\n") + "\n";
    await callTool("write_file", { path: "structured-check/many.txt", content: manyLines });
    const truncRead = await callTool("read_file", { path: "structured-check/many.txt" });
    assert.equal(truncRead.isError, false);
    assert.equal(truncRead.structured.truncated, true);
    assert.equal(truncRead.structured.next_start_line, truncRead.structured.end_line + 1);
    assert.equal(truncRead.structured.total_lines, 1200);

    // read_file: huge single line sets line_truncated and bounds structured content
    await callTool("write_file", { path: "structured-check/huge.txt", content: "a".repeat(120_000) });
    const huge = await callTool("read_file", { path: "structured-check/huge.txt" });
    assert.equal(huge.isError, false);
    assert.equal(huge.structured.line_truncated, true);
    assert.ok(huge.structured.content.length < 70_000);

    // edit_file: success + error
    const ed = await callTool("edit_file", {
      path: "structured-check/sample.ts",
      old_str: "two = 2",
      new_str: "two = 22",
    });
    assert.equal(ed.isError, false);
    assert.match(ed.text, /^Edited .*sample\.ts at line 2 /);
    assert.match(ed.structured.edit_id, /^edit-/);
    assert.match(ed.structured.sha256, /^[a-f0-9]{64}$/);
    assert.equal(ed.structured.line, 2);
    assert.equal(ed.structured.old_lines, 1);
    assert.equal(ed.structured.new_lines, 1);

    const edErr = await callTool("edit_file", {
      path: "structured-check/sample.ts",
      old_str: "missing",
      new_str: "x",
    });
    assert.equal(edErr.isError, true);
    assert.equal(edErr.structured, undefined);

    // run_shell: stdout/stderr + timeout
    const sh = await callTool("run_shell", { command: "echo out-line; echo err-line >&2; exit 7", cwd: "structured-check" });
    assert.equal(sh.isError, false);
    assert.match(sh.text, /exit_code: 7/);
    assert.equal(sh.structured.cwd, scratch);
    assert.equal(sh.structured.exit_code, 7);
    assert.equal(sh.structured.timed_out, false);
    assert.equal(sh.structured.stdout.trim(), "out-line");
    assert.equal(sh.structured.stderr.trim(), "err-line");
    assert.equal(sh.structured.stdout_truncated, false);
    assert.equal(sh.structured.stderr_truncated, false);

    const shTimeout = await callTool("run_shell", { command: "sleep 5", timeout_ms: 250 });
    assert.equal(shTimeout.isError, true);
    assert.equal(shTimeout.structured.timed_out, true);
    assert.equal(shTimeout.structured.timeout_ms, 250);

    // edit_files: with verify
    const ef = await callTool("edit_files", {
      edits: [{ path: "structured-check/sample.ts", old_str: "three = 3", new_str: "three = 33" }],
      verify: { command: "echo ok-check", cwd: "structured-check" },
    });
    assert.equal(ef.isError, false);
    assert.match(ef.structured.edit_id, /^edit-/);
    assert.equal(ef.structured.edits_applied, 1);
    assert.deepEqual(ef.structured.files_modified, [path.join(scratch, "sample.ts")]);
    assert.deepEqual(ef.structured.edits, [{ index: 1, path: path.join(scratch, "sample.ts"), line: 3 }]);
    assert.equal(ef.structured.verify.command, "echo ok-check");
    assert.equal(ef.structured.verify.exit_code, 0);
    assert.equal(ef.structured.verify.stdout.trim(), "ok-check");

    // search_workspace: files and grep (with context lines)
    const sf = await callTool("search_workspace", { mode: "files", path: "structured-check", glob: "*.ts" });
    assert.equal(sf.isError, false);
    assert.equal(sf.structured.mode, "files");
    assert.equal(sf.structured.file_count, 1);
    assert.deepEqual(sf.structured.files, ["sample.ts"]);
    assert.equal(sf.structured.capped, false);

    const sg = await callTool("search_workspace", {
      mode: "grep",
      path: "structured-check",
      pattern: "two = 22",
      context_lines: 1,
    });
    assert.equal(sg.isError, false);
    assert.equal(sg.structured.mode, "grep");
    assert.equal(sg.structured.match_count, 1);
    assert.deepEqual(sg.structured.matched_files, ["sample.ts"]);
    assert.deepEqual(sg.structured.matches, [{ path: "sample.ts", line: 2, text: "export const two = 22;" }]);

    const sgEmpty = await callTool("search_workspace", {
      mode: "grep",
      path: "structured-check",
      pattern: "does_not_match_anything_xyz",
    });
    assert.equal(sgEmpty.isError, false);
    assert.equal(sgEmpty.structured.match_count, 0);
    assert.deepEqual(sgEmpty.structured.matches, []);

    // batch_read
    const br = await callTool("batch_read", {
      operations: [
        { type: "read", path: "structured-check/sample.ts", start_line: 1, end_line: 2 },
        { type: "read", path: "structured-check/nope.ts" },
        { type: "files", path: "structured-check", glob: "*.ts" },
        { type: "grep", path: "structured-check", pattern: "three = 33" },
      ],
    });
    assert.equal(br.isError, false);
    assert.equal(br.structured.total_operations, 4);
    assert.equal(br.structured.returned_operations, 4);
    assert.equal(br.structured.omitted_from, null);
    assert.equal(br.structured.results[0].ok, true);
    assert.equal(br.structured.results[0].data.end_line, 2);
    assert.equal(br.structured.results[1].ok, false);
    assert.match(br.structured.results[1].error, /Error:/);
    assert.deepEqual(br.structured.results[2].data.files, ["sample.ts"]);
    assert.equal(br.structured.results[3].data.match_count, 1);

    // batch_read: budget omission marks omitted operations and omits their data
    const chunkText = Array.from({ length: 400 }, (_, i) => `row_${i}_${"q".repeat(80)}`).join("\n") + "\n";
    for (let i = 1; i <= 6; i++) {
      fs.writeFileSync(path.join(scratch, `big${i}.txt`), chunkText);
    }
    const brBudget = await callTool("batch_read", {
      operations: Array.from({ length: 6 }, (_, i) => ({ type: "read", path: `structured-check/big${i + 1}.txt` })),
    });
    assert.equal(brBudget.isError, false);
    assert.equal(brBudget.structured.total_operations, 6);
    assert.ok(brBudget.structured.omitted_from !== null && brBudget.structured.omitted_from <= 6);
    assert.equal(brBudget.structured.returned_operations, brBudget.structured.omitted_from - 1);
    const omittedEntry = brBudget.structured.results[brBudget.structured.omitted_from - 1];
    assert.equal(omittedEntry.omitted, true);
    assert.equal(omittedEntry.data, undefined);

    // inspect_workspace (non-git dir)
    fs.writeFileSync(path.join(scratch, "package.json"), '{"name":"scratch"}\n');
    const iw = await callTool("inspect_workspace", { path: "structured-check", max_depth: 2 });
    assert.equal(iw.isError, false);
    assert.equal(iw.structured.root, scratch);
    assert.equal(iw.structured.git, null);
    assert.ok(iw.structured.files.includes("sample.ts"));
    assert.equal(iw.structured.manifests.length, 1);
    assert.equal(iw.structured.manifests[0].name, "package.json");
    assert.equal(iw.structured.manifests[0].omitted, false);
  });

  test("git_overview reports clean, dirty, unborn, detached, stashes, redacted remotes, conflicts, and truncation", async () => {
    // Non-git directory -> error
    const nonGit = path.join(workspace, "not-a-repo");
    fs.mkdirSync(nonGit, { recursive: true });
    const errRes = await callTool("git_overview", { path: "not-a-repo" });
    assert.equal(errRes.isError, true);
    assert.match(errRes.text, /not inside a git repository/);

    // Unborn repo (0 commits)
    const unbornDir = path.join(workspace, "unborn-repo");
    initRepo(unbornDir, "main");
    const unborn = await callTool("git_overview", { path: "unborn-repo" });
    assert.equal(unborn.isError, false);
    assert.equal(unborn.structured.unborn, true);
    assert.equal(unborn.structured.branch, "main");
    assert.equal(unborn.structured.head_sha, null);
    assert.equal(unborn.structured.clean, true);
    assert.deepEqual(unborn.structured.recent_commits, []);

    // Normal repo with commits, remote credentials, dirty state, renames, stash, subdir invocation
    const repoDir = path.join(workspace, "overview-repo");
    initRepo(repoDir, "main");
    fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "src/keep.ts"), "export const v = 1;\n");
    fs.writeFileSync(path.join(repoDir, "old file.txt"), "hello world\nline 2\n");
    git(repoDir, "add", ".");
    git(repoDir, "commit", "-m", "initial commit");
    git(repoDir, "remote", "add", "origin", "https://ghp_superSecret999@github.com/acme/demo.git");

    // Inspect workspace inside git repo also populates structured git info
    const iwGit = await callTool("inspect_workspace", { path: "overview-repo" });
    assert.equal(iwGit.isError, false);
    assert.equal(iwGit.structured.git.branch, "main");
    assert.equal(iwGit.structured.git.clean, true);
    assert.equal(iwGit.structured.git.recent_commits.length, 1);

    // Create a stash
    fs.writeFileSync(path.join(repoDir, "src/keep.ts"), "export const v = 99;\n");
    git(repoDir, "stash", "push", "-m", "wip-stash");

    // Create staged rename, unstaged modification, and 3 untracked files
    fs.renameSync(path.join(repoDir, "old file.txt"), path.join(repoDir, "new file.txt"));
    git(repoDir, "add", "old file.txt", "new file.txt");
    fs.writeFileSync(path.join(repoDir, "src/keep.ts"), "export const v = 2;\n");
    fs.writeFileSync(path.join(repoDir, "u1.txt"), "1\n");
    fs.writeFileSync(path.join(repoDir, "u2.txt"), "2\n");
    fs.writeFileSync(path.join(repoDir, "u3.txt"), "3\n");

    const ov = await callTool("git_overview", { path: "overview-repo/src", max_files: 2 });
    assert.equal(ov.isError, false);
    assert.equal(fs.realpathSync(ov.structured.repo_root), fs.realpathSync(repoDir));
    assert.equal(ov.structured.cwd, path.join(repoDir, "src"));
    assert.equal(ov.structured.branch, "main");
    assert.equal(ov.structured.detached, false);
    assert.equal(ov.structured.unborn, false);
    assert.equal(ov.structured.clean, false);
    assert.equal(ov.structured.in_progress, null);
    assert.deepEqual(ov.structured.counts, {
      staged: 1,
      unstaged: 1,
      untracked: 3,
      conflicted: 0,
      stashes: 1,
    });
    assert.deepEqual(ov.structured.staged, [{ path: "new file.txt", orig_path: "old file.txt", status: "R" }]);
    assert.deepEqual(ov.structured.unstaged, [{ path: "src/keep.ts", status: "M" }]);
    assert.equal(ov.structured.untracked.length, 2);
    assert.equal(ov.structured.truncated.untracked, true);
    assert.equal(ov.structured.stashes.length, 1);
    assert.match(ov.structured.stashes[0].message, /wip-stash/);
    assert.equal(ov.structured.recent_commits.length, 1);
    assert.equal(ov.structured.recent_commits[0].subject, "initial commit");
    assert.deepEqual(ov.structured.remotes, [
      {
        name: "origin",
        fetch_url: "https://***@github.com/acme/demo.git",
        push_url: "https://***@github.com/acme/demo.git",
      },
    ]);
    assert.doesNotMatch(ov.text, /ghp_superSecret999/);

    // Detached HEAD
    const headSha = ov.structured.head_sha;
    git(repoDir, "checkout", "--detach", headSha);
    const detached = await callTool("git_overview", { path: "overview-repo", include_remotes: false });
    assert.equal(detached.isError, false);
    assert.equal(detached.structured.detached, true);
    assert.equal(detached.structured.branch, null);
    assert.equal(detached.structured.head_sha, headSha);
    assert.deepEqual(detached.structured.remotes, []);

    // Merge conflict + in_progress: "merge"
    const conflictDir = path.join(workspace, "conflict-repo");
    initRepo(conflictDir, "main");
    fs.writeFileSync(path.join(conflictDir, "shared.txt"), "base\n");
    git(conflictDir, "add", ".");
    git(conflictDir, "commit", "-m", "base");
    git(conflictDir, "checkout", "-b", "branch-a");
    fs.writeFileSync(path.join(conflictDir, "shared.txt"), "from-a\n");
    git(conflictDir, "commit", "-am", "a change");
    git(conflictDir, "checkout", "main");
    fs.writeFileSync(path.join(conflictDir, "shared.txt"), "from-main\n");
    git(conflictDir, "commit", "-am", "main change");
    try {
      git(conflictDir, "merge", "branch-a");
    } catch {
      // expected merge conflict
    }
    const conf = await callTool("git_overview", { path: "conflict-repo" });
    assert.equal(conf.isError, false);
    assert.equal(conf.structured.in_progress, "merge");
    assert.equal(conf.structured.counts.conflicted, 1);
    assert.equal(conf.structured.conflicted[0].path, "shared.txt");
  });

  test("git_diff supports staged/unstaged/all/refs, path filters, name_only, and multi-file + single-file pagination", async () => {
    const repoDir = path.join(workspace, "diff-repo");
    initRepo(repoDir, "main");
    fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "src/a.ts"), "line1\nline2\nline3\n");
    fs.writeFileSync(path.join(repoDir, "src/b.ts"), "b1\nb2\n");
    fs.writeFileSync(path.join(repoDir, "src/c.ts"), "c1\nc2\n");
    fs.writeFileSync(path.join(repoDir, "old.txt"), "rename me\nkeep\n");
    git(repoDir, "add", ".");
    git(repoDir, "commit", "-m", "c1");
    const c1 = git(repoDir, "rev-parse", "HEAD").trim();

    fs.writeFileSync(path.join(repoDir, "src/a.ts"), "line1\nline2-c2\nline3\n");
    git(repoDir, "commit", "-am", "c2");

    // Empty unstaged diff
    const empty = await callTool("git_diff", { path: "diff-repo" });
    assert.equal(empty.isError, false);
    assert.equal(empty.structured.total_files, 0);
    assert.deepEqual(empty.structured.files, []);

    // Validation errors
    const badHeadOnly = await callTool("git_diff", { path: "diff-repo", head_ref: "HEAD" });
    assert.equal(badHeadOnly.isError, true);
    assert.match(badHeadOnly.text, /head_ref requires base_ref/);

    const badRefFlag = await callTool("git_diff", { path: "diff-repo", base_ref: "--output=/tmp/evil" });
    assert.equal(badRefFlag.isError, true);
    assert.match(badRefFlag.text, /invalid base_ref/);

    // Ref range diff c1..HEAD
    const refDiff = await callTool("git_diff", { path: "diff-repo", base_ref: c1, head_ref: "HEAD", context_lines: 0 });
    assert.equal(refDiff.isError, false);
    assert.equal(refDiff.structured.scope, "refs");
    assert.equal(refDiff.structured.total_files, 1);
    assert.equal(refDiff.structured.files[0].path, "src/a.ts");
    assert.match(refDiff.structured.files[0].patch, /\+line2-c2/);

    // Stage a rename + binary file + edit to b.ts; leave unstaged edits in a.ts and c.ts
    fs.renameSync(path.join(repoDir, "old.txt"), path.join(repoDir, "renamed.txt"));
    fs.writeFileSync(path.join(repoDir, "bin.dat"), Buffer.from([0, 1, 2, 3, 255, 0]));
    fs.writeFileSync(path.join(repoDir, "src/b.ts"), "b1\nb2-staged\n");
    git(repoDir, "add", "old.txt", "renamed.txt", "bin.dat", "src/b.ts");

    fs.writeFileSync(path.join(repoDir, "src/a.ts"), "line1\nline2-unstaged\nline3\n");
    fs.writeFileSync(path.join(repoDir, "src/c.ts"), "c1\nc2-unstaged\n");

    git(repoDir, "config", "diff.noprefix", "true");
    // Staged scope
    const staged = await callTool("git_diff", { path: "diff-repo", scope: "staged" });
    assert.equal(staged.isError, false);
    assert.equal(staged.structured.scope, "staged");
    assert.equal(staged.structured.total_files, 3);
    const binEntry = staged.structured.files.find((f) => f.path === "bin.dat");
    assert.equal(binEntry.binary, true);
    assert.equal(binEntry.insertions, null);
    assert.equal(binEntry.deletions, null);
    const renEntry = staged.structured.files.find((f) => f.path === "renamed.txt");
    assert.equal(renEntry.status, "R");
    assert.equal(renEntry.orig_path, "old.txt");

    // Unstaged scope with path filter from subdirectory
    const unstagedSub = await callTool("git_diff", { path: "diff-repo/src", scope: "unstaged", paths: ["c.ts"] });
    assert.equal(unstagedSub.isError, false);
    assert.equal(unstagedSub.structured.total_files, 1);
    assert.equal(unstagedSub.structured.files[0].path, "src/c.ts");
    assert.match(unstagedSub.structured.files[0].patch, /diff --git a\/src\/c.ts b\/src\/c.ts/);
    assert.match(unstagedSub.structured.files[0].patch, /\+c2-unstaged/);

    // scope="all" + name_only + file pagination (limit=2)
    const page1 = await callTool("git_diff", { path: "diff-repo", scope: "all", name_only: true, limit: 2, offset: 0 });
    assert.equal(page1.isError, false);
    assert.equal(page1.structured.total_files, 5);
    assert.equal(page1.structured.returned_files, 2);
    assert.equal(page1.structured.has_more, true);
    assert.equal(page1.structured.next_offset, 2);
    assert.equal(page1.structured.files[0].patch, undefined);

    const page2 = await callTool("git_diff", { path: "diff-repo", scope: "all", name_only: true, limit: 2, offset: page1.structured.next_offset });
    assert.equal(page2.structured.returned_files, 2);
    assert.equal(page2.structured.has_more, true);
    assert.equal(page2.structured.next_offset, 4);

    const page3 = await callTool("git_diff", { path: "diff-repo", scope: "all", name_only: true, limit: 2, offset: page2.structured.next_offset });
    assert.equal(page3.structured.returned_files, 1);
    assert.equal(page3.structured.has_more, false);
    assert.equal(page3.structured.next_offset, null);

    // Byte-budget pagination on a single huge file (patch_offset continuation)
    const bigContent = Array.from({ length: 120 }, (_, i) => `export const line_${String(i).padStart(3, "0")} = "${"x".repeat(40)}";`).join("\n") + "\n";
    fs.writeFileSync(path.join(repoDir, "src/a.ts"), bigContent);

    const collectedLines = [];
    let nextOffset = 0;
    let nextPatchOffset = 0;
    let pages = 0;
    while (pages < 20) {
      const pg = await callTool("git_diff", {
        path: "diff-repo",
        scope: "unstaged",
        paths: ["src/a.ts"],
        max_bytes: 1500,
        offset: nextOffset,
        patch_offset: nextPatchOffset,
      });
      assert.equal(pg.isError, false);
      assert.equal(pg.structured.returned_files, 1);
      const f = pg.structured.files[0];
      if (f.patch) collectedLines.push(...f.patch.split("\n"));
      pages++;
      if (!pg.structured.has_more) break;
      assert.equal(pg.structured.next_offset, 0);
      assert.ok(pg.structured.next_patch_offset > nextPatchOffset, "patch_offset must advance");
      nextOffset = pg.structured.next_offset;
      nextPatchOffset = pg.structured.next_patch_offset;
    }
    assert.ok(pages >= 3, `expected multi-page single-file diff, got ${pages}`);
    const reassembled = collectedLines.join("\n");
    assert.match(reassembled, /\+export const line_000 = /);
    assert.match(reassembled, /\+export const line_119 = /);

    // Multi-file byte-budget pagination (max_bytes stops cleanly between files)
    const mbDir = path.join(workspace, "multibyte-diff");
    initRepo(mbDir, "main");
    for (const f of ["f1.txt", "f2.txt", "f3.txt"]) {
      fs.writeFileSync(path.join(mbDir, f), "orig\n");
    }
    git(mbDir, "add", ".");
    git(mbDir, "commit", "-m", "base");
    for (const f of ["f1.txt", "f2.txt", "f3.txt"]) {
      fs.writeFileSync(path.join(mbDir, f), `${f}\n${"m".repeat(700)}\n`);
    }
    const seenMulti = [];
    let curOff = 0;
    for (let step = 0; step < 5; step++) {
      const p = await callTool("git_diff", { path: "multibyte-diff", scope: "unstaged", max_bytes: 1024, offset: curOff });
      assert.equal(p.isError, false);
      assert.equal(p.structured.returned_files, 1);
      assert.equal(p.structured.next_patch_offset, null);
      seenMulti.push(p.structured.files[0].path);
      if (!p.structured.has_more) break;
      curOff = p.structured.next_offset;
    }
    assert.deepEqual(seenMulti, ["f1.txt", "f2.txt", "f3.txt"]);

    // Unborn repo with scope="all"
    const unbornDiffDir = path.join(workspace, "unborn-diff");
    initRepo(unbornDiffDir, "main");
    fs.writeFileSync(path.join(unbornDiffDir, "init.txt"), "hello unborn\n");
    git(unbornDiffDir, "add", "init.txt");
    const unbornDiff = await callTool("git_diff", { path: "unborn-diff", scope: "all" });
    assert.equal(unbornDiff.isError, false);
    assert.equal(unbornDiff.structured.total_files, 1);
    assert.equal(unbornDiff.structured.files[0].path, "init.txt");
    assert.match(unbornDiff.structured.files[0].patch, /\+hello unborn/);
  });

  test("discover_workspaces finds multi-ecosystem repos, package managers, commands, monorepos, and git worktrees", async () => {
    const root = path.join(workspace, "discover-root");
    fs.mkdirSync(root, { recursive: true });

    // 1. Node npm git repo + AGENTS.md + node_modules ignored
    const npmRepo = path.join(root, "api-node");
    initRepo(npmRepo, "main");
    fs.writeFileSync(
      path.join(npmRepo, "package.json"),
      JSON.stringify({
        name: "api-node",
        scripts: {
          build: "tsc",
          test: "node --test",
          lint: "eslint .",
          typecheck: "tsc --noEmit",
          dev: "tsx watch src/index.ts",
        },
      }),
    );
    fs.writeFileSync(path.join(npmRepo, "package-lock.json"), "{}\n");
    fs.writeFileSync(path.join(npmRepo, "AGENTS.md"), "# Agent rules\n");
    fs.mkdirSync(path.join(npmRepo, "node_modules/ignored-pkg"), { recursive: true });
    fs.writeFileSync(path.join(npmRepo, "node_modules/ignored-pkg/package.json"), '{"name":"ignored"}');
    git(npmRepo, "add", "package.json", "package-lock.json", "AGENTS.md");
    git(npmRepo, "commit", "-m", "init api");
    git(npmRepo, "remote", "add", "origin", "https://tok123@github.com/acme/api-node.git");

    // 2. pnpm monorepo with nested package
    const mono = path.join(root, "mono-pnpm");
    fs.mkdirSync(path.join(mono, "packages/web"), { recursive: true });
    fs.writeFileSync(
      path.join(mono, "package.json"),
      JSON.stringify({
        name: "mono-root",
        packageManager: "pnpm@9.5.0",
        scripts: { test: "pnpm -r test", build: "pnpm -r build" },
      }),
    );
    fs.writeFileSync(path.join(mono, "pnpm-workspace.yaml"), "packages:\n  - 'packages/*'\n");
    fs.writeFileSync(
      path.join(mono, "packages/web/package.json"),
      JSON.stringify({ name: "@mono/web", scripts: { test: "vitest run", dev: "vite" } }),
    );

    // 3. Bun project (verifies bun run test instead of bun test)
    const bunProj = path.join(root, "bun-app");
    fs.mkdirSync(bunProj, { recursive: true });
    fs.writeFileSync(path.join(bunProj, "bun.lock"), "");
    fs.writeFileSync(path.join(bunProj, "package.json"), JSON.stringify({ name: "bun-app", scripts: { test: "vitest" } }));

    // 4. Python uv project
    const pyProj = path.join(root, "ml-py");
    fs.mkdirSync(pyProj, { recursive: true });
    fs.writeFileSync(path.join(pyProj, "uv.lock"), "");
    fs.writeFileSync(
      path.join(pyProj, "pyproject.toml"),
      [
        "[project]",
        'name = "ml-service"',
        "[tool.pytest.ini_options]",
        'testpaths = ["tests"]',
        "[tool.ruff]",
        "line-length = 100",
        "[tool.mypy]",
        "strict = true",
      ].join("\n"),
    );

    // 5. Rust workspace
    const rsProj = path.join(root, "core-rs");
    fs.mkdirSync(rsProj, { recursive: true });
    fs.writeFileSync(
      path.join(rsProj, "Cargo.toml"),
      ['[workspace]', 'members = ["crates/a", "crates/b"]', "[package]", 'name = "core-rs"'].join("\n"),
    );

    // 6. Go module
    const goProj = path.join(root, "cli-go");
    fs.mkdirSync(goProj, { recursive: true });
    fs.writeFileSync(path.join(goProj, "go.mod"), "module github.com/acme/cli-go\n\ngo 1.23\n");

    // 7. Makefile-only project
    const mkProj = path.join(root, "ops-make");
    fs.mkdirSync(mkProj, { recursive: true });
    fs.writeFileSync(path.join(mkProj, "Makefile"), ".PHONY: test build lint\nbuild:\n\techo build\ntest:\n\techo test\nlint:\n\techo lint\n");

    // 8. Git worktree (.git is a FILE, not a directory)
    const wtDir = path.join(root, "api-worktree");
    git(npmRepo, "worktree", "add", "-b", "wt-branch", wtDir);

    const disc = await callTool("discover_workspaces", { path: "discover-root", max_depth: 3 });
    assert.equal(disc.isError, false);
    assert.equal(disc.structured.capped, false);

    const byRel = new Map(disc.structured.workspaces.map((w) => [w.relative_path, w]));

    // Ignored dirs excluded
    assert.equal(byRel.has("api-node/node_modules/ignored-pkg"), false);

    // Node npm repo
    const api = byRel.get("api-node");
    assert.ok(api);
    assert.equal(api.is_git_repo, true);
    assert.equal(api.package_manager, "npm");
    assert.equal(api.commands.install, "npm ci");
    assert.equal(api.commands.test, "npm test");
    assert.equal(api.commands.build, "npm run build");
    assert.equal(api.commands.lint, "npm run lint");
    assert.equal(api.commands.typecheck, "npm run typecheck");
    assert.equal(api.commands.dev, "npm run dev");
    assert.deepEqual(api.instruction_files, ["AGENTS.md"]);
    assert.equal(api.git.branch, "main");
    assert.equal(api.git.remote_url, "https://***@github.com/acme/api-node.git");
    assert.doesNotMatch(disc.text, /tok123/);

    // pnpm monorepo + inherited pm in subpackage
    const monoWs = byRel.get("mono-pnpm");
    assert.ok(monoWs);
    assert.equal(monoWs.package_manager, "pnpm");
    assert.equal(monoWs.monorepo.is_workspace_root, true);
    assert.deepEqual(monoWs.monorepo.workspace_patterns, ["packages/*"]);
    assert.equal(monoWs.commands.test, "pnpm test");

    const webPkg = byRel.get("mono-pnpm/packages/web");
    assert.ok(webPkg);
    assert.equal(webPkg.name, "@mono/web");
    assert.equal(webPkg.package_manager, "pnpm");
    assert.equal(webPkg.commands.test, "pnpm test");
    assert.equal(webPkg.commands.dev, "pnpm run dev");

    // Bun
    const bunWs = byRel.get("bun-app");
    assert.equal(bunWs.package_manager, "bun");
    assert.equal(bunWs.commands.test, "bun run test");

    // Python uv
    const pyWs = byRel.get("ml-py");
    assert.equal(pyWs.name, "ml-service");
    assert.equal(pyWs.package_manager, "uv");
    assert.equal(pyWs.commands.install, "uv sync");
    assert.equal(pyWs.commands.test, "uv run pytest");
    assert.equal(pyWs.commands.lint, "uv run ruff check .");
    assert.equal(pyWs.commands.typecheck, "uv run mypy .");

    // Rust
    const rsWs = byRel.get("core-rs");
    assert.equal(rsWs.package_manager, "cargo");
    assert.equal(rsWs.monorepo.is_workspace_root, true);
    assert.deepEqual(rsWs.monorepo.workspace_patterns, ["crates/a", "crates/b"]);
    assert.equal(rsWs.commands.test, "cargo test");
    assert.equal(rsWs.commands.lint, "cargo clippy");

    // Go
    const goWs = byRel.get("cli-go");
    assert.equal(goWs.name, "github.com/acme/cli-go");
    assert.equal(goWs.package_manager, "go");
    assert.equal(goWs.commands.test, "go test ./...");

    // Makefile
    const mkWs = byRel.get("ops-make");
    assert.equal(mkWs.commands.build, "make build");
    assert.equal(mkWs.commands.test, "make test");
    assert.equal(mkWs.commands.lint, "make lint");

    // Git worktree (.git file)
    const wtWs = byRel.get("api-worktree");
    assert.ok(wtWs);
    assert.equal(wtWs.is_git_repo, true);
    assert.equal(wtWs.git.branch, "wt-branch");

    // max_workspaces capping + include_git: false
    const capped = await callTool("discover_workspaces", {
      path: "discover-root",
      max_workspaces: 3,
      include_git: false,
    });
    assert.equal(capped.isError, false);
    assert.equal(capped.structured.total_found, 3);
    assert.equal(capped.structured.capped, true);
    for (const w of capped.structured.workspaces) {
      assert.equal(w.git, null);
    }

    // Empty dir returns 0 workspaces cleanly
    const emptyDir = path.join(workspace, "empty-scan");
    fs.mkdirSync(emptyDir, { recursive: true });
    const none = await callTool("discover_workspaces", { path: "empty-scan" });
    assert.equal(none.isError, false);
    assert.equal(none.structured.total_found, 0);
    assert.deepEqual(none.structured.workspaces, []);
  });
});
