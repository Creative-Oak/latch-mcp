import fs from "node:fs/promises";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  errorResult,
  GIT_BIN,
  mapConcurrent,
  runProcess,
  toolResult,
  type ToolOptions,
} from "./tools.js";

const GIT_TIMEOUT_MS = 15_000;
const GIT_META_BYTE_LIMIT = 512 * 1024;
const GIT_DIFF_CAPTURE_LIMIT = 4 * 1024 * 1024;
const DEFAULT_DIFF_MAX_BYTES = 32 * 1024;
const MAX_DIFF_MAX_BYTES = 128 * 1024;
const DEFAULT_DIFF_LIMIT = 20;
const MAX_DIFF_LIMIT = 100;
const DEFAULT_OVERVIEW_COMMITS = 10;
const DEFAULT_OVERVIEW_FILES = 100;
const DEFAULT_DISCOVER_DEPTH = 3;
const DEFAULT_DISCOVER_MAX = 30;
const DISCOVER_CONCURRENCY = 6;
const MANIFEST_READ_LIMIT = 64 * 1024;
const EMPTY_TREE_SHA1 = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "target",
  "out",
  "coverage",
  "vendor",
  ".venv",
  "venv",
  "__pycache__",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  ".tox",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".gradle",
  ".idea",
  ".vscode",
]);

const INSTRUCTION_FILES = ["AGENTS.md", "CLAUDE.md", "README.md", "CONTRIBUTING.md"];

const MANIFEST_FILES = [
  "package.json",
  "pnpm-workspace.yaml",
  "deno.json",
  "deno.jsonc",
  "pyproject.toml",
  "setup.py",
  "requirements.txt",
  "Pipfile",
  "Cargo.toml",
  "go.mod",
  "go.work",
  "Makefile",
  "Justfile",
  "justfile",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "Gemfile",
  "composer.json",
  "mix.exs",
  "flake.nix",
  "CMakeLists.txt",
];

// ---------- git helpers ----------

interface GitExecResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
}

async function execGit(
  cwd: string,
  args: string[],
  opts?: { timeoutMs?: number; maxStdoutBytes?: number },
): Promise<GitExecResult> {
  if (!GIT_BIN) {
    throw new Error("git is not installed");
  }
  const maxBytes = opts?.maxStdoutBytes ?? GIT_META_BYTE_LIMIT;
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let stdoutTruncated = false;

  const r = await runProcess(GIT_BIN, ["-c", "core.quotepath=false", ...args], {
    cwd,
    timeoutMs: opts?.timeoutMs ?? GIT_TIMEOUT_MS,
    onStdout: (chunk, stop) => {
      if (stdoutTruncated) return;
      if (totalBytes + chunk.length > maxBytes) {
        const remaining = maxBytes - totalBytes;
        if (remaining > 0) {
          chunks.push(chunk.subarray(0, remaining));
          totalBytes += remaining;
        }
        stdoutTruncated = true;
        stop();
        return;
      }
      chunks.push(chunk);
      totalBytes += chunk.length;
    },
  });

  return {
    exitCode: r.exitCode,
    signal: r.signal,
    timedOut: r.timedOut,
    stdout: Buffer.concat(chunks).toString("utf8"),
    stderr: r.stderr.render(4096).trim(),
    stdoutTruncated,
  };
}

/** Redacts embedded credentials (userinfo) from remote URLs like https://token@github.com/... */
export function redactUrlCredentials(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.username || parsed.password) {
      parsed.username = "***";
      parsed.password = "";
      return parsed.toString();
    }
    return url;
  } catch {
    return url.replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/@\s]+)@/, "$1***@");
  }
}

function isSafeGitRef(ref: string): boolean {
  return ref.length > 0 && !ref.startsWith("-") && !ref.includes("\0");
}

interface RepoContext {
  repoRoot: string;
  gitDir: string;
}

async function resolveGitRepo(dir: string): Promise<RepoContext | undefined> {
  const res = await execGit(dir, ["rev-parse", "--show-toplevel", "--git-dir"], { timeoutMs: 5_000 });
  if (res.exitCode !== 0) return undefined;
  const lines = res.stdout.trim().split("\n");
  const repoRoot = lines[0]?.trim();
  const rawGitDir = lines[1]?.trim();
  if (!repoRoot || !rawGitDir) return undefined;
  const gitDir = path.isAbsolute(rawGitDir) ? rawGitDir : path.resolve(dir, rawGitDir);
  return { repoRoot, gitDir };
}

async function detectInProgressOperation(
  gitDir: string,
): Promise<"merge" | "rebase" | "cherry-pick" | "revert" | "bisect" | null> {
  const exists = async (name: string): Promise<boolean> => {
    try {
      await fs.access(path.join(gitDir, name));
      return true;
    } catch {
      return false;
    }
  };
  if ((await exists("rebase-merge")) || (await exists("rebase-apply")) || (await exists("REBASE_HEAD"))) {
    return "rebase";
  }
  if (await exists("MERGE_HEAD")) return "merge";
  if (await exists("CHERRY_PICK_HEAD")) return "cherry-pick";
  if (await exists("REVERT_HEAD")) return "revert";
  if (await exists("BISECT_LOG")) return "bisect";
  return null;
}

export interface StatusEntry {
  path: string;
  status: string;
  orig_path?: string;
}

export interface ParsedPorcelainV2 {
  branch: string | null;
  head_sha: string | null;
  detached: boolean;
  unborn: boolean;
  upstream: string | null;
  ahead: number;
  behind: number;
  staged: StatusEntry[];
  unstaged: StatusEntry[];
  untracked: string[];
  conflicted: Array<{ path: string; status: string }>;
}

/** Parses `git status --porcelain=v2 --branch -z` output. */
export function parsePorcelainV2(raw: string): ParsedPorcelainV2 {
  const tokens = raw.split("\0");
  let branch: string | null = null;
  let head_sha: string | null = null;
  let detached = false;
  let unborn = false;
  let upstream: string | null = null;
  let ahead = 0;
  let behind = 0;
  const staged: StatusEntry[] = [];
  const unstaged: StatusEntry[] = [];
  const untracked: string[] = [];
  const conflicted: Array<{ path: string; status: string }> = [];

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue;

    if (token.startsWith("# ")) {
      if (token.startsWith("# branch.oid ")) {
        const oid = token.slice("# branch.oid ".length).trim();
        if (oid === "(initial)") {
          unborn = true;
          head_sha = null;
        } else {
          head_sha = oid;
        }
      } else if (token.startsWith("# branch.head ")) {
        const head = token.slice("# branch.head ".length).trim();
        if (head === "(detached)") {
          detached = true;
          branch = null;
        } else {
          branch = head;
        }
      } else if (token.startsWith("# branch.upstream ")) {
        upstream = token.slice("# branch.upstream ".length).trim() || null;
      } else if (token.startsWith("# branch.ab ")) {
        const m = /\+(\d+)\s+-(\d+)/.exec(token);
        if (m) {
          ahead = Number(m[1]);
          behind = Number(m[2]);
        }
      }
      continue;
    }

    if (token.startsWith("1 ")) {
      // 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
      const m = /^1 (..) \S+ \S+ \S+ \S+ \S+ \S+ (.*)$/.exec(token);
      if (!m) continue;
      const xy = m[1]!;
      const filePath = m[2]!;
      if (xy[0] && xy[0] !== ".") staged.push({ path: filePath, status: xy[0] });
      if (xy[1] && xy[1] !== ".") unstaged.push({ path: filePath, status: xy[1] });
    } else if (token.startsWith("2 ")) {
      // 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <Xscore> <path>\0<origPath>
      const m = /^2 (..) \S+ \S+ \S+ \S+ \S+ \S+ \S+ (.*)$/.exec(token);
      const origPath = tokens[i + 1];
      i++;
      if (!m) continue;
      const xy = m[1]!;
      const filePath = m[2]!;
      const entryBase = origPath !== undefined ? { path: filePath, orig_path: origPath } : { path: filePath };
      if (xy[0] && xy[0] !== ".") staged.push({ ...entryBase, status: xy[0] });
      if (xy[1] && xy[1] !== ".") unstaged.push({ ...entryBase, status: xy[1] });
    } else if (token.startsWith("u ")) {
      // u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
      const m = /^u (..) \S+ \S+ \S+ \S+ \S+ \S+ \S+ \S+ (.*)$/.exec(token);
      if (!m) continue;
      conflicted.push({ path: m[2]!, status: m[1]! });
    } else if (token.startsWith("? ")) {
      untracked.push(token.slice(2));
    }
  }

  return { branch, head_sha, detached, unborn, upstream, ahead, behind, staged, unstaged, untracked, conflicted };
}

