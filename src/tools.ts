import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  applyEditToContent,
  atomicWrite,
  EditHistory,
  executeEditBatch,
  executeUndoEdit,
  formatHashMismatch,
  hashContent,
  normalizeExpectedHash,
  type EditInput,
  type VerifyInput,
} from "./edits.js";
import { buildSafeEnv, createProcessTools, type ProcessManager } from "./processes.js";
import { createGitToolRegistrar } from "./git.js";
import { createIntelligenceRegistrar } from "./intelligence.js";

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
  maxEditHistoryEntries?: number;
  maxEditHistoryBytes?: number;
  processManager?: ProcessManager;
  intelligence?: ReturnType<typeof createIntelligenceRegistrar>;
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

export function toolResult(
  value: string,
  structuredContent?: Record<string, unknown>,
  isError = false,
): CallToolResult {
  return {
    content: [{ type: "text", text: value }],
    ...(structuredContent !== undefined ? { structuredContent } : {}),
    ...(isError ? { isError: true } : {}),
  };
}

function text(value: string, isError = false): CallToolResult {
  return toolResult(value, undefined, isError);
}

export function errorMessage(err: unknown): string {
  const e = err as NodeJS.ErrnoException;
  return `Error: ${e?.code ? `${e.code}: ` : ""}${e?.message ?? String(err)}`;
}

export function errorResult(err: unknown): CallToolResult {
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
export const GIT_BIN = which("git");
const DIFF_BIN = which("diff");

// ---------- process runner ----------

interface RunResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stdout: HeadTail;
  stderr: HeadTail;
}

const childEnv = buildSafeEnv();

const KILL_GRACE_MS = 2000;
const SETTLE_GRACE_MS = 1000;

