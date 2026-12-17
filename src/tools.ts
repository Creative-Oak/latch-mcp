import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

const OUTPUT_LIMIT = 32 * 1024; // combined stdout + stderr returned to the model
const CAPTURE_LIMIT = OUTPUT_LIMIT; // head and tail kept per stream while the process runs
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 90_000; // stays below Cloudflare's 100 s origin read timeout (with kill/flush headroom)
const READ_FILE_LIMIT = 64 * 1024; // max bytes of numbered output from read_file
const BATCH_READ_LIMIT = 128 * 1024; // aggregate byte budget for batch_read
const INSPECT_LIMIT = 32 * 1024; // aggregate byte budget for inspect_workspace
const INSPECT_FILE_LIMIT = 4 * 1024; // per-manifest byte cap inside inspect_workspace
const GREP_BYTE_LIMIT = 64 * 1024; // aggregate byte cap for grep output
const MAX_GREP_MATCHES = 200;
const MAX_GREP_CONTEXT_LINES = 600;
const MAX_FILE_RESULTS = 1000;
const BATCH_CONCURRENCY = 8;

const INSPECT_FILES = ["AGENTS.md", "CLAUDE.md", "package.json", "pyproject.toml", "Cargo.toml", "go.mod", "Makefile"];

export interface ToolOptions {
  workspaceDir: string;
}

// ---------- output helpers ----------

/** Keeps the first and last `limit` bytes of a stream, so memory stays bounded for noisy commands. */
class HeadTail {
  private head: Buffer[] = [];
  private headLen = 0;
  private tail: Buffer[] = [];
  private tailLen = 0;
  total = 0;

  constructor(private readonly limit: number) {}

  push(chunk: Buffer): void {
    this.total += chunk.length;
    if (this.headLen < this.limit) {
      const take = chunk.subarray(0, this.limit - this.headLen);
      this.head.push(take);
      this.headLen += take.length;
      chunk = chunk.subarray(take.length);
    }
    if (chunk.length === 0) return;
    this.tail.push(chunk);
    this.tailLen += chunk.length;
    while (this.tailLen - (this.tail[0]?.length ?? 0) >= this.limit) {
      this.tailLen -= this.tail.shift()!.length;
    }
  }

  /** Renders at most `budget` bytes, keeping head and tail with a marker in between. */
  render(budget: number): string {
    const head = Buffer.concat(this.head);
    let tail = Buffer.concat(this.tail);
    if (tail.length > this.limit) tail = tail.subarray(tail.length - this.limit);
    // Nothing evicted: slice head and tail from the full output, not from the two capture buffers.
    const full = this.total === head.length + tail.length ? Buffer.concat([head, tail]) : undefined;
    if (full && full.length <= budget) return full.toString("utf8");
    const headSrc = full ?? head;
    const tailSrc = full ?? tail;
    const keepHead = Math.min(headSrc.length, Math.floor(budget / 2));
    const keepTail = Math.min(tailSrc.length, budget - keepHead);
    const omitted = this.total - keepHead - keepTail;
    return (
      headSrc.subarray(0, keepHead).toString("utf8") +
      `\n\n[... ${omitted} bytes truncated ...]\n\n` +
      tailSrc.subarray(tailSrc.length - keepTail).toString("utf8")
    );
  }
}

/** Splits the combined budget between stdout and stderr; a short stream donates its unused share. */
function splitBudget(outLen: number, errLen: number, budget: number): [number, number] {
  if (outLen + errLen <= budget) return [outLen, errLen];
  const half = Math.floor(budget / 2);
  if (errLen <= half) return [budget - errLen, errLen];
  if (outLen <= half) return [outLen, budget - outLen];
  return [budget - half, half];
}

function text(value: string, isError = false): CallToolResult {
  return { content: [{ type: "text", text: value }], ...(isError ? { isError: true } : {}) };
}

function errorMessage(err: unknown): string {
  const e = err as NodeJS.ErrnoException;
  return `Error: ${e?.code ? `${e.code}: ` : ""}${e?.message ?? String(err)}`;
}

function errorResult(err: unknown): CallToolResult {
  return text(errorMessage(err), true);
}

function which(...candidates: string[]): string | undefined {
  for (const c of candidates) {
    const r = spawnSync("/bin/sh", ["-c", `command -v ${c}`], { encoding: "utf8" });
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
  }
  return undefined;
}

const FD_BIN = which("fdfind", "fd");
const RG_BIN = which("rg");
const GIT_BIN = which("git");

// ---------- process runner ----------

interface RunResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stdout: HeadTail;
  stderr: HeadTail;
}

/** Server secrets and server-only settings that commands run by the agent must not inherit. */
const STRIPPED_ENV = [
  "ADMIN_PASSPHRASE",
  "ADMIN_TOTP_SECRET",
  "JWT_SECRET",
  "OAUTH_CLIENT_SECRET",
  "NODE_ENV",
  "PORT",
  "HOST",
];
const childEnv: NodeJS.ProcessEnv = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !STRIPPED_ENV.includes(k)),
);

