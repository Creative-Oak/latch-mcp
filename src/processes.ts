import { spawn, type ChildProcessByStdio } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

/** Server secrets and server-only settings that child processes must not inherit (matches run_shell). */
export const STRIPPED_ENV: readonly string[] = [
  "ADMIN_PASSPHRASE",
  "ADMIN_TOTP_SECRET",
  "JWT_SECRET",
  "OAUTH_CLIENT_SECRET",
  "NODE_ENV",
  "PORT",
  "HOST",
];

export function buildSafeEnv(sourceEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(sourceEnv).filter(([k]) => !STRIPPED_ENV.includes(k)));
}

export type ProcessStatus = "running" | "stopping" | "exited" | "stopped" | "timed_out" | "failed";
export type LogStream = "combined" | "stdout" | "stderr";

export interface ProcessManagerOptions {
  workspaceDir: string;
  env?: NodeJS.ProcessEnv;
  shell?: string;
  maxRunningProcesses?: number;
  maxTotalProcesses?: number;
  maxLogBytes?: number;
  defaultReadBytes?: number;
  maxReadBytes?: number;
  defaultTimeoutMs?: number;
  maxTimeoutMs?: number;
  maxWaitMs?: number;
  defaultKillGraceMs?: number;
  maxKillGraceMs?: number;
  settleGraceMs?: number;
  finishedTtlMs?: number;
  cleanupIntervalMs?: number;
  now?: () => number;
}

export interface StartProcessInput {
  command: string;
  cwd?: string;
  name?: string;
  timeoutMs?: number;
}

export interface ListProcessesInput {
  status?: "all" | "running" | "finished";
}

export interface ReadProcessInput {
  processId: string;
  cursor?: number;
  maxBytes?: number;
  stream?: LogStream;
  waitMs?: number;
}

export interface StopProcessInput {
  processId: string;
  force?: boolean;
  graceMs?: number;
  remove?: boolean;
}

export interface ProcessInfo {
  id: string;
  name?: string;
  command: string;
  cwd: string;
  pid: number | null;
  status: ProcessStatus;
  startedAt: number;
  finishedAt: number | null;
  elapsedMs: number;
  timeoutMs: number;
  timedOut: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  error?: string;
  totalBytes: number;
  stdoutBytes: number;
  stderrBytes: number;
  retainedBytes: number;
  baseOffset: number;
}

export interface LogReadSlice {
  text: string;
  bytesReturned: number;
  requestedCursor: number;
  effectiveCursor: number;
  nextCursor: number;
  hasMore: boolean;
  droppedBytes: number;
  baseOffset: number;
  endOffset: number;
  retainedBytes: number;
}

export interface LogReadResult {
  process: ProcessInfo;
  stream: LogStream;
  text: string;
  bytesReturned: number;
  requestedCursor: number;
  effectiveCursor: number;
  nextCursor: number;
  hasMore: boolean;
  droppedBytes: number;
}

export interface ListProcessesResult {
  processes: ProcessInfo[];
  runningCount: number;
  maxRunning: number;
  totalCount: number;
  maxTotal: number;
}

export interface StopProcessResult {
  process: ProcessInfo;
  alreadyFinished: boolean;
  removed: boolean;
}

export interface ProcessToolsOptions extends ProcessManagerOptions {
  manager?: ProcessManager;
}

const DEFAULT_MAX_RUNNING = 8;
const DEFAULT_MAX_TOTAL = 32;
const DEFAULT_MAX_LOG_BYTES = 512 * 1024;
const DEFAULT_READ_BYTES = 32 * 1024;
const DEFAULT_MAX_READ_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_MAX_TIMEOUT_MS = 4 * 60 * 60 * 1000;
const DEFAULT_MAX_WAIT_MS = 30_000;
const DEFAULT_KILL_GRACE_MS = 2_000;
const DEFAULT_MAX_KILL_GRACE_MS = 10_000;
const DEFAULT_SETTLE_GRACE_MS = 1_000;
const DEFAULT_FINISHED_TTL_MS = 15 * 60 * 1000;
const DEFAULT_CLEANUP_INTERVAL_MS = 60_000;

// Best-effort process-group cleanup if the Node process itself exits while background jobs remain.
const activePgids = new Set<number>();
let exitHookRegistered = false;

function registerPgid(pid: number): void {
  activePgids.add(pid);
  if (!exitHookRegistered) {
    exitHookRegistered = true;
    process.on("exit", () => {
      for (const pgid of activePgids) {
        try {
          process.kill(-pgid, "SIGKILL");
        } catch {
          try {
            process.kill(pgid, "SIGKILL");
          } catch {
            // already gone
          }
        }
      }
      activePgids.clear();
    });
  }
}

function unregisterPgid(pid: number): void {
  activePgids.delete(pid);
}

export function isProcessActive(status: ProcessStatus): boolean {
  return status === "running" || status === "stopping";
}

// ---------- bounded incremental log ----------

interface LogChunk {
  stream: "stdout" | "stderr";
  buf: Buffer;
  start: number;
  end: number;
}

