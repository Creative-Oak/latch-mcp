import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const DEFAULT_MAX_HISTORY_ENTRIES = 50;
export const DEFAULT_MAX_HISTORY_BYTES = 16 * 1024 * 1024; // 16 MiB
export const DIFF_OUTPUT_LIMIT = 32 * 1024; // 32 KiB cap on unified diff output

export type WriteFileFn = (file: string, content: string) => Promise<unknown>;
export type RemoveFileFn = (file: string) => Promise<void>;

export interface EditInput {
  path: string;
  old_str: string;
  new_str: string;
  expected_hash?: string;
}

export interface VerifyInput {
  command: string;
  cwd?: string;
  timeout_ms?: number;
}

export interface VerifyRunResult {
  structured?: Record<string, unknown>;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  formatted: string;
}

export interface FileChangeSnapshot {
  file: string;
  beforeContent: string;
  afterContent: string;
  beforeHash: string;
  afterHash: string;
  bytes: number;
}

export interface EditHistoryEntry {
  id: string;
  tool: "edit_file" | "edit_files";
  createdAt: string;
  editCount: number;
  files: FileChangeSnapshot[];
  totalBytes: number;
  undone: boolean;
}

export interface EditHistorySummary {
  id: string;
  tool: "edit_file" | "edit_files";
  createdAt: string;
  editCount: number;
  files: string[];
}

export type EditOutcome = { ok: true; updated: string; line: number } | { ok: false; error: string };

export interface ToolTextOutcome {
  structured?: Record<string, unknown>;
  text: string;
  isError: boolean;
}

export function formatError(err: unknown): string {
  const e = err as NodeJS.ErrnoException;
  return `Error: ${e?.code ? `${e.code}: ` : ""}${e?.message ?? String(err)}`;
}

// ---------- hashing ----------

export function hashContent(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

export function normalizeExpectedHash(raw: string): string {
  return raw.trim().replace(/^sha256:\s*/i, "").toLowerCase();
}

export function isValidSha256Hex(hash: string): boolean {
  return /^[0-9a-f]{64}$/.test(hash);
}

export function formatHashMismatch(file: string, expectedRaw: string, actualHash: string): string {
  const normalized = normalizeExpectedHash(expectedRaw);
  const formatHint = isValidSha256Hex(normalized) ? "" : "; expected a 64-character SHA-256 hex digest";
  return `Error: expected_hash mismatch for ${file} (expected ${normalized || "(empty)"}, actual ${actualHash}${formatHint})`;
}

// ---------- atomic write & safe multi-file write/restore ----------

export async function atomicWrite(file: string, content: string): Promise<{ created: boolean }> {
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
    return { created: mode === undefined };
  } catch (err) {
    await fs.rm(tmp, { force: true });
    throw err;
  }
}

export interface RestoreFailure {
  file: string;
  error: string;
}

export interface RestoreResult {
  restoredFiles: string[];
  restoreErrors: RestoreFailure[];
}

export async function restoreFiles(
  files: Array<{ file: string; content: string | null; expectedHash?: string }>,
  writeFn: WriteFileFn = atomicWrite,
  removeFn: RemoveFileFn = (f) => fs.rm(f, { force: true }),
): Promise<RestoreResult> {
  const restoredFiles: string[] = [];
  const restoreErrors: RestoreFailure[] = [];
  for (const item of files) {
    try {
      if (item.expectedHash && hashContent(await fs.readFile(item.file, "utf8")) !== item.expectedHash) {
        throw new Error("Rollback conflict: file changed after the edit, leaving it untouched");
      }
      if (item.content === null) {
        await removeFn(item.file);
      } else {
        await writeFn(item.file, item.content);
      }
      restoredFiles.push(item.file);
    } catch (err) {
      restoreErrors.push({ file: item.file, error: formatError(err) });
    }
  }
  return { restoredFiles, restoreErrors };
}

export type WriteBatchResult =
  | { ok: true; writtenFiles: string[] }
  | {
      ok: false;
      failedFile: string;
      writeError: string;
      restoredFiles: string[];
      restoreErrors: RestoreFailure[];
    };