const KILL_GRACE_MS = 2000;
const SETTLE_GRACE_MS = 1000;

function runProcess(
  file: string,
  args: string[],
  opts: { cwd: string; timeoutMs: number; onStdout?: (chunk: Buffer, stop: () => void) => void },
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      cwd: opts.cwd,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true, // own session + process group, so a timeout kills the whole tree
    });
    const stdout = new HeadTail(CAPTURE_LIMIT);
    const stderr = new HeadTail(CAPTURE_LIMIT);
    const timers: NodeJS.Timeout[] = [];
    let timedOut = false;
    let killed = false;
    let settled = false;

    const finish = (result: RunResult | Error) => {
      if (settled) return;
      settled = true;
      for (const t of timers) clearTimeout(t);
      if (result instanceof Error) reject(result);
      else resolve(result);
    };

    const killTree = (signal: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        try {
          child.kill(signal);
        } catch {
          // already gone
        }
      }
    };
    const stop = () => {
      if (killed) return;
      killed = true;
      killTree("SIGTERM");
      timers.push(
        setTimeout(() => {
          killTree("SIGKILL");
          // Root-owned descendants (started with sudo) ignore our signals: kill the session as root, best effort.
          if (child.pid !== undefined) {
            spawn("sudo", ["-n", "pkill", "-KILL", "-s", String(child.pid)], { stdio: "ignore" }).on("error", () => {});
          }
        }, KILL_GRACE_MS),
        // A survivor that still holds our pipes would block "close" forever: stop waiting for it.
        setTimeout(() => {
          child.stdout.destroy();
          child.stderr.destroy();
          finish({ exitCode: child.exitCode, signal: child.signalCode, timedOut, stdout, stderr });
        }, KILL_GRACE_MS + SETTLE_GRACE_MS),
      );
    };

    timers.push(
      setTimeout(() => {
        timedOut = true;
        stop();
      }, opts.timeoutMs),
    );

    child.stdout.on("data", (chunk: Buffer) => (opts.onStdout ? opts.onStdout(chunk, stop) : stdout.push(chunk)));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", (err) => finish(err));
    child.on("close", (code, signal) => finish({ exitCode: code, signal, timedOut, stdout, stderr }));
  });
}

function formatShellResult(r: RunResult, timeoutMs: number): string {
  const [outBudget, errBudget] = splitBudget(r.stdout.total, r.stderr.total, OUTPUT_LIMIT);
  const exit = r.exitCode ?? (r.signal ? `null (signal ${r.signal})` : "null");
  const parts: string[] = [];
  if (r.timedOut) parts.push(`timed_out: true (after ${timeoutMs} ms)`);
  parts.push(`exit_code: ${exit}`);
  if (r.stdout.total > 0) parts.push(`--- stdout ---\n${r.stdout.render(outBudget)}`);
  if (r.stderr.total > 0) parts.push(`--- stderr ---\n${r.stderr.render(errBudget)}`);
  if (r.stdout.total === 0 && r.stderr.total === 0) parts.push("(no output)");
  return parts.join("\n");
}

/** Runs a search command in `dir` and collects up to `maxLines` / `maxBytes` of output (paths made relative to `dir`). */
async function collectLines(
  bin: string,
  args: string[],
  dir: string,
  opts: {
    maxLines: number;
    maxBytes?: number;
    keepEmpty?: boolean;
    timeoutMs?: number;
    keep?: (line: string) => boolean;
  },
): Promise<{ lines: string[]; capped: "lines" | "bytes" | false; result: RunResult }> {
  const lines: string[] = [];
  let bytes = 0;
  let capped: "lines" | "bytes" | false = false;
  let buffered = "";
  const decoder = new StringDecoder("utf8");
  const keep = opts.keep ?? (() => true);

  const add = (raw: string, stop?: () => void) => {
    if (capped) return;
    if (!raw && !opts.keepEmpty) return;
    const line = raw.startsWith("./") ? raw.slice(2) : raw.startsWith(dir + path.sep) ? raw.slice(dir.length + 1) : raw;
    if (line && !keep(line)) return;
    if (lines.length >= opts.maxLines) {
      capped = "lines";
      stop?.();
      return;
    }
    const lineBytes = Buffer.byteLength(line, "utf8") + 1;
    if (opts.maxBytes !== undefined && bytes + lineBytes > opts.maxBytes && lines.length > 0) {
      capped = "bytes";
      stop?.();
      return;
    }
    lines.push(line);
    bytes += lineBytes;
  };

  const result = await runProcess(bin, args, {
    cwd: dir,
    timeoutMs: opts.timeoutMs ?? 30_000,
    onStdout: (chunk, stop) => {
      buffered += decoder.write(chunk);
      const parts = buffered.split("\n");
      buffered = parts.pop() ?? "";
      for (const part of parts) add(part, stop);
    },
  });
  buffered += decoder.end();
  if (buffered) add(buffered);
  return { lines, capped, result };
}