function parseRemotes(raw: string): Array<{ name: string; fetch_url: string | null; push_url: string | null }> {
  const byName = new Map<string, { name: string; fetch_url: string | null; push_url: string | null }>();
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const m = /^(\S+)\s+(.+?)\s+\((fetch|push)\)$/.exec(trimmed);
    if (!m) continue;
    const name = m[1]!;
    const url = redactUrlCredentials(m[2]!);
    const kind = m[3]!;
    const entry = byName.get(name) ?? { name, fetch_url: null, push_url: null };
    if (kind === "fetch" && entry.fetch_url === null) entry.fetch_url = url;
    if (kind === "push" && entry.push_url === null) entry.push_url = url;
    byName.set(name, entry);
  }
  return [...byName.values()];
}

export interface DiffFileStat {
  path: string;
  orig_path?: string;
  status: string;
  binary: boolean;
  insertions: number | null;
  deletions: number | null;
}

/** Parses `git diff --numstat -z -M` output. */
export function parseNumstatZ(raw: string): Map<string, { insertions: number | null; deletions: number | null; binary: boolean; orig_path?: string }> {
  const result = new Map<string, { insertions: number | null; deletions: number | null; binary: boolean; orig_path?: string }>();
  const tokens = raw.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok) continue;
    const tab1 = tok.indexOf("\t");
    if (tab1 < 0) continue;
    const tab2 = tok.indexOf("\t", tab1 + 1);
    if (tab2 < 0) continue;
    const insRaw = tok.slice(0, tab1);
    const delRaw = tok.slice(tab1 + 1, tab2);
    const rest = tok.slice(tab2 + 1);
    const binary = insRaw === "-" || delRaw === "-";
    const insertions = binary ? null : Number(insRaw);
    const deletions = binary ? null : Number(delRaw);
    if (rest.length > 0) {
      result.set(rest, { insertions, deletions, binary });
    } else {
      const origPath = tokens[i + 1];
      const newPath = tokens[i + 2];
      i += 2;
      if (newPath !== undefined) {
        result.set(newPath, { insertions, deletions, binary, ...(origPath ? { orig_path: origPath } : {}) });
      }
    }
  }
  return result;
}

/** Parses `git diff --name-status -z -M` output. */
export function parseNameStatusZ(raw: string): Array<{ status: string; path: string; orig_path?: string }> {
  const out: Array<{ status: string; path: string; orig_path?: string }> = [];
  const tokens = raw.split("\0");
  let i = 0;
  while (i < tokens.length) {
    const statusToken = tokens[i];
    if (!statusToken) {
      i++;
      continue;
    }
    const code = statusToken[0]!;
    if (code === "R" || code === "C") {
      const origPath = tokens[i + 1];
      const newPath = tokens[i + 2];
      i += 3;
      if (newPath !== undefined) {
        out.push({ status: code, path: newPath, ...(origPath !== undefined ? { orig_path: origPath } : {}) });
      }
    } else {
      const filePath = tokens[i + 1];
      i += 2;
      if (filePath !== undefined) {
        out.push({ status: code, path: filePath });
      }
    }
  }
  return out;
}

function splitUnifiedPatches(raw: string): Array<{ pathHint?: string; patch: string }> {
  if (!raw) return [];
  const lines = raw.split("\n");
  const blocks: string[][] = [];
  let current: string[] | undefined;
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      if (current) blocks.push(current);
      current = [line];
    } else if (current) {
      current.push(line);
    }
  }
  if (current) blocks.push(current);

  return blocks.map((blockLines) => {
    while (blockLines.length > 0 && blockLines[blockLines.length - 1] === "") {
      blockLines.pop();
    }
    let pathHint: string | undefined;
    for (const l of blockLines) {
      if (l.startsWith("rename to ") || l.startsWith("copy to ")) {
        pathHint = l.slice(l.indexOf(" to ") + 4);
        break;
      }
      if (l.startsWith("+++ b/")) {
        pathHint = l.slice("+++ b/".length);
        break;
      }
      if (l.startsWith("--- a/") && !pathHint) {
        pathHint = l.slice("--- a/".length);
      }
    }
    if (!pathHint) {
      const first = blockLines[0] ?? "";
      const m = /^diff --git a\/(.+) b\/(.+)$/.exec(first);
      if (m) pathHint = m[2];
    }
    return { pathHint, patch: blockLines.join("\n") };
  });
}

// ---------- workspace discovery helpers ----------

export interface WorkspaceCommands {
  install: string | null;
  build: string | null;
  test: string | null;
  lint: string | null;
  typecheck: string | null;
  format: string | null;
  dev: string | null;
  scripts: Record<string, string>;
}

interface DiscoveredWorkspace {
  path: string;
  relative_path: string;
  name: string;
  is_git_repo: boolean;
  git_root: string | null;
  ecosystems: string[];
  manifests: string[];
  instruction_files: string[];
  package_manager: string | null;
  commands: WorkspaceCommands;
  monorepo: {
    is_workspace_root: boolean;
    workspace_patterns: string[];
  };
  git: {
    branch: string | null;
    head_sha: string | null;
    detached: boolean;
    clean: boolean;
    dirty_count: number;
    remote_url: string | null;
  } | null;
}

async function readTextIfSmall(filePath: string, limit = MANIFEST_READ_LIMIT): Promise<string | undefined> {
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) return undefined;
    const fh = await fs.open(filePath, "r");
    try {
      const len = Math.min(stat.size, limit);
      const buf = Buffer.alloc(len);
      const { bytesRead } = await fh.read(buf, 0, len, 0);
      return buf.subarray(0, bytesRead).toString("utf8");
    } finally {
      await fh.close();
    }
  } catch {
    return undefined;
  }
}

async function existsInDir(dir: string, name: string): Promise<boolean> {
  try {
    await fs.access(path.join(dir, name));
    return true;
  } catch {
    return false;
  }
}

async function detectNodePackageManager(
  dir: string,
  stopAt: string,
  pkgManagerField?: string,
): Promise<{ pm: string; hasPackageLock: boolean }> {
  if (pkgManagerField) {
    const lower = pkgManagerField.trim().toLowerCase();
    for (const candidate of ["pnpm", "yarn", "bun", "npm"]) {
      if (lower.startsWith(`${candidate}@`) || lower === candidate) {
        const hasPackageLock = candidate === "npm" && (await existsInDir(dir, "package-lock.json"));
        return { pm: candidate, hasPackageLock };
      }
    }
  }

  let cur = dir;
  const rootLimit = path.resolve(stopAt);
  for (let depth = 0; depth < 8; depth++) {
    if ((await existsInDir(cur, "pnpm-lock.yaml")) || (await existsInDir(cur, "pnpm-workspace.yaml"))) {
      return { pm: "pnpm", hasPackageLock: false };
    }
    if (await existsInDir(cur, "yarn.lock")) {
      return { pm: "yarn", hasPackageLock: false };
    }
    if ((await existsInDir(cur, "bun.lock")) || (await existsInDir(cur, "bun.lockb"))) {
      return { pm: "bun", hasPackageLock: false };
    }
    if ((await existsInDir(cur, "package-lock.json")) || (await existsInDir(cur, "npm-shrinkwrap.json"))) {
      return { pm: "npm", hasPackageLock: true };
    }
    if (cur === rootLimit) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return { pm: "npm", hasPackageLock: false };
}

function formatNodeScriptCmd(pm: string, script: string): string {
  if (pm === "npm") {
    return script === "test" || script === "start" ? `npm ${script}` : `npm run ${script}`;
  }
  if (pm === "pnpm") {
    return script === "test" || script === "start" ? `pnpm ${script}` : `pnpm run ${script}`;
  }
  if (pm === "yarn") {
    return `yarn ${script}`;
  }
  if (pm === "bun") {
    return `bun run ${script}`;
  }
  return `${pm} run ${script}`;
}

function isPlaceholderNpmTest(cmd: string): boolean {
  return cmd.includes("no test specified") && cmd.includes("exit 1");
}

function parseMakefileTargets(raw: string): string[] {
  const targets: string[] = [];
  const seen = new Set<string>();
  for (const line of raw.split("\n")) {
    const m = /^([A-Za-z0-9][A-Za-z0-9_.-]*)\s*:(?!=)/.exec(line);
    if (!m) continue;
    const target = m[1]!;
    if (target.startsWith(".") || seen.has(target)) continue;
    seen.add(target);
    targets.push(target);
    if (targets.length >= 40) break;
  }
  return targets;
}

function parseTomlStringValue(raw: string, sectionHeader: string, key: string): string | undefined {
  let inSection = false;
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (trimmed.startsWith("[")) {
      inSection = trimmed === `[${sectionHeader}]`;
      continue;
    }
    if (!inSection) continue;
    const m = new RegExp(`^${key}\\s*=\\s*["']([^"']+)["']`).exec(trimmed);
    if (m) return m[1];
  }
  return undefined;
}