export function runProcess(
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
            spawn("sudo", ["-n", "pkill", "-KILL", "-s", String(child.pid)], { stdio: "ignore", env: childEnv }).on("error", () => {});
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

interface ShellStructured {
  [key: string]: unknown;
  cwd: string;
  exit_code: number | null;
  signal: string | null;
  timed_out: boolean;
  timeout_ms: number;
  stdout: string;
  stderr: string;
  stdout_bytes: number;
  stderr_bytes: number;
  stdout_truncated: boolean;
  stderr_truncated: boolean;
}

function renderShellResult(r: RunResult, cwd: string, timeoutMs: number): { text: string; structured: ShellStructured } {
  const [outBudget, errBudget] = splitBudget(r.stdout.total, r.stderr.total, OUTPUT_LIMIT);
  const exit = r.exitCode ?? (r.signal ? `null (signal ${r.signal})` : "null");
  const parts: string[] = [];
  if (r.timedOut) parts.push(`timed_out: true (after ${timeoutMs} ms)`);
  parts.push(`exit_code: ${exit}`);
  const stdoutText = r.stdout.total > 0 ? r.stdout.render(outBudget) : "";
  const stderrText = r.stderr.total > 0 ? r.stderr.render(errBudget) : "";
  if (r.stdout.total > 0) parts.push(`--- stdout ---\n${stdoutText}`);
  if (r.stderr.total > 0) parts.push(`--- stderr ---\n${stderrText}`);
  if (r.stdout.total === 0 && r.stderr.total === 0) parts.push("(no output)");
  return {
    text: parts.join("\n"),
    structured: {
      cwd,
      exit_code: r.exitCode,
      signal: r.signal,
      timed_out: r.timedOut,
      timeout_ms: timeoutMs,
      stdout: stdoutText,
      stderr: stderrText,
      stdout_bytes: r.stdout.total,
      stderr_bytes: r.stderr.total,
      stdout_truncated: r.stdout.total > outBudget,
      stderr_truncated: r.stderr.total > errBudget,
    },
  };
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

// ---------- fs & search helpers ----------

interface ReadFileStructured {
  [key: string]: unknown;
  path: string;
  start_line: number;
  end_line: number;
  total_lines: number;
  bytes: number;
  truncated: boolean;
  next_start_line: number | null;
  line_truncated: boolean;
  content: string;
}

async function readTextFile(
  file: string,
  startLine?: number,
  endLine?: number,
  maxBytes = READ_FILE_LIMIT,
): Promise<{ text: string; isError: boolean; structured?: ReadFileStructured }> {
  try {
    const buf = await fs.readFile(file);
    if (buf.subarray(0, 8192).includes(0)) return { text: `Error: ${file} looks like a binary file`, isError: true };
    const rawText = buf.toString("utf8");
    const hash = hashContent(rawText);
    const lines = rawText.split("\n");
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
    const rawOut: string[] = [];
    let size = 0;
    let last = start - 1;
    let lineTruncated = false;
    for (let i = start; i <= end; i++) {
      const rawLine = lines[i - 1] ?? "";
      const prefix = `${String(i).padStart(width)}\t`;
      let row = `${prefix}${rawLine}`;
      let contentLine = rawLine;
      let rowBytes = Buffer.byteLength(row, "utf8") + 1;
      if (size + rowBytes > maxBytes && out.length > 0) break;
      if (rowBytes > maxBytes) {
        row = `${row.slice(0, Math.max(64, maxBytes - 64))} [... line ${i} truncated: ${row.length} chars]`;
        contentLine = row.slice(prefix.length);
        rowBytes = Buffer.byteLength(row, "utf8") + 1;
        lineTruncated = true;
      }
      out.push(row);
      rawOut.push(contentLine);
      size += rowBytes;
      last = i;
    }
    const truncated = last < end;
    let footer = `\n[${file}: lines ${start}-${last} of ${total} | sha256:${hash}]`;
    if (truncated) footer += ` Output truncated; continue with start_line=${last + 1}.`;
    return {
      text: out.join("\n") + footer,
      isError: false,
      structured: {
        path: file, sha256: hash,
        start_line: start,
        end_line: last,
        total_lines: total,
        bytes: buf.byteLength,
        truncated,
        next_start_line: truncated ? last + 1 : null,
        line_truncated: lineTruncated,
        content: rawOut.join("\n"),
      },
    };
  } catch (err) {
    return { text: errorMessage(err), isError: true };
  }
}

interface FileSearchStructured {
  [key: string]: unknown;
  mode: "files";
  root: string;
  capped: boolean;
  capped_by?: "lines" | "bytes";
  files: string[];
  file_count: number;
}

interface GrepMatch {
  path: string;
  line: number;
  text: string;
}

interface GrepSearchStructured {
  [key: string]: unknown;
  mode: "grep";
  root: string;
  capped: boolean;
  capped_by?: "lines" | "bytes";
  matches: GrepMatch[];
  match_count: number;
  matched_files: string[];
}

function parseRgHeadingMatches(lines: string[]): { matches: GrepMatch[]; matchedFiles: string[] } {
  const matches: GrepMatch[] = [];
  const matchedFiles: string[] = [];
  const seenFiles = new Set<string>();
  let currentFile: string | undefined;
  for (const line of lines) {
    if (line === "") {
      currentFile = undefined;
      continue;
    }
    if (currentFile === undefined) {
      currentFile = line;
      continue;
    }
    if (line === "--") continue;
    const m = /^(\d+):(.*)$/.exec(line);
    if (m) {
      if (!seenFiles.has(currentFile)) {
        seenFiles.add(currentFile);
        matchedFiles.push(currentFile);
      }
      matches.push({ path: currentFile, line: Number(m[1]), text: m[2]! });
    }
  }
  return { matches, matchedFiles };
}

async function runFileSearch(
  dir: string,
  opts: { pattern?: string; glob?: string; maxDepth?: number; maxResults?: number; maxBytes?: number },
): Promise<{ text: string; isError: boolean; structured?: FileSearchStructured }> {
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
  return {
    text: (lines.length ? lines.join("\n") : "(no files found)") + note,
    isError: false,
    structured: {
      mode: "files",
      root: dir,
      capped: capped !== false,
      ...(capped ? { capped_by: capped } : {}),
      files: lines,
      file_count: lines.length,
    },
  };
}

async function runGrepSearch(
  dir: string,
  opts: { pattern?: string; glob?: string; maxDepth?: number; contextLines?: number; maxBytes?: number },
): Promise<{ text: string; isError: boolean; structured?: GrepSearchStructured }> {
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
  if (lines.length === 0) {
    return {
      text: `(no matches for /${opts.pattern}/ under ${dir})`,
      isError: false,
      structured: {
        mode: "grep",
        root: dir,
        capped: false,
        matches: [],
        match_count: 0,
        matched_files: [],
      },
    };
  }
  const { matches, matchedFiles } = parseRgHeadingMatches(lines);
  const note = capped
    ? `\n[output capped (${capped}); narrow the path, glob or pattern]`
    : `\n[search complete under ${dir}]`;
  return {
    text: lines.join("\n") + note,
    isError: false,
    structured: {
      mode: "grep",
      root: dir,
      capped: capped !== false,
      ...(capped ? { capped_by: capped } : {}),
      matches,
      match_count: matches.length,
      matched_files: matchedFiles,
    },
  };
}

export async function mapConcurrent<T, R>(items: T[], limit: number, fn: (item: T, idx: number) => Promise<R>): Promise<R[]> {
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

// ---------- output schemas ----------

const shellOutputSchema = {
  cwd: z.string(),
  exit_code: z.number().int().nullable(),
  signal: z.string().nullable(),
  timed_out: z.boolean(),
  timeout_ms: z.number().int(),
  stdout: z.string(),
  stderr: z.string(),
  stdout_bytes: z.number().int(),
  stderr_bytes: z.number().int(),
  stdout_truncated: z.boolean(),
  stderr_truncated: z.boolean(),
};

const readFileOutputSchema = {
  sha256: z.string(),
  path: z.string(),
  start_line: z.number().int(),
  end_line: z.number().int(),
  total_lines: z.number().int(),
  bytes: z.number().int(),
  truncated: z.boolean(),
  next_start_line: z.number().int().nullable(),
  line_truncated: z.boolean(),
  content: z.string(),
};

const writeFileOutputSchema = {
  path: z.string(),
  bytes_written: z.number().int(),
  lines: z.number().int(),
  created: z.boolean(),
};

const editFileOutputSchema = {
  sha256: z.string(),
  edit_id: z.string().optional(),
  path: z.string(),
  line: z.number().int(),
  old_lines: z.number().int(),
  new_lines: z.number().int(),
  bytes: z.number().int(),
};

const editFilesOutputSchema = {
  edit_id: z.string().optional(),
  dry_run: z.boolean(),
  diff: z.string().optional(),
  hashes: z.record(z.string(), z.string()),
  edits_applied: z.number().int(),
  files_modified: z.array(z.string()),
  edits: z.array(
    z.object({
      index: z.number().int(),
      path: z.string(),
      line: z.number().int(),
    }),
  ),
  verify: z
    .object({
      command: z.string(),
      ...shellOutputSchema,
    })
    .optional(),
};

const searchWorkspaceOutputSchema = {
  mode: z.enum(["files", "grep"]),
  root: z.string(),
  capped: z.boolean(),
  capped_by: z.enum(["lines", "bytes"]).optional(),
  files: z.array(z.string()).optional(),
  file_count: z.number().int().optional(),
  matches: z
    .array(
      z.object({
        path: z.string(),
        line: z.number().int(),
        text: z.string(),
      }),
    )
    .optional(),
  match_count: z.number().int().optional(),
  matched_files: z.array(z.string()).optional(),
};

const batchReadOutputSchema = {
  total_operations: z.number().int(),
  returned_operations: z.number().int(),
  omitted_from: z.number().int().nullable(),
  budget_bytes: z.number().int(),
  results: z.array(
    z.object({
      index: z.number().int(),
      type: z.enum(["read", "files", "grep"]),
      label: z.string(),
      ok: z.boolean(),
      omitted: z.boolean(),
      error: z.string().optional(),
      data: z.record(z.string(), z.unknown()).optional(),
    }),
  ),
};

const inspectWorkspaceOutputSchema = {
  root: z.string(),
  max_depth: z.number().int(),
  budget_reached: z.boolean(),
  git: z
    .object({
      branch: z.string(),
      clean: z.boolean(),
      status_count: z.number().int(),
      status: z.array(z.string()),
      recent_commits: z.array(
        z.object({
          sha: z.string(),
          subject: z.string(),
        }),
      ),
    })
    .nullable(),
  files: z.array(z.string()),
  files_capped: z.boolean(),
  manifests: z.array(
    z.object({
      name: z.string(),
      path: z.string(),
      bytes: z.number().int(),
      truncated: z.boolean(),
      omitted: z.boolean(),
    }),
  ),
};

// ---------- registration ----------

/** Pre-builds schemas and handlers once per app instance so per-request registration is cheap. */
export function createToolRegistrar(opts: ToolOptions): (server: McpServer) => void {
  const resolvePath = (p: string) => path.resolve(opts.workspaceDir, p);
  const editHistory = new EditHistory({
    maxEntries: opts.maxEditHistoryEntries,
    maxBytes: opts.maxEditHistoryBytes,
  });
  const attachProcessTools = createProcessTools({
    workspaceDir: opts.workspaceDir,
    env: childEnv,
    manager: opts.processManager,
  });
  const attachGitTools = createGitToolRegistrar(opts);
  const attachIntelligence = opts.intelligence ?? createIntelligenceRegistrar({ workspaceDir: opts.workspaceDir });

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
    outputSchema: shellOutputSchema,
    annotations: { destructiveHint: true, openWorldHint: true },
  };
  const runShellHandler = async ({ command, cwd, timeout_ms }: { command: string; cwd?: string; timeout_ms?: number }) => {
    try {
      const dir = resolvePath(cwd ?? ".");
      const timeoutMs = Math.min(timeout_ms ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);
      const r = await runProcess("/bin/bash", ["-c", command], { cwd: dir, timeoutMs });
      const rendered = renderShellResult(r, dir, timeoutMs);
      return toolResult(rendered.text, rendered.structured, r.timedOut);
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
    outputSchema: readFileOutputSchema,
    annotations: { readOnlyHint: true },
  };
  const readFileHandler = async ({ path: p, start_line, end_line }: { path: string; start_line?: number; end_line?: number }) => {
    const res = await readTextFile(resolvePath(p), start_line, end_line, READ_FILE_LIMIT);
    return toolResult(res.text, res.structured, res.isError);
  };

  // 3. write_file
  const writeFileConfig = {
    title: "Write file",
    description: "Create or overwrite a file atomically. Parent directories are created as needed.",
    inputSchema: {
      path: z.string().min(1).describe(`File path (absolute, or relative to ${opts.workspaceDir})`),
      content: z.string().describe("Full file content"),
    },
    outputSchema: writeFileOutputSchema,
    annotations: { destructiveHint: true, idempotentHint: true },
  };
  const writeFileHandler = async ({ path: p, content }: { path: string; content: string }) => {
    try {
      const file = resolvePath(p);
      const { created } = await atomicWrite(file, content);
      const bytesWritten = Buffer.byteLength(content, "utf8");
      const lines = content.length === 0 ? 0 : content.split("\n").length - (content.endsWith("\n") ? 1 : 0);
      return toolResult(`Wrote ${bytesWritten} bytes to ${file}`, {
        path: file,
        bytes_written: bytesWritten,
        lines,
        created,
      });
    } catch (err) {
      return errorResult(err);
    }
  };

  // 4. edit_file
  const editFileConfig = {
    title: "Edit file",
    description:
      "Replace one exact occurrence of old_str with new_str. Supports optional expected_hash (SHA-256) check and records " +
      "bounded undo history. On mismatch or ambiguity, returns candidate snippets so you can retry immediately. " +
      "Prefer edit_files when making multiple edits or running a verification command.",
    inputSchema: {
      path: z.string().min(1).describe(`File path (absolute, or relative to ${opts.workspaceDir})`),
      old_str: z.string().min(1).describe("Exact text to replace (must occur exactly once)"),
      new_str: z.string().describe("Replacement text"),
      expected_hash: z
        .string()
        .min(1)
        .optional()
        .describe("Optional expected SHA-256 hex digest of the file before editing (aborts if the file changed)"),
    },
    outputSchema: editFileOutputSchema,
    annotations: { destructiveHint: true },
  };
  const editFileHandler = async ({
    path: p,
    old_str,
    new_str,
    expected_hash,
  }: {
    path: string;
    old_str: string;
    new_str: string;
    expected_hash?: string;
  }) => {
    try {
      const file = resolvePath(p);
      const content = await fs.readFile(file, "utf8");
      const beforeHash = hashContent(content);
      if (expected_hash !== undefined && normalizeExpectedHash(expected_hash) !== beforeHash) {
        return text(formatHashMismatch(file, expected_hash, beforeHash), true);
      }
      const outcome = applyEditToContent(file, content, old_str, new_str);
      if (!outcome.ok) return text(outcome.error, true);
      await atomicWrite(file, outcome.updated);
      const afterHash = hashContent(outcome.updated);
      const rec = editHistory.record({
        tool: "edit_file",
        editCount: 1,
        files: [{ file, beforeContent: content, afterContent: outcome.updated, beforeHash, afterHash }],
      });
      const idPart = rec.entry ? `edit_id: ${rec.entry.id}, ` : "";
      const skipPart = rec.skippedReason ? `\nhistory_note: ${rec.skippedReason}` : "";
      return toolResult(`Edited ${file} at line ${outcome.line} (${idPart}sha256: ${afterHash})${skipPart}`, {
        edit_id: rec.entry?.id, sha256: afterHash,
        path: file,
        line: outcome.line,
        old_lines: old_str.split("\n").length,
        new_lines: new_str.split("\n").length,
        bytes: Buffer.byteLength(outcome.updated, "utf8"),
      });
    } catch (err) {
      return errorResult(err);
    }
  };

  // 5. edit_files
  const editFilesConfig = {
    title: "Batch edit files",
    description:
      "Apply 1-50 exact edits across one or more files. Validates all edits before writing " +
      "and attempts to restore earlier writes on failure. Supports dry_run validation, return_diff unified diff, " +
      "expected_hash/expected_hashes optimistic concurrency checks, optional verify command with rollback_on_failure, and bounded undo history.",
    inputSchema: {
      edits: z
        .array(
          z.object({
            path: z.string().min(1).describe(`File path (absolute, or relative to ${opts.workspaceDir})`),
            old_str: z.string().min(1).describe("Exact text to replace (must occur once in the file at this step)"),
            new_str: z.string().describe("Replacement text"),
            expected_hash: z
              .string()
              .min(1)
              .optional()
              .describe("Optional expected pre-batch SHA-256 hex digest for this file (aborts batch on mismatch)"),
          }),
        )
        .min(1)
        .max(50)
        .describe("Ordered list of exact edits to apply"),
      expected_hashes: z
        .record(z.string(), z.string().min(1))
        .optional()
        .describe("Optional map of file path -> expected pre-batch SHA-256 hex digest (aborts batch on any mismatch)"),
      dry_run: z
        .boolean()
        .optional()
        .describe("Validate edits (and optionally render unified diff) without modifying files or running verify (default false)"),
      return_diff: z
        .boolean()
        .optional()
        .describe("Include a unified diff of all file changes in the response (default false)"),
      rollback_on_failure: z
        .boolean()
        .optional()
        .describe("When verify exits non-zero, times out, or errors, roll back all edited files to their pre-edit state (default false)"),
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
        .describe("Optional verification command run after edits are written (edits are kept on failure unless rollback_on_failure=true)"),
    },
    outputSchema: editFilesOutputSchema,
    annotations: { destructiveHint: true, openWorldHint: true },
  };
  const editFilesHandler = async ({
    edits,
    expected_hashes,
    dry_run,
    return_diff,
    rollback_on_failure,
    verify,
  }: {
    edits: EditInput[];
    expected_hashes?: Record<string, string>;
    dry_run?: boolean;
    return_diff?: boolean;
    rollback_on_failure?: boolean;
    verify?: VerifyInput;
  }) => {
    try {
      const res = await executeEditBatch(
        { edits, expected_hashes, dry_run, return_diff, rollback_on_failure, verify },
        {
          workspaceDir: opts.workspaceDir,
          history: editHistory,
          gitBin: GIT_BIN,
          diffBin: DIFF_BIN,
          env: childEnv,
          runVerify: async (v) => {
            const dir = resolvePath(v.cwd ?? ".");
            const timeoutMs = Math.min(v.timeout_ms ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);
            const r = await runProcess("/bin/bash", ["-c", v.command], { cwd: dir, timeoutMs });
            const rendered = renderShellResult(r, dir, timeoutMs);
            return {
              exitCode: r.exitCode,
              signal: r.signal,
              timedOut: r.timedOut,
              formatted: rendered.text,
              structured: { command: v.command, ...rendered.structured },
            };
          },
        },
      );
      return toolResult(res.text, res.structured, res.isError);
    } catch (err) {
      return errorResult(err);
    }
  };

  // 5b. undo_edit
  const undoEditConfig = {
    title: "Undo edit",
    description:
      "Revert a previous edit_file or edit_files operation from the bounded in-memory change history. " +
      "Detects conflicts if any file was modified since the edit and aborts unless force=true.",
    inputSchema: {
      edit_id: z
        .string()
        .min(1)
        .optional()
        .describe("Specific edit_id to undo (default: most recent active edit, or most recent edit touching `path`)"),
      path: z
        .string()
        .min(1)
        .optional()
        .describe(`Optional file path filter (absolute, or relative to ${opts.workspaceDir})`),
      force: z
        .boolean()
        .optional()
        .describe("Overwrite files even if they changed on disk since the edit (default false)"),
      dry_run: z
        .boolean()
        .optional()
        .describe("Check conflicts and preview what would be restored without modifying files (default false)"),
      return_diff: z
        .boolean()
        .optional()
        .describe("Include a unified diff of the undo restoration (default false)"),
    },
    outputSchema: { edit_id: z.string(), dry_run: z.boolean(), files: z.array(z.string()) },
    annotations: { destructiveHint: true },
  };
  const undoEditHandler = async ({
    edit_id,
    path: p,
    force,
    dry_run,
    return_diff,
  }: {
    edit_id?: string;
    path?: string;
    force?: boolean;
    dry_run?: boolean;
    return_diff?: boolean;
  }) => {
    try {
      const res = await executeUndoEdit(
        { edit_id, path: p, force, dry_run, return_diff },
        {
          workspaceDir: opts.workspaceDir,
          history: editHistory,
          gitBin: GIT_BIN,
          diffBin: DIFF_BIN,
          env: childEnv,
        },
      );
      return toolResult(res.text, res.structured, res.isError);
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
    outputSchema: searchWorkspaceOutputSchema,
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
      return toolResult(res.text, res.structured, res.isError);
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
    outputSchema: batchReadOutputSchema,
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
      const header = `=== [${idx + 1}] ${label} ===`;
      try {
        if (op.type === "read") {
          if (!op.path) {
            return { index: idx + 1, type: op.type, label, header, text: "Error: path is required for type=read", ok: false };
          }
          const res = await readTextFile(resolvePath(op.path), op.start_line, op.end_line, perOpBudget);
          return { index: idx + 1, type: op.type, label, header, text: res.text, ok: !res.isError, data: res.structured };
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
        return { index: idx + 1, type: op.type, label, header, text: res.text, ok: !res.isError, data: res.structured };
      } catch (err) {
        return { index: idx + 1, type: op.type, label, header, text: errorMessage(err), ok: false };
      }
    });

    const sections: string[] = [];
    const structuredResults: Array<{
      index: number;
      type: "read" | "files" | "grep";
      label: string;
      ok: boolean;
      omitted: boolean;
      error?: string;
      data?: Record<string, unknown>;
    }> = [];
    let totalBytes = 0;
    let omittedFrom = -1;
    for (let i = 0; i < results.length; i++) {
      const r = results[i]!;
      const block = `${r.header}\n${r.text}`;
      const blockBytes = Buffer.byteLength(block, "utf8") + 2;
      if (omittedFrom < 0 && totalBytes + blockBytes > BATCH_READ_LIMIT && sections.length > 0) {
        omittedFrom = i + 1;
      }
      if (omittedFrom > 0) {
        structuredResults.push({
          index: r.index,
          type: r.type,
          label: r.label,
          ok: r.ok,
          omitted: true,
          ...(!r.ok ? { error: r.text } : {}),
        });
      } else {
        sections.push(block);
        totalBytes += blockBytes;
        structuredResults.push({
          index: r.index,
          type: r.type,
          label: r.label,
          ok: r.ok,
          omitted: false,
          ...(!r.ok ? { error: r.text } : {}),
          ...(r.ok && r.data ? { data: r.data } : {}),
        });
      }
    }
    if (omittedFrom > 0) {
      sections.push(`[batch_read budget (${BATCH_READ_LIMIT} bytes) reached; operations ${omittedFrom}-${results.length} omitted — narrow line ranges or split the batch]`);
    }
    return toolResult(sections.join("\n\n"), {
      total_operations: results.length,
      returned_operations: omittedFrom > 0 ? omittedFrom - 1 : results.length,
      omitted_from: omittedFrom > 0 ? omittedFrom : null,
      budget_bytes: BATCH_READ_LIMIT,
      results: structuredResults,
    });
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
    outputSchema: inspectWorkspaceOutputSchema,
    annotations: { readOnlyHint: true },
  };
  const inspectWorkspaceHandler = async ({ path: p, max_depth }: { path?: string; max_depth?: number }) => {
    try {
      const dir = resolvePath(p ?? ".");
      await fs.access(dir);
      const depth = max_depth ?? 2;

      const [gitInfo, treeRes, manifests] = await Promise.all([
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
          const recentCommits = logText
            ? logText.split("\n").map((line) => {
                const sp = line.indexOf(" ");
                return sp > 0
                  ? { sha: line.slice(0, sp), subject: line.slice(sp + 1) }
                  : { sha: line, subject: "" };
              })
            : [];
          return {
            section: `=== git ===\nbranch: ${branch}\nstatus:\n${statusText}${logText ? `\nrecent commits:\n${logText}` : ""}`,
            data: {
              branch,
              clean: statusLines.length === 0,
              status_count: statusLines.length,
              status: statusLines.slice(0, 40),
              recent_commits: recentCommits,
            },
          };
        })(),
        runFileSearch(dir, { maxDepth: depth, maxResults: 150, maxBytes: 8 * 1024 }),
        Promise.all(
          INSPECT_FILES.map(async (name) => {
            const full = path.join(dir, name);
            try {
              const stat = await fs.stat(full);
              if (!stat.isFile()) return undefined;
              const raw = await fs.readFile(full, "utf8");
              const rawBytes = Buffer.byteLength(raw, "utf8");
              const truncated = rawBytes > INSPECT_FILE_LIMIT;
              const clipped = truncated
                ? raw.slice(0, INSPECT_FILE_LIMIT) + `\n[... truncated at ${INSPECT_FILE_LIMIT} bytes; use read_file for full file]`
                : raw.trimEnd();
              return {
                name,
                path: full,
                bytes: rawBytes,
                truncated,
                section: `=== ${name} ===\n${clipped}`,
              };
            } catch {
              return undefined;
            }
          }),
        ),
      ]);

      const treeSection = `=== files (max_depth=${depth}) ===\n${treeRes.text}`;
      const foundManifests = manifests.filter((m): m is NonNullable<typeof m> => !!m);
      const sectionEntries: Array<{ text: string; manifestIndex?: number }> = [];
      if (gitInfo) sectionEntries.push({ text: gitInfo.section });
      sectionEntries.push({ text: treeSection });
      for (let i = 0; i < foundManifests.length; i++) {
        sectionEntries.push({ text: foundManifests[i]!.section, manifestIndex: i });
      }

      const out: string[] = [];
      const includedManifests = new Set<number>();
      let bytes = 0;
      let budgetReached = false;
      for (const entry of sectionEntries) {
        const sBytes = Buffer.byteLength(entry.text, "utf8") + 2;
        if (bytes + sBytes > INSPECT_LIMIT && out.length > 0) {
          out.push(`[inspect_workspace budget (${INSPECT_LIMIT} bytes) reached; remaining files omitted]`);
          budgetReached = true;
          break;
        }
        out.push(entry.text);
        bytes += sBytes;
        if (entry.manifestIndex !== undefined) includedManifests.add(entry.manifestIndex);
      }

      return toolResult(out.join("\n\n"), {
        root: dir,
        max_depth: depth,
        budget_reached: budgetReached,
        git: gitInfo?.data ?? null,
        files: treeRes.structured?.files ?? [],
        files_capped: treeRes.structured?.capped ?? false,
        manifests: foundManifests.map((m, idx) => ({
          name: m.name,
          path: m.path,
          bytes: m.bytes,
          truncated: m.truncated,
          omitted: !includedManifests.has(idx),
        })),
      });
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
    server.registerTool("undo_edit", undoEditConfig, undoEditHandler);
    server.registerTool("search_workspace", searchWorkspaceConfig, searchWorkspaceHandler);
    server.registerTool("batch_read", batchReadConfig, batchReadHandler);
    server.registerTool("inspect_workspace", inspectWorkspaceConfig, inspectWorkspaceHandler);
    attachProcessTools(server);
    attachGitTools(server);
    attachIntelligence(server);
  };
}

export function registerTools(server: McpServer, opts: ToolOptions): void {
  createToolRegistrar(opts)(server);
}
