import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

const OUTPUT_LIMIT = 32 * 1024; // combined stdout + stderr returned to the model
const CAPTURE_LIMIT = OUTPUT_LIMIT; // head and tail kept per stream while the process runs
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 120_000;
const READ_FILE_LIMIT = 64 * 1024; // max bytes of numbered output from read_file
const MAX_GREP_MATCHES = 200;
const MAX_FILE_RESULTS = 1000;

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

function errorResult(err: unknown): CallToolResult {
  const e = err as NodeJS.ErrnoException;
  return text(`Error: ${e?.code ? `${e.code}: ` : ""}${e?.message ?? String(err)}`, true);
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

// ---------- process runner ----------

interface RunResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stdout: HeadTail;
  stderr: HeadTail;
}

/** Server secrets and server-only settings that commands run by the agent must not inherit. */
const STRIPPED_ENV = ["ADMIN_PASSPHRASE", "JWT_SECRET", "OAUTH_CLIENT_SECRET", "NODE_ENV", "PORT", "HOST"];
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

/** Runs a search command in `dir` and collects up to `max` output lines (paths made relative to `dir`). */
async function collectLines(
  bin: string,
  args: string[],
  dir: string,
  max: number,
  keep: (line: string) => boolean = () => true,
): Promise<{ lines: string[]; capped: boolean; result: RunResult }> {
  const lines: string[] = [];
  let capped = false;
  let buffered = "";
  const add = (raw: string, stop?: () => void) => {
    if (!raw || capped) return;
    const line = raw.startsWith("./") ? raw.slice(2) : raw.startsWith(dir + path.sep) ? raw.slice(dir.length + 1) : raw;
    if (!keep(line)) return;
    if (lines.length >= max) {
      capped = true;
      stop?.();
      return;
    }
    lines.push(line);
  };
  const result = await runProcess(bin, args, {
    cwd: dir,
    timeoutMs: 30_000,
    onStdout: (chunk, stop) => {
      buffered += chunk.toString("utf8");
      const parts = buffered.split("\n");
      buffered = parts.pop() ?? "";
      for (const part of parts) add(part, stop);
    },
  });
  add(buffered);
  return { lines, capped, result };
}

// ---------- fs helpers ----------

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

// ---------- registration ----------