function parseTomlStringArray(raw: string, sectionHeader: string, key: string): string[] {
  let inSection = false;
  let collecting = false;
  let buf = "";
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (trimmed.startsWith("[") && !collecting) {
      inSection = trimmed === `[${sectionHeader}]`;
      continue;
    }
    if (!inSection) continue;
    if (!collecting) {
      const m = new RegExp(`^${key}\\s*=\\s*(\\[.*)$`).exec(trimmed);
      if (!m) continue;
      buf = m[1]!;
      collecting = true;
    } else {
      buf += " " + trimmed;
    }
    if (collecting && buf.includes("]")) {
      const end = buf.indexOf("]");
      const inside = buf.slice(1, end);
      return [...inside.matchAll(/["']([^"']+)["']/g)].map((x) => x[1]!);
    }
  }
  return [];
}

function parsePnpmWorkspacePatterns(raw: string): string[] {
  const patterns: string[] = [];
  let inPackages = false;
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (/^packages\s*:/.test(trimmed)) {
      inPackages = true;
      continue;
    }
    if (inPackages) {
      if (!line.startsWith(" ") && !line.startsWith("\t") && !trimmed.startsWith("-")) break;
      const m = /^-\s*["']?([^"'\s#]+)["']?/.exec(trimmed);
      if (m) patterns.push(m[1]!);
    }
  }
  return patterns;
}