// ---------- fs, edit & search helpers ----------

async function atomicWrite(file: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  let mode: number | undefined;
  try {
    mode = (await fs.stat(file)).mode & 0o7777;
  } catch {
    // new file
  }
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    await fs.writeFile(tmp, content, { encoding: "utf8", mode: mode ?? 0o644 });
    if (mode !== undefined) await fs.chmod(tmp, mode);
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.rm(tmp, { force: true });
    throw err;
  }
}

function lineOf(content: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) if (content.charCodeAt(i) === 10) line++;
  return line;
}

function formatNumberedLines(lines: string[], start: number, end: number): string {
  const width = String(end).length;
  const out: string[] = [];
  for (let i = start; i <= end; i++) {
    out.push(`${String(i).padStart(width)}\t${lines[i - 1] ?? ""}`);
  }
  return out.join("\n");
}

async function readTextFile(
  file: string,
  startLine?: number,
  endLine?: number,
  maxBytes = READ_FILE_LIMIT,
): Promise<{ text: string; isError: boolean }> {
  try {
    const buf = await fs.readFile(file);
    if (buf.subarray(0, 8192).includes(0)) return { text: `Error: ${file} looks like a binary file`, isError: true };
    const lines = buf.toString("utf8").split("\n");
    if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
    const total = lines.length;
    const start = startLine ?? 1;
    const end = Math.min(endLine ?? total, total);
    if (start > total && total > 0) {
      return { text: `Error: start_line ${start} is past the end of the file (${total} lines)`, isError: true };
    }
    if (end < start) return { text: `Error: end_line ${end} is before start_line ${start}`, isError: true };
    const width = String(end).length;
    const out: string[] = [];
    let size = 0;
    let last = start - 1;
    for (let i = start; i <= end; i++) {
      let row = `${String(i).padStart(width)}\t${lines[i - 1] ?? ""}`;
      let rowBytes = Buffer.byteLength(row, "utf8") + 1;
      if (size + rowBytes > maxBytes && out.length > 0) break;
      if (rowBytes > maxBytes) {
        row = `${row.slice(0, Math.max(64, maxBytes - 64))} [... line ${i} truncated: ${row.length} chars]`;
        rowBytes = Buffer.byteLength(row, "utf8") + 1;
      }
      out.push(row);
      size += rowBytes;
      last = i;
    }
    let footer = `\n[${file}: lines ${start}-${last} of ${total}]`;
    if (last < end) footer += ` Output truncated; continue with start_line=${last + 1}.`;
    return { text: out.join("\n") + footer, isError: false };
  } catch (err) {
    return { text: errorMessage(err), isError: true };
  }
}

/** Finds the closest candidate line window for a failed exact match so the model can self-correct without a read_file turn. */
function findClosestSnippet(file: string, content: string, oldStr: string): string | undefined {
  const fileLines = content.split("\n");
  if (fileLines.length > 20_000) return undefined;
  const trimmedFile = fileLines.map((l) => l.trim());
  const needleLines = oldStr
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (needleLines.length === 0) return undefined;

  const anchor = needleLines.reduce((a, b) => (b.length > a.length ? b : a), needleLines[0]!);
  const windowSize = Math.min(Math.max(needleLines.length, 1), 10);
  const needleSet = new Set(needleLines);

  let bestIdx = -1;
  let bestScore = 0;
  for (let i = 0; i < trimmedFile.length; i++) {
    const line = trimmedFile[i]!;
    if (!line) continue;
    let score = 0;
    if (needleSet.has(line)) score += 3;
    else if (anchor.length >= 6 && (line.includes(anchor) || anchor.includes(line))) score += 2;
    else continue;

    // Score surrounding lines in the window.
    const end = Math.min(trimmedFile.length, i + windowSize);
    for (let j = i + 1; j < end; j++) {
      if (needleSet.has(trimmedFile[j]!)) score += 2;
    }
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }
  if (bestIdx < 0) return undefined;

  const start = Math.max(1, bestIdx);
  const end = Math.min(fileLines.length, bestIdx + windowSize + 2);
  return `Closest candidate at ${file}:${start}-${end}:\n${formatNumberedLines(fileLines, start, end)}`;
}

type EditOutcome = { ok: true; updated: string; line: number } | { ok: false; error: string };