/** Avoids cutting inside a multi-byte UTF-8 sequence when paginating on a byte budget. */
function clampUtf8End(buf: Buffer, start: number, end: number, allowZero: boolean): number {
  if (end >= buf.length || end <= start) return end;
  if ((buf[end]! & 0xc0) !== 0x80) return end;
  let i = end - 1;
  while (i > start && end - i < 4 && (buf[i]! & 0xc0) === 0x80) {
    i--;
  }
  if ((buf[i]! & 0xc0) === 0xc0 && (i > start || allowZero)) {
    return i;
  }
  return end;
}

/**
 * Sliding-window byte-indexed log buffer supporting incremental cursor pagination
 * and optional stdout/stderr stream filtering with bounded memory.
 */
export class ChunkLog {
  private chunks: LogChunk[] = [];
  private headIdx = 0;
  private _baseOffset = 0;
  private _endOffset = 0;
  private _retainedBytes = 0;
  private _stdoutBytes = 0;
  private _stderrBytes = 0;

  constructor(readonly maxBytes: number) {
    if (!Number.isInteger(maxBytes) || maxBytes < 1) {
      throw new RangeError(`maxBytes must be a positive integer, got ${maxBytes}`);
    }
  }

  get baseOffset(): number {
    return this._baseOffset;
  }

  get endOffset(): number {
    return this._endOffset;
  }

  get retainedBytes(): number {
    return this._retainedBytes;
  }

  get stdoutBytes(): number {
    return this._stdoutBytes;
  }

  get stderrBytes(): number {
    return this._stderrBytes;
  }

  append(stream: "stdout" | "stderr", chunk: Buffer): void {
    if (chunk.length === 0) return;
    const prevEnd = this._endOffset;
    const newEnd = prevEnd + chunk.length;
    this._endOffset = newEnd;
    if (stream === "stdout") this._stdoutBytes += chunk.length;
    else this._stderrBytes += chunk.length;

    if (chunk.length >= this.maxBytes) {
      const keep = Buffer.from(chunk.subarray(chunk.length - this.maxBytes));
      this.chunks = [{ stream, buf: keep, start: newEnd - keep.length, end: newEnd }];
      this.headIdx = 0;
      this._baseOffset = newEnd - keep.length;
      this._retainedBytes = keep.length;
      return;
    }

    this.chunks.push({ stream, buf: chunk, start: prevEnd, end: newEnd });
    this._retainedBytes += chunk.length;

    while (this._retainedBytes > this.maxBytes && this.headIdx < this.chunks.length) {
      const head = this.chunks[this.headIdx]!;
      const overflow = this._retainedBytes - this.maxBytes;
      if (head.buf.length <= overflow) {
        this._baseOffset += head.buf.length;
        this._retainedBytes -= head.buf.length;
        this.headIdx++;
      } else {
        const sliced = head.buf.subarray(overflow);
        // Copy if the underlying slab is significantly larger than the retained tail.
        head.buf = sliced.buffer.byteLength > Math.max(this.maxBytes * 2, 256 * 1024) ? Buffer.from(sliced) : sliced;
        head.start += overflow;
        this._baseOffset += overflow;
        this._retainedBytes -= overflow;
      }
    }

    if (this.headIdx > 64 && this.headIdx * 2 >= this.chunks.length) {
      this.chunks = this.chunks.slice(this.headIdx);
      this.headIdx = 0;
    }
  }

  private findChunkIndex(offset: number): number {
    let lo = this.headIdx;
    let hi = this.chunks.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.chunks[mid]!.end <= offset) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  hasUnread(cursor: number, stream: LogStream): boolean {
    const effective = Math.max(cursor, this._baseOffset);
    if (effective >= this._endOffset) return false;
    if (stream === "combined") return true;
    for (let i = this.findChunkIndex(effective); i < this.chunks.length; i++) {
      if (this.chunks[i]!.stream === stream) return true;
    }
    return false;
  }