async function analyzeWorkspaceDir(
  dir: string,
  scanRoot: string,
  entries: string[],
  enclosingGitRoot: string | null,
  includeGit: boolean,
): Promise<DiscoveredWorkspace> {
  const entrySet = new Set(entries);
  const isGitRepo = entrySet.has(".git");
  const gitRoot = isGitRepo ? dir : enclosingGitRoot;
  const manifests = MANIFEST_FILES.filter((f) => entrySet.has(f));
  const instructionFiles = INSTRUCTION_FILES.filter((f) => entrySet.has(f));
  const ecosystems: string[] = [];
  const addEco = (e: string) => {
    if (!ecosystems.includes(e)) ecosystems.push(e);
  };

  let name = path.basename(dir);
  let packageManager: string | null = null;
  let isWorkspaceRoot = false;
  const workspacePatterns: string[] = [];

  const commands: WorkspaceCommands = {
    install: null,
    build: null,
    test: null,
    lint: null,
    typecheck: null,
    format: null,
    dev: null,
    scripts: {},
  };

  // 1. Node.js / TypeScript (package.json)
  if (entrySet.has("package.json")) {
    addEco("node");
    const raw = await readTextIfSmall(path.join(dir, "package.json"));
    let pkg: {
      name?: unknown;
      packageManager?: unknown;
      scripts?: Record<string, unknown>;
      workspaces?: unknown;
    } | undefined;
    if (raw) {
      try {
        pkg = JSON.parse(raw) as typeof pkg;
      } catch {
        // invalid JSON, keep defaults
      }
    }
    if (typeof pkg?.name === "string" && pkg.name.trim()) name = pkg.name.trim();
    const pmField = typeof pkg?.packageManager === "string" ? pkg.packageManager : undefined;
    const stopAt = gitRoot ?? scanRoot;
    const { pm, hasPackageLock } = await detectNodePackageManager(dir, stopAt, pmField);
    packageManager = pm;

    commands.install = pm === "npm" ? (hasPackageLock ? "npm ci" : "npm install") : `${pm} install`;

    if (pkg?.scripts && typeof pkg.scripts === "object") {
      const entriesScripts = Object.entries(pkg.scripts).filter(
        (pair): pair is [string, string] => typeof pair[1] === "string",
      );
      for (const [k, v] of entriesScripts.slice(0, 40)) {
        commands.scripts[k] = v;
      }
      const scriptMap = new Map(entriesScripts);
      const pick = (...names: string[]): string | null => {
        for (const s of names) {
          const val = scriptMap.get(s);
          if (val !== undefined && !(s === "test" && isPlaceholderNpmTest(val))) {
            return formatNodeScriptCmd(pm, s);
          }
        }
        return null;
      };
      commands.test = pick("test", "test:unit", "test:ci");
      commands.build = pick("build", "compile");
      commands.lint = pick("lint", "lint:check");
      commands.typecheck = pick("typecheck", "type-check", "tsc", "check");
      commands.format = pick("format", "fmt", "format:check");
      commands.dev = pick("dev", "start", "serve");
    }

    if (Array.isArray(pkg?.workspaces)) {
      isWorkspaceRoot = true;
      for (const w of pkg.workspaces) if (typeof w === "string") workspacePatterns.push(w);
    } else if (pkg?.workspaces && typeof pkg.workspaces === "object" && Array.isArray((pkg.workspaces as { packages?: unknown }).packages)) {
      isWorkspaceRoot = true;
      for (const w of (pkg.workspaces as { packages: unknown[] }).packages) {
        if (typeof w === "string") workspacePatterns.push(w);
      }
    }
  }

  if (entrySet.has("pnpm-workspace.yaml")) {
    addEco("node");
    if (!packageManager) packageManager = "pnpm";
    const raw = await readTextIfSmall(path.join(dir, "pnpm-workspace.yaml"));
    if (raw) {
      const pats = parsePnpmWorkspacePatterns(raw);
      if (pats.length > 0) {
        isWorkspaceRoot = true;
        for (const p of pats) if (!workspacePatterns.includes(p)) workspacePatterns.push(p);
      }
    }
  }

  // 2. Deno
  if (entrySet.has("deno.json") || entrySet.has("deno.jsonc")) {
    addEco("deno");
    if (!packageManager) packageManager = "deno";
    const denoFile = entrySet.has("deno.json") ? "deno.json" : "deno.jsonc";
    const raw = await readTextIfSmall(path.join(dir, denoFile));
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as { name?: unknown; tasks?: Record<string, unknown> };
        if (typeof parsed.name === "string" && parsed.name.trim() && name === path.basename(dir)) {
          name = parsed.name.trim();
        }
        if (parsed.tasks && typeof parsed.tasks === "object") {
          for (const [k, v] of Object.entries(parsed.tasks).slice(0, 30)) {
            if (typeof v === "string" && !(k in commands.scripts)) commands.scripts[k] = v;
          }
          if (!commands.test && typeof parsed.tasks.test === "string") commands.test = "deno task test";
          if (!commands.build && typeof parsed.tasks.build === "string") commands.build = "deno task build";
          if (!commands.dev && typeof parsed.tasks.dev === "string") commands.dev = "deno task dev";
        }
      } catch {
        // jsonc comments or malformed json
      }
    }
    if (!commands.test) commands.test = "deno test";
    if (!commands.lint) commands.lint = "deno lint";
    if (!commands.format) commands.format = "deno fmt";
    if (!commands.typecheck) commands.typecheck = "deno check";
  }

  // 3. Python
  if (
    entrySet.has("pyproject.toml") ||
    entrySet.has("setup.py") ||
    entrySet.has("requirements.txt") ||
    entrySet.has("Pipfile")
  ) {
    addEco("python");
    const rawPyproject = entrySet.has("pyproject.toml")
      ? await readTextIfSmall(path.join(dir, "pyproject.toml"))
      : undefined;

    if (rawPyproject && name === path.basename(dir)) {
      const projName =
        parseTomlStringValue(rawPyproject, "project", "name") ??
        parseTomlStringValue(rawPyproject, "tool.poetry", "name");
      if (projName) name = projName;
    }

    let pyPm = "pip";
    if (entrySet.has("uv.lock") || (rawPyproject && /\[tool\.uv\b/.test(rawPyproject))) pyPm = "uv";
    else if (entrySet.has("poetry.lock") || (rawPyproject && /\[tool\.poetry\b/.test(rawPyproject))) pyPm = "poetry";
    else if (entrySet.has("pdm.lock") || (rawPyproject && /\[tool\.pdm\b/.test(rawPyproject))) pyPm = "pdm";
    else if (entrySet.has("Pipfile.lock") || entrySet.has("Pipfile")) pyPm = "pipenv";
    else if (entrySet.has("hatch.toml") || (rawPyproject && /\[tool\.hatch\b/.test(rawPyproject))) pyPm = "hatch";

    if (!packageManager) packageManager = pyPm;

    const runPrefix =
      pyPm === "uv"
        ? "uv run "
        : pyPm === "poetry"
          ? "poetry run "
          : pyPm === "pdm"
            ? "pdm run "
            : pyPm === "pipenv"
              ? "pipenv run "
              : pyPm === "hatch"
                ? "hatch run "
                : "";

    if (!commands.install) {
      if (pyPm === "uv") commands.install = "uv sync";
      else if (pyPm === "poetry") commands.install = "poetry install";
      else if (pyPm === "pdm") commands.install = "pdm install";
      else if (pyPm === "pipenv") commands.install = "pipenv install";
      else if (entrySet.has("requirements.txt")) commands.install = "pip install -r requirements.txt";
      else commands.install = "pip install -e .";
    }

    const hasPytest =
      entrySet.has("pytest.ini") ||
      entrySet.has("conftest.py") ||
      entrySet.has("tests") ||
      (rawPyproject !== undefined && /pytest/i.test(rawPyproject));
    if (!commands.test) {
      commands.test = hasPytest ? `${runPrefix}pytest` : `${runPrefix}python -m unittest`;
    }
    if (!commands.lint && rawPyproject) {
      if (/\[tool\.ruff\b|ruff/.test(rawPyproject)) commands.lint = `${runPrefix}ruff check .`;
      else if (/flake8/.test(rawPyproject)) commands.lint = `${runPrefix}flake8`;
    }
    if (!commands.format && rawPyproject) {
      if (/\[tool\.ruff\b|ruff/.test(rawPyproject)) commands.format = `${runPrefix}ruff format --check .`;
      else if (/\[tool\.black\b|black/.test(rawPyproject)) commands.format = `${runPrefix}black --check .`;
    }
    if (!commands.typecheck && rawPyproject) {
      if (/\[tool\.mypy\b|mypy/.test(rawPyproject)) commands.typecheck = `${runPrefix}mypy .`;
      else if (/\[tool\.pyright\b|pyright/.test(rawPyproject)) commands.typecheck = `${runPrefix}pyright`;
    }
  }

  // 4. Rust (Cargo.toml)
  if (entrySet.has("Cargo.toml")) {
    addEco("rust");
    if (!packageManager) packageManager = "cargo";
    const rawCargo = await readTextIfSmall(path.join(dir, "Cargo.toml"));
    if (rawCargo) {
      const cargoName = parseTomlStringValue(rawCargo, "package", "name");
      if (cargoName && name === path.basename(dir)) name = cargoName;
      const members = parseTomlStringArray(rawCargo, "workspace", "members");
      if (members.length > 0 || /^\[workspace\]/m.test(rawCargo)) {
        isWorkspaceRoot = true;
        for (const m of members) if (!workspacePatterns.includes(m)) workspacePatterns.push(m);
      }
    }
    if (!commands.install) commands.install = "cargo fetch";
    if (!commands.build) commands.build = "cargo build";
    if (!commands.test) commands.test = "cargo test";
    if (!commands.lint) commands.lint = "cargo clippy";
    if (!commands.typecheck) commands.typecheck = "cargo check";
    if (!commands.format) commands.format = "cargo fmt --check";
  }

  // 5. Go (go.mod / go.work)
  if (entrySet.has("go.mod") || entrySet.has("go.work")) {
    addEco("go");
    if (!packageManager) packageManager = "go";
    if (entrySet.has("go.mod")) {
      const rawGoMod = await readTextIfSmall(path.join(dir, "go.mod"));
      const m = rawGoMod ? /^module\s+(\S+)/m.exec(rawGoMod) : null;
      if (m && name === path.basename(dir)) name = m[1]!;
    }
    if (entrySet.has("go.work")) {
      isWorkspaceRoot = true;
    }
    if (!commands.install) commands.install = "go mod download";
    if (!commands.build) commands.build = "go build ./...";
    if (!commands.test) commands.test = "go test ./...";
    if (!commands.lint) commands.lint = "go vet ./...";
    if (!commands.format) commands.format = "gofmt -l .";
  }

  // 6. Java / Kotlin (Maven & Gradle)
  if (entrySet.has("pom.xml")) {
    addEco("java");
    if (!packageManager) packageManager = "maven";
    const mvn = entrySet.has("mvnw") ? "./mvnw" : "mvn";
    if (!commands.build) commands.build = `${mvn} package`;
    if (!commands.test) commands.test = `${mvn} test`;
  }
  if (entrySet.has("build.gradle") || entrySet.has("build.gradle.kts")) {
    addEco("java");
    if (!packageManager) packageManager = "gradle";
    const gradle = entrySet.has("gradlew") ? "./gradlew" : "gradle";
    if (!commands.build) commands.build = `${gradle} build`;
    if (!commands.test) commands.test = `${gradle} test`;
  }

  // 7. Ruby / PHP / Elixir / C++ / Nix
  if (entrySet.has("Gemfile")) {
    addEco("ruby");
    if (!packageManager) packageManager = "bundler";
    if (!commands.install) commands.install = "bundle install";
    if (!commands.test) commands.test = entrySet.has("spec") ? "bundle exec rspec" : "bundle exec rake test";
  }
  if (entrySet.has("composer.json")) {
    addEco("php");
    if (!packageManager) packageManager = "composer";
    if (!commands.install) commands.install = "composer install";
    const rawComposer = await readTextIfSmall(path.join(dir, "composer.json"));
    if (rawComposer) {
      try {
        const parsed = JSON.parse(rawComposer) as { name?: unknown; scripts?: Record<string, unknown> };
        if (typeof parsed.name === "string" && name === path.basename(dir)) name = parsed.name;
        if (parsed.scripts?.test && !commands.test) commands.test = "composer test";
      } catch {
        // ignore
      }
    }
  }
  if (entrySet.has("mix.exs")) {
    addEco("elixir");
    if (!packageManager) packageManager = "mix";
    if (!commands.install) commands.install = "mix deps.get";
    if (!commands.build) commands.build = "mix compile";
    if (!commands.test) commands.test = "mix test";
    if (!commands.format) commands.format = "mix format --check-formatted";
  }
  if (entrySet.has("CMakeLists.txt")) {
    addEco("cpp");
    if (!commands.build) commands.build = "cmake --build build";
    if (!commands.test) commands.test = "ctest --test-dir build";
  }
  if (entrySet.has("flake.nix")) {
    addEco("nix");
  }

  // 8. Makefile (fills missing slots and adds make targets)
  if (entrySet.has("Makefile")) {
    addEco("make");
    const rawMake = await readTextIfSmall(path.join(dir, "Makefile"));
    if (rawMake) {
      const targets = parseMakefileTargets(rawMake);
      const targetSet = new Set(targets);
      for (const t of targets) {
        const key = t in commands.scripts ? `make:${t}` : t;
        commands.scripts[key] = `make ${t}`;
      }
      if (!commands.test && targetSet.has("test")) commands.test = "make test";
      if (!commands.build && targetSet.has("build")) commands.build = "make build";
      if (!commands.lint && targetSet.has("lint")) commands.lint = "make lint";
      if (!commands.format && (targetSet.has("fmt") || targetSet.has("format"))) {
        commands.format = targetSet.has("format") ? "make format" : "make fmt";
      }
      if (!commands.typecheck && (targetSet.has("typecheck") || targetSet.has("check"))) {
        commands.typecheck = targetSet.has("typecheck") ? "make typecheck" : "make check";
      }
      if (!commands.install && targetSet.has("install")) commands.install = "make install";
      if (!commands.dev && targetSet.has("dev")) commands.dev = "make dev";
    }
  }

  // Optional git metadata when directory is a git repository root
  let git: DiscoveredWorkspace["git"] = null;
  if (includeGit && isGitRepo && GIT_BIN) {
    try {
      const [statusRes, remoteRes] = await Promise.all([
        execGit(dir, ["status", "--porcelain=v2", "--branch", "-z"], { timeoutMs: 5_000, maxStdoutBytes: 128 * 1024 }),
        execGit(dir, ["remote", "get-url", "origin"], { timeoutMs: 3_000, maxStdoutBytes: 4096 }),
      ]);
      if (statusRes.exitCode === 0) {
        const parsed = parsePorcelainV2(statusRes.stdout);
        const dirtyCount =
          parsed.staged.length + parsed.unstaged.length + parsed.untracked.length + parsed.conflicted.length;
        const rawOrigin = remoteRes.exitCode === 0 ? remoteRes.stdout.trim() : "";
        git = {
          branch: parsed.branch,
          head_sha: parsed.head_sha,
          detached: parsed.detached,
          clean: dirtyCount === 0,
          dirty_count: dirtyCount,
          remote_url: rawOrigin ? redactUrlCredentials(rawOrigin) : null,
        };
      }
    } catch {
      // git inspection best-effort
    }
  }

  const rel = path.relative(scanRoot, dir) || ".";
  return {
    path: dir,
    relative_path: rel,
    name,
    is_git_repo: isGitRepo,
    git_root: gitRoot,
    ecosystems,
    manifests,
    instruction_files: instructionFiles,
    package_manager: packageManager,
    commands,
    monorepo: {
      is_workspace_root: isWorkspaceRoot,
      workspace_patterns: workspacePatterns,
    },
    git,
  };
}

// ---------- output schemas ----------

const statusEntrySchema = z.object({
  path: z.string(),
  status: z.string(),
  orig_path: z.string().optional(),
});

const gitOverviewOutputSchema = {
  repo_root: z.string(),
  cwd: z.string(),
  branch: z.string().nullable(),
  head_sha: z.string().nullable(),
  detached: z.boolean(),
  unborn: z.boolean(),
  upstream: z.string().nullable(),
  ahead: z.number().int(),
  behind: z.number().int(),
  clean: z.boolean(),
  in_progress: z.enum(["merge", "rebase", "cherry-pick", "revert", "bisect"]).nullable(),
  counts: z.object({
    staged: z.number().int(),
    unstaged: z.number().int(),
    untracked: z.number().int(),
    conflicted: z.number().int(),
    stashes: z.number().int(),
  }),
  staged: z.array(statusEntrySchema),
  unstaged: z.array(statusEntrySchema),
  untracked: z.array(z.string()),
  conflicted: z.array(z.object({ path: z.string(), status: z.string() })),
  truncated: z.object({
    staged: z.boolean(),
    unstaged: z.boolean(),
    untracked: z.boolean(),
    conflicted: z.boolean(),
  }),
  recent_commits: z.array(
    z.object({
      sha: z.string(),
      short_sha: z.string(),
      author: z.string(),
      date: z.string(),
      subject: z.string(),
    }),
  ),
  stashes: z.array(
    z.object({
      ref: z.string(),
      message: z.string(),
    }),
  ),
  remotes: z.array(
    z.object({
      name: z.string(),
      fetch_url: z.string().nullable(),
      push_url: z.string().nullable(),
    }),
  ),
};

const gitDiffOutputSchema = {
  repo_root: z.string(),
  scope: z.enum(["unstaged", "staged", "all", "refs"]),
  base_ref: z.string().nullable(),
  head_ref: z.string().nullable(),
  paths_filter: z.array(z.string()),
  name_only: z.boolean(),
  total_files: z.number().int(),
  total_insertions: z.number().int(),
  total_deletions: z.number().int(),
  offset: z.number().int(),
  limit: z.number().int(),
  returned_files: z.number().int(),
  has_more: z.boolean(),
  next_offset: z.number().int().nullable(),
  next_patch_offset: z.number().int().nullable(),
  patch_bytes: z.number().int(),
  files: z.array(
    z.object({
      path: z.string(),
      orig_path: z.string().optional(),
      status: z.string(),
      binary: z.boolean(),
      insertions: z.number().int().nullable(),
      deletions: z.number().int().nullable(),
      patch: z.string().optional(),
      patch_truncated: z.boolean().optional(),
      patch_start_line: z.number().int().optional(),
      patch_end_line: z.number().int().optional(),
      patch_total_lines: z.number().int().optional(),
    }),
  ),
};

const discoverWorkspacesOutputSchema = {
  root: z.string(),
  max_depth: z.number().int(),
  total_found: z.number().int(),
  capped: z.boolean(),
  workspaces: z.array(
    z.object({
      path: z.string(),
      relative_path: z.string(),
      name: z.string(),
      is_git_repo: z.boolean(),
      git_root: z.string().nullable(),
      ecosystems: z.array(z.string()),
      manifests: z.array(z.string()),
      instruction_files: z.array(z.string()),
      package_manager: z.string().nullable(),
      commands: z.object({
        install: z.string().nullable(),
        build: z.string().nullable(),
        test: z.string().nullable(),
        lint: z.string().nullable(),
        typecheck: z.string().nullable(),
        format: z.string().nullable(),
        dev: z.string().nullable(),
        scripts: z.record(z.string(), z.string()),
      }),
      monorepo: z.object({
        is_workspace_root: z.boolean(),
        workspace_patterns: z.array(z.string()),
      }),
      git: z
        .object({
          branch: z.string().nullable(),
          head_sha: z.string().nullable(),
          detached: z.boolean(),
          clean: z.boolean(),
          dirty_count: z.number().int(),
          remote_url: z.string().nullable(),
        })
        .nullable(),
    }),
  ),
};

// ---------- registration ----------

export function createGitToolRegistrar(opts: ToolOptions): (server: McpServer) => void {
  const resolvePath = (p: string) => path.resolve(opts.workspaceDir, p);

  // 1. git_overview
  const gitOverviewConfig = {
    title: "Git repository overview",
    description:
      "Single-call git repository status and context: returns branch/HEAD/upstream/ahead-behind, in-progress operations " +
      "(merge/rebase/cherry-pick/revert/bisect), staged/unstaged/untracked/conflicted files, recent commits, stashes, and remotes (credentials redacted).",
    inputSchema: {
      path: z.string().optional().describe(`Directory inside a git repository (default ${opts.workspaceDir})`),
      max_commits: z
        .number()
        .int()
        .min(0)
        .max(50)
        .optional()
        .describe(`Number of recent commits to return (default ${DEFAULT_OVERVIEW_COMMITS}, max 50)`),
      max_files: z
        .number()
        .int()
        .min(1)
        .max(500)
        .optional()
        .describe(`Max files to list per category (default ${DEFAULT_OVERVIEW_FILES}, max 500)`),
      include_remotes: z.boolean().optional().describe("Include configured remotes with redacted URLs (default true)"),
    },
    outputSchema: gitOverviewOutputSchema,
    annotations: { readOnlyHint: true },
  };

  const gitOverviewHandler = async ({
    path: p,
    max_commits,
    max_files,
    include_remotes,
  }: {
    path?: string;
    max_commits?: number;
    max_files?: number;
    include_remotes?: boolean;
  }) => {
    try {
      const dir = resolvePath(p ?? ".");
      await fs.access(dir);
      const repo = await resolveGitRepo(dir);
      if (!repo) {
        return toolResult(`Error: ${dir} is not inside a git repository`, undefined, true);
      }

      const maxCommits = max_commits ?? DEFAULT_OVERVIEW_COMMITS;
      const maxFiles = max_files ?? DEFAULT_OVERVIEW_FILES;
      const wantRemotes = include_remotes !== false;

      const [statusRes, logRes, stashRes, remoteRes, inProgress] = await Promise.all([
        execGit(repo.repoRoot, ["status", "--porcelain=v2", "--branch", "-z"]),
        maxCommits > 0
          ? execGit(repo.repoRoot, ["log", "-n", String(maxCommits), "--format=%H%x1f%h%x1f%an%x1f%aI%x1f%s"])
          : Promise.resolve(undefined),
        execGit(repo.repoRoot, ["stash", "list", "--format=%gd%x1f%gs"]),
        wantRemotes ? execGit(repo.repoRoot, ["remote", "-v"]) : Promise.resolve(undefined),
        detectInProgressOperation(repo.gitDir),
      ]);

      if (statusRes.timedOut) {
        return toolResult("Error: git status timed out", undefined, true);
      }
      if (statusRes.exitCode !== 0) {
        return toolResult(`Error: git status failed: ${statusRes.stderr}`, undefined, true);
      }

      const parsed = parsePorcelainV2(statusRes.stdout);

      const recentCommits: Array<{ sha: string; short_sha: string; author: string; date: string; subject: string }> = [];
      if (logRes && logRes.exitCode === 0 && logRes.stdout.trim()) {
        for (const line of logRes.stdout.split("\n")) {
          if (!line) continue;
          const [sha, shortSha, author, date, ...subjectParts] = line.split("\x1f");
          if (!sha || !shortSha) continue;
          recentCommits.push({
            sha,
            short_sha: shortSha,
            author: author ?? "",
            date: date ?? "",
            subject: subjectParts.join("\x1f"),
          });
        }
      }

      const allStashes: Array<{ ref: string; message: string }> = [];
      if (stashRes.exitCode === 0 && stashRes.stdout.trim()) {
        for (const line of stashRes.stdout.split("\n")) {
          if (!line) continue;
          const [ref, ...msgParts] = line.split("\x1f");
          if (!ref) continue;
          allStashes.push({ ref, message: msgParts.join("\x1f") });
        }
      }

      const remotes = remoteRes && remoteRes.exitCode === 0 ? parseRemotes(remoteRes.stdout) : [];

      const counts = {
        staged: parsed.staged.length,
        unstaged: parsed.unstaged.length,
        untracked: parsed.untracked.length,
        conflicted: parsed.conflicted.length,
        stashes: allStashes.length,
      };
      const clean = counts.staged === 0 && counts.unstaged === 0 && counts.untracked === 0 && counts.conflicted === 0;

      const structured = {
        repo_root: repo.repoRoot,
        cwd: dir,
        branch: parsed.branch,
        head_sha: parsed.head_sha,
        detached: parsed.detached,
        unborn: parsed.unborn,
        upstream: parsed.upstream,
        ahead: parsed.ahead,
        behind: parsed.behind,
        clean,
        in_progress: inProgress,
        counts,
        staged: parsed.staged.slice(0, maxFiles),
        unstaged: parsed.unstaged.slice(0, maxFiles),
        untracked: parsed.untracked.slice(0, maxFiles),
        conflicted: parsed.conflicted.slice(0, maxFiles),
        truncated: {
          staged: parsed.staged.length > maxFiles,
          unstaged: parsed.unstaged.length > maxFiles,
          untracked: parsed.untracked.length > maxFiles,
          conflicted: parsed.conflicted.length > maxFiles,
        },
        recent_commits: recentCommits,
        stashes: allStashes.slice(0, 20),
        remotes,
      };

      const lines: string[] = [];
      lines.push(`repo: ${repo.repoRoot}`);
      const branchLabel = parsed.detached
        ? `(detached at ${parsed.head_sha?.slice(0, 8) ?? "unknown"})`
        : parsed.unborn
          ? `${parsed.branch ?? "HEAD"} (unborn — no commits yet)`
          : `${parsed.branch ?? "HEAD"} (${parsed.head_sha?.slice(0, 8) ?? ""})`;
      const tracking = parsed.upstream ? ` -> ${parsed.upstream} (+${parsed.ahead}/-${parsed.behind})` : "";
      lines.push(`branch: ${branchLabel}${tracking}`);
      if (inProgress) lines.push(`in_progress: ${inProgress}`);
      lines.push(
        clean
          ? "status: clean"
          : `status: ${counts.staged} staged, ${counts.unstaged} unstaged, ${counts.untracked} untracked, ${counts.conflicted} conflicted`,
      );

      const renderEntry = (e: StatusEntry) => (e.orig_path ? `  ${e.status} ${e.orig_path} -> ${e.path}` : `  ${e.status} ${e.path}`);
      if (structured.conflicted.length > 0) {
        lines.push("conflicted:");
        for (const c of structured.conflicted) lines.push(`  ${c.status} ${c.path}`);
        if (structured.truncated.conflicted) lines.push(`  [... ${counts.conflicted - structured.conflicted.length} more]`);
      }
      if (structured.staged.length > 0) {
        lines.push("staged:");
        for (const s of structured.staged) lines.push(renderEntry(s));
        if (structured.truncated.staged) lines.push(`  [... ${counts.staged - structured.staged.length} more]`);
      }
      if (structured.unstaged.length > 0) {
        lines.push("unstaged:");
        for (const u of structured.unstaged) lines.push(renderEntry(u));
        if (structured.truncated.unstaged) lines.push(`  [... ${counts.unstaged - structured.unstaged.length} more]`);
      }
      if (structured.untracked.length > 0) {
        lines.push("untracked:");
        for (const u of structured.untracked) lines.push(`  ? ${u}`);
        if (structured.truncated.untracked) lines.push(`  [... ${counts.untracked - structured.untracked.length} more]`);
      }
      if (recentCommits.length > 0) {
        lines.push("recent commits:");
        for (const c of recentCommits) lines.push(`  ${c.short_sha} ${c.subject} (${c.author})`);
      }
      if (structured.stashes.length > 0) {
        lines.push(`stashes (${counts.stashes}):`);
        for (const s of structured.stashes) lines.push(`  ${s.ref}: ${s.message}`);
      }
      if (remotes.length > 0) {
        lines.push("remotes:");
        for (const r of remotes) lines.push(`  ${r.name}: ${r.fetch_url ?? r.push_url ?? ""}`);
      }

      return toolResult(lines.join("\n"), structured);
    } catch (err) {
      return errorResult(err);
    }
  };

  // 2. git_diff
  const gitDiffConfig = {
    title: "Git diff (filtered & paginated)",
    description:
      "Inspect git diffs filtered by scope (unstaged, staged, all, or ref range base_ref..head_ref) and optional pathspecs. " +
      "Supports stat-only mode (name_only=true), file-level pagination (offset/limit/max_bytes), and within-file line pagination (patch_offset) for very large diffs.",
    inputSchema: {
      path: z.string().optional().describe(`Directory inside a git repository (default ${opts.workspaceDir})`),
      scope: z
        .enum(["unstaged", "staged", "all"])
        .optional()
        .describe("Diff scope when base_ref is not provided: unstaged (default), staged, or all (HEAD vs working tree)"),
      base_ref: z
        .string()
        .min(1)
        .optional()
        .describe("Base git ref/commit to diff from (e.g. 'main', 'HEAD~1'). Overrides scope."),
      head_ref: z
        .string()
        .min(1)
        .optional()
        .describe("Target git ref/commit (requires base_ref; omit to diff base_ref against working tree)"),
      paths: z
        .array(z.string().min(1))
        .max(50)
        .optional()
        .describe("Optional pathspecs relative to the selected directory to filter the diff (e.g. ['src/', '*.ts'])"),
      context_lines: z.number().int().min(0).max(20).optional().describe("Unified diff context lines (0-20, default 3)"),
      name_only: z.boolean().optional().describe("Return file stats only without patch hunks (default false)"),
      offset: z.number().int().min(0).optional().describe("0-based file index to start pagination from (default 0)"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(MAX_DIFF_LIMIT)
        .optional()
        .describe(`Max files per page (default ${DEFAULT_DIFF_LIMIT}, max ${MAX_DIFF_LIMIT})`),
      max_bytes: z
        .number()
        .int()
        .min(1024)
        .max(MAX_DIFF_MAX_BYTES)
        .optional()
        .describe(`Max patch bytes per page (default ${DEFAULT_DIFF_MAX_BYTES}, max ${MAX_DIFF_MAX_BYTES})`),
      patch_offset: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("0-based line offset inside the first file's patch when continuing a truncated single-file diff (default 0)"),
    },
    outputSchema: gitDiffOutputSchema,
    annotations: { readOnlyHint: true },
  };

  const gitDiffHandler = async ({
    path: p,
    scope: rawScope,
    base_ref,
    head_ref,
    paths,
    context_lines,
    name_only,
    offset: rawOffset,
    limit: rawLimit,
    max_bytes: rawMaxBytes,
    patch_offset: rawPatchOffset,
  }: {
    path?: string;
    scope?: "unstaged" | "staged" | "all";
    base_ref?: string;
    head_ref?: string;
    paths?: string[];
    context_lines?: number;
    name_only?: boolean;
    offset?: number;
    limit?: number;
    max_bytes?: number;
    patch_offset?: number;
  }) => {
    try {
      if (head_ref && !base_ref) {
        return toolResult("Error: head_ref requires base_ref", undefined, true);
      }
      if (base_ref && !isSafeGitRef(base_ref)) {
        return toolResult(`Error: invalid base_ref "${base_ref}"`, undefined, true);
      }
      if (head_ref && !isSafeGitRef(head_ref)) {
        return toolResult(`Error: invalid head_ref "${head_ref}"`, undefined, true);
      }

      const dir = resolvePath(p ?? ".");
      await fs.access(dir);
      const repo = await resolveGitRepo(dir);
      if (!repo) {
        return toolResult(`Error: ${dir} is not inside a git repository`, undefined, true);
      }

      const effectiveScope: "unstaged" | "staged" | "all" | "refs" = base_ref ? "refs" : (rawScope ?? "unstaged");
      const nameOnly = name_only === true;
      const offset = rawOffset ?? 0;
      const limit = rawLimit ?? DEFAULT_DIFF_LIMIT;
      const maxBytes = rawMaxBytes ?? DEFAULT_DIFF_MAX_BYTES;
      const patchOffset = rawPatchOffset ?? 0;
      const ctxLines = context_lines ?? 3;
      const pathFilter = paths ?? [];

      // Build git diff range arguments
      const rangeArgs: string[] = [];
      if (effectiveScope === "refs") {
        rangeArgs.push(base_ref!);
        if (head_ref) rangeArgs.push(head_ref);
      } else if (effectiveScope === "staged") {
        rangeArgs.push("--cached");
      } else if (effectiveScope === "all") {
        const hasHead = (await execGit(repo.repoRoot, ["rev-parse", "--verify", "HEAD"], { timeoutMs: 5_000 })).exitCode === 0;
        if (hasHead) {
          rangeArgs.push("HEAD");
        } else {
          const emptyTreeRes = await execGit(repo.repoRoot, ["hash-object", "-t", "tree", "/dev/null"], { timeoutMs: 5_000 });
          const emptyTree = emptyTreeRes.exitCode === 0 && emptyTreeRes.stdout.trim() ? emptyTreeRes.stdout.trim() : EMPTY_TREE_SHA1;
          rangeArgs.push(emptyTree);
        }
      }

      const pathSpecArgs = pathFilter.length > 0 ? ["--", ...pathFilter] : [];

      const [numstatRes, nameStatusRes] = await Promise.all([
        execGit(dir, ["diff", "--no-ext-diff", "--no-textconv", "-M", "--numstat", "-z", ...rangeArgs, ...pathSpecArgs]),
        execGit(dir, ["diff", "--no-ext-diff", "--no-textconv", "-M", "--name-status", "-z", ...rangeArgs, ...pathSpecArgs]),
      ]);

      if (numstatRes.timedOut || nameStatusRes.timedOut) {
        return toolResult("Error: git diff timed out", undefined, true);
      }
      if (numstatRes.exitCode !== 0) {
        return toolResult(`Error: git diff failed: ${numstatRes.stderr}`, undefined, true);
      }
      if (nameStatusRes.exitCode !== 0) {
        return toolResult(`Error: git diff failed: ${nameStatusRes.stderr}`, undefined, true);
      }

      const numstatMap = parseNumstatZ(numstatRes.stdout);
      const nameStatuses = parseNameStatusZ(nameStatusRes.stdout);

      const allFiles: DiffFileStat[] = nameStatuses.map((ns) => {
        const stat = numstatMap.get(ns.path);
        return {
          path: ns.path,
          ...(ns.orig_path ? { orig_path: ns.orig_path } : {}),
          status: ns.status,
          binary: stat?.binary ?? false,
          insertions: stat ? stat.insertions : 0,
          deletions: stat ? stat.deletions : 0,
        };
      });

      const totalFiles = allFiles.length;
      let totalInsertions = 0;
      let totalDeletions = 0;
      for (const f of allFiles) {
        totalInsertions += f.insertions ?? 0;
        totalDeletions += f.deletions ?? 0;
      }

      const candidates = allFiles.slice(offset, offset + limit);

      type DiffFileResult = DiffFileStat & {
        patch?: string;
        patch_truncated?: boolean;
        patch_start_line?: number;
        patch_end_line?: number;
        patch_total_lines?: number;
      };

      const returned: DiffFileResult[] = [];
      let patchBytes = 0;
      let hasMore = false;
      let nextOffset: number | null = null;
      let nextPatchOffset: number | null = null;

      if (nameOnly || candidates.length === 0) {
        for (const f of candidates) returned.push(f);
        if (offset + returned.length < totalFiles) {
          hasMore = true;
          nextOffset = offset + returned.length;
        }
      } else {
        // Fetch patches only for the files needed in this page (single file when continuing patch_offset).
        const fetchCandidates = patchOffset > 0 ? candidates.slice(0, 1) : candidates;
        const pagePaths: string[] = [];
        const seenPath = new Set<string>();
        for (const c of fetchCandidates) {
          if (c.orig_path && !seenPath.has(c.orig_path)) {
            seenPath.add(c.orig_path);
            pagePaths.push(c.orig_path);
          }
          if (!seenPath.has(c.path)) {
            seenPath.add(c.path);
            pagePaths.push(c.path);
          }
        }

        const patchRes = await execGit(
          repo.repoRoot,
          ["-c", "diff.noprefix=false", "-c", "diff.mnemonicPrefix=false", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "-M", `-U${ctxLines}`, ...rangeArgs, "--", ...pagePaths],
          { maxStdoutBytes: Math.max(GIT_DIFF_CAPTURE_LIMIT, maxBytes * 4) },
        );
        if (patchRes.timedOut) {
          return toolResult("Error: git diff patch generation timed out", undefined, true);
        }
        if (patchRes.exitCode !== 0 && !patchRes.stdoutTruncated) {
          return toolResult(`Error: git diff failed: ${patchRes.stderr}`, undefined, true);
        }

        const blocks = splitUnifiedPatches(patchRes.stdout);
        const byPath = new Map<string, string>();
        for (const b of blocks) {
          if (b.pathHint && !byPath.has(b.pathHint)) byPath.set(b.pathHint, b.patch);
        }

        for (let i = 0; i < fetchCandidates.length; i++) {
          const file = fetchCandidates[i]!;
          const fullPatch = byPath.get(file.path) ?? blocks[i]?.patch ?? "";
          const patchLines = fullPatch ? fullPatch.split("\n") : [];
          const isFirst = i === 0;
          const startLineIdx = isFirst ? Math.min(patchOffset, patchLines.length) : 0;

          if (startLineIdx === 0 && Buffer.byteLength(fullPatch, "utf8") + patchBytes <= maxBytes) {
            returned.push({
              ...file,
              patch: fullPatch,
              patch_truncated: false,
              patch_start_line: patchLines.length > 0 ? 1 : 0,
              patch_end_line: patchLines.length,
              patch_total_lines: patchLines.length,
            });
            patchBytes += Buffer.byteLength(fullPatch, "utf8");
            continue;
          }

          // Budget reached before adding a subsequent file: stop cleanly and advance next_offset to this file.
          if (!isFirst && returned.length > 0) {
            hasMore = true;
            nextOffset = offset + returned.length;
            nextPatchOffset = null;
            break;
          }

          // First file alone exceeds maxBytes (or continuing via patch_offset): slice lines within budget.
          const sliced: string[] = [];
          let sliceBytes = 0;
          let endIdx = startLineIdx;
          for (let li = startLineIdx; li < patchLines.length; li++) {
            const line = patchLines[li]!;
            const lineBytes = Buffer.byteLength(line, "utf8") + 1;
            if (sliceBytes + lineBytes > maxBytes && sliced.length > 0) {
              break;
            }
            if (lineBytes > maxBytes) {
              const clipped = `${line.slice(0, Math.max(64, maxBytes - 64))} [... line truncated]`;
              sliced.push(clipped);
              sliceBytes += Buffer.byteLength(clipped, "utf8") + 1;
              endIdx = li + 1;
              break;
            }
            sliced.push(line);
            sliceBytes += lineBytes;
            endIdx = li + 1;
          }

          const slicedPatch = sliced.join("\n");
          const moreLinesInFile = endIdx < patchLines.length;
          returned.push({
            ...file,
            patch: slicedPatch,
            patch_truncated: moreLinesInFile,
            patch_start_line: sliced.length > 0 ? startLineIdx + 1 : 0,
            patch_end_line: endIdx,
            patch_total_lines: patchLines.length,
          });
          patchBytes += Buffer.byteLength(slicedPatch, "utf8");

          if (moreLinesInFile) {
            hasMore = true;
            nextOffset = offset;
            nextPatchOffset = endIdx;
          } else if (offset + returned.length < totalFiles) {
            hasMore = true;
            nextOffset = offset + returned.length;
            nextPatchOffset = null;
          }
          break;
        }

        if (!hasMore && offset + returned.length < totalFiles) {
          hasMore = true;
          nextOffset = offset + returned.length;
          nextPatchOffset = null;
        }
      }

      const structured = {
        repo_root: repo.repoRoot,
        scope: effectiveScope,
        base_ref: base_ref ?? null,
        head_ref: head_ref ?? null,
        paths_filter: pathFilter,
        name_only: nameOnly,
        total_files: totalFiles,
        total_insertions: totalInsertions,
        total_deletions: totalDeletions,
        offset,
        limit,
        returned_files: returned.length,
        has_more: hasMore,
        next_offset: nextOffset,
        next_patch_offset: nextPatchOffset,
        patch_bytes: patchBytes,
        files: returned,
      };

      const scopeDesc =
        effectiveScope === "refs"
          ? `${base_ref}..${head_ref ?? "WORKTREE"}`
          : effectiveScope;
      if (totalFiles === 0) {
        return toolResult(`(no differences for scope=${scopeDesc} in ${repo.repoRoot})`, structured);
      }

      const textParts: string[] = [];
      const rangeLabel =
        returned.length > 0 ? `files ${offset + 1}-${offset + returned.length} of ${totalFiles}` : `0 of ${totalFiles} files (offset ${offset})`;
      textParts.push(
        `diff (${scopeDesc}): ${rangeLabel} (+${totalInsertions} -${totalDeletions})`,
      );
      for (const f of returned) {
        const statStr = f.binary ? "binary" : `+${f.insertions ?? 0}/-${f.deletions ?? 0}`;
        const pathStr = f.orig_path ? `${f.orig_path} -> ${f.path}` : f.path;
        textParts.push(`  ${f.status} ${pathStr} (${statStr})`);
      }

      if (!nameOnly) {
        for (const f of returned) {
          if (f.patch) {
            textParts.push("");
            textParts.push(f.patch);
            if (f.patch_truncated) {
              textParts.push(
                `[patch for ${f.path} truncated at line ${f.patch_end_line}/${f.patch_total_lines}; continue with offset=${nextOffset}, patch_offset=${nextPatchOffset}]`,
              );
            }
          }
        }
      }

      if (hasMore && nextPatchOffset === null) {
        textParts.push(`\n[more files available; continue with offset=${nextOffset}]`);
      }

      return toolResult(textParts.join("\n"), structured);
    } catch (err) {
      return errorResult(err);
    }
  };

  // 3. discover_workspaces
  const discoverWorkspacesConfig = {
    title: "Discover workspaces and projects",
    description:
      "Scan a directory tree to discover git repositories, monorepos, and project packages along with their detected " +
      "ecosystems, manifests, instruction files, package managers, runnable commands (install/build/test/lint/typecheck/format/dev), and git status.",
    inputSchema: {
      path: z.string().optional().describe(`Root directory to scan (default ${opts.workspaceDir})`),
      max_depth: z
        .number()
        .int()
        .min(1)
        .max(6)
        .optional()
        .describe(`Max directory depth to traverse (1-6, default ${DEFAULT_DISCOVER_DEPTH})`),
      max_workspaces: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe(`Max workspaces to return (default ${DEFAULT_DISCOVER_MAX}, max 100)`),
      include_git: z.boolean().optional().describe("Include git branch/clean/remote metadata for git repos (default true)"),
    },
    outputSchema: discoverWorkspacesOutputSchema,
    annotations: { readOnlyHint: true },
  };

  const discoverWorkspacesHandler = async ({
    path: p,
    max_depth,
    max_workspaces,
    include_git,
  }: {
    path?: string;
    max_depth?: number;
    max_workspaces?: number;
    include_git?: boolean;
  }) => {
    try {
      const root = resolvePath(p ?? ".");
      const rootStat = await fs.stat(root);
      if (!rootStat.isDirectory()) {
        return toolResult(`Error: ${root} is not a directory`, undefined, true);
      }

      const maxDepth = max_depth ?? DEFAULT_DISCOVER_DEPTH;
      const maxWorkspaces = max_workspaces ?? DEFAULT_DISCOVER_MAX;
      const wantGit = include_git !== false;

      // Check if root itself is inside an enclosing git repository (above root).
      let rootEnclosingGit: string | null = null;
      if (GIT_BIN) {
        const repo = await resolveGitRepo(root);
        if (repo) rootEnclosingGit = repo.repoRoot;
      }

      interface CandidateDir {
        dir: string;
        entries: string[];
        enclosingGitRoot: string | null;
      }

      const candidates: CandidateDir[] = [];
      let capped = false;
      const manifestSet = new Set(MANIFEST_FILES);

      const walk = async (dir: string, depth: number, currentGitRoot: string | null): Promise<void> => {
        if (capped) return;
        let dirents;
        try {
          dirents = await fs.readdir(dir, { withFileTypes: true });
        } catch {
          return;
        }

        const entryNames = dirents.map((d) => d.name);
        const hasGit = entryNames.includes(".git");
        const hasManifest = entryNames.some((n) => manifestSet.has(n));
        const nextGitRoot = hasGit ? dir : currentGitRoot;

        if (hasGit || hasManifest) {
          if (candidates.length >= maxWorkspaces) {
            capped = true;
            return;
          }
          candidates.push({ dir, entries: entryNames, enclosingGitRoot: currentGitRoot });
        }

        if (depth >= maxDepth) return;

        const subdirs = dirents
          .filter((d) => d.isDirectory() && !IGNORED_DIRS.has(d.name) && !d.name.startsWith("."))
          .map((d) => d.name)
          .sort();

        for (const sub of subdirs) {
          if (capped) break;
          await walk(path.join(dir, sub), depth + 1, nextGitRoot);
        }
      };

      await walk(root, 0, rootEnclosingGit);

      const workspaces = await mapConcurrent(candidates, DISCOVER_CONCURRENCY, (c) =>
        analyzeWorkspaceDir(c.dir, root, c.entries, c.enclosingGitRoot, wantGit),
      );

      const structured = {
        root,
        max_depth: maxDepth,
        total_found: workspaces.length,
        capped,
        workspaces,
      };

      if (workspaces.length === 0) {
        return toolResult(`(no workspaces or project manifests found under ${root} within max_depth=${maxDepth})`, structured);
      }

      const lines: string[] = [];
      lines.push(
        `Discovered ${workspaces.length} workspace${workspaces.length === 1 ? "" : "s"} under ${root}` +
          (capped ? ` (capped at ${maxWorkspaces})` : "") +
          ":",
      );
      for (const ws of workspaces) {
        const tags: string[] = [];
        if (ws.ecosystems.length > 0) tags.push(ws.ecosystems.join("+"));
        if (ws.package_manager) tags.push(`pm=${ws.package_manager}`);
        if (ws.monorepo.is_workspace_root) tags.push("monorepo");
        if (ws.git) {
          const br = ws.git.detached ? `detached@${ws.git.head_sha?.slice(0, 7) ?? "?"}` : (ws.git.branch ?? "HEAD");
          tags.push(`git:${br}${ws.git.clean ? "" : `*${ws.git.dirty_count}`}`);
        } else if (ws.is_git_repo) {
          tags.push("git");
        }
        lines.push(`- ${ws.relative_path} (${ws.name})${tags.length ? ` [${tags.join(", ")}]` : ""}`);
        const cmdParts: string[] = [];
        if (ws.commands.install) cmdParts.push(`install: ${ws.commands.install}`);
        if (ws.commands.build) cmdParts.push(`build: ${ws.commands.build}`);
        if (ws.commands.test) cmdParts.push(`test: ${ws.commands.test}`);
        if (ws.commands.lint) cmdParts.push(`lint: ${ws.commands.lint}`);
        if (ws.commands.typecheck) cmdParts.push(`typecheck: ${ws.commands.typecheck}`);
        if (cmdParts.length > 0) lines.push(`    commands: ${cmdParts.join(" | ")}`);
        if (ws.instruction_files.length > 0) lines.push(`    docs: ${ws.instruction_files.join(", ")}`);
      }

      return toolResult(lines.join("\n"), structured);
    } catch (err) {
      return errorResult(err);
    }
  };

  return (server: McpServer) => {
    server.registerTool("git_overview", gitOverviewConfig, gitOverviewHandler);
    server.registerTool("git_diff", gitDiffConfig, gitDiffHandler);
    server.registerTool("discover_workspaces", discoverWorkspacesConfig, discoverWorkspacesHandler);
  };
}

export function registerGitTools(server: McpServer, opts: ToolOptions): void {
  createGitToolRegistrar(opts)(server);
}