/** Pre-builds schemas and handlers once per app instance so per-request registration is cheap. */
export function createToolRegistrar(opts: ToolOptions): (server: McpServer) => void {
  const resolvePath = (p: string) => path.resolve(opts.workspaceDir, p);

  const runShellConfig = {
    title: "Run shell command",
    description:
      "Run a command with `/bin/bash -c` as the container user (passwordless sudo is available). " +
      `Default cwd is ${opts.workspaceDir}. Returns exit_code, stdout and stderr; ` +
      "combined output is truncated to ~32 KB (head and tail kept).",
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
      const [outBudget, errBudget] = splitBudget(r.stdout.total, r.stderr.total, OUTPUT_LIMIT);
      const exit = r.exitCode ?? (r.signal ? `null (signal ${r.signal})` : "null");
      const header = r.timedOut ? `timed_out: true (after ${timeoutMs} ms)\n` : "";
      return text(
        `${header}exit_code: ${exit}\n--- stdout ---\n${r.stdout.render(outBudget)}\n--- stderr ---\n${r.stderr.render(errBudget)}`,
        r.timedOut,
      );
    } catch (err) {
      return errorResult(err);
    }
  };

  const readFileConfig = {
    title: "Read file",
    description:
      "Read a text file with 1-based line numbers. Use start_line/end_line (inclusive) for large files. " +
      "Output is capped at ~64 KB; the response says where to continue.",
    inputSchema: {
      path: z.string().min(1).describe(`File path (absolute, or relative to ${opts.workspaceDir})`),
      start_line: z.number().int().min(1).optional().describe("First line to return (1-based, default 1)"),
      end_line: z.number().int().min(1).optional().describe("Last line to return (inclusive, default end of file)"),
    },
    annotations: { readOnlyHint: true },
  };
  const readFileHandler = async ({ path: p, start_line, end_line }: { path: string; start_line?: number; end_line?: number }) => {
    try {
      const file = resolvePath(p);
      const buf = await fs.readFile(file);
      if (buf.subarray(0, 8192).includes(0)) return text(`Error: ${file} looks like a binary file`, true);
      const lines = buf.toString("utf8").split("\n");
      if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
      const total = lines.length;
      const start = start_line ?? 1;
      const end = Math.min(end_line ?? total, total);
      if (start > total && total > 0) return text(`Error: start_line ${start} is past the end of the file (${total} lines)`, true);
      if (end < start) return text(`Error: end_line ${end} is before start_line ${start}`, true);
      const width = String(end).length;
      const out: string[] = [];
      let size = 0;
      let last = start - 1;
      for (let i = start; i <= end; i++) {
        let row = `${String(i).padStart(width)}\t${lines[i - 1] ?? ""}`;
        if (size + row.length + 1 > READ_FILE_LIMIT && out.length > 0) break;
        if (row.length > READ_FILE_LIMIT) row = `${row.slice(0, READ_FILE_LIMIT)} [... line ${i} truncated: ${row.length} chars]`;
        out.push(row);
        size += row.length + 1;
        last = i;
      }
      let footer = `\n[${file}: lines ${start}-${last} of ${total}]`;
      if (last < end) footer += ` Output truncated; continue with start_line=${last + 1}.`;
      return text(out.join("\n") + footer);
    } catch (err) {
      return errorResult(err);
    }
  };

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

  const editFileConfig = {
    title: "Edit file",
    description:
      "Replace one exact occurrence of old_str with new_str. Fails if old_str is not found or matches more than once; " +
      "add surrounding context to make it unique.",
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
      const first = content.indexOf(old_str);
      if (first < 0) return text(`Error: old_str not found in ${file}`, true);
      const positions = [first];
      for (let i = content.indexOf(old_str, first + 1); i >= 0; i = content.indexOf(old_str, i + 1)) {
        positions.push(i);
        if (positions.length >= 20) break;
      }
      if (positions.length > 1) {
        const lines = positions.map((i) => lineOf(content, i)).join(", ");
        return text(
          `Error: old_str matches ${positions.length}${positions.length >= 20 ? "+" : ""} locations in ${file} (lines ${lines}). ` +
            "Include more surrounding context so it matches exactly once.",
          true,
        );
      }
      const updated = content.slice(0, first) + new_str + content.slice(first + old_str.length);
      await atomicWrite(file, updated);
      return text(`Edited ${file} at line ${lineOf(content, first)}`);
    } catch (err) {
      return errorResult(err);
    }
  };

  const searchWorkspaceConfig = {
    title: "Search workspace",
    description:
      "mode=files: list files (respects .gitignore); `pattern` is a regex on file names, `glob` a glob on paths relative to `path`. " +
      `mode=grep: search file contents with ripgrep; \`pattern\` is a regex, \`glob\` filters files. Capped at ${MAX_GREP_MATCHES} matches.`,
    inputSchema: {
      mode: z.enum(["files", "grep"]).describe("files = list files, grep = search contents"),
      path: z.string().optional().describe(`Directory to search (default ${opts.workspaceDir})`),
      pattern: z.string().optional().describe("Regex (required for grep; optional file-name filter for files)"),
      max_depth: z.number().int().min(1).max(100).optional().describe("Max directory depth"),
      glob: z.string().optional().describe("Glob filter, e.g. '*.ts' or 'src/**/*.py'"),
    },
    annotations: { readOnlyHint: true },
  };
  const searchWorkspaceHandler = async ({
    mode,
    path: p,
    pattern,
    max_depth,
    glob,
  }: {
    mode: "files" | "grep";
    path?: string;
    pattern?: string;
    max_depth?: number;
    glob?: string;
  }) => {
    try {
      const dir = resolvePath(p ?? ".");
      await fs.access(dir);
      const timeoutNote = "[search timed out after 30 s; results are incomplete — narrow the path, glob or pattern]";

      if (mode === "files") {
        const pathGlob = !!glob && glob.includes("/");
        let bin: string;
        let args: string[];
        let nameRe: RegExp | undefined;
        if (RG_BIN && (!FD_BIN || pathGlob)) {
          // rg matches globs against paths relative to the search root, so path globs like src/**/*.ts work.
          bin = RG_BIN;
          args = ["--files", "--hidden", "-g", "!.git", "--color", "never"];
          if (max_depth) args.push("--max-depth", String(max_depth));
          if (glob) args.push("-g", glob);
          args.push("--", ".");
          if (pattern) nameRe = new RegExp(pattern);
        } else if (FD_BIN) {
          bin = FD_BIN;
          args = ["--type", "f", "--hidden", "--exclude", ".git", "--color", "never"];
          if (max_depth) args.push("--max-depth", String(max_depth));
          if (glob) {
            // fd takes one pattern: the glob goes to fd and the regex is applied to names below.
            if (pathGlob) args.push("--full-path", "--glob", "--", `**/${glob.replace(/^\/+/, "")}`, ".");
            else args.push("--glob", "--", glob, ".");
            if (pattern) nameRe = new RegExp(pattern);
          } else {
            args.push("--", pattern || ".", ".");
          }
        } else {
          return text("Error: neither fd/fdfind nor rg is installed", true);
        }
        const { lines, capped, result: r } = await collectLines(bin, args, dir, MAX_FILE_RESULTS, (line) =>
          !nameRe || nameRe.test(path.basename(line)),
        );
        if (r.timedOut) return text((lines.length ? lines.join("\n") + "\n" : "") + timeoutNote, true);
        if (r.exitCode !== 0 && !capped && lines.length === 0 && r.stderr.total > 0) {
          return text(`Error: ${r.stderr.render(4096)}`, true);
        }
        const note = capped ? `\n[capped at ${MAX_FILE_RESULTS} files; narrow the search]` : `\n[${lines.length} files under ${dir}]`;
        return text((lines.length ? lines.join("\n") : "(no files found)") + note);
      }

      // grep
      if (!pattern) return text("Error: pattern is required for mode=grep", true);
      if (!RG_BIN) return text("Error: ripgrep (rg) is not installed", true);
      const args = ["--line-number", "--no-heading", "--with-filename", "--color", "never", "--hidden", "-g", "!.git", "--max-columns", "400", "--max-columns-preview"];
      if (max_depth) args.push("--max-depth", String(max_depth));
      if (glob) args.push("-g", glob);
      args.push("-e", pattern, "--", ".");
      const { lines: matches, capped, result: r } = await collectLines(RG_BIN, args, dir, MAX_GREP_MATCHES);
      if (r.timedOut) return text((matches.length ? matches.join("\n") + "\n" : "") + timeoutNote, true);
      if (r.exitCode === 2 && matches.length === 0) return text(`Error: ${r.stderr.render(4096)}`, true);
      if (matches.length === 0) return text(`(no matches for /${pattern}/ under ${dir})`);
      const note = capped ? `\n[capped at ${MAX_GREP_MATCHES} matches; narrow the search]` : `\n[${matches.length} matches under ${dir}]`;
      return text(matches.join("\n") + note);
    } catch (err) {
      return errorResult(err);
    }
  };

  return (server: McpServer) => {
    server.registerTool("run_shell", runShellConfig, runShellHandler);
    server.registerTool("read_file", readFileConfig, readFileHandler);
    server.registerTool("write_file", writeFileConfig, writeFileHandler);
    server.registerTool("edit_file", editFileConfig, editFileHandler);
    server.registerTool("search_workspace", searchWorkspaceConfig, searchWorkspaceHandler);
  };
}

export function registerTools(server: McpServer, opts: ToolOptions): void {
  createToolRegistrar(opts)(server);
}