  read(cursor: number, maxBytes: number, stream: LogStream = "combined"): LogReadSlice {
    if (!Number.isInteger(cursor) || cursor < 0) {
      throw new RangeError(`cursor must be a non-negative integer, got ${cursor}`);
    }
    if (cursor > this._endOffset) {
      throw new RangeError(`cursor ${cursor} is past end of log (${this._endOffset} bytes)`);
    }
    if (!Number.isInteger(maxBytes) || maxBytes < 1) {
      throw new RangeError(`maxBytes must be a positive integer, got ${maxBytes}`);
    }

    const effectiveCursor = Math.max(cursor, this._baseOffset);
    const droppedBytes = effectiveCursor - cursor;
    const slices: Buffer[] = [];
    let collected = 0;
    let remaining = maxBytes;
    let scanCursor = effectiveCursor;
    let i = this.findChunkIndex(effectiveCursor);

    while (i < this.chunks.length && remaining > 0) {
      const chunk = this.chunks[i]!;
      if (stream !== "combined" && chunk.stream !== stream) {
        scanCursor = chunk.end;
        i++;
        continue;
      }

      const startInChunk = Math.max(0, scanCursor - chunk.start);
      const avail = chunk.buf.length - startInChunk;
      if (avail <= 0) {
        i++;
        continue;
      }

      if (avail <= remaining) {
        slices.push(startInChunk === 0 ? chunk.buf : chunk.buf.subarray(startInChunk));
        collected += avail;
        remaining -= avail;
        scanCursor = chunk.end;
        i++;
      } else {
        const cutInChunk = clampUtf8End(chunk.buf, startInChunk, startInChunk + remaining, collected > 0);
        const take = cutInChunk - startInChunk;
        if (take > 0) {
          slices.push(chunk.buf.subarray(startInChunk, cutInChunk));
          collected += take;
          remaining -= take;
          scanCursor = chunk.start + cutInChunk;
        }
        break;
      }
    }

    let hasMore = false;
    if (stream === "combined") {
      hasMore = scanCursor < this._endOffset;
    } else {
      for (let j = this.findChunkIndex(scanCursor); j < this.chunks.length; j++) {
        if (this.chunks[j]!.stream === stream) {
          hasMore = true;
          break;
        }
      }
      if (!hasMore) {
        scanCursor = this._endOffset;
      }
    }

    const outBuf = slices.length === 0 ? Buffer.alloc(0) : slices.length === 1 ? slices[0]! : Buffer.concat(slices);
    return {
      text: outBuf.toString("utf8"),
      bytesReturned: outBuf.length,
      requestedCursor: cursor,
      effectiveCursor,
      nextCursor: scanCursor,
      hasMore,
      droppedBytes,
      baseOffset: this._baseOffset,
      endOffset: this._endOffset,
      retainedBytes: this._retainedBytes,
    };
  }
}

// ---------- managed process manager ----------

interface ManagedProcess {
  id: string;
  name?: string;
  command: string;
  cwd: string;
  child: ChildProcessByStdio<null, Readable, Readable>;
  pid: number | null;
  status: ProcessStatus;
  startedAt: number;
  finishedAt: number | null;
  timeoutMs: number;
  timedOut: boolean;
  stopRequested: boolean;
  forceKillSent: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  error?: string;
  log: ChunkLog;
  finalized: boolean;
  donePromise: Promise<void>;
  resolveDone: () => void;
  runtimeTimer?: NodeJS.Timeout;
  killGraceTimer?: NodeJS.Timeout;
  settleTimer?: NodeJS.Timeout;
  waiters: Set<() => void>;
}

export class ProcessManager {
  readonly workspaceDir: string;
  readonly shell: string;
  readonly maxRunningProcesses: number;
  readonly maxTotalProcesses: number;
  readonly maxLogBytes: number;
  readonly defaultReadBytes: number;
  readonly maxReadBytes: number;
  readonly defaultTimeoutMs: number;
  readonly maxTimeoutMs: number;
  readonly maxWaitMs: number;
  readonly defaultKillGraceMs: number;
  readonly maxKillGraceMs: number;
  readonly settleGraceMs: number;
  readonly finishedTtlMs: number;

  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => number;
  private readonly processes = new Map<string, ManagedProcess>();
  private cleanupTimer?: NodeJS.Timeout;
  private disposed = false;

  constructor(opts: ProcessManagerOptions) {
    this.workspaceDir = opts.workspaceDir;
    this.env = buildSafeEnv(opts.env ?? process.env);
    this.shell = opts.shell ?? "/bin/bash";
    this.maxRunningProcesses = opts.maxRunningProcesses ?? DEFAULT_MAX_RUNNING;
    this.maxTotalProcesses = Math.max(this.maxRunningProcesses, opts.maxTotalProcesses ?? DEFAULT_MAX_TOTAL);
    this.maxLogBytes = opts.maxLogBytes ?? DEFAULT_MAX_LOG_BYTES;
    this.defaultReadBytes = opts.defaultReadBytes ?? DEFAULT_READ_BYTES;
    this.maxReadBytes = Math.max(this.defaultReadBytes, opts.maxReadBytes ?? DEFAULT_MAX_READ_BYTES);
    this.defaultTimeoutMs = opts.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxTimeoutMs = Math.max(this.defaultTimeoutMs, opts.maxTimeoutMs ?? DEFAULT_MAX_TIMEOUT_MS);
    this.maxWaitMs = opts.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
    this.defaultKillGraceMs = opts.defaultKillGraceMs ?? DEFAULT_KILL_GRACE_MS;
    this.maxKillGraceMs = Math.max(this.defaultKillGraceMs, opts.maxKillGraceMs ?? DEFAULT_MAX_KILL_GRACE_MS);
    this.settleGraceMs = opts.settleGraceMs ?? DEFAULT_SETTLE_GRACE_MS;
    this.finishedTtlMs = opts.finishedTtlMs ?? DEFAULT_FINISHED_TTL_MS;
    this.now = opts.now ?? Date.now;

    const cleanupIntervalMs = opts.cleanupIntervalMs ?? DEFAULT_CLEANUP_INTERVAL_MS;
    if (cleanupIntervalMs > 0) {
      this.cleanupTimer = setInterval(() => {
        this.cleanup();
      }, cleanupIntervalMs);
      this.cleanupTimer.unref();
    }
  }