function applyEditToContent(file: string, content: string, oldStr: string, newStr: string): EditOutcome {
  const first = content.indexOf(oldStr);
  if (first < 0) {
    const hint = findClosestSnippet(file, content, oldStr);
    return {
      ok: false,
      error: `Error: old_str not found in ${file}${hint ? `\n${hint}` : ""}`,
    };
  }
  const positions = [first];
  for (let i = content.indexOf(oldStr, first + 1); i >= 0; i = content.indexOf(oldStr, i + 1)) {
    positions.push(i);
    if (positions.length >= 20) break;
  }
  if (positions.length > 1) {
    const fileLines = content.split("\n");
    const lineNums = positions.map((i) => lineOf(content, i));
    const previews = lineNums.slice(0, 5).map((ln) => {
      const start = Math.max(1, ln - 1);
      const end = Math.min(fileLines.length, ln + 1);
      return `--- around line ${ln} ---\n${formatNumberedLines(fileLines, start, end)}`;
    });
    return {
      ok: false,
      error:
        `Error: old_str matches ${positions.length}${positions.length >= 20 ? "+" : ""} locations in ${file} (lines ${lineNums.join(", ")}). ` +
        `Include more surrounding context so it matches exactly once.\n${previews.join("\n")}`,
    };
  }
  const updated = content.slice(0, first) + newStr + content.slice(first + oldStr.length);
  return { ok: true, updated, line: lineOf(content, first) };
}

async function runFileSearch(
  dir: string,
  opts: { pattern?: string; glob?: string; maxDepth?: number; maxResults?: number; maxBytes?: number },
): Promise<{ text: string; isError: boolean }> {
  const timeoutNote = "[search timed out after 30 s; results are incomplete — narrow the path, glob or pattern]";
  const maxResults = opts.maxResults ?? MAX_FILE_RESULTS;
  const pathGlob = !!opts.glob && opts.glob.includes("/");
  let bin: string;
  let args: string[];
  let nameRe: RegExp | undefined;
  if (RG_BIN && (!FD_BIN || pathGlob)) {
    // rg matches globs against paths relative to the search root, so path globs like src/**/*.ts work.
    bin = RG_BIN;
    args = ["--files", "--hidden", "-g", "!.git", "--color", "never"];
    if (opts.maxDepth) args.push("--max-depth", String(opts.maxDepth));
    if (opts.glob) args.push("-g", opts.glob);
    args.push("--", ".");
    if (opts.pattern) nameRe = new RegExp(opts.pattern);
  } else if (FD_BIN) {
    bin = FD_BIN;
    args = ["--type", "f", "--hidden", "--exclude", ".git", "--color", "never"];
    if (opts.maxDepth) args.push("--max-depth", String(opts.maxDepth));
    if (opts.glob) {
      // fd takes one pattern: the glob goes to fd and the regex is applied to names below.
      if (pathGlob) args.push("--full-path", "--glob", "--", `**/${opts.glob.replace(/^\/+/, "")}`, ".");
      else args.push("--glob", "--", opts.glob, ".");
      if (opts.pattern) nameRe = new RegExp(opts.pattern);
    } else {
      args.push("--", opts.pattern || ".", ".");
    }
  } else {
    return { text: "Error: neither fd/fdfind nor rg is installed", isError: true };
  }
  const { lines, capped, result: r } = await collectLines(bin, args, dir, {
    maxLines: maxResults,
    maxBytes: opts.maxBytes,
    keep: (line) => !nameRe || nameRe.test(path.basename(line)),
  });
  if (r.timedOut) return { text: (lines.length ? lines.join("\n") + "\n" : "") + timeoutNote, isError: true };
  if (r.exitCode !== 0 && !capped && lines.length === 0 && r.stderr.total > 0) {
    return { text: `Error: ${r.stderr.render(4096)}`, isError: true };
  }
  const note = capped
    ? `\n[capped at ${lines.length} files; narrow the search]`
    : `\n[${lines.length} files under ${dir}]`;
  return { text: (lines.length ? lines.join("\n") : "(no files found)") + note, isError: false };
}

async function runGrepSearch(
  dir: string,
  opts: { pattern?: string; glob?: string; maxDepth?: number; contextLines?: number; maxBytes?: number },
): Promise<{ text: string; isError: boolean }> {
  const timeoutNote = "[search timed out after 30 s; results are incomplete — narrow the path, glob or pattern]";
  if (!opts.pattern) return { text: "Error: pattern is required for mode=grep", isError: true };
  if (!RG_BIN) return { text: "Error: ripgrep (rg) is not installed", isError: true };
  const ctx = opts.contextLines ?? 0;
  const maxLines = ctx > 0 ? Math.min(MAX_GREP_MATCHES * (1 + ctx * 2), MAX_GREP_CONTEXT_LINES) : MAX_GREP_MATCHES;
  const args = [
    "--line-number",
    "--heading",
    "--with-filename",
    "--color",
    "never",
    "--hidden",
    "-g",
    "!.git",
    "--max-columns",
    "400",
    "--max-columns-preview",
  ];
  if (ctx > 0) args.push("-C", String(ctx));
  if (opts.maxDepth) args.push("--max-depth", String(opts.maxDepth));
  if (opts.glob) args.push("-g", opts.glob);
  args.push("-e", opts.pattern, "--", ".");

  const { lines, capped, result: r } = await collectLines(RG_BIN, args, dir, {
    maxLines,
    maxBytes: opts.maxBytes ?? GREP_BYTE_LIMIT,
    keepEmpty: true,
  });
  // Trim trailing empty line emitted by rg --heading.
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  if (r.timedOut) return { text: (lines.length ? lines.join("\n") + "\n" : "") + timeoutNote, isError: true };
  if (r.exitCode === 2 && lines.length === 0) return { text: `Error: ${r.stderr.render(4096)}`, isError: true };
  if (lines.length === 0) return { text: `(no matches for /${opts.pattern}/ under ${dir})`, isError: false };
  const note = capped
    ? `\n[output capped (${capped}); narrow the path, glob or pattern]`
    : `\n[search complete under ${dir}]`;
  return { text: lines.join("\n") + note, isError: false };
}

