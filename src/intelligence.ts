import { promisify } from "node:util";
import { buildSafeEnv } from "./processes.js";
import { execFile, spawnSync } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Language as TsWasmLanguage, Node as SyntaxNode, Parser as TsWasmParser, Tree } from "@vscode/tree-sitter-wasm";
import ts from "typescript";
import { z } from "zod";

// ---------- resource bounds & constants ----------

const MAX_FILE_BYTES = 512 * 1024; // 512 KiB cap for parsed workspace source files
const MAX_DECLARATION_FILE_BYTES = 8 * 1024 * 1024; // allow TS lib.*.d.ts and @types declarations
const MAX_SCAN_FILES = 250; // cap workspace files parsed in multi-file operations
const MAX_TS_PROJECT_FILES = 1500; // cap root files loaded into a single TS language service
const MAX_SYMBOL_CACHE_ENTRIES = 256; // LRU cache of extracted Tree-sitter symbols
const MAX_TS_SERVICES = 4; // LRU cache of active TS language services
const TS_SERVICE_IDLE_MS = 5 * 60_000; // evict idle TS language services after 5 minutes
const OPERATION_TIME_BUDGET_MS = 15_000; // soft time budget for multi-file scans/diagnostics
const MAX_TEXT_OUTPUT_BYTES = 64 * 1024; // aggregate text output cap
const DEFAULT_READ_SYMBOL_BYTES = 32 * 1024;
const MAX_READ_SYMBOL_BYTES = 64 * 1024;
const MAX_TREE_SITTER_ERRORS_PER_FILE = 50;
const PARSE_TIMEOUT_MICROS = 2_000_000; // 2 s hard cap per single-file Tree-sitter parse

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  "coverage",
  "target",
  "__pycache__",
  ".venv",
  "venv",
  ".cache",
  "vendor",
  ".turbo",
  ".svelte-kit",
]);

export const SYMBOL_KINDS = [
  "function",
  "method",
  "constructor",
  "class",
  "interface",
  "type",
  "enum",
  "variable",
  "constant",
  "namespace",
  "module",
  "struct",
  "trait",
  "impl",
  "property",
] as const;

export type SymbolKind = (typeof SYMBOL_KINDS)[number];

export interface IntelligenceOptions {
  workspaceDir: string;
  maxFileBytes?: number;
  maxScanFiles?: number;
  maxTsServices?: number;
  tsServiceIdleMs?: number;
  operationTimeBudgetMs?: number;
}

export interface ExtractedSymbol {
  name: string;
  qualified_name: string;
  kind: SymbolKind;
  file: string;
  start_line: number;
  end_line: number;
  start_col: number;
  end_col: number;
  exported: boolean;
  parent?: string;
  signature?: string;
  language: string;
}

export interface DefinitionLocation {
  name: string;
  kind: string;
  file: string;
  start_line: number;
  end_line: number;
  start_col: number;
  end_col: number;
  container?: string;
  is_external: boolean;
  preview?: string;
}

export interface ReferenceLocation {
  file: string;
  line: number;
  column: number;
  end_line: number;
  end_col: number;
  is_definition: boolean;
  is_write: boolean;
  line_text: string;
}

export interface DiagnosticItem {
  file: string;
  line: number;
  column: number;
  end_line: number;
  end_col: number;
  severity: "error" | "warning" | "info";
  code?: string;
  source: "typescript" | "tree-sitter";
  message: string;
  line_text?: string;
}

// ---------- language registry ----------

type SupportedLang =
  | "typescript"
  | "tsx"
  | "javascript"
  | "python"
  | "go"
  | "rust"
  | "java"
  | "cpp"
  | "c_sharp"
  | "ruby"
  | "php"
  | "bash"
  | "css";

const LANG_WASM_FILE: Record<SupportedLang, string> = {
  typescript: "tree-sitter-typescript.wasm",
  tsx: "tree-sitter-tsx.wasm",
  javascript: "tree-sitter-javascript.wasm",
  python: "tree-sitter-python.wasm",
  go: "tree-sitter-go.wasm",
  rust: "tree-sitter-rust.wasm",
  java: "tree-sitter-java.wasm",
  cpp: "tree-sitter-cpp.wasm",
  c_sharp: "tree-sitter-c-sharp.wasm",
  ruby: "tree-sitter-ruby.wasm",
  php: "tree-sitter-php.wasm",
  bash: "tree-sitter-bash.wasm",
  css: "tree-sitter-css.wasm",
};

const EXT_TO_LANG: Record<string, SupportedLang> = {
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".d.ts": "typescript",
  ".tsx": "tsx",
  ".js": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".jsx": "javascript",
  ".py": "python",
  ".pyi": "python",
  ".go": "go",
  ".rs": "rust",
  ".java": "java",
  ".c": "cpp",
  ".h": "cpp",
  ".cc": "cpp",
  ".cpp": "cpp",
  ".cxx": "cpp",
  ".hpp": "cpp",
  ".hh": "cpp",
  ".cs": "c_sharp",
  ".rb": "ruby",
  ".php": "php",
  ".sh": "bash",
  ".bash": "bash",
  ".zsh": "bash",
  ".css": "css",
};

const TS_JS_EXTS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);

function detectLanguage(filePath: string): SupportedLang | undefined {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".d.ts") || lower.endsWith(".d.mts") || lower.endsWith(".d.cts")) return "typescript";
  const ext = path.extname(lower);
  return EXT_TO_LANG[ext];
}

function isTsJsFile(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".d.ts") || lower.endsWith(".d.mts") || lower.endsWith(".d.cts")) return true;
  return TS_JS_EXTS.has(path.extname(lower));
}

// ---------- small utilities ----------

const require = createRequire(import.meta.url);

function whichBin(name: string): string | undefined {
  const r = spawnSync("/bin/sh", ["-c", `command -v ${name}`], { encoding: "utf8" });
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : undefined;
}

const execFileAsync = promisify(execFile);
const RG_BIN = whichBin("rg");

function errorMessage(err: unknown): string {
  const e = err as NodeJS.ErrnoException;
  return `Error: ${e?.code ? `${e.code}: ` : ""}${e?.message ?? String(err)}`;
}