  private resolvePath(p: string): string {
    return path.resolve(this.workspaceDir, p);
  }

  private activeCount(): number {
    let count = 0;
    for (const rec of this.processes.values()) {
      if (isProcessActive(rec.status)) count++;
    }
    return count;
  }

  private snapshot(rec: ManagedProcess): ProcessInfo {
    const end = rec.finishedAt ?? this.now();
    return {
      id: rec.id,
      ...(rec.name !== undefined ? { name: rec.name } : {}),
      command: rec.command,
      cwd: rec.cwd,
      pid: rec.pid,
      status: rec.status,
      startedAt: rec.startedAt,
      finishedAt: rec.finishedAt,
      elapsedMs: Math.max(0, end - rec.startedAt),
      timeoutMs: rec.timeoutMs,
      timedOut: rec.timedOut,
      exitCode: rec.exitCode,
      signal: rec.signal,
      ...(rec.error !== undefined ? { error: rec.error } : {}),
      totalBytes: rec.log.endOffset,
      stdoutBytes: rec.log.stdoutBytes,
      stderrBytes: rec.log.stderrBytes,
      retainedBytes: rec.log.retainedBytes,
      baseOffset: rec.log.baseOffset,
    };
  }

  private notifyWaiters(rec: ManagedProcess): void {
    for (const wake of [...rec.waiters]) {
      wake();
    }
  }

  private clearTimers(rec: ManagedProcess): void {
    if (rec.runtimeTimer) {
      clearTimeout(rec.runtimeTimer);
      rec.runtimeTimer = undefined;
    }
    if (rec.killGraceTimer) {
      clearTimeout(rec.killGraceTimer);
      rec.killGraceTimer = undefined;
    }
    if (rec.settleTimer) {
      clearTimeout(rec.settleTimer);
      rec.settleTimer = undefined;
    }
  }

  private finalize(rec: ManagedProcess, exitCode: number | null, signal: NodeJS.Signals | null, err?: Error): void {
    if (rec.finalized) return;
    rec.finalized = true;
    this.clearTimers(rec);
    if (rec.pid !== null) unregisterPgid(rec.pid);
    if (exitCode !== null) rec.exitCode = exitCode;
    if (signal !== null) rec.signal = signal;
    if (err && !rec.error) rec.error = err.message;
    rec.finishedAt = this.now();

    if (rec.timedOut) rec.status = "timed_out";
    else if (rec.stopRequested) rec.status = "stopped";
    else if (rec.error) rec.status = "failed";
    else rec.status = "exited";

    this.notifyWaiters(rec);
    rec.resolveDone();
  }

  private killTree(rec: ManagedProcess, signal: NodeJS.Signals): void {
    const pid = rec.pid;
    if (pid === null) return;
    try {
      process.kill(-pid, signal);
    } catch {
      try {
        rec.child.kill(signal);
      } catch {
        // already gone
      }
    }
    if (signal === "SIGKILL" && process.platform === "linux") {
      // Root-owned descendants (started with sudo) ignore our signals: kill the session as root, best effort.
      spawn("sudo", ["-n", "pkill", "-KILL", "-s", String(pid)], { stdio: "ignore", env: this.env }).on("error", () => {});
    }
  }

  private initiateStop(rec: ManagedProcess, force: boolean, graceMs: number): void {
    if (rec.finalized) return;
    rec.stopRequested = true;
    if (rec.status === "running") rec.status = "stopping";
    if (rec.runtimeTimer) {
      clearTimeout(rec.runtimeTimer);
      rec.runtimeTimer = undefined;
    }

    const escalateToSigkill = () => {
      if (rec.finalized || rec.forceKillSent) return;
      rec.forceKillSent = true;
      if (rec.killGraceTimer) {
        clearTimeout(rec.killGraceTimer);
        rec.killGraceTimer = undefined;
      }
      this.killTree(rec, "SIGKILL");
      if (!rec.settleTimer) {
        rec.settleTimer = setTimeout(() => {
          rec.child.stdout.destroy();
          rec.child.stderr.destroy();
          this.finalize(rec, rec.child.exitCode ?? rec.exitCode, rec.child.signalCode ?? rec.signal);
        }, this.settleGraceMs);
        rec.settleTimer.unref();
      }
    };

    if (force) {
      escalateToSigkill();
      return;
    }

    if (rec.killGraceTimer || rec.forceKillSent) return;
    this.killTree(rec, "SIGTERM");
    rec.killGraceTimer = setTimeout(escalateToSigkill, graceMs);
    rec.killGraceTimer.unref();
  }