/**
 * Writes multiple files sequentially and automatically restores any previously written files
 * in reverse order if a later write fails.
 */
export async function writeFilesWithRestore(
  writes: Array<{ file: string; beforeContent: string | null; afterContent: string }>,
  writeFn: WriteFileFn = atomicWrite,
  removeFn: RemoveFileFn = (f) => fs.rm(f, { force: true }),
): Promise<WriteBatchResult> {
  const written: Array<{ file: string; beforeContent: string | null }> = [];
  for (const item of writes) {
    try {
      await writeFn(item.file, item.afterContent);
      written.push({ file: item.file, beforeContent: item.beforeContent });
    } catch (err) {
      const toRestore = [...written].reverse().map((w) => ({ file: w.file, content: w.beforeContent }));
      const { restoredFiles, restoreErrors } = await restoreFiles(toRestore, writeFn, removeFn);
      return {
        ok: false,
        failedFile: item.file,
        writeError: formatError(err),
        restoredFiles,
        restoreErrors,
      };
    }
  }
  return { ok: true, writtenFiles: written.map((w) => w.file) };
}

// ---------- exact matching helpers ----------

export function lineOf(content: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) if (content.charCodeAt(i) === 10) line++;
  return line;
}

export function formatNumberedLines(lines: string[], start: number, end: number): string {
  const width = String(end).length;
  const out: string[] = [];
  for (let i = start; i <= end; i++) {
    out.push(`${String(i).padStart(width)}\t${lines[i - 1] ?? ""}`);
  }
  return out.join("\n");
}

/** Finds the closest candidate line window for a failed exact match so the model can self-correct without a read_file turn. */
export function findClosestSnippet(file: string, content: string, oldStr: string): string | undefined {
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

export function applyEditToContent(file: string, content: string, oldStr: string, newStr: string): EditOutcome {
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

// ---------- unified diff via git diff --no-index (with diff -u fallback) ----------

function displayDiffPath(file: string, workspaceDir: string): string {
  const rel = path.relative(workspaceDir, file);
  if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
    return rel.split(path.sep).join("/");
  }
  return file.split(path.sep).join("/");
}

function runDiffCommand(
  bin: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  maxCaptureBytes: number,
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const outChunks: Buffer[] = [];
    let outLen = 0;
    const errChunks: Buffer[] = [];
    let errLen = 0;
    let settled = false;

    const finish = (res: { exitCode: number | null; stdout: string; stderr: string } | Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (res instanceof Error) reject(res);
      else resolve(res);
    };

    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      finish(new Error(`${path.basename(bin)} timed out while generating diff`));
    }, 10_000);

    child.stdout.on("data", (chunk: Buffer) => {
      if (outLen >= maxCaptureBytes) return;
      const take = chunk.subarray(0, maxCaptureBytes - outLen);
      outChunks.push(take);
      outLen += take.length;
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (errLen >= 4096) return;
      const take = chunk.subarray(0, 4096 - errLen);
      errChunks.push(take);
      errLen += take.length;
    });
    child.on("error", (err) => finish(err));
    child.on("close", (code) =>
      finish({
        exitCode: code,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
      }),
    );
  });
}

function rewriteUnifiedDiffHeaders(rawDiff: string, displayPath: string): string {
  const lines = rawDiff.split("\n");
  const firstHunk = lines.findIndex((line) => line.startsWith("@@ "));
  if (firstHunk < 0) return "";
  const body = lines.slice(firstHunk).join("\n").trimEnd();
  return `--- a/${displayPath}\n+++ b/${displayPath}\n${body}`;
}