function realpathSafe(p: string): string {
  try {
    return fsSync.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

function isInsideDir(filePath: string, dirPath: string): boolean {
  const rel = path.relative(dirPath, filePath);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function normalizeForDisplay(absPath: string, workspaceDir: string, workspaceReal: string): string {
  const resolved = path.resolve(absPath);
  if (resolved === workspaceDir || resolved === workspaceReal) return ".";
  if (isInsideDir(resolved, workspaceDir)) {
    return path.relative(workspaceDir, resolved).split(path.sep).join("/");
  }
  if (workspaceReal !== workspaceDir && isInsideDir(resolved, workspaceReal)) {
    return path.relative(workspaceReal, resolved).split(path.sep).join("/");
  }
  const real = realpathSafe(resolved);
  if (isInsideDir(real, workspaceReal)) {
    return path.relative(workspaceReal, real).split(path.sep).join("/");
  }
  return resolved;
}

function isExternalPath(absPath: string, workspaceDir: string, workspaceReal: string): boolean {
  const norm = absPath.split(path.sep).join("/");
  if (norm.includes("/node_modules/")) return true;
  if (isInsideDir(absPath, workspaceDir) || isInsideDir(absPath, workspaceReal)) return false;
  const real = realpathSafe(absPath);
  return !isInsideDir(real, workspaceReal);
}

function looksBinary(buf: Buffer): boolean {
  return buf.subarray(0, 8192).includes(0);
}

function splitLines(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function lineColToOffset(text: string, line: number, column: number): number {
  let currentLine = 1;
  let i = 0;
  while (i < text.length && currentLine < line) {
    if (text.charCodeAt(i) === 10) currentLine++;
    i++;
  }
  const lineStart = i;
  let lineEnd = text.indexOf("\n", lineStart);
  if (lineEnd < 0) lineEnd = text.length;
  if (lineEnd > lineStart && text.charCodeAt(lineEnd - 1) === 13) lineEnd--;
  return Math.min(lineStart + Math.max(0, column - 1), lineEnd);
}

function offsetToLineCol(text: string, offset: number): { line: number; column: number } {
  const clamped = Math.max(0, Math.min(offset, text.length));
  let line = 1;
  let lastNl = -1;
  for (let i = 0; i < clamped; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
      lastNl = i;
    }
  }
  return { line, column: clamped - lastNl };
}

function formatNumberedLines(lines: string[], start: number, end: number, maxBytes = MAX_TEXT_OUTPUT_BYTES): { text: string; lastLine: number; truncated: boolean } {
  const s = Math.max(1, start);
  const e = Math.min(lines.length, end);
  const width = String(Math.max(e, 1)).length;
  const out: string[] = [];
  let bytes = 0;
  let lastLine = s - 1;
  let truncated = false;
  for (let i = s; i <= e; i++) {
    let row = `${String(i).padStart(width)}\t${lines[i - 1] ?? ""}`;
    let rowBytes = Buffer.byteLength(row, "utf8") + 1;
    if (bytes + rowBytes > maxBytes && out.length > 0) {
      truncated = true;
      break;
    }
    if (rowBytes > maxBytes) {
      row = `${row.slice(0, Math.max(64, maxBytes - 64))} [... line ${i} truncated]`;
      rowBytes = Buffer.byteLength(row, "utf8") + 1;
      truncated = true;
    }
    out.push(row);
    bytes += rowBytes;
    lastLine = i;
  }
  return { text: out.join("\n"), lastLine, truncated };
}

function clipTextOutput(value: string, maxBytes = MAX_TEXT_OUTPUT_BYTES): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  const marker = `\n[... text output truncated at ${maxBytes} bytes; structuredContent contains full bounded results ...]`;
  const budget = Math.max(256, maxBytes - Buffer.byteLength(marker, "utf8"));
  const buf = Buffer.from(value, "utf8").subarray(0, budget);
  return buf.toString("utf8") + marker;
}

function normalizeSymbolQuery(raw: string): string {
  return raw.trim().replace(/(::|#)/g, ".");
}

function compactSignature(raw: string): string {
  const firstLine = raw.split(/\r?\n/, 1)[0] ?? "";
  const cleaned = firstLine.replace(/\s+/g, " ").trim();
  if (cleaned.length <= 180) return cleaned;
  return cleaned.slice(0, 177) + "...";
}

function extractSignature(node: SyntaxNode, source: string): string {
  const body = node.childForFieldName("body");
  if (body && body.startIndex > node.startIndex) {
    const header = source.slice(node.startIndex, body.startIndex).replace(/[{:]\s*$/, "").trim();
    if (header) return compactSignature(header);
  }
  return compactSignature(node.text);
}

// ---------- Tree-sitter WASM runtime manager ----------

interface WasmTreeSitterModule {
  Parser: typeof TsWasmParser;
  Language: typeof TsWasmLanguage;
}

class TreeSitterRuntime {
  private initPromise: Promise<void> | undefined;
  private moduleRef: WasmTreeSitterModule | undefined;
  private wasmDir: string | undefined;
  private parser: TsWasmParser | undefined;
  private languages = new Map<SupportedLang, TsWasmLanguage>();
  private loading = new Map<SupportedLang, Promise<TsWasmLanguage>>();

  private async ensureInit(): Promise<void> {
    if (this.parser) return;
    if (!this.initPromise) {
      this.initPromise = (async () => {
        const pkgPath = require.resolve("@vscode/tree-sitter-wasm/package.json");
        this.wasmDir = path.join(path.dirname(pkgPath), "wasm");
        const mod = require("@vscode/tree-sitter-wasm") as WasmTreeSitterModule;
        this.moduleRef = mod;
        await mod.Parser.init({
          locateFile: (file: string) => path.join(this.wasmDir!, file),
        });
        const p = new mod.Parser();
        p.setTimeoutMicros(PARSE_TIMEOUT_MICROS);
        this.parser = p;
      })().catch((err) => {
        this.initPromise = undefined;
        throw err;
      });
    }
    await this.initPromise;
  }

  async getLanguage(lang: SupportedLang): Promise<TsWasmLanguage> {
    await this.ensureInit();
    const cached = this.languages.get(lang);
    if (cached) return cached;
    let pending = this.loading.get(lang);
    if (!pending) {
      const wasmPath = path.join(this.wasmDir!, LANG_WASM_FILE[lang]);
      pending = this.moduleRef!.Language.load(wasmPath)
        .then((loaded) => {
          this.languages.set(lang, loaded);
          this.loading.delete(lang);
          return loaded;
        })
        .catch((err) => {
          this.loading.delete(lang);
          throw err;
        });
      this.loading.set(lang, pending);
    }
    return pending;
  }

  async withParsedTree<T>(lang: SupportedLang, source: string, fn: (tree: Tree) => T): Promise<T> {
    const language = await this.getLanguage(lang);
    const parser = this.parser!;
    parser.setLanguage(language);
    parser.reset();
    const tree = parser.parse(source);
    if (!tree) {
      throw new Error(`Tree-sitter parse timed out or returned null for language "${lang}"`);
    }
    try {
      return fn(tree);
    } finally {
      tree.delete();
    }
  }

  dispose(): void {
    if (this.parser) {
      this.parser.delete();
      this.parser = undefined;
    }
    this.languages.clear();
    this.loading.clear();
    this.initPromise = undefined;
  }
}

// ---------- Tree-sitter symbol extraction ----------

function makeSymbol(
  name: string,
  kind: SymbolKind,
  node: SyntaxNode,
  spanNode: SyntaxNode,
  source: string,
  language: SupportedLang,
  fileDisplay: string,
  exported: boolean,
  parent?: string,
): ExtractedSymbol {
  const qualified_name = parent ? `${parent}.${name}` : name;
  return {
    name,
    qualified_name,
    kind,
    file: fileDisplay,
    start_line: spanNode.startPosition.row + 1,
    end_line: spanNode.endPosition.row + 1,
    start_col: spanNode.startPosition.column + 1,
    end_col: spanNode.endPosition.column + 1,
    exported,
    ...(parent ? { parent } : {}),
    signature: extractSignature(node, source),
    language,
  };
}

function namedChildrenOf(node: SyntaxNode): SyntaxNode[] {
  return node.namedChildren.filter((c): c is SyntaxNode => c !== null);
}

function isTsJsLang(lang: SupportedLang): boolean {
  return lang === "typescript" || lang === "tsx" || lang === "javascript";
}

function extractTsJsSymbols(
  root: SyntaxNode,
  source: string,
  lang: SupportedLang,
  fileDisplay: string,
): ExtractedSymbol[] {
  const out: ExtractedSymbol[] = [];

  const visitClassBody = (body: SyntaxNode | null, className: string, classExported: boolean) => {
    if (!body) return;
    for (const member of namedChildrenOf(body)) {
      if (
        member.type === "method_definition" ||
        member.type === "abstract_method_signature" ||
        member.type === "method_signature"
      ) {
        const nameNode = member.childForFieldName("name");
        if (!nameNode) continue;
        const name = nameNode.text;
        const kind: SymbolKind = name === "constructor" ? "constructor" : "method";
        out.push(makeSymbol(name, kind, member, member, source, lang, fileDisplay, classExported, className));
      } else if (
        member.type === "public_field_definition" ||
        member.type === "field_definition" ||
        member.type === "property_signature"
      ) {
        const nameNode = member.childForFieldName("name");
        if (!nameNode) continue;
        const valueNode = member.childForFieldName("value");
        const isFn =
          valueNode?.type === "arrow_function" ||
          valueNode?.type === "function_expression" ||
          valueNode?.type === "generator_function";
        out.push(
          makeSymbol(
            nameNode.text,
            isFn ? "method" : "property",
            member,
            member,
            source,
            lang,
            fileDisplay,
            classExported,
            className,
          ),
        );
      }
    }
  };

  const visitInterfaceBody = (body: SyntaxNode | null, ifaceName: string, ifaceExported: boolean) => {
    if (!body) return;
    for (const member of namedChildrenOf(body)) {
      if (member.type === "method_signature") {
        const nameNode = member.childForFieldName("name");
        if (nameNode) {
          out.push(makeSymbol(nameNode.text, "method", member, member, source, lang, fileDisplay, ifaceExported, ifaceName));
        }
      } else if (member.type === "property_signature") {
        const nameNode = member.childForFieldName("name");
        if (nameNode) {
          out.push(makeSymbol(nameNode.text, "property", member, member, source, lang, fileDisplay, ifaceExported, ifaceName));
        }
      }
    }
  };

  const visitStatement = (stmt: SyntaxNode, exported: boolean, spanOverride?: SyntaxNode, parent?: string) => {
    const span = spanOverride ?? stmt;
    switch (stmt.type) {
      case "export_statement": {
        const decl = stmt.childForFieldName("declaration");
        if (decl) {
          visitStatement(decl, true, stmt, parent);
        } else {
          // Handle `export default function (...)` or `export default class ...` or `export default expr`
          for (const child of namedChildrenOf(stmt)) {
            if (
              child.type === "function_declaration" ||
              child.type === "generator_function_declaration" ||
              child.type === "class_declaration" ||
              child.type === "abstract_class_declaration" ||
              child.type === "interface_declaration" ||
              child.type === "type_alias_declaration" ||
              child.type === "enum_declaration" ||
              child.type === "lexical_declaration" ||
              child.type === "variable_declaration" ||
              child.type === "internal_module" ||
              child.type === "module"
            ) {
              visitStatement(child, true, stmt, parent);
            } else if (child.type === "function_expression" || child.type === "arrow_function") {
              const nameNode = child.childForFieldName("name");
              out.push(makeSymbol(nameNode?.text || "default", "function", child, stmt, source, lang, fileDisplay, true, parent));
            } else if (child.type === "class") {
              const nameNode = child.childForFieldName("name");
              const cname = nameNode?.text || "default";
              out.push(makeSymbol(cname, "class", child, stmt, source, lang, fileDisplay, true, parent));
              visitClassBody(child.childForFieldName("body"), parent ? `${parent}.${cname}` : cname, true);
            }
          }
        }
        return;
      }
      case "ambient_declaration": {
        for (const child of namedChildrenOf(stmt)) {
          visitStatement(child, exported, span, parent);
        }
        return;
      }
      case "function_declaration":
      case "generator_function_declaration":
      case "function_signature": {
        const nameNode = stmt.childForFieldName("name");
        const name = nameNode?.text || (exported ? "default" : undefined);
        if (name) {
          out.push(makeSymbol(name, "function", stmt, span, source, lang, fileDisplay, exported, parent));
        }
        return;
      }
      case "class_declaration":
      case "abstract_class_declaration": {
        const nameNode = stmt.childForFieldName("name");
        const name = nameNode?.text || (exported ? "default" : undefined);
        if (name) {
          out.push(makeSymbol(name, "class", stmt, span, source, lang, fileDisplay, exported, parent));
          visitClassBody(stmt.childForFieldName("body"), parent ? `${parent}.${name}` : name, exported);
        }
        return;
      }
      case "interface_declaration": {
        const nameNode = stmt.childForFieldName("name");
        if (nameNode) {
          out.push(makeSymbol(nameNode.text, "interface", stmt, span, source, lang, fileDisplay, exported, parent));
          visitInterfaceBody(stmt.childForFieldName("body"), parent ? `${parent}.${nameNode.text}` : nameNode.text, exported);
        }
        return;
      }
      case "type_alias_declaration": {
        const nameNode = stmt.childForFieldName("name");
        if (nameNode) {
          out.push(makeSymbol(nameNode.text, "type", stmt, span, source, lang, fileDisplay, exported, parent));
        }
        return;
      }
      case "enum_declaration": {
        const nameNode = stmt.childForFieldName("name");
        if (nameNode) {
          out.push(makeSymbol(nameNode.text, "enum", stmt, span, source, lang, fileDisplay, exported, parent));
          const enumParent = parent ? `${parent}.${nameNode.text}` : nameNode.text;
          const body = stmt.childForFieldName("body");
          if (body) {
            for (const member of namedChildrenOf(body)) {
              if (member.type === "enum_assignment") {
                const mName = member.childForFieldName("name");
                if (mName) out.push(makeSymbol(mName.text, "constant", member, member, source, lang, fileDisplay, exported, enumParent));
              } else if (member.type === "property_identifier") {
                out.push(makeSymbol(member.text, "constant", member, member, source, lang, fileDisplay, exported, enumParent));
              }
            }
          }
        }
        return;
      }
      case "internal_module":
      case "module": {
        const nameNode = stmt.childForFieldName("name");
        if (nameNode) {
          const nsName = nameNode.text.replace(/^["']|["']$/g, "");
          out.push(makeSymbol(nsName, "namespace", stmt, span, source, lang, fileDisplay, exported, parent));
          const body = stmt.childForFieldName("body");
          const nextParent = parent ? `${parent}.${nsName}` : nsName;
          if (body) {
            for (const child of namedChildrenOf(body)) {
              visitStatement(child, false, undefined, nextParent);
            }
          }
        }
        return;
      }
      case "lexical_declaration":
      case "variable_declaration": {
        const isConst = stmt.text.trimStart().startsWith("const ");
        const declarators = namedChildrenOf(stmt).filter((c) => c.type === "variable_declarator");
        for (const decl of declarators) {
          const nameNode = decl.childForFieldName("name");
          if (!nameNode || nameNode.type !== "identifier") continue;
          const valueNode = decl.childForFieldName("value");
          let kind: SymbolKind = isConst ? "constant" : "variable";
          if (
            valueNode?.type === "arrow_function" ||
            valueNode?.type === "function_expression" ||
            valueNode?.type === "generator_function"
          ) {
            kind = "function";
          } else if (valueNode?.type === "class") {
            kind = "class";
          }
          const declSpan = declarators.length === 1 ? span : decl;
          out.push(makeSymbol(nameNode.text, kind, decl, declSpan, source, lang, fileDisplay, exported, parent));
          if (valueNode?.type === "class") {
            visitClassBody(valueNode.childForFieldName("body"), parent ? `${parent}.${nameNode.text}` : nameNode.text, exported);
          }
        }
        return;
      }
    }
  };

  for (const stmt of namedChildrenOf(root)) {
    visitStatement(stmt, false);
  }
  return out;
}

function extractPythonSymbols(root: SyntaxNode, source: string, fileDisplay: string): ExtractedSymbol[] {
  const out: ExtractedSymbol[] = [];

  const visitBlock = (container: SyntaxNode, parent?: string) => {
    for (const child of namedChildrenOf(container)) {
      let stmt = child;
      let spanNode = child;
      if (child.type === "decorated_definition") {
        const inner = child.childForFieldName("definition");
        if (!inner) continue;
        stmt = inner;
        spanNode = child;
      }
      if (stmt.type === "function_definition") {
        const nameNode = stmt.childForFieldName("name");
        if (!nameNode) continue;
        const name = nameNode.text;
        const kind: SymbolKind = parent ? (name === "__init__" ? "constructor" : "method") : "function";
        const exported = !name.startsWith("_");
        out.push(makeSymbol(name, kind, stmt, spanNode, source, "python", fileDisplay, exported, parent));
      } else if (stmt.type === "class_definition") {
        const nameNode = stmt.childForFieldName("name");
        if (!nameNode) continue;
        const name = nameNode.text;
        const exported = !name.startsWith("_");
        out.push(makeSymbol(name, "class", stmt, spanNode, source, "python", fileDisplay, exported, parent));
        const body = stmt.childForFieldName("body");
        if (body) visitBlock(body, parent ? `${parent}.${name}` : name);
      } else if (!parent && stmt.type === "expression_statement") {
        const expr = stmt.firstNamedChild;
        if (expr?.type === "assignment") {
          const left = expr.childForFieldName("left");
          if (left?.type === "identifier") {
            const name = left.text;
            const isConst = /^[A-Z][A-Z0-9_]*$/.test(name);
            out.push(
              makeSymbol(name, isConst ? "constant" : "variable", expr, stmt, source, "python", fileDisplay, !name.startsWith("_")),
            );
          }
        }
      }
    }
  };

  visitBlock(root);
  return out;
}

function extractGoSymbols(root: SyntaxNode, source: string, fileDisplay: string): ExtractedSymbol[] {
  const out: ExtractedSymbol[] = [];
  const isGoExported = (name: string) => /^[A-Z]/.test(name);

  for (const child of namedChildrenOf(root)) {
    if (child.type === "function_declaration") {
      const nameNode = child.childForFieldName("name");
      if (nameNode) {
        out.push(makeSymbol(nameNode.text, "function", child, child, source, "go", fileDisplay, isGoExported(nameNode.text)));
      }
    } else if (child.type === "method_declaration") {
      const nameNode = child.childForFieldName("name");
      const receiver = child.childForFieldName("receiver");
      let parent: string | undefined;
      if (receiver) {
        const m = /\b([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[[^\]]*\])?\s*\)/.exec(receiver.text);
        if (m) parent = m[1];
      }
      if (nameNode) {
        out.push(
          makeSymbol(nameNode.text, "method", child, child, source, "go", fileDisplay, isGoExported(nameNode.text), parent),
        );
      }
    } else if (child.type === "type_declaration") {
      for (const spec of namedChildrenOf(child)) {
        if (spec.type !== "type_spec") continue;
        const nameNode = spec.childForFieldName("name");
        const typeNode = spec.childForFieldName("type");
        if (!nameNode) continue;
        const kind: SymbolKind =
          typeNode?.type === "struct_type"
            ? "struct"
            : typeNode?.type === "interface_type"
              ? "interface"
              : "type";
        const span = child.namedChildCount === 1 ? child : spec;
        out.push(makeSymbol(nameNode.text, kind, spec, span, source, "go", fileDisplay, isGoExported(nameNode.text)));
      }
    } else if (child.type === "const_declaration" || child.type === "var_declaration") {
      const kind: SymbolKind = child.type === "const_declaration" ? "constant" : "variable";
      for (const spec of namedChildrenOf(child)) {
        if (spec.type !== "const_spec" && spec.type !== "var_spec") continue;
        const nameNode = spec.childForFieldName("name");
        if (nameNode) {
          out.push(makeSymbol(nameNode.text, kind, spec, spec, source, "go", fileDisplay, isGoExported(nameNode.text)));
        }
      }
    }
  }
  return out;
}

function extractRustSymbols(root: SyntaxNode, source: string, fileDisplay: string): ExtractedSymbol[] {
  const out: ExtractedSymbol[] = [];
  const hasPub = (node: SyntaxNode) => namedChildrenOf(node).some((c) => c.type === "visibility_modifier");

  const visitItems = (container: SyntaxNode, parent?: string) => {
    for (const item of namedChildrenOf(container)) {
      const exported = hasPub(item);
      switch (item.type) {
        case "function_item":
        case "function_signature_item": {
          const nameNode = item.childForFieldName("name");
          if (nameNode) {
            out.push(makeSymbol(nameNode.text, parent ? "method" : "function", item, item, source, "rust", fileDisplay, exported, parent));
          }
          break;
        }
        case "struct_item": {
          const nameNode = item.childForFieldName("name");
          if (nameNode) out.push(makeSymbol(nameNode.text, "struct", item, item, source, "rust", fileDisplay, exported, parent));
          break;
        }
        case "enum_item": {
          const nameNode = item.childForFieldName("name");
          if (nameNode) out.push(makeSymbol(nameNode.text, "enum", item, item, source, "rust", fileDisplay, exported, parent));
          break;
        }
        case "trait_item": {
          const nameNode = item.childForFieldName("name");
          if (nameNode) {
            out.push(makeSymbol(nameNode.text, "trait", item, item, source, "rust", fileDisplay, exported, parent));
            const body = item.childForFieldName("body");
            if (body) visitItems(body, parent ? `${parent}.${nameNode.text}` : nameNode.text);
          }
          break;
        }
        case "impl_item": {
          const typeNode = item.childForFieldName("type");
          const traitNode = item.childForFieldName("trait");
          const implTarget = typeNode?.text.replace(/<.*>$/, "").trim();
          const implLabel = traitNode && implTarget ? `${traitNode.text} for ${implTarget}` : implTarget;
          if (implLabel) {
            out.push(makeSymbol(implLabel, "impl", item, item, source, "rust", fileDisplay, true, parent));
            const body = item.childForFieldName("body");
            if (body) visitItems(body, implTarget ?? implLabel);
          }
          break;
        }
        case "type_item": {
          const nameNode = item.childForFieldName("name");
          if (nameNode) out.push(makeSymbol(nameNode.text, "type", item, item, source, "rust", fileDisplay, exported, parent));
          break;
        }
        case "mod_item": {
          const nameNode = item.childForFieldName("name");
          if (nameNode) {
            out.push(makeSymbol(nameNode.text, "module", item, item, source, "rust", fileDisplay, exported, parent));
            const body = item.childForFieldName("body");
            if (body) visitItems(body, parent ? `${parent}.${nameNode.text}` : nameNode.text);
          }
          break;
        }
        case "const_item":
        case "static_item": {
          const nameNode = item.childForFieldName("name");
          if (nameNode) out.push(makeSymbol(nameNode.text, "constant", item, item, source, "rust", fileDisplay, exported, parent));
          break;
        }
      }
    }
  };

  visitItems(root);
  return out;
}

function extractGenericSymbols(
  root: SyntaxNode,
  source: string,
  lang: SupportedLang,
  fileDisplay: string,
): ExtractedSymbol[] {
  const out: ExtractedSymbol[] = [];

  const getIdentifierName = (node: SyntaxNode): string | undefined => {
    const byField = node.childForFieldName("name") ?? node.childForFieldName("declarator");
    if (byField) {
      if (byField.type === "function_declarator") {
        const inner = byField.childForFieldName("declarator");
        if (inner) return inner.text;
      }
      return byField.text;
    }
    const ident = namedChildrenOf(node).find(
      (c) => c.type === "identifier" || c.type === "type_identifier" || c.type === "constant" || c.type === "name",
    );
    return ident?.text;
  };

  const visit = (node: SyntaxNode, parent?: string, depth = 0) => {
    if (depth > 8) return;
    for (const child of namedChildrenOf(node)) {
      switch (child.type) {
        case "class_declaration":
        case "class_specifier":
        case "class": {
          const name = getIdentifierName(child);
          if (name) {
            out.push(makeSymbol(name, "class", child, child, source, lang, fileDisplay, true, parent));
            const body = child.childForFieldName("body");
            if (body) visit(body, parent ? `${parent}.${name}` : name, depth + 1);
          }
          break;
        }
        case "interface_declaration": {
          const name = getIdentifierName(child);
          if (name) {
            out.push(makeSymbol(name, "interface", child, child, source, lang, fileDisplay, true, parent));
            const body = child.childForFieldName("body");
            if (body) visit(body, parent ? `${parent}.${name}` : name, depth + 1);
          }
          break;
        }
        case "struct_specifier":
        case "struct_declaration": {
          const name = getIdentifierName(child);
          if (name) {
            out.push(makeSymbol(name, "struct", child, child, source, lang, fileDisplay, true, parent));
            const body = child.childForFieldName("body");
            if (body) visit(body, parent ? `${parent}.${name}` : name, depth + 1);
          }
          break;
        }
        case "enum_declaration":
        case "enum_specifier": {
          const name = getIdentifierName(child);
          if (name) out.push(makeSymbol(name, "enum", child, child, source, lang, fileDisplay, true, parent));
          break;
        }
        case "namespace_definition":
        case "namespace_declaration":
        case "module": {
          const name = getIdentifierName(child);
          if (name) {
            out.push(makeSymbol(name, "namespace", child, child, source, lang, fileDisplay, true, parent));
            const body = child.childForFieldName("body");
            if (body) visit(body, parent ? `${parent}.${name}` : name, depth + 1);
          }
          break;
        }
        case "method_declaration":
        case "method":
        case "singleton_method": {
          const name = getIdentifierName(child);
          if (name) out.push(makeSymbol(name, "method", child, child, source, lang, fileDisplay, true, parent));
          break;
        }
        case "constructor_declaration": {
          const name = getIdentifierName(child) ?? "constructor";
          out.push(makeSymbol(name, "constructor", child, child, source, lang, fileDisplay, true, parent));
          break;
        }
        case "function_definition":
        case "function_declaration": {
          const name = getIdentifierName(child);
          if (name) {
            out.push(makeSymbol(name, parent ? "method" : "function", child, child, source, lang, fileDisplay, true, parent));
          }
          break;
        }
        case "rule_set": {
          if (lang === "css") {
            const selectors = child.firstNamedChild;
            if (selectors) {
              out.push(makeSymbol(compactSignature(selectors.text), "property", child, child, source, lang, fileDisplay, true));
            }
          }
          break;
        }
        default: {
          if (
            child.type === "declaration_list" ||
            child.type === "program" ||
            child.type === "translation_unit" ||
            child.type === "compilation_unit" ||
            child.type === "block"
          ) {
            visit(child, parent, depth + 1);
          }
          break;
        }
      }
    }
  };

  visit(root);
  return out;
}

function extractSymbolsFromTree(
  tree: Tree,
  source: string,
  lang: SupportedLang,
  fileDisplay: string,
): ExtractedSymbol[] {
  if (isTsJsLang(lang)) return extractTsJsSymbols(tree.rootNode, source, lang, fileDisplay);
  if (lang === "python") return extractPythonSymbols(tree.rootNode, source, fileDisplay);
  if (lang === "go") return extractGoSymbols(tree.rootNode, source, fileDisplay);
  if (lang === "rust") return extractRustSymbols(tree.rootNode, source, fileDisplay);
  return extractGenericSymbols(tree.rootNode, source, lang, fileDisplay);
}

// ---------- Tree-sitter syntax errors & identifier extraction ----------

function collectTreeSitterDiagnostics(
  tree: Tree,
  source: string,
  fileDisplay: string,
): DiagnosticItem[] {
  if (!tree.rootNode.hasError) return [];
  const lines = splitLines(source);
  const out: DiagnosticItem[] = [];
  const cursor = tree.walk();

  let done = false;
  while (!done && out.length < MAX_TREE_SITTER_ERRORS_PER_FILE) {
    const node = cursor.currentNode;
    if (node.isMissing) {
      const line = node.startPosition.row + 1;
      const col = node.startPosition.column + 1;
      out.push({
        file: fileDisplay,
        line,
        column: col,
        end_line: node.endPosition.row + 1,
        end_col: node.endPosition.column + 1,
        severity: "error",
        source: "tree-sitter",
        message: `Syntax error: missing ${node.type}`,
        line_text: lines[line - 1]?.trimEnd(),
      });
    } else if (node.isError) {
      const line = node.startPosition.row + 1;
      const col = node.startPosition.column + 1;
      const snippet = compactSignature(node.text).slice(0, 80);
      out.push({
        file: fileDisplay,
        line,
        column: col,
        end_line: node.endPosition.row + 1,
        end_col: node.endPosition.column + 1,
        severity: "error",
        source: "tree-sitter",
        message: snippet ? `Syntax error near "${snippet}"` : "Syntax error",
        line_text: lines[line - 1]?.trimEnd(),
      });
    } else if (node.hasError && cursor.gotoFirstChild()) {
      continue;
    }

    // Move to next sibling or unwind
    while (!cursor.gotoNextSibling()) {
      if (!cursor.gotoParent()) {
        done = true;
        break;
      }
    }
  }
  cursor.delete();
  return out;
}

const IDENTIFIER_NODE_TYPES = new Set([
  "identifier",
  "property_identifier",
  "type_identifier",
  "shorthand_property_identifier",
  "shorthand_property_identifier_pattern",
  "field_identifier",
  "constant",
  "name",
  "word",
]);

const KEYWORD_BLACKLIST = new Set([
  "export",
  "default",
  "import",
  "from",
  "const",
  "let",
  "var",
  "function",
  "async",
  "await",
  "return",
  "class",
  "interface",
  "type",
  "enum",
  "extends",
  "implements",
  "new",
  "if",
  "else",
  "for",
  "while",
  "switch",
  "case",
  "try",
  "catch",
  "finally",
  "throw",
  "def",
  "func",
  "fn",
  "pub",
  "struct",
  "trait",
  "impl",
  "mod",
  "use",
  "package",
  "public",
  "private",
  "protected",
  "static",
  "readonly",
]);

function extractIdentifierAtPosition(
  tree: Tree,
  line: number,
  column?: number,
): { name: string; line: number; column: number } | undefined {
  const row = line - 1;
  if (column !== undefined) {
    const col = Math.max(0, column - 1);
    const node = tree.rootNode.descendantForPosition({ row, column: col });
    if (node && IDENTIFIER_NODE_TYPES.has(node.type)) {
      return { name: node.text, line: node.startPosition.row + 1, column: node.startPosition.column + 1 };
    }
    // Try one character left (cursor right after identifier end)
    if (col > 0) {
      const prev = tree.rootNode.descendantForPosition({ row, column: col - 1 });
      if (prev && IDENTIFIER_NODE_TYPES.has(prev.type)) {
        return { name: prev.text, line: prev.startPosition.row + 1, column: prev.startPosition.column + 1 };
      }
    }
  }

  // Fallback: scan identifiers on the requested line
  const cursor = tree.walk();
  let found: { name: string; line: number; column: number } | undefined;
  let done = false;
  while (!done) {
    const node = cursor.currentNode;
    if (node.endPosition.row < row || node.startPosition.row > row) {
      // Skip subtree outside target row
    } else {
      if (node.startPosition.row === row && IDENTIFIER_NODE_TYPES.has(node.type) && !KEYWORD_BLACKLIST.has(node.text)) {
        found = { name: node.text, line: node.startPosition.row + 1, column: node.startPosition.column + 1 };
        break;
      }
      if (cursor.gotoFirstChild()) continue;
    }
    while (!cursor.gotoNextSibling()) {
      if (!cursor.gotoParent()) {
        done = true;
        break;
      }
    }
  }
  cursor.delete();
  return found;
}

function collectIdentifierReferencesInTree(
  tree: Tree,
  source: string,
  symbolName: string,
  fileDisplay: string,
  declLines: Set<number>,
): ReferenceLocation[] {
  const lines = splitLines(source);
  const refs: ReferenceLocation[] = [];
  const cursor = tree.walk();
  let done = false;

  while (!done) {
    const node = cursor.currentNode;
    if (IDENTIFIER_NODE_TYPES.has(node.type) && node.text === symbolName) {
      const line = node.startPosition.row + 1;
      const column = node.startPosition.column + 1;
      const end_line = node.endPosition.row + 1;
      const end_col = node.endPosition.column + 1;
      const parent = node.parent;
      const isDef =
        declLines.has(line) ||
        (parent !== null &&
          (parent.childForFieldName("name")?.id === node.id) &&
          (parent.type.includes("declaration") ||
            parent.type.includes("definition") ||
            parent.type.includes("item") ||
            parent.type.includes("spec")));
      const isWrite =
        isDef ||
        (parent !== null &&
          (parent.type === "assignment" || parent.type === "assignment_expression" || parent.type === "augmented_assignment") &&
          parent.childForFieldName("left")?.id === node.id);

      refs.push({
        file: fileDisplay,
        line,
        column,
        end_line,
        end_col,
        is_definition: isDef,
        is_write: isWrite,
        line_text: lines[line - 1]?.trimEnd() ?? "",
      });
    }
    if (cursor.gotoFirstChild()) continue;
    while (!cursor.gotoNextSibling()) {
      if (!cursor.gotoParent()) {
        done = true;
        break;
      }
    }
  }
  cursor.delete();
  return refs;
}

// ---------- doc-comment expansion for read_symbol ----------

function expandLeadingDocs(lines: string[], startLine: number): number {
  let idx = startLine - 2; // 0-based line immediately above symbol
  if (idx < 0) return startLine;

  let expanded = startLine;
  let scanned = 0;
  const MAX_DOC_LINES = 60;

  while (idx >= 0 && scanned < MAX_DOC_LINES) {
    const trimmed = lines[idx]!.trim();
    if (!trimmed) break;

    // Decorators / Rust attributes / C# attributes
    if (trimmed.startsWith("@") || trimmed.startsWith("#[") || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
      expanded = idx + 1;
      idx--;
      scanned++;
      continue;
    }

    // Single-line comments (//, ///, #, --)
    if (trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("--")) {
      expanded = idx + 1;
      idx--;
      scanned++;
      continue;
    }

    // Block comment ending on this line (/* ... */ or /** ... */)
    if (trimmed.endsWith("*/")) {
      let blockIdx = idx;
      let foundStart = false;
      while (blockIdx >= 0 && scanned < MAX_DOC_LINES) {
        scanned++;
        if (lines[blockIdx]!.includes("/*")) {
          foundStart = true;
          break;
        }
        blockIdx--;
      }
      if (foundStart) {
        expanded = blockIdx + 1;
        idx = blockIdx - 1;
        continue;
      }
      break;
    }

    break;
  }

  return expanded;
}

// ---------- bounded file discovery ----------

async function discoverSupportedFiles(
  rootDir: string,
  opts: {
    maxDepth: number;
    maxFiles: number;
    timeBudgetMs: number;
    tsJsOnly?: boolean;
    onlyContaining?: string;
  },
): Promise<{ files: string[]; truncated: boolean; reason?: string }> {
  const deadline = Date.now() + opts.timeBudgetMs;
  const resolvedRoot = path.resolve(rootDir);

  // Fast path: when searching for files containing a specific identifier, use ripgrep pre-filter!
  if (opts.onlyContaining && RG_BIN) {
    const args = [
      "-l",
      "-F",
      "-w",
      "--hidden",
      ...Array.from(SKIP_DIRS).flatMap(dir => ["-g", "!" + dir]),
      "--max-filesize",
      `${Math.ceil(MAX_FILE_BYTES / 1024)}K`,
      "--max-depth",
      String(opts.maxDepth),
      "--",
      opts.onlyContaining,
      ".",
    ];
    const r = await execFileAsync(RG_BIN, args, {
      env: buildSafeEnv(),
      cwd: resolvedRoot,
      encoding: "utf8",
      timeout: Math.min(opts.timeBudgetMs, 10_000),
      maxBuffer: 4 * 1024 * 1024,
    }).catch((err) => err.code === 1 ? { stdout: "" } : undefined);
    if (r) {
      const files: string[] = [];
      let truncated = false;
      for (const raw of (r.stdout || "").split("\n")) {
        if (!raw) continue;
        const abs = path.resolve(resolvedRoot, raw);
        const lang = detectLanguage(abs);
        if (!lang) continue;
        if (opts.tsJsOnly && !isTsJsFile(abs)) continue;
        if (files.length >= opts.maxFiles) {
          truncated = true;
          break;
        }
        files.push(abs);
      }
      files.sort();
      return { files, truncated, ...(truncated ? { reason: "max_files" } : {}) };
    }
  }

  // Bounded BFS filesystem walker (deterministic, skips vendor/build dirs, respects depth & time budget)
  const files: string[] = [];
  let truncated = false;
  let reason: string | undefined;
  const queue: Array<{ dir: string; depth: number }> = [{ dir: resolvedRoot, depth: 0 }];

  while (queue.length > 0) {
    if (Date.now() > deadline) {
      truncated = true;
      reason = "time_budget";
      break;
    }
    const current = queue.shift()!;
    let entries: fsSync.Dirent[];
    try {
      entries = await fs.readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(current.dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        if (current.depth + 1 < opts.maxDepth) {
          queue.push({ dir: full, depth: current.depth + 1 });
        }
      } else if (entry.isFile()) {
        const lang = detectLanguage(full);
        if (!lang) continue;
        if (opts.tsJsOnly && !isTsJsFile(full)) continue;
        if (files.length >= opts.maxFiles) {
          truncated = true;
          reason = "max_files";
          return { files, truncated, reason };
        }
        files.push(full);
      }
    }
  }

  return { files, truncated, ...(reason ? { reason } : {}) };
}

// ---------- TypeScript Language Service Manager ----------

interface TrackedFileState {
  version: number;
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  content?: string;
}

class TsProjectService {
  truncated = false;
  readonly key: string;
  readonly rootDir: string;
  readonly configPath?: string;
  lastUsed = Date.now();

  private compilerOptions: ts.CompilerOptions;
  private rootFiles = new Set<string>();
  private files = new Map<string, TrackedFileState>();
  private watchedDirMtimes = new Map<string, number>();
  private configMtimeMs = 0;
  private configSize = 0;
  private service: ts.LanguageService;
  private maxFileBytes: number;
  private disposed = false;

  constructor(
    key: string,
    rootDir: string,
    configPath: string | undefined,
    initialRootFiles: string[],
    compilerOptions: ts.CompilerOptions,
    documentRegistry: ts.DocumentRegistry,
    maxFileBytes: number,
  ) {
    this.key = key;
    this.rootDir = rootDir;
    this.configPath = configPath;
    this.compilerOptions = compilerOptions;
    this.maxFileBytes = maxFileBytes;

    this.truncated = initialRootFiles.length > MAX_TS_PROJECT_FILES;
    for (const f of initialRootFiles.slice(0, MAX_TS_PROJECT_FILES)) {
      this.rootFiles.add(path.resolve(f));
    }
    this.recordConfigStat();
    this.recordDirMtimes();

    const host: ts.LanguageServiceHost = {
      getScriptFileNames: () => [...this.rootFiles],
      getScriptVersion: (fileName) => {
        const norm = path.resolve(fileName);
        const state = this.files.get(norm);
        return state ? String(state.version) : "0";
      },
      getScriptSnapshot: (fileName) => {
        const norm = path.resolve(fileName);
        const state = this.files.get(norm);
        if (state?.content !== undefined) {
          return ts.ScriptSnapshot.fromString(state.content);
        }
        try {
          const st = fsSync.statSync(norm);
          if (!st.isFile()) return undefined;
          if (st.size > this.fileLimit(norm)) return undefined;
          const text = fsSync.readFileSync(norm, "utf8");
          if (state) {
            state.content = text;
            state.mtimeMs = st.mtimeMs;
            state.ctimeMs = st.ctimeMs;
            state.size = st.size;
          }
          return ts.ScriptSnapshot.fromString(text);
        } catch {
          return undefined;
        }
      },
      getCurrentDirectory: () => this.rootDir,
      getCompilationSettings: () => this.compilerOptions,
      getDefaultLibFileName: (options) => ts.getDefaultLibFilePath(options),
      fileExists: ts.sys.fileExists,
      readFile: ts.sys.readFile,
      readDirectory: ts.sys.readDirectory,
      directoryExists: ts.sys.directoryExists,
      getDirectories: ts.sys.getDirectories,
      realpath: ts.sys.realpath,
      useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
    };

    this.service = ts.createLanguageService(host, documentRegistry);
  }

  private recordConfigStat(): void {
    if (!this.configPath) return;
    try {
      const st = fsSync.statSync(this.configPath);
      this.configMtimeMs = st.mtimeMs;
      this.configSize = st.size;
    } catch {
      this.configMtimeMs = 0;
      this.configSize = 0;
    }
  }

  private recordDirMtimes(): void {
    this.watchedDirMtimes.clear();
    const dirs = new Set<string>([this.rootDir]);
    for (const f of this.rootFiles) dirs.add(path.dirname(f));
    for (const d of dirs) {
      try {
        this.watchedDirMtimes.set(d, fsSync.statSync(d).mtimeMs);
      } catch {
        // ignore
      }
    }
  }

  private anyWatchedDirChanged(): boolean {
    for (const [d, prev] of this.watchedDirMtimes) {
      try {
        if (fsSync.statSync(d).mtimeMs !== prev) return true;
      } catch {
        return true;
      }
    }
    return false;
  }

  private fileLimit(file: string): number {
    return /\.d\.[cm]?ts$/.test(file) || file.includes(`${path.sep}node_modules${path.sep}`)
      ? MAX_DECLARATION_FILE_BYTES : this.maxFileBytes;
  }

  refreshConfig(): void {
    if (this.configPath) {
      try {
        const st = fsSync.statSync(this.configPath);
        const configChanged = st.mtimeMs !== this.configMtimeMs || st.size !== this.configSize;
        if (configChanged || this.anyWatchedDirChanged()) {
          const reloaded = loadTsConfig(this.configPath);
          if (reloaded) {
            this.truncated = reloaded.fileNames.length > MAX_TS_PROJECT_FILES;
            this.compilerOptions = reloaded.options;
            this.rootFiles = new Set(reloaded.fileNames.slice(0, MAX_TS_PROJECT_FILES).map((f) => path.resolve(f)));
          }
          this.configMtimeMs = st.mtimeMs;
          this.configSize = st.size;
          this.recordDirMtimes();
        }
      } catch {
        // config deleted; keep current files
      }
    }
  }

  sync(extraFiles: string[] = []): ts.LanguageService {
    const now = Date.now();
    this.lastUsed = now;
    for (const f of extraFiles) {
      const abs = path.resolve(f);
      if (this.rootFiles.size < MAX_TS_PROJECT_FILES) {
        this.rootFiles.add(abs);
      }
    }

    for (const abs of [...this.rootFiles]) {
      let st: fsSync.Stats;
      try {
        st = fsSync.statSync(abs);
      } catch {
        this.rootFiles.delete(abs);
        this.files.delete(abs);
        continue;
      }
      if (!st.isFile() || st.size > this.fileLimit(abs)) {
        this.truncated = true;
        this.rootFiles.delete(abs);
        this.files.delete(abs);
        continue;
      }
      const existing = this.files.get(abs);
      if (!existing) {
        this.files.set(abs, { version: 1, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size });
      } else if (existing.mtimeMs !== st.mtimeMs || existing.ctimeMs !== st.ctimeMs || existing.size !== st.size) {
        existing.version++;
        existing.mtimeMs = st.mtimeMs;
        existing.ctimeMs = st.ctimeMs;
        existing.size = st.size;
        existing.content = undefined; // force fresh read
      } else if (existing.content !== undefined && Math.abs(now - st.mtimeMs) < 50) {
        // Guard against coarse filesystem mtime ticks on same-size rapid rewrites (e.g. Linux ext4)
        try {
          const fresh = fsSync.readFileSync(abs, "utf8");
          if (fresh !== existing.content) {
            existing.version++;
            existing.content = fresh;
          }
        } catch {
          // ignore
        }
      }
    }

    // Keep cached snapshots bounded to active rootFiles
    for (const key of this.files.keys()) {
      if (!this.rootFiles.has(key)) {
        this.files.delete(key);
      }
    }

    return this.service;
  }

  hasFile(absPath: string): boolean {
    const resolved = path.resolve(absPath);
    if (this.rootFiles.has(resolved)) return true;
    const real = realpathSafe(resolved);
    return this.rootFiles.has(real);
  }

  resolveKnownFile(absPath: string): string {
    const resolved = path.resolve(absPath);
    if (this.rootFiles.has(resolved)) return resolved;
    const real = realpathSafe(resolved);
    if (this.rootFiles.has(real)) return real;
    return resolved;
  }

  getRootFiles(): string[] {
    return [...this.rootFiles];
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.service.dispose();
    this.files.clear();
    this.rootFiles.clear();
  }
}

function loadTsConfig(configPath: string): { options: ts.CompilerOptions; fileNames: string[] } | undefined {
  const read = ts.readConfigFile(configPath, ts.sys.readFile);
  if (read.error) return undefined;
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, path.dirname(configPath), undefined, configPath);
  const options: ts.CompilerOptions = {
    ...parsed.options,
    noEmit: true,
    allowJs: parsed.options.allowJs ?? path.basename(configPath) === "jsconfig.json",
  };
  return { options, fileNames: parsed.fileNames.map((f) => path.resolve(f)) };
}

function defaultAdHocCompilerOptions(): ts.CompilerOptions {
  return {
    target: ts.ScriptTarget.ES2023,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    lib: ["lib.es2023.d.ts"],
    allowJs: true,
    checkJs: false,
    jsx: ts.JsxEmit.ReactJSX,
    esModuleInterop: true,
    skipLibCheck: true,
    noEmit: true,
    strict: false,
    allowSyntheticDefaultImports: true,
    resolveJsonModule: true,
  };
}

function findNearestTsConfig(startPath: string, stopDir: string): string | undefined {
  let dir = fsSync.existsSync(startPath) && fsSync.statSync(startPath).isDirectory() ? startPath : path.dirname(startPath);
  dir = path.resolve(dir);
  const stop = path.resolve(stopDir);
  const stopReal = realpathSafe(stop);

  for (let depth = 0; depth < 30; depth++) {
    for (const name of ["tsconfig.json", "jsconfig.json"]) {
      const candidate = path.join(dir, name);
      if (fsSync.existsSync(candidate) && fsSync.statSync(candidate).isFile()) {
        return candidate;
      }
    }
    const dirReal = realpathSafe(dir);
    if (dir === stop || dirReal === stopReal) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

// ---------- Main IntelligenceEngine ----------

interface SymbolCacheEntry {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  language: SupportedLang;
  symbols: ExtractedSymbol[];
}

export class IntelligenceEngine {
  readonly workspaceDir: string;
  private readonly workspaceReal: string;
  private readonly maxFileBytes: number;
  private readonly maxScanFiles: number;
  private readonly maxTsServices: number;
  private readonly tsServiceIdleMs: number;
  private readonly operationTimeBudgetMs: number;

  private readonly treeSitter = new TreeSitterRuntime();
  private readonly symbolCache = new Map<string, SymbolCacheEntry>();
  private readonly tsServices = new Map<string, TsProjectService>();
  private readonly documentRegistry = ts.createDocumentRegistry();
  private sweepTimer: NodeJS.Timeout | undefined;

  constructor(opts: IntelligenceOptions) {
    this.workspaceDir = path.resolve(opts.workspaceDir);
    this.workspaceReal = realpathSafe(this.workspaceDir);
    this.maxFileBytes = opts.maxFileBytes ?? MAX_FILE_BYTES;
    this.maxScanFiles = opts.maxScanFiles ?? MAX_SCAN_FILES;
    this.maxTsServices = opts.maxTsServices ?? MAX_TS_SERVICES;
    this.tsServiceIdleMs = opts.tsServiceIdleMs ?? TS_SERVICE_IDLE_MS;
    this.operationTimeBudgetMs = opts.operationTimeBudgetMs ?? OPERATION_TIME_BUDGET_MS;

    // Periodic idle eviction of TS language services (unref'd so it never keeps Node alive)
    this.sweepTimer = setInterval(() => this.evictIdleTsServices(), Math.min(this.tsServiceIdleMs, 60_000));
    this.sweepTimer.unref();
  }

  resolvePath(p?: string): string {
    if (!p) return this.workspaceDir;
    return path.isAbsolute(p) ? path.resolve(p) : path.resolve(this.workspaceDir, p);
  }

  displayPath(absPath: string): string {
    return normalizeForDisplay(absPath, this.workspaceDir, this.workspaceReal);
  }

  stats(): { symbolCacheEntries: number; tsServices: number } {
    return {
      symbolCacheEntries: this.symbolCache.size,
      tsServices: this.tsServices.size,
    };
  }

  dispose(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
    for (const svc of this.tsServices.values()) {
      svc.dispose();
    }
    this.tsServices.clear();
    this.symbolCache.clear();
    this.treeSitter.dispose();
  }

  private evictIdleTsServices(): void {
    const now = Date.now();
    for (const [key, svc] of this.tsServices) {
      if (now - svc.lastUsed > this.tsServiceIdleMs) {
        svc.dispose();
        this.tsServices.delete(key);
      }
    }
  }

  private touchSymbolCache(key: string, entry: SymbolCacheEntry): void {
    this.symbolCache.delete(key);
    this.symbolCache.set(key, entry);
    while (this.symbolCache.size > MAX_SYMBOL_CACHE_ENTRIES) {
      const oldest = this.symbolCache.keys().next().value;
      if (oldest === undefined) break;
      this.symbolCache.delete(oldest);
    }
  }

  private async readSourceFile(absPath: string): Promise<{ text: string; stat: fsSync.Stats }> {
    const stat = await fs.stat(absPath);
    if (!stat.isFile()) {
      throw new Error(`${this.displayPath(absPath)} is not a regular file`);
    }
    if (stat.size > this.maxFileBytes) {
      throw new Error(
        `${this.displayPath(absPath)} exceeds intelligence size limit (${stat.size} bytes > ${this.maxFileBytes} bytes)`,
      );
    }
    const buf = await fs.readFile(absPath);
    if (looksBinary(buf)) {
      throw new Error(`${this.displayPath(absPath)} looks like a binary file`);
    }
    return { text: buf.toString("utf8"), stat };
  }

  private async getFileSymbols(absPath: string): Promise<{ language: SupportedLang; symbols: ExtractedSymbol[] }> {
    const lang = detectLanguage(absPath);
    if (!lang) {
      throw new Error(`Unsupported file type for Tree-sitter symbol extraction: ${path.basename(absPath)}`);
    }
    const stat = await fs.stat(absPath);
    if (!stat.isFile()) {
      throw new Error(`${this.displayPath(absPath)} is not a regular file`);
    }
    if (stat.size > this.maxFileBytes) {
      throw new Error(
        `${this.displayPath(absPath)} exceeds intelligence size limit (${stat.size} bytes > ${this.maxFileBytes} bytes)`,
      );
    }

    const cached = this.symbolCache.get(absPath);
    if (
      cached &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.ctimeMs === stat.ctimeMs &&
      cached.size === stat.size &&
      cached.language === lang &&
      Math.abs(Date.now() - stat.mtimeMs) >= 50
    ) {
      this.touchSymbolCache(absPath, cached);
      return { language: cached.language, symbols: cached.symbols };
    }

    const buf = await fs.readFile(absPath);
    if (looksBinary(buf)) {
      throw new Error(`${this.displayPath(absPath)} looks like a binary file`);
    }
    const source = buf.toString("utf8");
    const fileDisplay = this.displayPath(absPath);
    const symbols = await this.treeSitter.withParsedTree(lang, source, (tree) =>
      extractSymbolsFromTree(tree, source, lang, fileDisplay),
    );
    this.touchSymbolCache(absPath, { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size, language: lang, symbols });
    return { language: lang, symbols };
  }

  private async getOrCreateTsService(targetPath: string, configs?: Map<string, string | undefined>, refreshed?: Set<TsProjectService>): Promise<TsProjectService | undefined> {
    this.evictIdleTsServices();
    const absTarget = path.resolve(targetPath);
    const isFile = fsSync.existsSync(absTarget) && fsSync.statSync(absTarget).isFile();

    const dir = isFile ? path.dirname(absTarget) : absTarget;
    const configPath = configs?.has(dir) ? configs.get(dir) : findNearestTsConfig(absTarget, this.workspaceDir);
    configs?.set(dir, configPath);
    if (configPath) {
      const key = `config:${configPath}`;
      const cached = this.tsServices.get(key);
      if (cached && !refreshed?.has(cached)) {
        cached.refreshConfig();
        refreshed?.add(cached);
      }
      if (cached && (!isFile || cached.hasFile(absTarget))) {
        this.tsServices.delete(key);
        this.tsServices.set(key, cached);
        return cached;
      }
      const loaded = cached ? undefined : loadTsConfig(configPath);
      if (loaded && loaded.fileNames.length > 0) {
        const svc = new TsProjectService(
          key,
          path.dirname(configPath),
          configPath,
          loaded.fileNames,
          loaded.options,
          this.documentRegistry,
          this.maxFileBytes,
        );
        this.registerTsService(key, svc);
        refreshed?.add(svc);
        if (!isFile || svc.hasFile(absTarget)) return svc;
      }
    }

    // Ad-hoc TS/JS project (no tsconfig, or file outside tsconfig include like test/*.mjs)
    const rootDir = isFile
      ? isInsideDir(absTarget, this.workspaceDir) || isInsideDir(realpathSafe(absTarget), this.workspaceReal)
        ? this.workspaceDir
        : path.dirname(absTarget)
      : absTarget;
    const key = `adhoc:${rootDir}`;
    let svc = this.tsServices.get(key);
    if (svc) {
      this.tsServices.delete(key);
      this.tsServices.set(key, svc);
      return svc;
    }

    const discovered = await discoverSupportedFiles(rootDir, {
      maxDepth: 6,
      maxFiles: Math.min(this.maxScanFiles, MAX_TS_PROJECT_FILES),
      timeBudgetMs: Math.min(this.operationTimeBudgetMs, 5_000),
      tsJsOnly: true,
    });
    const rootFiles = [...discovered.files];
    if (isFile && isTsJsFile(absTarget) && !rootFiles.includes(absTarget)) {
      rootFiles.unshift(absTarget);
    }
    if (rootFiles.length === 0) return undefined;

    svc = new TsProjectService(
      key,
      rootDir,
      undefined,
      rootFiles,
      defaultAdHocCompilerOptions(),
      this.documentRegistry,
      this.maxFileBytes,
    );
    this.registerTsService(key, svc);
    svc.truncated ||= discovered.truncated;
    return svc;
  }

  private registerTsService(key: string, svc: TsProjectService): void {
    this.tsServices.set(key, svc);
    while (this.tsServices.size > this.maxTsServices) {
      const oldestKey = this.tsServices.keys().next().value;
      if (oldestKey === undefined || oldestKey === key) break;
      const oldest = this.tsServices.get(oldestKey);
      oldest?.dispose();
      this.tsServices.delete(oldestKey);
    }
  }

  // ---------- 1. list_symbols ----------

  async listSymbols(args: {
    path: string;
    kinds?: SymbolKind[];
    query?: string;
    exported_only?: boolean;
    include_children?: boolean;
    max_depth?: number;
    limit?: number;
  }) {
    const absTarget = this.resolvePath(args.path);
    const stat = await fs.stat(absTarget);
    const kindSet = args.kinds && args.kinds.length > 0 ? new Set<SymbolKind>(args.kinds) : undefined;
    const queryLower = args.query?.trim().toLowerCase();
    const exportedOnly = args.exported_only ?? false;
    const includeChildren = args.include_children ?? true;
    const limit = args.limit ?? 200;

    const matchesFilter = (s: ExtractedSymbol): boolean => {
      if (kindSet && !kindSet.has(s.kind)) return false;
      if (exportedOnly && !s.exported) return false;
      if (!includeChildren && s.parent) return false;
      if (queryLower && !s.name.toLowerCase().includes(queryLower) && !s.qualified_name.toLowerCase().includes(queryLower)) {
        return false;
      }
      return true;
    };

    if (stat.isFile()) {
      const { language, symbols } = await this.getFileSymbols(absTarget);
      const filtered = symbols.filter(matchesFilter);
      const truncated = filtered.length > limit;
      const sliced = filtered.slice(0, limit);
      return {
        target: this.displayPath(absTarget),
        is_directory: false,
        language,
        engine: "tree-sitter" as const,
        total_returned: sliced.length,
        files_scanned: 1,
        truncated,
        ...(truncated ? { truncation_reason: "limit" } : {}),
        symbols: sliced,
      };
    }

    if (!stat.isDirectory()) {
      throw new Error(`${this.displayPath(absTarget)} is neither a file nor a directory`);
    }

    const maxDepth = args.max_depth ?? 4;
    const deadline = Date.now() + this.operationTimeBudgetMs;
    const discovered = await discoverSupportedFiles(absTarget, {
      maxDepth,
      maxFiles: this.maxScanFiles,
      timeBudgetMs: Math.floor(this.operationTimeBudgetMs / 2),
    });

    const collected: ExtractedSymbol[] = [];
    let filesScanned = 0;
    let truncated = discovered.truncated;
    let truncationReason = discovered.reason;

    for (const file of discovered.files) {
      if (Date.now() > deadline) {
        truncated = true;
        truncationReason = "time_budget";
        break;
      }
      try {
        const { symbols } = await this.getFileSymbols(file);
        filesScanned++;
        for (const sym of symbols) {
          if (!matchesFilter(sym)) continue;
          if (collected.length >= limit) {
            truncated = true;
            truncationReason = "limit";
            break;
          }
          collected.push(sym);
        }
        if (truncated && truncationReason === "limit") break;
      } catch {
        // Skip unreadable / oversized / binary files during directory scan
      }
    }

    return {
      target: this.displayPath(absTarget),
      is_directory: true,
      engine: "tree-sitter" as const,
      total_returned: collected.length,
      files_scanned: filesScanned,
      truncated,
      ...(truncationReason ? { truncation_reason: truncationReason } : {}),
      symbols: collected,
    };
  }

  // ---------- 2. read_symbol ----------

  async readSymbol(args: {
    path: string;
    symbol: string;
    kind?: SymbolKind;
    occurrence?: number;
    include_docs?: boolean;
    context_lines?: number;
    max_bytes?: number;
  }) {
    const absFile = this.resolvePath(args.path);
    const { language, symbols } = await this.getFileSymbols(absFile);
    const queryNorm = normalizeSymbolQuery(args.symbol);
    const kindFilter = args.kind;

    const filterByKind = (list: ExtractedSymbol[]) => (kindFilter ? list.filter((s) => s.kind === kindFilter) : list);

    // 1. Exact qualified_name match
    let matches = filterByKind(symbols.filter((s) => s.qualified_name === queryNorm));
    // 2. Exact short name match
    if (matches.length === 0) {
      matches = filterByKind(symbols.filter((s) => s.name === queryNorm));
    }
    // 3. Suffix qualified match (e.g. "MyClass.method" matching "Namespace.MyClass.method")
    if (matches.length === 0) {
      matches = filterByKind(symbols.filter((s) => s.qualified_name.endsWith(`.${queryNorm}`)));
    }

    if (matches.length === 0) {
      const queryLower = queryNorm.toLowerCase();
      const suggestions = symbols
        .filter((s) => s.qualified_name.toLowerCase().includes(queryLower) || s.name.toLowerCase().includes(queryLower))
        .slice(0, 10)
        .map((s) => `${s.qualified_name} (${s.kind}, L${s.start_line})`);
      const available =
        suggestions.length > 0
          ? `Did you mean: ${suggestions.join(", ")}?`
          : symbols.length > 0
            ? `Available symbols: ${symbols.slice(0, 15).map((s) => `${s.qualified_name} (${s.kind})`).join(", ")}${symbols.length > 15 ? ", ..." : ""}`
            : "No symbols found in this file.";
      throw new Error(
        `Symbol "${args.symbol}"${kindFilter ? ` (kind=${kindFilter})` : ""} not found in ${this.displayPath(absFile)}. ${available}`,
      );
    }

    const index = (args.occurrence ?? 1) - 1;
    if (index < 0 || index >= matches.length) {
      const list = matches.map((m, i) => `#${i + 1} ${m.qualified_name} (${m.kind}, L${m.start_line}-${m.end_line})`).join("; ");
      throw new Error(`occurrence=${args.occurrence} out of range (found ${matches.length} matches: ${list})`);
    }

    const selected = matches[index]!;
    const { text: source } = await this.readSourceFile(absFile);
    const lines = splitLines(source);
    const includeDocs = args.include_docs ?? true;
    const contextLines = args.context_lines ?? 0;
    const maxBytes = Math.min(args.max_bytes ?? DEFAULT_READ_SYMBOL_BYTES, MAX_READ_SYMBOL_BYTES);

    const docStart = includeDocs ? expandLeadingDocs(lines, selected.start_line) : selected.start_line;
    const readStart = Math.max(1, docStart - contextLines);
    const readEnd = Math.min(lines.length, selected.end_line + contextLines);
    const formatted = formatNumberedLines(lines, readStart, readEnd, maxBytes);
    const rawSlice = lines.slice(readStart - 1, formatted.lastLine).join("\n");

    const otherMatches = matches
      .filter((_, i) => i !== index)
      .map((m) => ({
        qualified_name: m.qualified_name,
        kind: m.kind,
        start_line: m.start_line,
        end_line: m.end_line,
      }));

    return {
      file: this.displayPath(absFile),
      language,
      engine: "tree-sitter" as const,
      symbol: {
        name: selected.name,
        qualified_name: selected.qualified_name,
        kind: selected.kind,
        ...(selected.parent ? { parent: selected.parent } : {}),
        exported: selected.exported,
        ...(selected.signature ? { signature: selected.signature } : {}),
        start_line: selected.start_line,
        end_line: selected.end_line,
        start_col: selected.start_col,
        end_col: selected.end_col,
      },
      read_start_line: readStart,
      read_end_line: formatted.lastLine,
      total_file_lines: lines.length,
      truncated: formatted.truncated,
      code: rawSlice,
      numbered_code: formatted.text,
      ...(otherMatches.length > 0 ? { other_matches: otherMatches } : {}),
    };
  }

  // ---------- helper: resolve position on a line ----------

  private async resolvePositionInFile(
    absFile: string,
    line: number,
    column?: number,
    symbol?: string,
  ): Promise<{ offset: number; line: number; column: number; resolvedSymbol?: string; source: string }> {
    const { text: source } = await this.readSourceFile(absFile);
    const lines = splitLines(source);
    if (line < 1 || line > lines.length) {
      throw new Error(`line ${line} is out of range for ${this.displayPath(absFile)} (${lines.length} lines)`);
    }

    const lineText = lines[line - 1] ?? "";
    if (column !== undefined) {
      const offset = lineColToOffset(source, line, column);
      let resolvedSymbol = symbol;
      if (!resolvedSymbol) {
        const lang = detectLanguage(absFile);
        if (lang) {
          const hit = await this.treeSitter.withParsedTree(lang, source, (tree) =>
            extractIdentifierAtPosition(tree, line, column),
          );
          resolvedSymbol = hit?.name;
        }
      }
      return { offset, line, column, resolvedSymbol, source };
    }

    if (symbol) {
      const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const wordMatch = new RegExp(`\\b${escaped}\\b`).exec(lineText);
      const idx = wordMatch ? wordMatch.index : lineText.indexOf(symbol);
      if (idx >= 0) {
        const col = idx + 1;
        return { offset: lineColToOffset(source, line, col), line, column: col, resolvedSymbol: symbol, source };
      }
      throw new Error(`Symbol "${symbol}" was not found on line ${line} of ${this.displayPath(absFile)}`);
    }

    const lang = detectLanguage(absFile);
    if (lang) {
      const hit = await this.treeSitter.withParsedTree(lang, source, (tree) => extractIdentifierAtPosition(tree, line));
      if (hit) {
        return {
          offset: lineColToOffset(source, hit.line, hit.column),
          line: hit.line,
          column: hit.column,
          resolvedSymbol: hit.name,
          source,
        };
      }
    }

    const m = /[A-Za-z_$][A-Za-z0-9_$]*/.exec(lineText);
    const col = m ? m.index + 1 : 1;
    return { offset: lineColToOffset(source, line, col), line, column: col, resolvedSymbol: m?.[0], source };
  }

  private buildPreview(absFile: string, startLine: number, source?: ts.SourceFile): string | undefined {
    const maxLines = 4;
    try {
      if (source) {
        const offsets = source.getLineStarts();
        const end = Math.min(offsets.length, startLine + maxLines - 1);
        const lines: string[] = [];
        for (let i = startLine - 1; i < end; i++) {
          lines[i] = source.text.slice(offsets[i], Math.min(offsets[i]! + 1024, offsets[i + 1] ?? source.text.length)).trimEnd();
        }
        return formatNumberedLines(lines, startLine, end, 1024).text;
      }
      const st = fsSync.statSync(absFile);
      if (!st.isFile() || st.size > MAX_DECLARATION_FILE_BYTES) return undefined;
      const content = fsSync.readFileSync(absFile, "utf8");
      const lines = splitLines(content);
      const endLine = Math.min(lines.length, startLine + maxLines - 1);
      return formatNumberedLines(lines, startLine, endLine, 1024).text;
    } catch {
      return undefined;
    }
  }

  // ---------- 3. find_definition ----------

  async findDefinition(args: {
    path?: string;
    line?: number;
    column?: number;
    symbol?: string;
    include_external?: boolean;
    include_declaration_preview?: boolean;
    limit?: number;
  }) {
    if (args.line === undefined && !args.symbol) {
      throw new Error("Provide either `line` (with `path`) or `symbol` to find a definition.");
    }
    if (args.line !== undefined && !args.path) {
      throw new Error("`path` is required when `line` is provided.");
    }

    const absTarget = this.resolvePath(args.path);
    const stat = await fs.stat(absTarget);
    const includeExternal = args.include_external ?? true;
    const includePreview = args.include_declaration_preview ?? true;
    const limit = args.limit ?? 20;

    // Case A: Position-based definition lookup on a file
    if (args.line !== undefined) {
      if (!stat.isFile()) {
        throw new Error(`${this.displayPath(absTarget)} must be a file when \`line\` is provided.`);
      }
      const pos = await this.resolvePositionInFile(absTarget, args.line, args.column, args.symbol);

      // Primary path for TS/JS: real TypeScript Language Service
      if (isTsJsFile(absTarget)) {
        const project = await this.getOrCreateTsService(absTarget);
        if (project) {
          const ls = project.sync([absTarget]);
          const tsFile = project.resolveKnownFile(absTarget);
          const defAndSpan = ls.getDefinitionAndBoundSpan(tsFile, pos.offset);
          const rawDefs = defAndSpan?.definitions ?? [];
          const mapped: DefinitionLocation[] = [];
          const seen = new Set<string>();

          for (const d of rawDefs) {
            const defAbs = path.resolve(d.fileName);
            const external = isExternalPath(defAbs, this.workspaceDir, this.workspaceReal);
            if (external && !includeExternal) continue;
            const sf = ls.getProgram()?.getSourceFile(d.fileName);
            let start_line = 1;
            let start_col = 1;
            let end_line = 1;
            let end_col = 1;
            if (sf) {
              const s = sf.getLineAndCharacterOfPosition(d.textSpan.start);
              const e = sf.getLineAndCharacterOfPosition(d.textSpan.start + d.textSpan.length);
              start_line = s.line + 1;
              start_col = s.character + 1;
              end_line = e.line + 1;
              end_col = e.character + 1;
            } else {
              try {
                const text = fsSync.readFileSync(defAbs, "utf8");
                const s = offsetToLineCol(text, d.textSpan.start);
                const e = offsetToLineCol(text, d.textSpan.start + d.textSpan.length);
                start_line = s.line;
                start_col = s.column;
                end_line = e.line;
                end_col = e.column;
              } catch {
                // fallback 1:1
              }
            }
            const display = this.displayPath(defAbs);
            const dedupeKey = `${display}:${start_line}:${start_col}:${d.name}`;
            if (seen.has(dedupeKey)) continue;
            seen.add(dedupeKey);

            mapped.push({
              name: d.name || pos.resolvedSymbol || "",
              kind: d.kind,
              file: display,
              start_line,
              end_line,
              start_col,
              end_col,
              ...(d.containerName ? { container: d.containerName } : {}),
              is_external: external,
              ...(includePreview ? { preview: this.buildPreview(defAbs, start_line, sf) } : {}),
            });
          }

          // Prioritize workspace definitions over external node_modules/lib definitions
          mapped.sort((a, b) => Number(a.is_external) - Number(b.is_external));
          const truncated = project.truncated || mapped.length > limit;
          const sliced = mapped.slice(0, limit);
          return {
            query: {
              path: this.displayPath(absTarget),
              line: pos.line,
              column: pos.column,
              ...(args.symbol ? { symbol: args.symbol } : {}),
            },
            ...(pos.resolvedSymbol ? { resolved_symbol: pos.resolvedSymbol } : {}),
            engine: "typescript" as const,
            total_returned: sliced.length,
            truncated,
            definitions: sliced,
          };
        }
      }

      // Fallback / non-TS-JS path: Tree-sitter definition search for the identifier at position
      const symbolName = pos.resolvedSymbol ?? args.symbol;
      if (!symbolName) {
        return {
          query: { path: this.displayPath(absTarget), line: pos.line, column: pos.column },
          engine: "tree-sitter" as const,
          total_returned: 0,
          truncated: false,
          definitions: [] as DefinitionLocation[],
        };
      }
      return this.findDefinitionByNameTreeSitter(symbolName, absTarget, {
        includePreview,
        limit,
        query: { path: this.displayPath(absTarget), line: pos.line, column: pos.column, ...(args.symbol ? { symbol: args.symbol } : {}) },
      });
    }

    // Case B: Symbol-name-only lookup (`symbol` without `line`)
    const symbolQuery = normalizeSymbolQuery(args.symbol!);
    const shortName = symbolQuery.includes(".") ? symbolQuery.slice(symbolQuery.lastIndexOf(".") + 1) : symbolQuery;

    // Try TS Language Service NavigateTo if targeting a TS/JS file or a directory with TS/JS files
    const tryTs = stat.isFile() ? isTsJsFile(absTarget) : true;
    if (tryTs) {
      const project = await this.getOrCreateTsService(absTarget);
      if (project) {
        const ls = project.sync(stat.isFile() ? [absTarget] : []);
        const navItems = ls.getNavigateToItems(shortName, limit * 3, stat.isFile() ? project.resolveKnownFile(absTarget) : undefined);
        const mapped: DefinitionLocation[] = [];
        const seen = new Set<string>();

        for (const item of navItems) {
          const fullName = item.containerName ? `${item.containerName}.${item.name}` : item.name;
          const exact =
            item.name === symbolQuery ||
            fullName === symbolQuery ||
            (symbolQuery.includes(".") && fullName.endsWith(`.${symbolQuery}`));
          if (!exact) continue;

          const defAbs = path.resolve(item.fileName);
          if (stat.isDirectory() && !isInsideDir(defAbs, absTarget) && !isInsideDir(realpathSafe(defAbs), realpathSafe(absTarget))) {
            continue;
          }
          const external = isExternalPath(defAbs, this.workspaceDir, this.workspaceReal);
          if (external && !includeExternal) continue;

          const sf = ls.getProgram()?.getSourceFile(item.fileName);
          if (!sf) continue;
          const s = sf.getLineAndCharacterOfPosition(item.textSpan.start);
          const e = sf.getLineAndCharacterOfPosition(item.textSpan.start + item.textSpan.length);
          const display = this.displayPath(defAbs);
          const dedupeKey = `${display}:${s.line + 1}:${s.character + 1}:${item.name}`;
          if (seen.has(dedupeKey)) continue;
          seen.add(dedupeKey);

          mapped.push({
            name: item.name,
            kind: item.kind,
            file: display,
            start_line: s.line + 1,
            end_line: e.line + 1,
            start_col: s.character + 1,
            end_col: e.character + 1,
            ...(item.containerName ? { container: item.containerName } : {}),
            is_external: external,
            ...(includePreview ? { preview: this.buildPreview(defAbs, s.line + 1, sf) } : {}),
          });
        }

        if (mapped.length > 0) {
          mapped.sort((a, b) => Number(a.is_external) - Number(b.is_external));
          const truncated = project.truncated || mapped.length > limit;
          const sliced = mapped.slice(0, limit);
          return {
            query: { ...(args.path ? { path: this.displayPath(absTarget) } : {}), symbol: args.symbol },
            resolved_symbol: symbolQuery,
            engine: "typescript" as const,
            total_returned: sliced.length,
            truncated,
            definitions: sliced,
          };
        }
      }
    }

    // Fallback / non-TS-JS: Tree-sitter symbol search
    return this.findDefinitionByNameTreeSitter(symbolQuery, absTarget, {
      includePreview,
      limit,
      query: { ...(args.path ? { path: this.displayPath(absTarget) } : {}), symbol: args.symbol },
    });
  }

  private async findDefinitionByNameTreeSitter(
    symbolQuery: string,
    absTarget: string,
    opts: {
      includePreview: boolean;
      limit: number;
      query: { path?: string; line?: number; column?: number; symbol?: string };
    },
  ) {
    const stat = await fs.stat(absTarget);
    const shortName = symbolQuery.includes(".") ? symbolQuery.slice(symbolQuery.lastIndexOf(".") + 1) : symbolQuery;
    const searchRoot = stat.isDirectory()
      ? absTarget
      : isInsideDir(absTarget, this.workspaceDir) || isInsideDir(realpathSafe(absTarget), this.workspaceReal)
        ? this.workspaceDir
        : path.dirname(absTarget);

    const candidateFiles: string[] = [];
    if (stat.isFile()) {
      candidateFiles.push(absTarget);
    }
    const discovered = await discoverSupportedFiles(searchRoot, {
      maxDepth: 8,
      maxFiles: this.maxScanFiles,
      timeBudgetMs: this.operationTimeBudgetMs,
      onlyContaining: shortName,
    });
    for (const f of discovered.files) {
      if (f !== absTarget) candidateFiles.push(f);
    }

    const definitions: DefinitionLocation[] = [];
    const seen = new Set<string>();
    let truncated = discovered.truncated;
    const deadline = Date.now() + this.operationTimeBudgetMs;

    for (const file of candidateFiles) {
      if (Date.now() > deadline) {
        truncated = true;
        break;
      }
      try {
        const { symbols } = await this.getFileSymbols(file);
        for (const sym of symbols) {
          const matched =
            sym.qualified_name === symbolQuery ||
            sym.name === symbolQuery ||
            (symbolQuery.includes(".") && sym.qualified_name.endsWith(`.${symbolQuery}`));
          if (!matched) continue;
          const dedupeKey = `${sym.file}:${sym.start_line}:${sym.start_col}:${sym.qualified_name}`;
          if (seen.has(dedupeKey)) continue;
          seen.add(dedupeKey);
          if (definitions.length >= opts.limit) {
            truncated = true;
            break;
          }
          definitions.push({
            name: sym.name,
            kind: sym.kind,
            file: sym.file,
            start_line: sym.start_line,
            end_line: sym.end_line,
            start_col: sym.start_col,
            end_col: sym.end_col,
            ...(sym.parent ? { container: sym.parent } : {}),
            is_external: isExternalPath(file, this.workspaceDir, this.workspaceReal),
            ...(opts.includePreview ? { preview: this.buildPreview(file, sym.start_line) } : {}),
          });
        }
        if (definitions.length >= opts.limit) break;
      } catch {
        // skip unreadable/oversized
      }
    }

    return {
      query: opts.query,
      resolved_symbol: symbolQuery,
      engine: "tree-sitter" as const,
      total_returned: definitions.length,
      truncated,
      definitions,
    };
  }

  // ---------- 4. find_references ----------

  async findReferences(args: {
    path?: string;
    line?: number;
    column?: number;
    symbol?: string;
    include_declarations?: boolean;
    limit?: number;
  }) {
    if (args.line === undefined && !args.symbol) {
      throw new Error("Provide either `line` (with `path`) or `symbol` to find references.");
    }
    if (args.line !== undefined && !args.path) {
      throw new Error("`path` is required when `line` is provided.");
    }

    const absTarget = this.resolvePath(args.path);
    const stat = await fs.stat(absTarget);
    const includeDeclarations = args.include_declarations ?? true;
    const limit = args.limit ?? 100;

    // Position-based reference lookup
    if (args.line !== undefined) {
      if (!stat.isFile()) {
        throw new Error(`${this.displayPath(absTarget)} must be a file when \`line\` is provided.`);
      }
      const pos = await this.resolvePositionInFile(absTarget, args.line, args.column, args.symbol);

      if (isTsJsFile(absTarget)) {
        const project = await this.getOrCreateTsService(absTarget);
        if (project) {
          const tsRefs = this.collectTsReferences(project, absTarget, pos.offset, includeDeclarations, limit);
          return {
            query: {
              path: this.displayPath(absTarget),
              line: pos.line,
              column: pos.column,
              ...(args.symbol ? { symbol: args.symbol } : {}),
            },
            ...(pos.resolvedSymbol ? { resolved_symbol: pos.resolvedSymbol } : {}),
            engine: "typescript" as const,
            accuracy: "semantic" as const,
            total_found: tsRefs.totalFound,
            total_returned: tsRefs.references.length,
            truncated: tsRefs.truncated,
            references: tsRefs.references,
          };
        }
      }

      const symName = pos.resolvedSymbol ?? args.symbol;
      if (!symName) {
        return {
          query: { path: this.displayPath(absTarget), line: pos.line, column: pos.column },
          engine: "tree-sitter" as const,
          accuracy: "syntactic" as const,
          total_found: 0,
          total_returned: 0,
          truncated: false,
          references: [] as ReferenceLocation[],
        };
      }
      const searchRoot =
        isInsideDir(absTarget, this.workspaceDir) || isInsideDir(realpathSafe(absTarget), this.workspaceReal)
          ? this.workspaceDir
          : path.dirname(absTarget);
      return this.findReferencesTreeSitter(symName, searchRoot, {
        includeDeclarations,
        limit,
        query: { path: this.displayPath(absTarget), line: pos.line, column: pos.column, ...(args.symbol ? { symbol: args.symbol } : {}) },
      });
    }

    // Symbol-name-only reference lookup: first try resolving definition via TS LS, then semantic findReferences!
    const symbolQuery = normalizeSymbolQuery(args.symbol!);
    const shortName = symbolQuery.includes(".") ? symbolQuery.slice(symbolQuery.lastIndexOf(".") + 1) : symbolQuery;

    const defResult = await this.findDefinition({
      path: args.path,
      symbol: symbolQuery,
      include_external: false,
      include_declaration_preview: false,
      limit: 5,
    });

    if (defResult.engine === "typescript" && defResult.definitions.length > 0) {
      const primary = defResult.definitions[0]!;
      const primaryAbs = this.resolvePath(primary.file);
      const project = await this.getOrCreateTsService(primaryAbs);
      if (project) {
        const { text: src } = await this.readSourceFile(primaryAbs);
        const offset = lineColToOffset(src, primary.start_line, primary.start_col);
        const tsRefs = this.collectTsReferences(
          project,
          primaryAbs,
          offset,
          includeDeclarations,
          limit,
          stat.isDirectory() ? absTarget : undefined,
        );
        return {
          query: { ...(args.path ? { path: this.displayPath(absTarget) } : {}), symbol: args.symbol },
          resolved_symbol: symbolQuery,
          engine: "typescript" as const,
          accuracy: "semantic" as const,
          total_found: tsRefs.totalFound,
          total_returned: tsRefs.references.length,
          truncated: tsRefs.truncated,
          references: tsRefs.references,
        };
      }
    }

    // Fallback: Tree-sitter AST identifier search (excludes comments & string literals)
    const searchRoot = stat.isDirectory() ? absTarget : path.dirname(absTarget);
    return this.findReferencesTreeSitter(shortName, searchRoot, {
      singleFile: stat.isFile() ? absTarget : undefined,
      includeDeclarations,
      limit,
      query: { ...(args.path ? { path: this.displayPath(absTarget) } : {}), symbol: args.symbol },
    });
  }

  private collectTsReferences(
    project: TsProjectService,
    absFile: string,
    offset: number,
    includeDeclarations: boolean,
    limit: number,
    scopeDir?: string,
  ): { references: ReferenceLocation[]; totalFound: number; truncated: boolean } {
    const ls = project.sync([absFile]);
    const tsFile = project.resolveKnownFile(absFile);
    const groups = ls.findReferences(tsFile, offset) ?? [];
    const program = ls.getProgram();

    const all: ReferenceLocation[] = [];
    const seen = new Set<string>();
    const lineCache = new Map<string, string[]>();
    const scopeReal = scopeDir ? realpathSafe(scopeDir) : undefined;

    for (const group of groups) {
      for (const ref of group.references) {
        const isDef = ref.isDefinition === true;
        if (!includeDeclarations && isDef) continue;

        const refAbs = path.resolve(ref.fileName);
        if (isExternalPath(refAbs, this.workspaceDir, this.workspaceReal)) continue;
        if (scopeDir && !isInsideDir(refAbs, scopeDir) && (!scopeReal || !isInsideDir(realpathSafe(refAbs), scopeReal))) {
          continue;
        }

        const sf = program?.getSourceFile(ref.fileName);
        let line = 1;
        let column = 1;
        let end_line = 1;
        let end_col = 1;
        let line_text = "";

        if (sf) {
          const s = sf.getLineAndCharacterOfPosition(ref.textSpan.start);
          const e = sf.getLineAndCharacterOfPosition(ref.textSpan.start + ref.textSpan.length);
          line = s.line + 1;
          column = s.character + 1;
          end_line = e.line + 1;
          end_col = e.character + 1;
          let cachedLines = lineCache.get(ref.fileName);
          if (!cachedLines) {
            cachedLines = splitLines(sf.text);
            lineCache.set(ref.fileName, cachedLines);
          }
          line_text = cachedLines[line - 1]?.trimEnd() ?? "";
        }

        const display = this.displayPath(refAbs);
        const dedupeKey = `${display}:${line}:${column}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);

        all.push({
          file: display,
          line,
          column,
          end_line,
          end_col,
          is_definition: isDef,
          is_write: ref.isWriteAccess === true,
          line_text,
        });
      }
    }

    all.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column);
    const truncated = project.truncated || all.length > limit;
    return {
      references: all.slice(0, limit),
      totalFound: all.length,
      truncated,
    };
  }

  private async findReferencesTreeSitter(
    symbolName: string,
    searchRoot: string,
    opts: {
      singleFile?: string;
      includeDeclarations: boolean;
      limit: number;
      query: { path?: string; line?: number; column?: number; symbol?: string };
    },
  ) {
    let files: string[];
    let truncated = false;
    if (opts.singleFile) {
      files = [opts.singleFile];
    } else {
      const discovered = await discoverSupportedFiles(searchRoot, {
        maxDepth: 8,
        maxFiles: this.maxScanFiles,
        timeBudgetMs: Math.floor(this.operationTimeBudgetMs / 2),
        onlyContaining: symbolName,
      });
      files = discovered.files;
      truncated = discovered.truncated;
    }

    const refs: ReferenceLocation[] = [];
    let totalFound = 0;
    const deadline = Date.now() + this.operationTimeBudgetMs;

    for (const file of files) {
      if (Date.now() > deadline) {
        truncated = true;
        break;
      }
      const lang = detectLanguage(file);
      if (!lang) continue;
      try {
        const { text: source } = await this.readSourceFile(file);
        if (!source.includes(symbolName)) continue;
        const { symbols } = await this.getFileSymbols(file);
        const declLines = new Set(symbols.filter((s) => s.name === symbolName).map((s) => s.start_line));
        const display = this.displayPath(file);
        const fileRefs = await this.treeSitter.withParsedTree(lang, source, (tree) =>
          collectIdentifierReferencesInTree(tree, source, symbolName, display, declLines),
        );
        for (const r of fileRefs) {
          if (!opts.includeDeclarations && r.is_definition) continue;
          totalFound++;
          if (refs.length < opts.limit) {
            refs.push(r);
          } else {
            truncated = true;
          }
        }
      } catch {
        // skip unreadable/oversized
      }
    }

    return {
      query: opts.query,
      resolved_symbol: symbolName,
      engine: "tree-sitter" as const,
      accuracy: "syntactic" as const,
      total_found: totalFound,
      total_returned: refs.length,
      truncated,
      references: refs,
    };
  }

  // ---------- 5. get_diagnostics ----------

  async getDiagnostics(args: {
    path?: string;
    severity?: "all" | "error" | "warning";
    include_suggestions?: boolean;
    max_depth?: number;
    limit?: number;
  }) {
    const absTarget = this.resolvePath(args.path);
    const stat = await fs.stat(absTarget);
    const severityFilter = args.severity ?? "all";
    const includeSuggestions = args.include_suggestions ?? false;
    const maxDepth = args.max_depth ?? 6;
    const limit = args.limit ?? 100;
    const deadline = Date.now() + this.operationTimeBudgetMs;

    const enginesUsed = new Set<"typescript" | "tree-sitter">();
    const allDiags: DiagnosticItem[] = [];
    let filesChecked = 0;
    let truncated = false;
    let truncationReason: string | undefined;

    const matchesSeverity = (sev: "error" | "warning" | "info"): boolean => {
      if (severityFilter === "error") return sev === "error";
      if (severityFilter === "warning") return sev === "warning";
      return true;
    };

    const tsFiles: string[] = [];
    const otherFiles: string[] = [];

    if (stat.isFile()) {
      if (isTsJsFile(absTarget)) {
        tsFiles.push(absTarget);
      } else if (detectLanguage(absTarget)) {
        otherFiles.push(absTarget);
      } else {
        throw new Error(`Unsupported file type for diagnostics: ${path.basename(absTarget)}`);
      }
    } else if (stat.isDirectory()) {
      const discovered = await discoverSupportedFiles(absTarget, {
        maxDepth,
        maxFiles: this.maxScanFiles,
        timeBudgetMs: Math.floor(this.operationTimeBudgetMs / 3),
      });
      if (discovered.truncated) {
        truncated = true;
        truncationReason = discovered.reason;
      }
      for (const f of discovered.files) {
        if (isTsJsFile(f)) tsFiles.push(f);
        else otherFiles.push(f);
      }
    } else {
      throw new Error(`${this.displayPath(absTarget)} is neither a file nor a directory`);
    }

    // 1. TypeScript Language Service diagnostics for TS/JS files (grouped by project service)
    if (tsFiles.length > 0) {
      enginesUsed.add("typescript");
      const serviceToFiles = new Map<string, string[]>();
      const configs = new Map<string, string | undefined>();
      const refreshed = new Set<TsProjectService>();
      for (const f of tsFiles) {
        const svc = await this.getOrCreateTsService(f, configs, refreshed);
        if (!svc) continue;
        let bucket = serviceToFiles.get(svc.key);
        if (!bucket) {
          bucket = [];
          serviceToFiles.set(svc.key, bucket);
        }
        bucket.push(f);
      }

      const lineCache = new Map<string, string[]>();

      for (const [key, bucket] of serviceToFiles) {
        if (Date.now() > deadline) {
          truncated = true;
          truncationReason = "time_budget";
          break;
        }
        const project = this.tsServices.get(key) ?? await this.getOrCreateTsService(bucket[0]!, configs);
        if (!project) continue;
        const ls = project.sync(bucket);
        if (project.truncated) {
          truncated = true;
          truncationReason ??= "project_limit";
        }
        for (const f of bucket) {
          if (Date.now() > deadline) {
            truncated = true;
            truncationReason = "time_budget";
            break;
          }
          if (!project.hasFile(f)) continue;
          const tsFile = project.resolveKnownFile(f);
          filesChecked++;
          const raw: ts.Diagnostic[] = [
            ...ls.getSyntacticDiagnostics(tsFile),
            ...ls.getSemanticDiagnostics(tsFile),
            ...(includeSuggestions ? ls.getSuggestionDiagnostics(tsFile) : []),
          ];

          for (const d of raw) {
            const sev: "error" | "warning" | "info" =
              d.category === ts.DiagnosticCategory.Error
                ? "error"
                : d.category === ts.DiagnosticCategory.Warning
                  ? "warning"
                  : "info";
            if (!matchesSeverity(sev)) continue;
            if (!includeSuggestions && sev === "info") continue;

            const sf = d.file;
            const startPos = d.start ?? 0;
            const endPos = startPos + (d.length ?? 0);
            let line = 1;
            let column = 1;
            let end_line = 1;
            let end_col = 1;
            let line_text: string | undefined;

            if (sf) {
              const s = sf.getLineAndCharacterOfPosition(startPos);
              const e = sf.getLineAndCharacterOfPosition(endPos);
              line = s.line + 1;
              column = s.character + 1;
              end_line = e.line + 1;
              end_col = e.character + 1;
              let lines = lineCache.get(sf.fileName);
              if (!lines) {
                lines = splitLines(sf.text);
                lineCache.set(sf.fileName, lines);
              }
              line_text = lines[line - 1]?.trimEnd();
            }

            const diagFile = sf ? this.displayPath(path.resolve(sf.fileName)) : this.displayPath(f);
            allDiags.push({
              file: diagFile,
              line,
              column,
              end_line,
              end_col,
              severity: sev,
              code: `TS${d.code}`,
              source: "typescript",
              message: ts.flattenDiagnosticMessageText(d.messageText, "\n"),
              ...(line_text !== undefined ? { line_text } : {}),
            });
          }
        }
      }
    }

    // 2. Tree-sitter syntax diagnostics for non-TS/JS files
    if (otherFiles.length > 0) {
      enginesUsed.add("tree-sitter");
      for (const f of otherFiles) {
        if (Date.now() > deadline) {
          truncated = true;
          truncationReason = "time_budget";
          break;
        }
        const lang = detectLanguage(f);
        if (!lang) continue;
        try {
          const { text: source } = await this.readSourceFile(f);
          filesChecked++;
          const display = this.displayPath(f);
          const syntaxDiags = await this.treeSitter.withParsedTree(lang, source, (tree) =>
            collectTreeSitterDiagnostics(tree, source, display),
          );
          for (const d of syntaxDiags) {
            if (matchesSeverity(d.severity)) allDiags.push(d);
          }
        } catch {
          // skip unreadable/oversized
        }
      }
    }

    // Sort: errors first, then warnings, then info, then by file & line
    const sevOrder = { error: 0, warning: 1, info: 2 };
    allDiags.sort(
      (a, b) =>
        sevOrder[a.severity] - sevOrder[b.severity] ||
        a.file.localeCompare(b.file) ||
        a.line - b.line ||
        a.column - b.column,
    );

    let errorCount = 0;
    let warningCount = 0;
    let infoCount = 0;
    for (const d of allDiags) {
      if (d.severity === "error") errorCount++;
      else if (d.severity === "warning") warningCount++;
      else infoCount++;
    }

    if (allDiags.length > limit) {
      truncated = true;
      truncationReason = "limit";
    }
    const sliced = allDiags.slice(0, limit);

    return {
      target: this.displayPath(absTarget),
      is_directory: stat.isDirectory(),
      engines: [...enginesUsed],
      files_checked: filesChecked,
      error_count: errorCount,
      warning_count: warningCount,
      info_count: infoCount,
      total_returned: sliced.length,
      truncated,
      ...(truncationReason ? { truncation_reason: truncationReason } : {}),
      diagnostics: sliced,
    };
  }
}

// ---------- human-readable text formatters ----------

function formatListSymbolsText(res: Awaited<ReturnType<IntelligenceEngine["listSymbols"]>>): string {
  const scope = res.is_directory ? `${res.files_scanned} files scanned` : ("language" in res ? res.language : "file");
  const header = `${res.target} (${scope}, ${res.total_returned} symbol${res.total_returned === 1 ? "" : "s"}${res.truncated ? `, truncated: ${res.truncation_reason}` : ""})`;
  if (res.symbols.length === 0) return `${header}\n(no symbols found)`;

  const lines: string[] = [header];
  let currentFile = "";
  for (const s of res.symbols) {
    if (res.is_directory && s.file !== currentFile) {
      currentFile = s.file;
      lines.push(`\n=== ${currentFile} ===`);
    }
    const exp = s.exported ? "export " : "";
    const sig = s.signature ? ` — ${s.signature}` : "";
    lines.push(`L${s.start_line}-${s.end_line} [${exp}${s.kind}] ${s.qualified_name}${sig}`);
  }
  return clipTextOutput(lines.join("\n"));
}

function formatReadSymbolText(res: Awaited<ReturnType<IntelligenceEngine["readSymbol"]>>): string {
  const s = res.symbol;
  const header = `${res.file}:${res.read_start_line}-${res.read_end_line} (${s.exported ? "export " : ""}${s.kind} ${s.qualified_name}, lines ${s.start_line}-${s.end_line} of ${res.total_file_lines})`;
  const parts = [header, res.numbered_code];
  if (res.truncated) {
    parts.push(`[output truncated at line ${res.read_end_line}; use read_file with start_line=${res.read_end_line + 1} for more]`);
  }
  if (res.other_matches && res.other_matches.length > 0) {
    const others = res.other_matches
      .map((m, i) => `#${i + 2} ${m.qualified_name} (${m.kind}, L${m.start_line}-${m.end_line})`)
      .join(", ");
    parts.push(`[other matching symbols in file: ${others}; pass occurrence=N or kind=... to select]`);
  }
  return clipTextOutput(parts.join("\n"));
}

function formatDefinitionsText(res: Awaited<ReturnType<IntelligenceEngine["findDefinition"]>>): string {
  const label = res.resolved_symbol ? `"${res.resolved_symbol}"` : "symbol";
  const header = `Definitions for ${label} [${res.engine}] (${res.total_returned} found${res.truncated ? ", truncated" : ""})`;
  if (res.definitions.length === 0) return `${header}\n(no definitions found)`;

  const blocks = [header];
  for (const d of res.definitions) {
    const ext = d.is_external ? " [external]" : "";
    const container = d.container ? `${d.container}.` : "";
    let block = `${d.file}:${d.start_line}:${d.start_col} [${d.kind}] ${container}${d.name}${ext}`;
    if (d.preview) block += `\n${d.preview}`;
    blocks.push(block);
  }
  return clipTextOutput(blocks.join("\n\n"));
}

function formatReferencesText(res: Awaited<ReturnType<IntelligenceEngine["findReferences"]>>): string {
  const label = res.resolved_symbol ? `"${res.resolved_symbol}"` : "symbol";
  const header = `References for ${label} [${res.engine}/${res.accuracy}] (${res.total_returned} of ${res.total_found}${res.truncated ? ", truncated" : ""})`;
  if (res.references.length === 0) return `${header}\n(no references found)`;

  const lines = [header];
  let currentFile = "";
  for (const r of res.references) {
    if (r.file !== currentFile) {
      currentFile = r.file;
      lines.push(`\n=== ${currentFile} ===`);
    }
    const tags: string[] = [];
    if (r.is_definition) tags.push("def");
    if (r.is_write && !r.is_definition) tags.push("write");
    const tagStr = tags.length > 0 ? ` [${tags.join(",")}]` : "";
    lines.push(`${r.line}:${r.column}${tagStr}\t${r.line_text}`);
  }
  return clipTextOutput(lines.join("\n"));
}

function formatDiagnosticsText(res: Awaited<ReturnType<IntelligenceEngine["getDiagnostics"]>>): string {
  const engines = res.engines.length > 0 ? res.engines.join("+") : "none";
  const header = `Diagnostics for ${res.target} [${engines}] (${res.files_checked} file${res.files_checked === 1 ? "" : "s"} checked: ${res.error_count} error${res.error_count === 1 ? "" : "s"}, ${res.warning_count} warning${res.warning_count === 1 ? "" : "s"}${res.info_count > 0 ? `, ${res.info_count} info` : ""}${res.truncated ? `, truncated: ${res.truncation_reason}` : ""})`;
  if (res.diagnostics.length === 0) return `${header}\n(no diagnostics)`;

  const lines = [header];
  for (const d of res.diagnostics) {
    const code = d.code ? ` ${d.code}` : "";
    lines.push(`${d.file}:${d.line}:${d.column} [${d.severity}${code}] (${d.source}) ${d.message}`);
    if (d.line_text !== undefined) {
      lines.push(`  > ${d.line_text}`);
    }
  }
  return clipTextOutput(lines.join("\n"));
}

// ---------- MCP tool registration ----------

const symbolKindEnum = z.enum(SYMBOL_KINDS);

const extractedSymbolSchema = z.object({
  name: z.string(),
  qualified_name: z.string(),
  kind: symbolKindEnum,
  file: z.string(),
  start_line: z.number().int(),
  end_line: z.number().int(),
  start_col: z.number().int(),
  end_col: z.number().int(),
  exported: z.boolean(),
  parent: z.string().optional(),
  signature: z.string().optional(),
  language: z.string(),
});

function okResult(textValue: string, structuredContent: Record<string, unknown>): CallToolResult {
  return {
    content: [{ type: "text", text: textValue }],
    structuredContent,
  };
}

function errResult(err: unknown): CallToolResult {
  return {
    content: [{ type: "text", text: errorMessage(err) }],
    isError: true,
  };
}

export interface IntelligenceRegistrar {
  (server: McpServer): void;
  engine: IntelligenceEngine;
  dispose: () => void;
}

export function createIntelligenceRegistrar(opts: IntelligenceOptions): IntelligenceRegistrar {
  const engine = new IntelligenceEngine(opts);

  // 1. list_symbols
  const listSymbolsConfig = {
    title: "List symbols",
    description:
      "Extract structural symbols (functions, classes, methods, interfaces, types, enums, constants, etc.) from a file or directory using Tree-sitter. " +
      "Supports TS/TSX/JS/JSX, Python, Go, Rust, Java, C/C++, C#, Ruby, PHP, Bash, and CSS. Use this before read_symbol to navigate large files cheaply.",
    inputSchema: {
      path: z.string().min(1).describe(`File or directory path (absolute, or relative to ${opts.workspaceDir})`),
      kinds: z.array(symbolKindEnum).optional().describe("Filter by symbol kinds (e.g. ['function', 'class', 'interface'])"),
      query: z.string().optional().describe("Case-insensitive substring filter on symbol name or qualified name"),
      exported_only: z.boolean().optional().describe("Return only exported/public symbols (default false)"),
      include_children: z.boolean().optional().describe("Include nested members like class methods/properties (default true)"),
      max_depth: z.number().int().min(1).max(20).optional().describe("Max directory depth when path is a directory (default 4)"),
      limit: z.number().int().min(1).max(500).optional().describe("Max symbols to return (default 200)"),
    },
    outputSchema: {
      target: z.string(),
      is_directory: z.boolean(),
      language: z.string().optional(),
      engine: z.literal("tree-sitter"),
      total_returned: z.number().int(),
      files_scanned: z.number().int(),
      truncated: z.boolean(),
      truncation_reason: z.string().optional(),
      symbols: z.array(extractedSymbolSchema),
    },
    annotations: { readOnlyHint: true },
  };
  const listSymbolsHandler = async (args: {
    path: string;
    kinds?: SymbolKind[];
    query?: string;
    exported_only?: boolean;
    include_children?: boolean;
    max_depth?: number;
    limit?: number;
  }) => {
    try {
      const res = await engine.listSymbols(args);
      return okResult(formatListSymbolsText(res), res);
    } catch (err) {
      return errResult(err);
    }
  };

  // 2. read_symbol
  const readSymbolConfig = {
    title: "Read symbol",
    description:
      "Read the exact source lines of a named symbol (function, class, method, interface, type, etc.) from a file using Tree-sitter, " +
      "including leading doc comments/decorators by default. Supports qualified names like 'ClassName.methodName'.",
    inputSchema: {
      path: z.string().min(1).describe(`File path (absolute, or relative to ${opts.workspaceDir})`),
      symbol: z.string().min(1).describe("Symbol name or qualified name (e.g. 'createApp', 'HeadTail.render')"),
      kind: symbolKindEnum.optional().describe("Optional symbol kind to disambiguate same-named symbols"),
      occurrence: z.number().int().min(1).optional().describe("1-based occurrence index if multiple matches exist (default 1)"),
      include_docs: z.boolean().optional().describe("Include immediately preceding doc comments and decorators (default true)"),
      context_lines: z.number().int().min(0).max(50).optional().describe("Extra lines before and after the symbol (default 0)"),
      max_bytes: z
        .number()
        .int()
        .min(1024)
        .max(MAX_READ_SYMBOL_BYTES)
        .optional()
        .describe(`Max bytes of source returned (default ${DEFAULT_READ_SYMBOL_BYTES}, max ${MAX_READ_SYMBOL_BYTES})`),
    },
    outputSchema: {
      file: z.string(),
      language: z.string(),
      engine: z.literal("tree-sitter"),
      symbol: z.object({
        name: z.string(),
        qualified_name: z.string(),
        kind: symbolKindEnum,
        parent: z.string().optional(),
        exported: z.boolean(),
        signature: z.string().optional(),
        start_line: z.number().int(),
        end_line: z.number().int(),
        start_col: z.number().int(),
        end_col: z.number().int(),
      }),
      read_start_line: z.number().int(),
      read_end_line: z.number().int(),
      total_file_lines: z.number().int(),
      truncated: z.boolean(),
      code: z.string(),
      other_matches: z
        .array(
          z.object({
            qualified_name: z.string(),
            kind: symbolKindEnum,
            start_line: z.number().int(),
            end_line: z.number().int(),
          }),
        )
        .optional(),
    },
    annotations: { readOnlyHint: true },
  };
  const readSymbolHandler = async (args: {
    path: string;
    symbol: string;
    kind?: SymbolKind;
    occurrence?: number;
    include_docs?: boolean;
    context_lines?: number;
    max_bytes?: number;
  }) => {
    try {
      const res = await engine.readSymbol(args);
      const { numbered_code: _unused, ...structured } = res;
      return okResult(formatReadSymbolText(res), structured);
    } catch (err) {
      return errResult(err);
    }
  };

  // 3. find_definition
  const findDefinitionConfig = {
    title: "Find definition",
    description:
      "Locate the definition(s) of a symbol by cursor position (path + line + optional column/symbol) or by symbol name. " +
      "Uses the real TypeScript Language Service for TS/JS projects (resolving imports, types, overloads, and class members) and falls back to Tree-sitter AST lookup for other languages.",
    inputSchema: {
      path: z.string().optional().describe(`File path (required with line) or directory scope (default ${opts.workspaceDir})`),
      line: z.number().int().min(1).optional().describe("1-based line number of the symbol usage"),
      column: z.number().int().min(1).optional().describe("1-based column number (optional if symbol is given on that line)"),
      symbol: z.string().optional().describe("Symbol name (required if line is omitted; optional with line to pinpoint column)"),
      include_external: z.boolean().optional().describe("Include definitions in node_modules / stdlib .d.ts files (default true)"),
      include_declaration_preview: z.boolean().optional().describe("Include a short numbered snippet around each definition (default true)"),
      limit: z.number().int().min(1).max(100).optional().describe("Max definitions to return (default 20)"),
    },
    outputSchema: {
      query: z.object({
        path: z.string().optional(),
        line: z.number().int().optional(),
        column: z.number().int().optional(),
        symbol: z.string().optional(),
      }),
      resolved_symbol: z.string().optional(),
      engine: z.enum(["typescript", "tree-sitter"]),
      total_returned: z.number().int(),
      truncated: z.boolean(),
      definitions: z.array(
        z.object({
          name: z.string(),
          kind: z.string(),
          file: z.string(),
          start_line: z.number().int(),
          end_line: z.number().int(),
          start_col: z.number().int(),
          end_col: z.number().int(),
          container: z.string().optional(),
          is_external: z.boolean(),
          preview: z.string().optional(),
        }),
      ),
    },
    annotations: { readOnlyHint: true },
  };
  const findDefinitionHandler = async (args: {
    path?: string;
    line?: number;
    column?: number;
    symbol?: string;
    include_external?: boolean;
    include_declaration_preview?: boolean;
    limit?: number;
  }) => {
    try {
      const res = await engine.findDefinition(args);
      return okResult(formatDefinitionsText(res), res);
    } catch (err) {
      return errResult(err);
    }
  };

  // 4. find_references
  const findReferencesConfig = {
    title: "Find references",
    description:
      "Find all references to a symbol across the workspace by cursor position (path + line + optional column/symbol) or by symbol name. " +
      "Uses the real TypeScript Language Service for semantic references in TS/JS (distinguishing unrelated same-named properties/methods and marking writes/definitions), " +
      "and Tree-sitter AST identifier matching (excluding comments/strings) for other languages.",
    inputSchema: {
      path: z.string().optional().describe(`File path (required with line) or directory scope (default ${opts.workspaceDir})`),
      line: z.number().int().min(1).optional().describe("1-based line number of the symbol"),
      column: z.number().int().min(1).optional().describe("1-based column number (optional if symbol is given on that line)"),
      symbol: z.string().optional().describe("Symbol name (required if line is omitted; optional with line to pinpoint column)"),
      include_declarations: z.boolean().optional().describe("Include declaration/definition sites in results (default true)"),
      limit: z.number().int().min(1).max(500).optional().describe("Max references to return (default 100)"),
    },
    outputSchema: {
      query: z.object({
        path: z.string().optional(),
        line: z.number().int().optional(),
        column: z.number().int().optional(),
        symbol: z.string().optional(),
      }),
      resolved_symbol: z.string().optional(),
      engine: z.enum(["typescript", "tree-sitter"]),
      accuracy: z.enum(["semantic", "syntactic"]),
      total_found: z.number().int(),
      total_returned: z.number().int(),
      truncated: z.boolean(),
      references: z.array(
        z.object({
          file: z.string(),
          line: z.number().int(),
          column: z.number().int(),
          end_line: z.number().int(),
          end_col: z.number().int(),
          is_definition: z.boolean(),
          is_write: z.boolean(),
          line_text: z.string(),
        }),
      ),
    },
    annotations: { readOnlyHint: true },
  };
  const findReferencesHandler = async (args: {
    path?: string;
    line?: number;
    column?: number;
    symbol?: string;
    include_declarations?: boolean;
    limit?: number;
  }) => {
    try {
      const res = await engine.findReferences(args);
      return okResult(formatReferencesText(res), res);
    } catch (err) {
      return errResult(err);
    }
  };

  // 5. get_diagnostics
  const getDiagnosticsConfig = {
    title: "Get diagnostics",
    description:
      "Collect syntax and semantic diagnostics for a file or directory. Uses the real TypeScript Language Service for full type/syntax checking on TS/JS files " +
      "(respecting tsconfig.json / jsconfig.json), and Tree-sitter syntax error checking for other supported languages.",
    inputSchema: {
      path: z.string().optional().describe(`File or directory path (default ${opts.workspaceDir})`),
      severity: z.enum(["all", "error", "warning"]).optional().describe("Filter diagnostics by severity (default 'all')"),
      include_suggestions: z.boolean().optional().describe("Include TypeScript suggestion/info diagnostics (default false)"),
      max_depth: z.number().int().min(1).max(20).optional().describe("Max directory depth when path is a directory (default 6)"),
      limit: z.number().int().min(1).max(500).optional().describe("Max diagnostics to return (default 100)"),
    },
    outputSchema: {
      target: z.string(),
      is_directory: z.boolean(),
      engines: z.array(z.enum(["typescript", "tree-sitter"])),
      files_checked: z.number().int(),
      error_count: z.number().int(),
      warning_count: z.number().int(),
      info_count: z.number().int(),
      total_returned: z.number().int(),
      truncated: z.boolean(),
      truncation_reason: z.string().optional(),
      diagnostics: z.array(
        z.object({
          file: z.string(),
          line: z.number().int(),
          column: z.number().int(),
          end_line: z.number().int(),
          end_col: z.number().int(),
          severity: z.enum(["error", "warning", "info"]),
          code: z.string().optional(),
          source: z.enum(["typescript", "tree-sitter"]),
          message: z.string(),
          line_text: z.string().optional(),
        }),
      ),
    },
    annotations: { readOnlyHint: true },
  };
  const getDiagnosticsHandler = async (args: {
    path?: string;
    severity?: "all" | "error" | "warning";
    include_suggestions?: boolean;
    max_depth?: number;
    limit?: number;
  }) => {
    try {
      const res = await engine.getDiagnostics(args);
      return okResult(formatDiagnosticsText(res), res);
    } catch (err) {
      return errResult(err);
    }
  };

  const attach = ((server: McpServer) => {
    server.registerTool("list_symbols", listSymbolsConfig, listSymbolsHandler);
    server.registerTool("read_symbol", readSymbolConfig, readSymbolHandler);
    server.registerTool("find_definition", findDefinitionConfig, findDefinitionHandler);
    server.registerTool("find_references", findReferencesConfig, findReferencesHandler);
    server.registerTool("get_diagnostics", getDiagnosticsConfig, getDiagnosticsHandler);
  }) as IntelligenceRegistrar;

  attach.engine = engine;
  attach.dispose = () => engine.dispose();
  return attach;
}

export function registerIntelligenceTools(server: McpServer, opts: IntelligenceOptions): IntelligenceRegistrar {
  const registrar = createIntelligenceRegistrar(opts);
  registrar(server);
  return registrar;
}