  /** Removes finished processes past TTL and evicts oldest finished records when over maxTotalProcesses. */
  cleanup(): number {
    let removed = 0;
    const cutoff = this.now() - this.finishedTtlMs;
    for (const [id, rec] of this.processes) {
      if (!isProcessActive(rec.status) && rec.finishedAt !== null && rec.finishedAt <= cutoff) {
        this.processes.delete(id);
        removed++;
      }
    }
    return removed;
  }

  private evictIfFull(): void {
    if (this.processes.size < this.maxTotalProcesses) return;
    this.cleanup();
    while (this.processes.size >= this.maxTotalProcesses) {
      let oldest: ManagedProcess | undefined;
      for (const rec of this.processes.values()) {
        if (isProcessActive(rec.status)) continue;
        const ts = rec.finishedAt ?? rec.startedAt;
        const oldestTs = oldest ? (oldest.finishedAt ?? oldest.startedAt) : Infinity;
        if (ts < oldestTs) oldest = rec;
      }
      if (!oldest) break;
      this.processes.delete(oldest.id);
    }
  }

  async start(input: StartProcessInput): Promise<ProcessInfo> {
    if (this.disposed) {
      throw new Error("Process manager has been shut down");
    }
    const command = input.command;
    if (!command || command.trim().length === 0) {
      throw new Error("command must be a non-empty string");
    }

    this.cleanup();
    if (this.activeCount() >= this.maxRunningProcesses) {
      throw new Error(
        `Maximum concurrent background processes (${this.maxRunningProcesses}) reached. Stop an existing process with stop_process first.`,
      );
    }

    const timeoutMs = Math.min(input.timeoutMs ?? this.defaultTimeoutMs, this.maxTimeoutMs);
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
      throw new Error(`timeout_ms must be a positive integer (max ${this.maxTimeoutMs})`);
    }

    const dir = this.resolvePath(input.cwd ?? ".");
    const stat = await fs.stat(dir);
    if (!stat.isDirectory()) {
      throw new Error(`Working directory is not a directory: ${dir}`);
    }

    // Re-check concurrency after async fs.stat to prevent TOCTOU races.
    if (this.disposed) {
      throw new Error("Process manager has been shut down");
    }
    if (this.activeCount() >= this.maxRunningProcesses) {
      throw new Error(
        `Maximum concurrent background processes (${this.maxRunningProcesses}) reached. Stop an existing process with stop_process first.`,
      );
    }

    this.evictIfFull();
    if (this.processes.size >= this.maxTotalProcesses) {
      throw new Error(`Maximum tracked processes (${this.maxTotalProcesses}) reached.`);
    }

    const child = spawn(this.shell, ["-c", command], {
      cwd: dir,
      env: this.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true, // own session + process group so cancellation kills the entire tree
    });

    if (child.pid === undefined) {
      await new Promise<void>((_resolve, reject) => {
        child.once("error", (err) => reject(err));
        child.once("close", () => reject(new Error(`Failed to spawn ${this.shell}`)));
      });
    }

    const id = `proc_${randomBytes(6).toString("hex")}`;
    let resolveDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const rec: ManagedProcess = {
      id,
      ...(input.name !== undefined ? { name: input.name } : {}),
      command,
      cwd: dir,
      child,
      pid: child.pid ?? null,
      status: "running",
      startedAt: this.now(),
      finishedAt: null,
      timeoutMs,
      timedOut: false,
      stopRequested: false,
      forceKillSent: false,
      exitCode: null,
      signal: null,
      log: new ChunkLog(this.maxLogBytes),
      finalized: false,
      donePromise,
      resolveDone,
      waiters: new Set(),
    };

    if (rec.pid !== null) registerPgid(rec.pid);
    this.processes.set(id, rec);

    rec.runtimeTimer = setTimeout(() => {
      if (rec.finalized || rec.stopRequested) return;
      rec.timedOut = true;
      this.initiateStop(rec, false, this.defaultKillGraceMs);
    }, timeoutMs);
    rec.runtimeTimer.unref();

    child.stdout.on("data", (chunk: Buffer) => {
      rec.log.append("stdout", chunk);
      this.notifyWaiters(rec);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      rec.log.append("stderr", chunk);
      this.notifyWaiters(rec);
    });
    child.on("exit", (code, signal) => {
      if (code !== null) rec.exitCode = code;
      if (signal !== null) rec.signal = signal;
    });
    child.on("error", (err) => {
      this.finalize(rec, rec.exitCode, rec.signal, err);
    });
    child.on("close", (code, signal) => {
      this.finalize(rec, code ?? rec.exitCode, signal ?? rec.signal);
    });