export async function generateUnifiedDiff(
  files: Array<{ file: string; beforeContent: string; afterContent: string }>,
  opts: {
    workspaceDir: string;
    maxBytes?: number;
    gitBin?: string;
    diffBin?: string;
    env?: NodeJS.ProcessEnv;
  },
): Promise<{ diff: string; truncated: boolean }> {
  const maxBytes = opts.maxBytes ?? DIFF_OUTPUT_LIMIT;
  const changed = files.filter((f) => f.beforeContent !== f.afterContent);
  if (changed.length === 0) return { diff: "", truncated: false };

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "latch-diff-"));
  const diffEnv: NodeJS.ProcessEnv = {
    ...(opts.env ?? process.env),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };

  try {
    const sections: string[] = [];
    let totalBytes = 0;
    let truncated = false;
    const captureLimit = maxBytes + 4096;

    for (let i = 0; i < changed.length; i++) {
      const item = changed[i]!;
      const beforePath = path.join(tmpDir, `${i}.before`);
      const afterPath = path.join(tmpDir, `${i}.after`);
      await Promise.all([
        fs.writeFile(beforePath, item.beforeContent, "utf8"),
        fs.writeFile(afterPath, item.afterContent, "utf8"),
      ]);

      let rawDiff = "";
      if (opts.gitBin) {
        const res = await runDiffCommand(
          opts.gitBin,
          [
            "-c",
            "diff.noprefix=false",
            "-c",
            "core.quotepath=false",
            "diff",
            "--no-index",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            "-U3",
            "--",
            beforePath,
            afterPath,
          ],
          tmpDir,
          diffEnv,
          captureLimit,
        );
        if (res.exitCode !== 0 && res.exitCode !== 1) {
          throw new Error(`git diff failed (exit ${res.exitCode}): ${res.stderr.trim() || "unknown error"}`);
        }
        rawDiff = res.stdout;
      } else {
        const diffBin = opts.diffBin ?? "diff";
        const res = await runDiffCommand(diffBin, ["-u", "--", beforePath, afterPath], tmpDir, diffEnv, captureLimit);
        if (res.exitCode !== 0 && res.exitCode !== 1) {
          throw new Error(`diff -u failed (exit ${res.exitCode}): ${res.stderr.trim() || "unknown error"}`);
        }
        rawDiff = res.stdout;
      }

      const displayPath = displayDiffPath(item.file, opts.workspaceDir);
      const formatted = rewriteUnifiedDiffHeaders(rawDiff, displayPath);
      if (!formatted) continue;

      const sepBytes = sections.length > 0 ? 1 : 0;
      const formattedBytes = Buffer.byteLength(formatted, "utf8");
      if (totalBytes + sepBytes + formattedBytes > maxBytes) {
        const remaining = maxBytes - totalBytes - sepBytes;
        if (remaining > 64) {
          const clipped = new TextDecoder().decode(Buffer.from(formatted).subarray(0, remaining), { stream: true });
          sections.push(clipped);
        }
        truncated = true;
        break;
      }
      sections.push(formatted);
      totalBytes += sepBytes + formattedBytes;
    }

    let diff = sections.join("\n");
    if (truncated) {
      diff += `\n[... diff truncated at ${maxBytes} bytes ...]`;
    }
    return { diff, truncated };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

// ---------- bounded edit history ----------

export interface EditHistoryOptions {
  maxEntries?: number;
  maxBytes?: number;
}

export class EditHistory {
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private nextSeq = 1;
  private entries: EditHistoryEntry[] = [];
  private undoneIds = new Set<string>();
  private totalBytes = 0;

  constructor(opts: EditHistoryOptions = {}) {
    this.maxEntries = Math.max(1, opts.maxEntries ?? DEFAULT_MAX_HISTORY_ENTRIES);
    this.maxBytes = Math.max(1, opts.maxBytes ?? DEFAULT_MAX_HISTORY_BYTES);
  }

  record(input: {
    tool: "edit_file" | "edit_files";
    editCount: number;
    files: Array<{
      file: string;
      beforeContent: string;
      afterContent: string;
      beforeHash: string;
      afterHash: string;
    }>;
  }): { entry?: EditHistoryEntry; skippedReason?: string } {
    const snapshots: FileChangeSnapshot[] = input.files.map((f) => {
      const bytes = Buffer.byteLength(f.beforeContent, "utf8") + Buffer.byteLength(f.afterContent, "utf8");
      return { ...f, bytes };
    });
    const entryBytes = snapshots.reduce((sum, s) => sum + s.bytes, 0);
    if (entryBytes > this.maxBytes) {
      return {
        skippedReason: `edit snapshot (${entryBytes} bytes) exceeds history byte limit (${this.maxBytes} bytes)`,
      };
    }

    while (this.entries.length > 0 && (this.entries.length >= this.maxEntries || this.totalBytes + entryBytes > this.maxBytes)) {
      const evicted = this.entries.shift()!;
      this.totalBytes -= evicted.totalBytes;
    }

    const entry: EditHistoryEntry = {
      id: `edit-${this.nextSeq++}`,
      tool: input.tool,
      createdAt: new Date().toISOString(),
      editCount: input.editCount,
      files: snapshots,
      totalBytes: entryBytes,
      undone: false,
    };
    this.entries.push(entry);
    this.totalBytes += entryBytes;
    return { entry };
  }

  get(id: string): EditHistoryEntry | undefined {
    return this.entries.find((e) => e.id === id);
  }

  isUndone(id: string): boolean {
    return this.undoneIds.has(id);
  }

  listActive(): EditHistorySummary[] {
    return this.entries
      .filter((e) => !e.undone)
      .map((e) => ({
        id: e.id,
        tool: e.tool,
        createdAt: e.createdAt,
        editCount: e.editCount,
        files: e.files.map((f) => f.file),
      }));
  }

  findTarget(opts: { editId?: string; file?: string }): { ok: true; entry: EditHistoryEntry } | { ok: false; error: string } {
    const active = this.entries.filter((e) => !e.undone);

    if (opts.editId) {
      if (this.undoneIds.has(opts.editId)) {
        return { ok: false, error: `Error: edit_id "${opts.editId}" has already been undone.` };
      }
      const found = active.find((e) => e.id === opts.editId);
      if (!found) {
        const recent = active
          .slice(-5)
          .reverse()
          .map((e) => e.id);
        const hint = recent.length > 0 ? ` Available edit_ids (newest first): ${recent.join(", ")}.` : " No active edit history available.";
        return { ok: false, error: `Error: edit_id "${opts.editId}" not found in history (it may have been evicted or never existed).${hint}` };
      }
      if (opts.file && !found.files.some((f) => f.file === opts.file)) {
        return { ok: false, error: `Error: edit_id "${opts.editId}" did not modify ${opts.file}.` };
      }
      return { ok: true, entry: found };
    }

    if (opts.file) {
      for (let i = active.length - 1; i >= 0; i--) {
        if (active[i]!.files.some((f) => f.file === opts.file)) {
          return { ok: true, entry: active[i]! };
        }
      }
      return { ok: false, error: `Error: no active edit history found for ${opts.file}.` };
    }

    const latest = active[active.length - 1];
    if (!latest) {
      return { ok: false, error: "Error: no active edit history available to undo." };
    }
    return { ok: true, entry: latest };
  }

  markUndone(id: string): void {
    const idx = this.entries.findIndex((e) => e.id === id);
    if (idx >= 0) {
      const [removed] = this.entries.splice(idx, 1);
      if (removed) {
        this.totalBytes -= removed.totalBytes;
        removed.undone = true;
      }
    }
    this.undoneIds.add(id);
    // Keep undoneIds bounded too so long-running processes cannot grow unbounded.
    while (this.undoneIds.size > this.maxEntries * 4) {
      const oldest = this.undoneIds.values().next().value;
      if (oldest === undefined) break;
      this.undoneIds.delete(oldest);
    }
  }

  stats(): { activeEntries: number; totalBytes: number; maxEntries: number; maxBytes: number } {
    return {
      activeEntries: this.entries.length,
      totalBytes: this.totalBytes,
      maxEntries: this.maxEntries,
      maxBytes: this.maxBytes,
    };
  }
}

// ---------- high-level safe batch edit & undo executors ----------

export interface ExecuteEditBatchParams {
  edits: EditInput[];
  verify?: VerifyInput;
  dry_run?: boolean;
  return_diff?: boolean;
  expected_hashes?: Record<string, string>;
  rollback_on_failure?: boolean;
}

export interface ExecuteEditBatchDeps {
  workspaceDir: string;
  history: EditHistory;
  runVerify: (verify: VerifyInput) => Promise<VerifyRunResult>;
  writeFile?: WriteFileFn;
  removeFile?: RemoveFileFn;
  gitBin?: string;
  diffBin?: string;
  env?: NodeJS.ProcessEnv;
}

function formatPartialWriteFailure(res: Extract<WriteBatchResult, { ok: false }>): string {
  const lines: string[] = [];
  if (res.restoreErrors.length === 0) {
    lines.push(
      `Edit batch aborted (write failed on ${res.failedFile}; restored ${res.restoredFiles.length} previously written file${res.restoredFiles.length === 1 ? "" : "s"}):`,
    );
  } else {
    lines.push(
      `Edit batch failed (write failed on ${res.failedFile}; partial restore failure — workspace may be inconsistent):`,
    );
  }
  lines.push(`Write error: ${res.writeError}`);
  if (res.restoredFiles.length > 0) {
    lines.push("Restored:");
    for (const f of res.restoredFiles) lines.push(`- ${f}`);
  }
  if (res.restoreErrors.length > 0) {
    lines.push("Failed to restore:");
    for (const r of res.restoreErrors) lines.push(`- ${r.file}: ${r.error}`);
  }
  return lines.join("\n");
}

function formatRollbackSection(
  reason: string,
  editCount: number,
  restore: RestoreResult,
): string {
  const lines: string[] = [];
  if (restore.restoreErrors.length === 0) {
    lines.push(
      `Verification failed (${reason}) — rolled back ${editCount} edit${editCount === 1 ? "" : "s"} across ${restore.restoredFiles.length} file${restore.restoredFiles.length === 1 ? "" : "s"}:`,
    );
  } else {
    lines.push(
      `Verification failed (${reason}) — rollback partially failed (workspace may be inconsistent):`,
    );
  }
  for (const f of restore.restoredFiles) lines.push(`- ${f} (restored)`);
  if (restore.restoreErrors.length > 0) {
    lines.push("Failed to restore:");
    for (const r of restore.restoreErrors) lines.push(`- ${r.file}: ${r.error}`);
  }
  return lines.join("\n");
}

export async function executeEditBatch(
  params: ExecuteEditBatchParams,
  deps: ExecuteEditBatchDeps,
): Promise<ToolTextOutcome> {
  const dryRun = params.dry_run ?? false;
  const returnDiff = params.return_diff ?? false;
  const rollbackOnFailure = params.rollback_on_failure ?? false;
  const writeFn = deps.writeFile ?? atomicWrite;
  const removeFn = deps.removeFile ?? ((f: string) => fs.rm(f, { force: true }));
  const resolvePath = (p: string) => path.resolve(deps.workspaceDir, p);

  const resolvedEdits = params.edits.map((e, i) => ({ ...e, file: resolvePath(e.path), index: i + 1 }));
  const resolvedExpectedHashes = Object.entries(params.expected_hashes ?? {}).map(([rawPath, hash]) => ({
    rawPath,
    file: resolvePath(rawPath),
    hash,
  }));

  const uniqueFiles = [...new Set([...resolvedEdits.map((e) => e.file), ...resolvedExpectedHashes.map((e) => e.file)])];
  const beforeContents = new Map<string, string>();
  const workingContents = new Map<string, string>();
  const initialHashes = new Map<string, string>();
  const readErrors: string[] = [];

  await Promise.all(
    uniqueFiles.map(async (file) => {
      try {
        const raw = await fs.readFile(file, "utf8");
        beforeContents.set(file, raw);
        workingContents.set(file, raw);
        initialHashes.set(file, hashContent(raw));
      } catch (err) {
        readErrors.push(`${file}: ${formatError(err)}`);
      }
    }),
  );

  if (readErrors.length > 0) {
    return { text: `Edit batch aborted (0 files modified):\n${readErrors.join("\n")}`, isError: true };
  }

  // Validate all expected_hash constraints against initial on-disk content.
  const hashFailures: string[] = [];
  for (const item of resolvedExpectedHashes) {
    const actual = initialHashes.get(item.file)!;
    if (normalizeExpectedHash(item.hash) !== actual) {
      hashFailures.push(formatHashMismatch(item.file, item.hash, actual));
    }
  }
  for (const edit of resolvedEdits) {
    if (edit.expected_hash !== undefined) {
      const actual = initialHashes.get(edit.file)!;
      if (normalizeExpectedHash(edit.expected_hash) !== actual) {
        hashFailures.push(`[edit #${edit.index}] ${formatHashMismatch(edit.file, edit.expected_hash, actual)}`);
      }
    }
  }
  if (hashFailures.length > 0) {
    return { text: `Edit batch aborted (0 files modified):\n${hashFailures.join("\n")}`, isError: true };
  }

  // Apply edits sequentially in memory.
  const items: { index: number; path: string; line: number }[] = [];
  const appliedSummary: string[] = [];
  const failures: string[] = [];
  const dirtyFilesSet = new Set<string>();
  const dirtyFilesOrder: string[] = [];

  for (const edit of resolvedEdits) {
    const current = workingContents.get(edit.file)!;
    const outcome = applyEditToContent(edit.file, current, edit.old_str, edit.new_str);
    if (!outcome.ok) {
      failures.push(`[edit #${edit.index}] ${outcome.error}`);
    } else {
      workingContents.set(edit.file, outcome.updated);
      if (!dirtyFilesSet.has(edit.file)) {
        dirtyFilesSet.add(edit.file);
        dirtyFilesOrder.push(edit.file);
      }
      items.push({ index: edit.index, path: edit.file, line: outcome.line });
      appliedSummary.push(`- ${edit.file}:${outcome.line}`);
    }
  }

  if (failures.length > 0) {
    return { text: `Edit batch aborted (0 files modified):\n${failures.join("\n\n")}`, isError: true };
  }

  const fileChanges = dirtyFilesOrder.map((file) => {
    const beforeContent = beforeContents.get(file)!;
    const afterContent = workingContents.get(file)!;
    return {
      file,
      beforeContent,
      afterContent,
      beforeHash: initialHashes.get(file)!,
      afterHash: hashContent(afterContent),
    };
  });

  let diffSection = "";
  if (returnDiff) {
    const { diff } = await generateUnifiedDiff(fileChanges, {
      workspaceDir: deps.workspaceDir,
      gitBin: deps.gitBin,
      diffBin: deps.diffBin,
      env: deps.env,
    });
    diffSection = diff || "(no changes)";
  }

  const structured: Record<string, unknown> = {
    dry_run: dryRun, edits_applied: dryRun ? 0 : items.length,
    files_modified: dryRun ? [] : dirtyFilesOrder, edits: items,
    hashes: Object.fromEntries(fileChanges.map(fc => [fc.file, fc.afterHash])),
    ...(returnDiff ? { diff: diffSection } : {}),
  };
  if (dryRun) {
    const parts = [
      `Dry run: validated ${params.edits.length} edit${params.edits.length === 1 ? "" : "s"} across ${fileChanges.length} file${fileChanges.length === 1 ? "" : "s"} (0 files modified):\n${appliedSummary.join("\n")}`,
    ];
    if (params.verify) parts.push("verify: skipped (dry_run)");
    if (returnDiff) parts.push(`--- diff ---\n${diffSection}`);
    return { structured, text: parts.join("\n\n"), isError: false };
  }

  // Write modified files with automatic restore on partial write failure.
  const writeResult = await writeFilesWithRestore(
    fileChanges.map((fc) => ({ file: fc.file, beforeContent: fc.beforeContent, afterContent: fc.afterContent })),
    writeFn,
    removeFn,
  );
  if (!writeResult.ok) {
    return { text: formatPartialWriteFailure(writeResult), isError: true };
  }

  const formatHashes = () =>
    "hashes:\n" + fileChanges.map((fc) => `- ${fc.file}: ${fc.afterHash}`).join("\n");

  const recordAndBuildHeader = () => {
    const rec = deps.history.record({
      tool: "edit_files",
      editCount: params.edits.length,
      files: fileChanges,
    });
    if (rec.entry) structured.edit_id = rec.entry.id;
    const idTag = rec.entry ? ` (edit_id: ${rec.entry.id})` : "";
    const skipNote = rec.skippedReason ? `\nhistory_note: ${rec.skippedReason}` : "";
    return (
      `Applied ${params.edits.length} edit${params.edits.length === 1 ? "" : "s"} across ${fileChanges.length} file${fileChanges.length === 1 ? "" : "s"}${idTag}:\n` +
      `${appliedSummary.join("\n")}\n${formatHashes()}${skipNote}`
    );
  };

  if (!params.verify) {
    const parts = [recordAndBuildHeader()];
    if (returnDiff) parts.push(`--- diff ---\n${diffSection}`);
    return { structured, text: parts.join("\n\n"), isError: false };
  }

  // Run verification command.
  let verifyRes: VerifyRunResult;
  try {
    verifyRes = await deps.runVerify(params.verify);
    structured.verify = verifyRes.structured;
  } catch (err) {
    const errMsg = formatError(err);
    if (rollbackOnFailure) {
      const restore = await restoreFiles(
        [...fileChanges].reverse().map((fc) => ({ file: fc.file, content: fc.beforeContent, expectedHash: fc.afterHash })),
        writeFn,
        removeFn,
      );
      const parts = [formatRollbackSection("verify error", params.edits.length, restore)];
      if (returnDiff) parts.push(`--- diff (${restore.restoreErrors.length ? "attempted edits" : "rolled back"}) ---\n${diffSection}`);
      parts.push(`--- verify ---\n${errMsg}`);
      return { text: parts.join("\n\n"), isError: true };
    }
    const parts = [recordAndBuildHeader()];
    if (returnDiff) parts.push(`--- diff ---\n${diffSection}`);
    parts.push(`--- verify ---\n${errMsg}`);
    return { text: parts.join("\n\n"), isError: true };
  }

  const verifyFailed = verifyRes.timedOut || verifyRes.exitCode !== 0;
  if (verifyFailed && rollbackOnFailure) {
    const reason = verifyRes.timedOut
      ? "timed out"
      : verifyRes.exitCode !== null
        ? `exit_code ${verifyRes.exitCode}`
        : `signal ${verifyRes.signal ?? "unknown"}`;
    const restore = await restoreFiles(
      [...fileChanges].reverse().map((fc) => ({ file: fc.file, content: fc.beforeContent, expectedHash: fc.afterHash })),
      writeFn,
      removeFn,
    );
    const parts = [formatRollbackSection(reason, params.edits.length, restore)];
    if (returnDiff) parts.push(`--- diff (${restore.restoreErrors.length ? "attempted edits" : "rolled back"}) ---\n${diffSection}`);
    parts.push(`--- verify ---\n${verifyRes.formatted}`);
    return { text: parts.join("\n\n"), isError: true };
  }

  const parts = [recordAndBuildHeader()];
  if (returnDiff) parts.push(`--- diff ---\n${diffSection}`);
  parts.push(`--- verify ---\n${verifyRes.formatted}`);
  return { structured, text: parts.join("\n\n"), isError: verifyRes.timedOut };
}

export interface ExecuteUndoEditParams {
  edit_id?: string;
  path?: string;
  force?: boolean;
  dry_run?: boolean;
  return_diff?: boolean;
}

export interface ExecuteUndoEditDeps {
  workspaceDir: string;
  history: EditHistory;
  writeFile?: WriteFileFn;
  removeFile?: RemoveFileFn;
  gitBin?: string;
  diffBin?: string;
  env?: NodeJS.ProcessEnv;
}

export async function executeUndoEdit(
  params: ExecuteUndoEditParams,
  deps: ExecuteUndoEditDeps,
): Promise<ToolTextOutcome> {
  const force = params.force ?? false;
  const dryRun = params.dry_run ?? false;
  const returnDiff = params.return_diff ?? false;
  const writeFn = deps.writeFile ?? atomicWrite;
  const removeFn = deps.removeFile ?? ((f: string) => fs.rm(f, { force: true }));
  const resolvedFile = params.path ? path.resolve(deps.workspaceDir, params.path) : undefined;

  const lookup = deps.history.findTarget({ editId: params.edit_id, file: resolvedFile });
  if (!lookup.ok) {
    return { text: lookup.error, isError: true };
  }
  const entry = lookup.entry;

  // Read current on-disk state for every file in the entry to detect conflicts.
  const currentStates = await Promise.all(
    entry.files.map(async (snap) => {
      try {
        const content = await fs.readFile(snap.file, "utf8");
        const hash = hashContent(content);
        return { snap, content: content as string | null, hash, readError: undefined as string | undefined };
      } catch (err) {
        return { snap, content: null as string | null, hash: undefined as string | undefined, readError: formatError(err) };
      }
    }),
  );

  const conflicts: string[] = [];
  for (const state of currentStates) {
    if (state.readError !== undefined) {
      conflicts.push(`- ${state.snap.file}: unreadable or deleted (${state.readError}); expected post-edit sha256:${state.snap.afterHash}`);
    } else if (state.hash !== state.snap.afterHash) {
      conflicts.push(
        `- ${state.snap.file}: modified since ${entry.id} (expected post-edit sha256:${state.snap.afterHash}, actual sha256:${state.hash})`,
      );
    }
  }

  if (conflicts.length > 0 && !force) {
    return {
      text:
        `Undo aborted for ${entry.id} (0 files modified) due to conflict${conflicts.length === 1 ? "" : "s"}:\n` +
        `${conflicts.join("\n")}\n` +
        `Pass force=true to overwrite current file contents with the pre-edit snapshot.`,
      isError: true,
    };
  }

  let diffSection = "";
  if (returnDiff) {
    const { diff } = await generateUnifiedDiff(
      currentStates.map((s) => ({
        file: s.snap.file,
        beforeContent: s.content ?? "",
        afterContent: s.snap.beforeContent,
      })),
      {
        workspaceDir: deps.workspaceDir,
        gitBin: deps.gitBin,
        diffBin: deps.diffBin,
        env: deps.env,
      },
    );
    diffSection = diff || "(no changes)";
  }

  if (dryRun) {
    const parts = [
      `Dry run: would undo ${entry.id} (${entry.tool}, ${entry.files.length} file${entry.files.length === 1 ? "" : "s"}, 0 files modified):\n` +
        entry.files.map((f) => `- ${f.file} (restore sha256:${f.beforeHash})`).join("\n"),
    ];
    if (conflicts.length > 0) {
      parts.push(`Overridden conflicts (force=true):\n${conflicts.join("\n")}`);
    }
    if (returnDiff) parts.push(`--- diff ---\n${diffSection}`);
    return { structured: { edit_id: entry.id, dry_run: dryRun, files: entry.files.map(f => f.file) }, text: parts.join("\n\n"), isError: false };
  }

  // Write pre-edit snapshots back, restoring current disk contents if a partial write failure occurs.
  const writeResult = await writeFilesWithRestore(
    currentStates.map((s) => ({
      file: s.snap.file,
      beforeContent: s.content,
      afterContent: s.snap.beforeContent,
    })),
    writeFn,
    removeFn,
  );
  if (!writeResult.ok) {
    return { text: formatPartialWriteFailure(writeResult), isError: true };
  }

  deps.history.markUndone(entry.id);

  const parts = [
    `Undid ${entry.id} (${entry.tool}, restored ${entry.files.length} file${entry.files.length === 1 ? "" : "s"}):\n` +
      entry.files.map((f) => `- ${f.file} (sha256: ${f.beforeHash})`).join("\n"),
  ];
  if (conflicts.length > 0) {
    parts.push(`Overridden conflicts (force=true):\n${conflicts.join("\n")}`);
  }
  if (returnDiff) parts.push(`--- diff ---\n${diffSection}`);
  return { structured: { edit_id: entry.id, dry_run: dryRun, files: entry.files.map(f => f.file) }, text: parts.join("\n\n"), isError: false };
}