async function mapConcurrent<T, R>(items: T[], limit: number, fn: (item: T, idx: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const idx = next++;
      if (idx >= items.length) return;
      results[idx] = await fn(items[idx]!, idx);
    }
  });
  await Promise.all(workers);
  return results;
}

// ---------- registration ----------

/** Pre-builds schemas and handlers once per app instance so per-request registration is cheap. */
export function createToolRegistrar(opts: ToolOptions): (server: McpServer) => void {
  const resolvePath = (p: string) => path.resolve(opts.workspaceDir, p);

  // 1. run_shell
  const runShellConfig = {
    title: "Run shell command",
    description:
      "Run a command with `/bin/bash -c` as the container user (passwordless sudo is available). " +
      `Default cwd is ${opts.workspaceDir}. Chain related commands with && to avoid extra turns. ` +
      "Returns exit_code and non-empty stdout/stderr; combined output is truncated to ~32 KB (head and tail kept).",
    inputSchema: {
      command: z.string().min(1).describe("Bash command to run"),
      cwd: z.string().optional().describe(`Working directory (absolute, or relative to ${opts.workspaceDir})`),
      timeout_ms: z
        .number()
        .int()
        .positive()
        .max(MAX_TIMEOUT_MS)
        .optional()
        .describe(`Timeout in ms (default ${DEFAULT_TIMEOUT_MS}, max ${MAX_TIMEOUT_MS})`),
    },
    annotations: { destructiveHint: true, openWorldHint: true },
  };
  const runShellHandler = async ({ command, cwd, timeout_ms }: { command: string; cwd?: string; timeout_ms?: number }) => {
    try {
      const dir = resolvePath(cwd ?? ".");
      const timeoutMs = Math.min(timeout_ms ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);
      const r = await runProcess("/bin/bash", ["-c", command], { cwd: dir, timeoutMs });
      return text(formatShellResult(r, timeoutMs), r.timedOut);
    } catch (err) {
      return errorResult(err);
    }
  };

  // 2. read_file
  const readFileConfig = {
    title: "Read file",
    description:
      "Read a text file with 1-based line numbers. Use start_line/end_line (inclusive) for large files. " +
      "Output is capped at ~64 KB; the response says where to continue. Prefer batch_read when reading multiple files.",
    inputSchema: {
      path: z.string().min(1).describe(`File path (absolute, or relative to ${opts.workspaceDir})`),
      start_line: z.number().int().min(1).optional().describe("First line to return (1-based, default 1)"),
      end_line: z.number().int().min(1).optional().describe("Last line to return (inclusive, default end of file)"),
    },
    annotations: { readOnlyHint: true },
  };
  const readFileHandler = async ({ path: p, start_line, end_line }: { path: string; start_line?: number; end_line?: number }) => {
    const res = await readTextFile(resolvePath(p), start_line, end_line, READ_FILE_LIMIT);
    return text(res.text, res.isError);
  };

  // 3. write_file
  const writeFileConfig = {
    title: "Write file",
    description: "Create or overwrite a file atomically. Parent directories are created as needed.",
    inputSchema: {
      path: z.string().min(1).describe(`File path (absolute, or relative to ${opts.workspaceDir})`),
      content: z.string().describe("Full file content"),
    },
    annotations: { destructiveHint: true, idempotentHint: true },
  };
  const writeFileHandler = async ({ path: p, content }: { path: string; content: string }) => {
    try {
      const file = resolvePath(p);
      await atomicWrite(file, content);
      return text(`Wrote ${Buffer.byteLength(content, "utf8")} bytes to ${file}`);
    } catch (err) {
      return errorResult(err);
    }
  };

  // 4. edit_file
  const editFileConfig = {
    title: "Edit file",
    description:
      "Replace one exact occurrence of old_str with new_str. On mismatch or ambiguity, returns candidate snippets " +
      "so you can retry immediately. Prefer edit_files when making multiple edits or running a verification command.",
    inputSchema: {
      path: z.string().min(1).describe(`File path (absolute, or relative to ${opts.workspaceDir})`),
      old_str: z.string().min(1).describe("Exact text to replace (must occur exactly once)"),
      new_str: z.string().describe("Replacement text"),
    },
    annotations: { destructiveHint: true },
  };
  const editFileHandler = async ({ path: p, old_str, new_str }: { path: string; old_str: string; new_str: string }) => {
    try {
      const file = resolvePath(p);
      const content = await fs.readFile(file, "utf8");
      const outcome = applyEditToContent(file, content, old_str, new_str);
      if (!outcome.ok) return text(outcome.error, true);
      await atomicWrite(file, outcome.updated);
      return text(`Edited ${file} at line ${outcome.line}`);
    } catch (err) {
      return errorResult(err);
    }
  };

  // 5. edit_files
  const editFilesConfig = {
    title: "Batch edit files",
    description:
      "Apply 1-50 exact edits across one or more files atomically (validated in memory first; no files are modified if any edit fails). " +
      "Optionally runs a `verify` shell command immediately after edits succeed and returns both results in one turn.",
    inputSchema: {
      edits: z
        .array(
          z.object({
            path: z.string().min(1).describe(`File path (absolute, or relative to ${opts.workspaceDir})`),
            old_str: z.string().min(1).describe("Exact text to replace (must occur once in the file at this step)"),
            new_str: z.string().describe("Replacement text"),
          }),
        )
        .min(1)
        .max(50)
        .describe("Ordered list of exact edits to apply"),
      verify: z
        .object({
          command: z.string().min(1).describe("Verification bash command to run after edits succeed (e.g. 'npm test')"),
          cwd: z.string().optional().describe(`Working directory (default ${opts.workspaceDir})`),
          timeout_ms: z
            .number()
            .int()
            .positive()
            .max(MAX_TIMEOUT_MS)
            .optional()
            .describe(`Timeout in ms (default ${DEFAULT_TIMEOUT_MS}, max ${MAX_TIMEOUT_MS})`),
        })
        .optional()
        .describe("Optional verification command run after edits are written (edits are kept even if verification fails)"),
    },
    annotations: { destructiveHint: true, openWorldHint: true },
  };
  const editFilesHandler = async ({
    edits,
    verify,
  }: {
    edits: Array<{ path: string; old_str: string; new_str: string }>;
    verify?: { command: string; cwd?: string; timeout_ms?: number };
  }) => {
    try {
      const resolvedEdits = edits.map((e, i) => ({ ...e, file: resolvePath(e.path), index: i + 1 }));
      const uniqueFiles = [...new Set(resolvedEdits.map((e) => e.file))];
      const contents = new Map<string, string>();
      const readErrors: string[] = [];

      await Promise.all(
        uniqueFiles.map(async (file) => {
          try {
            contents.set(file, await fs.readFile(file, "utf8"));
          } catch (err) {
            readErrors.push(`${file}: ${errorMessage(err)}`);
          }
        }),
      );

      if (readErrors.length > 0) {
        return text(`Edit batch aborted (0 files modified):\n${readErrors.join("\n")}`, true);
      }

      const appliedSummary: string[] = [];
      const failures: string[] = [];
      const dirtyFiles = new Set<string>();

      for (const edit of resolvedEdits) {
        const current = contents.get(edit.file)!;
        const outcome = applyEditToContent(edit.file, current, edit.old_str, edit.new_str);
        if (!outcome.ok) {
          failures.push(`[edit #${edit.index}] ${outcome.error}`);
        } else {
          contents.set(edit.file, outcome.updated);
          dirtyFiles.add(edit.file);
          appliedSummary.push(`- ${edit.file}:${outcome.line}`);
        }
      }

      if (failures.length > 0) {
        return text(`Edit batch aborted (0 files modified):\n${failures.join("\n\n")}`, true);
      }

      await Promise.all([...dirtyFiles].map((file) => atomicWrite(file, contents.get(file)!)));

      const header = `Applied ${edits.length} edit${edits.length === 1 ? "" : "s"} across ${dirtyFiles.size} file${dirtyFiles.size === 1 ? "" : "s"}:\n${appliedSummary.join("\n")}`;
      if (!verify) return text(header);

      const dir = resolvePath(verify.cwd ?? ".");
      const timeoutMs = Math.min(verify.timeout_ms ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);
      const r = await runProcess("/bin/bash", ["-c", verify.command], { cwd: dir, timeoutMs });
      return text(`${header}\n\n--- verify ---\n${formatShellResult(r, timeoutMs)}`, r.timedOut);
    } catch (err) {
      return errorResult(err);
    }
  };

  // 6. search_workspace
  const searchWorkspaceConfig = {
    title: "Search workspace",
    description:
      "mode=files: list files (respects .gitignore); `pattern` is a regex on file names, `glob` a glob on paths relative to `path`. " +
      `mode=grep: search file contents with ripgrep grouped by filename; \`pattern\` is a regex, \`glob\` filters files, ` +
      "`context_lines` (0-10) includes surrounding lines so you can skip follow-up reads.",
    inputSchema: {
      mode: z.enum(["files", "grep"]).describe("files = list files, grep = search contents"),
      path: z.string().optional().describe(`Directory to search (default ${opts.workspaceDir})`),
      pattern: z.string().optional().describe("Regex (required for grep; optional file-name filter for files)"),
      max_depth: z.number().int().min(1).max(100).optional().describe("Max directory depth"),
      glob: z.string().optional().describe("Glob filter, e.g. '*.ts' or 'src/**/*.py'"),
      context_lines: z.number().int().min(0).max(10).optional().describe("Context lines around grep matches (0-10, default 0)"),
    },
    annotations: { readOnlyHint: true },
  };
  const searchWorkspaceHandler = async ({
    mode,
    path: p,
    pattern,
    max_depth,
    glob,
    context_lines,
  }: {
    mode: "files" | "grep";
    path?: string;
    pattern?: string;
    max_depth?: number;
    glob?: string;
    context_lines?: number;
  }) => {
    try {
      const dir = resolvePath(p ?? ".");
      await fs.access(dir);
      const res =
        mode === "files"
          ? await runFileSearch(dir, { pattern, glob, maxDepth: max_depth })
          : await runGrepSearch(dir, { pattern, glob, maxDepth: max_depth, contextLines: context_lines });
      return text(res.text, res.isError);
    } catch (err) {
      return errorResult(err);
    }
  };

  // 7. batch_read
  const batchReadConfig = {
    title: "Batch read and search",
    description:
      "Run 1-25 read-only operations (read, files, grep) concurrently in a single tool call. " +
      "Use this instead of multiple separate read_file / search_workspace calls to eliminate round-trip latency.",
    inputSchema: {
      operations: z
        .array(
          z.object({
            type: z.enum(["read", "files", "grep"]).describe("Operation kind"),
            path: z.string().optional().describe(`File path (required for read) or search directory (default ${opts.workspaceDir})`),
            start_line: z.number().int().min(1).optional().describe("read: first line (1-based)"),
            end_line: z.number().int().min(1).optional().describe("read: last line (inclusive)"),
            pattern: z.string().optional().describe("grep: required regex; files: optional filename regex"),
            glob: z.string().optional().describe("files/grep: glob filter"),
            max_depth: z.number().int().min(1).max(100).optional().describe("files/grep: max directory depth"),
            context_lines: z.number().int().min(0).max(10).optional().describe("grep: context lines (0-10)"),
          }),
        )
        .min(1)
        .max(25)
        .describe("Read-only operations to run concurrently"),
    },
    annotations: { readOnlyHint: true },
  };
  const batchReadHandler = async ({
    operations,
  }: {
    operations: Array<{
      type: "read" | "files" | "grep";
      path?: string;
      start_line?: number;
      end_line?: number;
      pattern?: string;
      glob?: string;
      max_depth?: number;
      context_lines?: number;
    }>;
  }) => {
    const perOpBudget = Math.max(8 * 1024, Math.min(READ_FILE_LIMIT, Math.floor(BATCH_READ_LIMIT / operations.length) * 2));
    const results = await mapConcurrent(operations, BATCH_CONCURRENCY, async (op, idx) => {
      const label = op.path ? `${op.type} ${op.path}` : op.pattern ? `${op.type} /${op.pattern}/` : op.type;
      try {
        if (op.type === "read") {
          if (!op.path) return { header: `=== [${idx + 1}] ${label} ===`, text: "Error: path is required for type=read" };
          const res = await readTextFile(resolvePath(op.path), op.start_line, op.end_line, perOpBudget);
          return { header: `=== [${idx + 1}] ${label} ===`, text: res.text };
        }
        const dir = resolvePath(op.path ?? ".");
        await fs.access(dir);
        const res =
          op.type === "files"
            ? await runFileSearch(dir, { pattern: op.pattern, glob: op.glob, maxDepth: op.max_depth, maxBytes: perOpBudget })
            : await runGrepSearch(dir, {
                pattern: op.pattern,
                glob: op.glob,
                maxDepth: op.max_depth,
                contextLines: op.context_lines,
                maxBytes: perOpBudget,
              });
        return { header: `=== [${idx + 1}] ${label} ===`, text: res.text };
      } catch (err) {
        return { header: `=== [${idx + 1}] ${label} ===`, text: errorMessage(err) };
      }
    });

    const sections: string[] = [];
    let totalBytes = 0;
    let omittedFrom = -1;
    for (let i = 0; i < results.length; i++) {
      const block = `${results[i]!.header}\n${results[i]!.text}`;
      const blockBytes = Buffer.byteLength(block, "utf8") + 2;
      if (totalBytes + blockBytes > BATCH_READ_LIMIT && sections.length > 0) {
        omittedFrom = i + 1;
        break;
      }
      sections.push(block);
      totalBytes += blockBytes;
    }
    if (omittedFrom > 0) {
      sections.push(`[batch_read budget (${BATCH_READ_LIMIT} bytes) reached; operations ${omittedFrom}-${results.length} omitted — narrow line ranges or split the batch]`);
    }
    return text(sections.join("\n\n"));
  };

  // 8. inspect_workspace
  const inspectWorkspaceConfig = {
    title: "Inspect workspace",
    description:
      "Fast single-call repository orientation: returns git branch/status/recent commits, bounded file tree, " +
      "and key instruction/manifest files (AGENTS.md, CLAUDE.md, package.json, pyproject.toml, Cargo.toml, go.mod, Makefile).",
    inputSchema: {
      path: z.string().optional().describe(`Directory to inspect (default ${opts.workspaceDir})`),
      max_depth: z.number().int().min(1).max(5).optional().describe("Directory tree depth (1-5, default 2)"),
    },
    annotations: { readOnlyHint: true },
  };
  const inspectWorkspaceHandler = async ({ path: p, max_depth }: { path?: string; max_depth?: number }) => {
    try {
      const dir = resolvePath(p ?? ".");
      await fs.access(dir);
      const depth = max_depth ?? 2;

      const [gitSection, treeSection, manifests] = await Promise.all([
        (async () => {
          if (!GIT_BIN) return undefined;
          const branchRes = await runProcess(GIT_BIN, ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: dir, timeoutMs: 5_000 });
          if (branchRes.exitCode !== 0) return undefined;
          const [statusRes, logRes] = await Promise.all([
            runProcess(GIT_BIN, ["status", "--short"], { cwd: dir, timeoutMs: 5_000 }),
            runProcess(GIT_BIN, ["log", "-n", "3", "--oneline"], { cwd: dir, timeoutMs: 5_000 }),
          ]);
          const branch = branchRes.stdout.render(256).trim();
          const statusRaw = statusRes.stdout.render(4096).trim();
          const statusLines = statusRaw ? statusRaw.split("\n") : [];
          const statusText =
            statusLines.length === 0
              ? "(clean)"
              : statusLines.slice(0, 40).join("\n") + (statusLines.length > 40 ? `\n[... ${statusLines.length - 40} more]` : "");
          const logText = logRes.stdout.render(1024).trim();
          return `=== git ===\nbranch: ${branch}\nstatus:\n${statusText}${logText ? `\nrecent commits:\n${logText}` : ""}`;
        })(),
        runFileSearch(dir, { maxDepth: depth, maxResults: 150, maxBytes: 8 * 1024 }).then(
          (r) => `=== files (max_depth=${depth}) ===\n${r.text}`,
        ),
        Promise.all(
          INSPECT_FILES.map(async (name) => {
            const full = path.join(dir, name);
            try {
              const stat = await fs.stat(full);
              if (!stat.isFile()) return undefined;
              const raw = await fs.readFile(full, "utf8");
              const clipped =
                Buffer.byteLength(raw, "utf8") > INSPECT_FILE_LIMIT
                  ? raw.slice(0, INSPECT_FILE_LIMIT) + `\n[... truncated at ${INSPECT_FILE_LIMIT} bytes; use read_file for full file]`
                  : raw.trimEnd();
              return `=== ${name} ===\n${clipped}`;
            } catch {
              return undefined;
            }
          }),
        ),
      ]);

      const sections = [gitSection, treeSection, ...manifests].filter((s): s is string => !!s);
      const out: string[] = [];
      let bytes = 0;
      for (const s of sections) {
        const sBytes = Buffer.byteLength(s, "utf8") + 2;
        if (bytes + sBytes > INSPECT_LIMIT && out.length > 0) {
          out.push(`[inspect_workspace budget (${INSPECT_LIMIT} bytes) reached; remaining files omitted]`);
          break;
        }
        out.push(s);
        bytes += sBytes;
      }
      return text(out.join("\n\n"));
    } catch (err) {
      return errorResult(err);
    }
  };

  return (server: McpServer) => {
    server.registerTool("run_shell", runShellConfig, runShellHandler);
    server.registerTool("read_file", readFileConfig, readFileHandler);
    server.registerTool("write_file", writeFileConfig, writeFileHandler);
    server.registerTool("edit_file", editFileConfig, editFileHandler);
    server.registerTool("edit_files", editFilesConfig, editFilesHandler);
    server.registerTool("search_workspace", searchWorkspaceConfig, searchWorkspaceHandler);
    server.registerTool("batch_read", batchReadConfig, batchReadHandler);
    server.registerTool("inspect_workspace", inspectWorkspaceConfig, inspectWorkspaceHandler);
  };
}

export function registerTools(server: McpServer, opts: ToolOptions): void {
  createToolRegistrar(opts)(server);
}