    return this.snapshot(rec);
  }

  list(input: ListProcessesInput = {}): ListProcessesResult {
    this.cleanup();
    const filter = input.status ?? "all";
    const items: ProcessInfo[] = [];
    for (const rec of this.processes.values()) {
      const active = isProcessActive(rec.status);
      if (filter === "running" && !active) continue;
      if (filter === "finished" && active) continue;
      items.push(this.snapshot(rec));
    }
    // Active processes first, then most recently started first.
    items.sort((a, b) => {
      const aActive = isProcessActive(a.status) ? 0 : 1;
      const bActive = isProcessActive(b.status) ? 0 : 1;
      if (aActive !== bActive) return aActive - bActive;
      return b.startedAt - a.startedAt;
    });
    return {
      processes: items,
      runningCount: this.activeCount(),
      maxRunning: this.maxRunningProcesses,
      totalCount: this.processes.size,
      maxTotal: this.maxTotalProcesses,
    };
  }

  async read(input: ReadProcessInput): Promise<LogReadResult> {
    this.cleanup();
    const rec = this.processes.get(input.processId);
    if (!rec) {
      throw new Error(`Process not found: ${input.processId}`);
    }

    const stream: LogStream = input.stream ?? "combined";
    const cursor = input.cursor ?? 0;
    const maxBytes = Math.min(input.maxBytes ?? this.defaultReadBytes, this.maxReadBytes);
    const waitMs = Math.min(input.waitMs ?? 0, this.maxWaitMs);

    if (!Number.isInteger(cursor) || cursor < 0) {
      throw new Error(`cursor must be a non-negative integer, got ${cursor}`);
    }
    if (cursor > rec.log.endOffset) {
      throw new Error(`cursor ${cursor} is past end of log (${rec.log.endOffset} bytes)`);
    }

    if (waitMs > 0 && !rec.finalized && !rec.log.hasUnread(cursor, stream)) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          rec.waiters.delete(wake);
          resolve();
        };
        const wake = () => {
          if (rec.finalized || rec.log.hasUnread(cursor, stream)) done();
        };
        const timer = setTimeout(done, waitMs);
        timer.unref();
        rec.waiters.add(wake);
        // Re-check synchronously in case state changed before registration.
        if (rec.finalized || rec.log.hasUnread(cursor, stream)) done();
      });
    }

    const slice = rec.log.read(cursor, maxBytes, stream);
    return {
      process: this.snapshot(rec),
      stream,
      text: slice.text,
      bytesReturned: slice.bytesReturned,
      requestedCursor: slice.requestedCursor,
      effectiveCursor: slice.effectiveCursor,
      nextCursor: slice.nextCursor,
      hasMore: slice.hasMore,
      droppedBytes: slice.droppedBytes,
    };
  }

  async stop(input: StopProcessInput): Promise<StopProcessResult> {
    this.cleanup();
    const rec = this.processes.get(input.processId);
    if (!rec) {
      throw new Error(`Process not found: ${input.processId}`);
    }

    const alreadyFinished = rec.finalized;
    if (!alreadyFinished) {
      const force = input.force === true;
      const graceMs = Math.min(input.graceMs ?? this.defaultKillGraceMs, this.maxKillGraceMs);
      this.initiateStop(rec, force, graceMs);
      await rec.donePromise;
    }

    const removed = input.remove === true;
    const info = this.snapshot(rec);
    if (removed) {
      this.processes.delete(rec.id);
    }

    return {
      process: info,
      alreadyFinished,
      removed,
    };
  }

  async dispose(opts?: { force?: boolean; graceMs?: number }): Promise<void> {
    this.disposed = true;
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = undefined;
    }
    const force = opts?.force ?? false;
    const graceMs = Math.min(opts?.graceMs ?? this.defaultKillGraceMs, this.maxKillGraceMs);
    const active: ManagedProcess[] = [];
    for (const rec of this.processes.values()) {
      if (!rec.finalized) {
        this.initiateStop(rec, force, graceMs);
        active.push(rec);
      } else {
        this.clearTimers(rec);
      }
    }
    await Promise.all(active.map((rec) => rec.donePromise));
    this.processes.clear();
  }
}

// ---------- formatting & MCP registration ----------

function textResult(value: string, structuredContent: Record<string, unknown>): CallToolResult {
  return { structuredContent, content: [{ type: "text", text: value }] };
}

function errorResult(err: unknown): CallToolResult {
  const e = err as NodeJS.ErrnoException;
  const msg = `Error: ${e?.code ? `${e.code}: ` : ""}${e?.message ?? String(err)}`;
  return { content: [{ type: "text", text: msg }], isError: true };
}

function truncateInline(value: string, maxLen = 200): string {
  const singleLine = value.replace(/\s+/g, " ").trim();
  if (singleLine.length <= maxLen) return singleLine;
  return `${singleLine.slice(0, maxLen - 3)}...`;
}

function formatStartResult(info: ProcessInfo): string {
  const lines = [
    `process_id: ${info.id}`,
    `status: ${info.status}`,
    `pid: ${info.pid ?? "null"}`,
  ];
  if (info.name !== undefined) lines.push(`name: ${info.name}`);
  lines.push(
    `cwd: ${info.cwd}`,
    `command: ${truncateInline(info.command, 400)}`,
    `started_at: ${new Date(info.startedAt).toISOString()}`,
    `timeout_ms: ${info.timeoutMs}`,
  );
  return lines.join("\n");
}

function formatListResult(res: ListProcessesResult): string {
  const header = `processes: ${res.processes.length} (running: ${res.runningCount}/${res.maxRunning}, total: ${res.totalCount}/${res.maxTotal})`;
  if (res.processes.length === 0) return `${header}\n(no processes)`;

  const blocks = res.processes.map((p) => {
    const meta = [
      `- ${p.id} [${p.status}]`,
      `pid=${p.pid ?? "null"}`,
      ...(p.exitCode !== null ? [`exit_code=${p.exitCode}`] : []),
      ...(p.signal !== null ? [`signal=${p.signal}`] : []),
      `elapsed_ms=${p.elapsedMs}`,
      `total_bytes=${p.totalBytes}`,
      `retained_bytes=${p.retainedBytes}`,
      ...(p.name !== undefined ? [`name=${JSON.stringify(p.name)}`] : []),
    ].join(" ");
    return `${meta}\n  cwd: ${p.cwd}\n  command: ${truncateInline(p.command)}`;
  });

  return `${header}\n\n${blocks.join("\n\n")}`;
}

function formatReadResult(res: LogReadResult): string {
  const p = res.process;
  const lines = [
    `process_id: ${p.id}`,
    `status: ${p.status}`,
    `pid: ${p.pid ?? "null"}`,
    `exit_code: ${p.exitCode ?? "null"}`,
  ];
  if (p.signal !== null) lines.push(`signal: ${p.signal}`);
  if (p.timedOut) lines.push("timed_out: true");
  if (p.error !== undefined) lines.push(`error: ${p.error}`);
  lines.push(
    `stream: ${res.stream}`,
    `cursor: ${res.requestedCursor}`,
  );
  if (res.droppedBytes > 0) lines.push(`effective_cursor: ${res.effectiveCursor}`);
  lines.push(
    `next_cursor: ${res.nextCursor}`,
    `has_more: ${res.hasMore}`,
    `bytes_returned: ${res.bytesReturned}`,
    `total_bytes: ${p.totalBytes}`,
    `retained_bytes: ${p.retainedBytes}`,
    `dropped_bytes: ${res.droppedBytes}`,
  );
  if (res.bytesReturned > 0) {
    const section = res.stream === "combined" ? "output" : res.stream;
    lines.push(`--- ${section} ---\n${res.text}`);
  } else {
    lines.push("(no new output)");
  }
  return lines.join("\n");
}

function formatStopResult(res: StopProcessResult): string {
  const p = res.process;
  const lines = [
    `process_id: ${p.id}`,
    `status: ${p.status}`,
    `pid: ${p.pid ?? "null"}`,
    `already_finished: ${res.alreadyFinished}`,
    `exit_code: ${p.exitCode ?? "null"}`,
  ];
  if (p.signal !== null) lines.push(`signal: ${p.signal}`);
  lines.push(`removed: ${res.removed}`, `total_bytes: ${p.totalBytes}`);
  return lines.join("\n");
}

/** Pre-builds background process tool schemas and handlers once per app instance. */
export function createProcessTools(opts: ProcessToolsOptions): (server: McpServer) => void {
  const manager = opts.manager ?? new ProcessManager(opts);

  const identity = { process_id: z.string(), status: z.string(), pid: z.number().nullable(), cwd: z.string() };
  const exit = { exit_code: z.number().nullable() };

  const startProcessConfig = {
    title: "Start background process",
    outputSchema: identity,
    description:
      "Start a long-running shell command in the background with `/bin/bash -c` using the same safe environment and default working directory as run_shell. " +
      `Default cwd is ${manager.workspaceDir}. Returns a process_id for incremental log reading (read_process), inspection (list_processes), and cancellation (stop_process).`,
    inputSchema: {
      command: z.string().min(1).describe("Bash command to run in the background"),
      cwd: z.string().optional().describe(`Working directory (absolute, or relative to ${manager.workspaceDir})`),
      name: z.string().min(1).max(120).optional().describe("Optional short label to identify the process in list_processes"),
      timeout_ms: z
        .number()
        .int()
        .positive()
        .max(manager.maxTimeoutMs)
        .optional()
        .describe(`Max runtime in ms before auto-termination (default ${manager.defaultTimeoutMs}, max ${manager.maxTimeoutMs})`),
    },
    annotations: { destructiveHint: true, openWorldHint: true },
  };
  const startProcessHandler = async ({
    command,
    cwd,
    name,
    timeout_ms,
  }: {
    command: string;
    cwd?: string;
    name?: string;
    timeout_ms?: number;
  }) => {
    try {
      const info = await manager.start({ command, cwd, name, timeoutMs: timeout_ms });
      return textResult(formatStartResult(info), { process_id: info.id, status: info.status, pid: info.pid, cwd: info.cwd });
    } catch (err) {
      return errorResult(err);
    }
  };

  const listProcessesConfig = {
    title: "List background processes",
    outputSchema: {
      running: z.number(), total: z.number(),
      processes: z.array(z.object({ ...identity, ...exit, name: z.string().optional(), command: z.string(), elapsed_ms: z.number() })),
    },
    description:
      "List tracked background processes (running and recently finished), including status, pid, exit_code, runtime, and bounded log byte counts.",
    inputSchema: {
      status: z.enum(["all", "running", "finished"]).optional().describe("Filter by process state (default 'all')"),
    },
    annotations: { readOnlyHint: true },
  };
  const listProcessesHandler = async ({ status }: { status?: "all" | "running" | "finished" }) => {
    try {
      const res = manager.list({ status });
      return textResult(formatListResult(res), {
        running: res.runningCount, total: res.totalCount,
        processes: res.processes.map(p => ({
          process_id: p.id, name: p.name, status: p.status, pid: p.pid, exit_code: p.exitCode,
          cwd: p.cwd, command: truncateInline(p.command), elapsed_ms: p.elapsedMs,
        })),
      });
    } catch (err) {
      return errorResult(err);
    }
  };

  const readProcessConfig = {
    title: "Read background process output",
    outputSchema: {
      process_id: z.string(), status: z.string(), ...exit, signal: z.string().nullable(),
      next_cursor: z.number(), has_more: z.boolean(), dropped_bytes: z.number(), output: z.string(),
    },
    description:
      "Read bounded incremental logs and current status for a background process using byte-offset cursor pagination. " +
      "Keep one cursor per stream. Pass next_cursor as cursor to tail new output. Optionally set wait_ms to wait briefly for new output or process exit.",
    inputSchema: {
      process_id: z.string().min(1).describe("Process ID returned by start_process"),
      cursor: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("Byte offset to read from (default 0; pass previous next_cursor for incremental reads)"),
      max_bytes: z
        .number()
        .int()
        .min(1)
        .max(manager.maxReadBytes)
        .optional()
        .describe(`Max log bytes to return in this page (default ${manager.defaultReadBytes}, max ${manager.maxReadBytes})`),
      stream: z.enum(["combined", "stdout", "stderr"]).optional().describe("Output stream to read (default 'combined')"),
      wait_ms: z
        .number()
        .int()
        .min(0)
        .max(manager.maxWaitMs)
        .optional()
        .describe(`Optional wait in ms for new output or exit when caught up (default 0, max ${manager.maxWaitMs})`),
    },
    annotations: { readOnlyHint: true },
  };
  const readProcessHandler = async ({
    process_id,
    cursor,
    max_bytes,
    stream,
    wait_ms,
  }: {
    process_id: string;
    cursor?: number;
    max_bytes?: number;
    stream?: LogStream;
    wait_ms?: number;
  }) => {
    try {
      const res = await manager.read({
        processId: process_id,
        cursor,
        maxBytes: max_bytes,
        stream,
        waitMs: wait_ms,
      });
      return textResult(formatReadResult(res), {
        process_id, status: res.process.status, exit_code: res.process.exitCode, signal: res.process.signal,
        next_cursor: res.nextCursor, has_more: res.hasMore, dropped_bytes: res.droppedBytes, output: res.text,
      });
    } catch (err) {
      return errorResult(err);
    }
  };

  const stopProcessConfig = {
    title: "Stop background process",
    outputSchema: { process_id: z.string(), status: z.string(), removed: z.boolean(), already_finished: z.boolean() },
    description:
      "Terminate a running background process and its entire process group (SIGTERM then SIGKILL after grace_ms, or immediate SIGKILL with force=true). " +
      "Idempotent for already finished processes; set remove=true to discard the finished record and buffered logs.",
    inputSchema: {
      process_id: z.string().min(1).describe("Process ID returned by start_process"),
      force: z.boolean().optional().describe("Send SIGKILL immediately instead of SIGTERM first (default false)"),
      grace_ms: z
        .number()
        .int()
        .min(0)
        .max(manager.maxKillGraceMs)
        .optional()
        .describe(`Grace period in ms between SIGTERM and SIGKILL (default ${manager.defaultKillGraceMs}, max ${manager.maxKillGraceMs})`),
      remove: z.boolean().optional().describe("Remove the process record and buffered logs after stopping (default false)"),
    },
    annotations: { destructiveHint: true, idempotentHint: true },
  };
  const stopProcessHandler = async ({
    process_id,
    force,
    grace_ms,
    remove,
  }: {
    process_id: string;
    force?: boolean;
    grace_ms?: number;
    remove?: boolean;
  }) => {
    try {
      const res = await manager.stop({
        processId: process_id,
        force,
        graceMs: grace_ms,
        remove,
      });
      return textResult(formatStopResult(res), {
        process_id, status: res.process.status, removed: res.removed, already_finished: res.alreadyFinished,
      });
    } catch (err) {
      return errorResult(err);
    }
  };

  return (server: McpServer) => {
    server.registerTool("start_process", startProcessConfig, startProcessHandler);
    server.registerTool("list_processes", listProcessesConfig, listProcessesHandler);
    server.registerTool("read_process", readProcessConfig, readProcessHandler);
    server.registerTool("stop_process", stopProcessConfig, stopProcessHandler);
  };
}
