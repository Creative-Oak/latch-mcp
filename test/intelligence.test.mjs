// Tests for Latch v0.5 code intelligence (Tree-sitter + TypeScript Language Service).
// Run with: npm run build && node --test test/intelligence.test.mjs
import ts from "typescript";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { createApp } from "../dist/app.js";
import { loadConfig } from "../dist/config.js";
import { IntelligenceEngine } from "../dist/intelligence.js";

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
}

describe("IntelligenceEngine (Tree-sitter + TypeScript Language Service)", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "latch-intel-unit-"));
  const workspace = path.join(tmp, "workspace");
  fs.mkdirSync(workspace, { recursive: true });

  writeFiles(workspace, {
    "tsconfig.json": JSON.stringify(
      {
        compilerOptions: {
          target: "ES2023",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noEmit: true,
          skipLibCheck: true,
        },
        include: ["src/**/*.ts", "src/**/*.tsx"],
      },
      null,
      2,
    ),
    "src/math.ts": [
      "/** Adds two numbers together. */",
      "export function add(a: number, b: number): number {",
      "  return a + b;",
      "}",
      "",
      "export const double = (n: number): number => n * 2;",
      "",
      "const INTERNAL_FACTOR = 10;",
      "",
      "export interface ComputeResult {",
      "  value: number;",
      "  label: string;",
      "}",
      "",
      "export type NumericOp = (x: number) => number;",
      "",
      "export enum Mode {",
      "  Fast = 1,",
      "  Safe = 2,",
      "}",
      "",
      "/** Stateful arithmetic helper. */",
      "export class Calculator {",
      "  private factor: number;",
      "",
      "  constructor(factor = INTERNAL_FACTOR) {",
      "    this.factor = factor;",
      "  }",
      "",
      "  /** Multiplies a and b, scaled by factor. */",
      "  multiply(a: number, b: number): ComputeResult {",
      "    return { value: a * b * this.factor, label: 'mul' };",
      "  }",
      "}",
      "",
      "export namespace Helpers {",
      "  export function negate(x: number): number {",
      "    return -x;",
      "  }",
      "}",
      "",
    ].join("\n"),
    "src/app.ts": [
      "import { add as sum, Calculator, double } from './math.js';",
      "",
      "export function runComputation(): number {",
      "  const calc = new Calculator(2);",
      "  const res = calc.multiply(3, 4);",
      "  return sum(res.value, double(5));",
      "}",
      "",
    ].join("\n"),
    "src/semantic.ts": [
      "export class Alpha {",
      "  run(): string {",
      "    return 'alpha';",
      "  }",
      "}",
      "",
      "export class Beta {",
      "  run(): string {",
      "    return 'beta';",
      "  }",
      "}",
      "",
      "export function invokeBoth(a: Alpha, b: Beta): string {",
      "  return a.run() + b.run();",
      "}",
      "",
      "export let sharedCounter = 0;",
      "export function bumpCounter(): number {",
      "  sharedCounter = sharedCounter + 1;",
      "  return sharedCounter;",
      "}",
      "",
    ].join("\n"),
    "src/Widget.tsx": [
      "export interface WidgetProps {",
      "  title: string;",
      "}",
      "export function Widget(props: WidgetProps) {",
      "  return props.title;",
      "}",
      "",
    ].join("\n"),
    "py/greeter.py": [
      "DEFAULT_PREFIX = 'Hello'",
      "",
      "# Build a greeting string",
      "def greet(name: str) -> str:",
      "    return f'{DEFAULT_PREFIX}, {name}'",
      "",
      "class Greeter:",
      "    def __init__(self, prefix: str):",
      "        self.prefix = prefix",
      "",
      "    def welcome(self, user: str) -> str:",
      "        # greet is mentioned in a comment and 'greet' in a string",
      "        msg = 'greet'",
      "        return greet(user) + msg",
      "",
    ].join("\n"),
    "py/main.py": [
      "from greeter import greet",
      "",
      "def run_py():",
      "    return greet('world')",
      "",
    ].join("\n"),
    "go/service.go": [
      "package service",
      "",
      "type Server struct {",
      "    Port int",
      "}",
      "",
      "func NewServer(port int) *Server {",
      "    return &Server{Port: port}",
      "}",
      "",
      "func (s *Server) Start() error {",
      "    return nil",
      "}",
      "",
    ].join("\n"),
    "rust/lib.rs": [
      "pub struct Engine {",
      "    pub count: usize,",
      "}",
      "",
      "impl Engine {",
      "    pub fn tick(&mut self) -> usize {",
      "        self.count += 1;",
      "        self.count",
      "    }",
      "}",
      "",
      "pub fn make_engine() -> Engine {",
      "    Engine { count: 0 }",
      "}",
      "",
    ].join("\n"),
  });

  const engine = new IntelligenceEngine({ workspaceDir: workspace });

  after(() => {
    engine.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test("list_symbols extracts TS symbols with kinds, hierarchy, and filters", async () => {
    const res = await engine.listSymbols({ path: "src/math.ts" });
    assert.equal(res.engine, "tree-sitter");
    assert.equal(res.language, "typescript");
    assert.equal(res.is_directory, false);
    assert.equal(res.truncated, false);

    const byQual = new Map(res.symbols.map((s) => [s.qualified_name, s]));
    assert.equal(byQual.get("add")?.kind, "function");
    assert.equal(byQual.get("add")?.exported, true);
    assert.equal(byQual.get("double")?.kind, "function");
    assert.equal(byQual.get("INTERNAL_FACTOR")?.kind, "constant");
    assert.equal(byQual.get("INTERNAL_FACTOR")?.exported, false);
    assert.equal(byQual.get("ComputeResult")?.kind, "interface");
    assert.equal(byQual.get("ComputeResult.value")?.kind, "property");
    assert.equal(byQual.get("NumericOp")?.kind, "type");
    assert.equal(byQual.get("Mode")?.kind, "enum");
    assert.equal(byQual.get("Mode.Fast")?.kind, "constant");
    assert.equal(byQual.get("Calculator")?.kind, "class");
    assert.equal(byQual.get("Calculator.constructor")?.kind, "constructor");
    assert.equal(byQual.get("Calculator.multiply")?.kind, "method");
    assert.equal(byQual.get("Helpers")?.kind, "namespace");
    assert.equal(byQual.get("Helpers.negate")?.kind, "function");

    // Filters: exported_only + include_children=false + kinds
    const topFuncs = await engine.listSymbols({
      path: "src/math.ts",
      exported_only: true,
      include_children: false,
      kinds: ["function"],
    });
    assert.deepEqual(
      topFuncs.symbols.map((s) => s.name),
      ["add", "double"],
    );

    // Query filter + limit truncation
    const limited = await engine.listSymbols({ path: "src/math.ts", limit: 3 });
    assert.equal(limited.total_returned, 3);
    assert.equal(limited.truncated, true);
    assert.equal(limited.truncation_reason, "limit");
  });

  test("list_symbols supports Python, Go, Rust, TSX, and directory scans", async () => {
    const py = await engine.listSymbols({ path: "py/greeter.py" });
    assert.equal(py.language, "python");
    assert.ok(py.symbols.some((s) => s.qualified_name === "greet" && s.kind === "function"));
    assert.ok(py.symbols.some((s) => s.qualified_name === "Greeter.__init__" && s.kind === "constructor"));
    assert.ok(py.symbols.some((s) => s.qualified_name === "Greeter.welcome" && s.kind === "method"));

    const go = await engine.listSymbols({ path: "go/service.go" });
    assert.equal(go.language, "go");
    assert.ok(go.symbols.some((s) => s.qualified_name === "Server" && s.kind === "struct" && s.exported));
    assert.ok(go.symbols.some((s) => s.qualified_name === "Server.Start" && s.kind === "method"));

    const rs = await engine.listSymbols({ path: "rust/lib.rs" });
    assert.equal(rs.language, "rust");
    assert.ok(rs.symbols.some((s) => s.qualified_name === "Engine" && s.kind === "struct" && s.exported));
    assert.ok(rs.symbols.some((s) => s.qualified_name === "Engine.tick" && s.kind === "method"));
    assert.ok(rs.symbols.some((s) => s.qualified_name === "make_engine" && s.kind === "function"));

    const dir = await engine.listSymbols({ path: ".", query: "Widget" });
    assert.equal(dir.is_directory, true);
    assert.ok(dir.files_scanned >= 5);
    assert.ok(dir.symbols.some((s) => s.file === "src/Widget.tsx" && s.name === "Widget"));
  });

  test("read_symbol reads exact symbol body, docs, qualified methods, and disambiguates duplicates", async () => {
    // Function with leading JSDoc included by default
    const addWithDocs = await engine.readSymbol({ path: "src/math.ts", symbol: "add" });
    assert.equal(addWithDocs.symbol.qualified_name, "add");
    assert.equal(addWithDocs.read_start_line, 1);
    assert.match(addWithDocs.code, /Adds two numbers together/);
    assert.match(addWithDocs.code, /export function add/);

    // Without docs
    const addNoDocs = await engine.readSymbol({ path: "src/math.ts", symbol: "add", include_docs: false });
    assert.equal(addNoDocs.read_start_line, 2);
    assert.doesNotMatch(addNoDocs.code, /Adds two numbers/);

    // Qualified class method
    const mul = await engine.readSymbol({ path: "src/math.ts", symbol: "Calculator.multiply" });
    assert.equal(mul.symbol.kind, "method");
    assert.equal(mul.symbol.parent, "Calculator");
    assert.match(mul.code, /Multiplies a and b/);
    assert.match(mul.code, /multiply\(a: number, b: number\)/);

    // Disambiguation when multiple symbols share name `run`
    const runFirst = await engine.readSymbol({ path: "src/semantic.ts", symbol: "run" });
    assert.equal(runFirst.symbol.qualified_name, "Alpha.run");
    assert.equal(runFirst.other_matches?.length, 1);
    assert.equal(runFirst.other_matches?.[0]?.qualified_name, "Beta.run");

    const runSecond = await engine.readSymbol({ path: "src/semantic.ts", symbol: "run", occurrence: 2 });
    assert.equal(runSecond.symbol.qualified_name, "Beta.run");

    // Missing symbol gives actionable error with suggestions
    await assert.rejects(
      () => engine.readSymbol({ path: "src/math.ts", symbol: "multip" }),
      /Did you mean: Calculator\.multiply/,
    );

    // context_lines expands around symbol
    const withCtx = await engine.readSymbol({ path: "src/math.ts", symbol: "double", include_docs: false, context_lines: 1 });
    assert.equal(withCtx.read_start_line, 5);
    assert.equal(withCtx.read_end_line, 7);

    // max_bytes truncation on a large function
    const bigFnPath = path.join(workspace, "src/longfn.ts");
    const bodyLines = Array.from({ length: 120 }, (_, i) => `  const v${i} = ${i} + "${"x".repeat(30)}";`);
    fs.writeFileSync(bigFnPath, `export function bigFn() {\n${bodyLines.join("\n")}\n  return 0;\n}\n`, "utf8");
    try {
      const clipped = await engine.readSymbol({ path: "src/longfn.ts", symbol: "bigFn", max_bytes: 1024 });
      assert.equal(clipped.truncated, true);
      assert.ok(clipped.read_end_line < clipped.total_file_lines);
    } finally {
      fs.rmSync(bigFnPath, { force: true });
    }
  });

  test("find_definition uses TypeScript Language Service for cross-file imports, aliases, column lookup, and method calls", async () => {
    // Method call `calc.multiply(3, 4)` on line 5 of src/app.ts
    const mulDef = await engine.findDefinition({ path: "src/app.ts", line: 5, symbol: "multiply" });
    assert.equal(mulDef.engine, "typescript");
    assert.equal(mulDef.definitions.length, 1);
    assert.equal(mulDef.definitions[0]?.file, "src/math.ts");
    assert.equal(mulDef.definitions[0]?.name, "multiply");
    assert.equal(mulDef.definitions[0]?.start_line, 31);
    assert.equal(mulDef.definitions[0]?.is_external, false);
    assert.ok(mulDef.definitions[0]?.preview?.includes("multiply("));

    // Exact 1-based column lookup without symbol name (`Calculator` starts at col 20 on line 4: `  const calc = new Calculator(2);`)
    const byCol = await engine.findDefinition({ path: "src/app.ts", line: 4, column: 20 });
    assert.equal(byCol.engine, "typescript");
    assert.equal(byCol.resolved_symbol, "Calculator");
    assert.ok(byCol.definitions.some((d) => d.file === "src/math.ts" && d.name === "Calculator"));

    // Aliased import `sum(...)` on line 6 of src/app.ts -> resolves through alias to `add` in src/math.ts
    const sumDef = await engine.findDefinition({ path: "src/app.ts", line: 6, symbol: "sum" });
    assert.equal(sumDef.engine, "typescript");
    assert.ok(sumDef.definitions.some((d) => d.file === "src/math.ts" && d.start_line === 2));

    // Symbol-only lookup for qualified TS member
    const byName = await engine.findDefinition({ symbol: "Calculator.multiply" });
    assert.equal(byName.engine, "typescript");
    assert.ok(byName.definitions.some((d) => d.file === "src/math.ts" && d.name === "multiply"));
  });

  test("find_definition falls back to Tree-sitter for non-TS languages (Python)", async () => {
    const pyDef = await engine.findDefinition({ path: "py/main.py", line: 4, symbol: "greet" });
    assert.equal(pyDef.engine, "tree-sitter");
    assert.ok(pyDef.definitions.some((d) => d.file === "py/greeter.py" && d.name === "greet" && d.start_line === 4));
  });

  test("find_references uses TS semantic analysis (distinguishes Alpha.run vs Beta.run and marks writes)", async () => {
    // Line 2 of src/semantic.ts is `run(): string {` inside `Alpha`
    const alphaRefs = await engine.findReferences({ path: "src/semantic.ts", line: 2, symbol: "run" });
    assert.equal(alphaRefs.engine, "typescript");
    assert.equal(alphaRefs.accuracy, "semantic");
    // Should find Alpha.run definition (line 2) + `a.run()` (line 14), and MUST NOT match Beta.run (line 8) or `b.run()`!
    assert.equal(alphaRefs.references.length, 2);
    assert.deepEqual(
      alphaRefs.references.map((r) => ({ line: r.line, is_definition: r.is_definition })),
      [
        { line: 2, is_definition: true },
        { line: 14, is_definition: false },
      ],
    );

    // Exclude declarations
    const noDecls = await engine.findReferences({
      path: "src/semantic.ts",
      line: 2,
      symbol: "run",
      include_declarations: false,
    });
    assert.equal(noDecls.references.length, 1);
    assert.equal(noDecls.references[0]?.line, 14);

    // Write access detection on `sharedCounter`
    const counterRefs = await engine.findReferences({ path: "src/semantic.ts", symbol: "sharedCounter" });
    assert.equal(counterRefs.engine, "typescript");
    assert.ok(counterRefs.references.some((r) => r.line === 19 && r.is_write === true));
    assert.ok(counterRefs.references.some((r) => r.line === 20 && r.is_write === false));

    // Cross-file references for `Calculator`
    const calcRefs = await engine.findReferences({ symbol: "Calculator" });
    assert.equal(calcRefs.engine, "typescript");
    assert.ok(calcRefs.references.some((r) => r.file === "src/math.ts" && r.is_definition));
    assert.ok(calcRefs.references.some((r) => r.file === "src/app.ts" && !r.is_definition));

    // Newly created file on disk referencing `Calculator` is picked up automatically
    const extraTs = path.join(workspace, "src/extra_consumer.ts");
    fs.writeFileSync(extraTs, "import { Calculator } from './math.js';\nexport const c = new Calculator(3);\n", "utf8");
    try {
      const updatedRefs = await engine.findReferences({ symbol: "Calculator" });
      assert.ok(updatedRefs.references.some((r) => r.file === "src/extra_consumer.ts" && r.line === 2));
    } finally {
      fs.rmSync(extraTs, { force: true });
    }
  });

  test("find_references Tree-sitter fallback excludes comments and string literals", async () => {
    fs.mkdirSync(path.join(workspace, "py/.venv"), { recursive: true });
    fs.writeFileSync(path.join(workspace, "py/.venv/lib.py"), "greet()\n");
    const pyRefs = await engine.findReferences({ path: "py", symbol: "greet" });
    assert.ok(!pyRefs.references.some(r => r.file.includes(".venv")));
    assert.equal(pyRefs.engine, "tree-sitter");
    assert.equal(pyRefs.accuracy, "syntactic");
    // py/greeter.py line 12 is comment `# greet...`, line 13 is string `'greet'` — neither should appear!
    assert.ok(!pyRefs.references.some((r) => r.file === "py/greeter.py" && (r.line === 12 || r.line === 13)));
    assert.ok(pyRefs.references.some((r) => r.file === "py/greeter.py" && r.line === 4 && r.is_definition));
    assert.ok(pyRefs.references.some((r) => r.file === "py/greeter.py" && r.line === 14));
    assert.ok(pyRefs.references.some((r) => r.file === "py/main.py" && r.line === 4));
  });

  test("directory diagnostics enumerate a shared tsconfig only once and refresh after changes", async (t) => {
    const root = path.join(tmp, "config-cache");
    writeFiles(root, {
      "tsconfig.json": '{"include":["*.ts"]}',
      "first.ts": "const first: string = null;",
      "second.ts": "const second = 2;",
      "third.ts": "const third = 3;",
    });
    const isolated = new IntelligenceEngine({ workspaceDir: root });
    t.after(() => isolated.dispose());
    const scan = t.mock.method(ts.sys, "readDirectory");
    const initial = await isolated.getDiagnostics({ path: "." });
    assert.equal(initial.files_checked, 3);
    assert.equal(scan.mock.callCount(), 1);
    fs.writeFileSync(path.join(root, "tsconfig.json"), '{"include":["*.ts"],"compilerOptions":{"strict":true}}');
    const changed = await isolated.getDiagnostics({ path: "." });
    assert.ok(changed.error_count > initial.error_count);
    assert.equal(scan.mock.callCount(), 2);
  });

  test("get_diagnostics catches TS semantic errors, reflects live disk edits, and checks non-TS syntax", async () => {
    // Clean baseline
    const clean = await engine.getDiagnostics({ path: "src" });
    assert.deepEqual(clean.engines, ["typescript"]);
    assert.equal(clean.error_count, 0);

    // Introduce a TS type error + plain JS syntax error + Python syntax error on disk
    const brokenTs = path.join(workspace, "src/broken.ts");
    const brokenJs = path.join(workspace, "scripts/broken.mjs");
    const brokenPy = path.join(workspace, "py/broken.py");
    fs.mkdirSync(path.dirname(brokenJs), { recursive: true });
    fs.writeFileSync(brokenTs, "export const x: number = 'not a number';\n", "utf8");
    fs.writeFileSync(brokenJs, "export function bad( { return 1; }\n", "utf8");
    fs.writeFileSync(brokenPy, "def oops(:\n    pass\n", "utf8");

    try {
      const tsDiag = await engine.getDiagnostics({ path: "src/broken.ts" });
      assert.equal(tsDiag.error_count, 1);
      assert.equal(tsDiag.diagnostics[0]?.source, "typescript");
      assert.equal(tsDiag.diagnostics[0]?.code, "TS2322");
      assert.equal(tsDiag.diagnostics[0]?.line, 1);

      // Plain JS outside tsconfig catches syntax errors via ad-hoc TS language service
      const jsDiag = await engine.getDiagnostics({ path: "scripts/broken.mjs" });
      assert.ok(jsDiag.error_count >= 1);
      assert.equal(jsDiag.diagnostics[0]?.source, "typescript");

      // Mixed directory checks both engines
      const mixed = await engine.getDiagnostics({ path: "." });
      assert.ok(mixed.engines.includes("typescript"));
      assert.ok(mixed.engines.includes("tree-sitter"));
      assert.ok(mixed.diagnostics.some((d) => d.file === "src/broken.ts" && d.source === "typescript" && d.code === "TS2322"));
      assert.ok(mixed.diagnostics.some((d) => d.file === "py/broken.py" && d.source === "tree-sitter"));

      // Same-size rapid rewrite fixing the TS error must immediately clear diagnostics (cache freshness)
      fs.writeFileSync(brokenTs, "export const x: number = 12345678901234;\n", "utf8");
      const fixedDiag = await engine.getDiagnostics({ path: "src/broken.ts" });
      assert.equal(fixedDiag.error_count, 0);
    } finally {
      fs.rmSync(brokenTs, { force: true });
      fs.rmSync(path.dirname(brokenJs), { recursive: true, force: true });
      fs.rmSync(brokenPy, { force: true });
    }
  });

  test("resource bounds: oversized files, binary files, and TS service LRU eviction", async () => {
    const bounded = new IntelligenceEngine({
      workspaceDir: workspace,
      maxFileBytes: 1024,
      maxTsServices: 2,
    });
    const bigFile = path.join(workspace, "src/big.ts");
    const binFile = path.join(workspace, "src/bin.ts");
    fs.writeFileSync(bigFile, `export const s = "${"a".repeat(2048)}";\n`, "utf8");
    fs.writeFileSync(binFile, Buffer.from([0x65, 0x78, 0x00, 0x01, 0x02]));

    // Create 3 isolated sub-projects with their own tsconfigs to verify LRU eviction at maxTsServices=2
    const projDirs = ["p1", "p2", "p3"].map((name) => {
      const dir = path.join(workspace, "subprojects", name);
      writeFiles(dir, {
        "tsconfig.json": JSON.stringify({ compilerOptions: { noEmit: true }, include: ["index.ts"] }),
        "index.ts": `export const ${name}: number = 1;\n`,
      });
      return dir;
    });

    try {
      await assert.rejects(() => bounded.listSymbols({ path: "src/big.ts" }), /exceeds intelligence size limit/);
      await assert.rejects(() => bounded.listSymbols({ path: "src/bin.ts" }), /binary file/);

      for (const d of projDirs) {
        await bounded.getDiagnostics({ path: path.join(d, "index.ts") });
      }
      assert.ok(bounded.stats().tsServices <= 2, `expected <= 2 TS services, got ${bounded.stats().tsServices}`);
    } finally {
      bounded.dispose();
      fs.rmSync(bigFile, { force: true });
      fs.rmSync(binFile, { force: true });
      fs.rmSync(path.join(workspace, "subprojects"), { recursive: true, force: true });
    }
  });
});

describe("MCP HTTP integration (tools/list + tools/call text & structuredContent)", () => {
  const PASSPHRASE = "correct horse battery staple";
  const REDIRECT_URI = "http://localhost:53699/callback";
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "latch-intel-http-"));
  const workspace = path.join(tmp, "workspace");
  fs.mkdirSync(workspace, { recursive: true });

  writeFiles(workspace, {
    "tsconfig.json": JSON.stringify({
      compilerOptions: { target: "ES2023", module: "NodeNext", moduleResolution: "NodeNext", strict: true, noEmit: true },
      include: ["src/**/*.ts"],
    }),
    "src/lib.ts": "/** Greeting helper. */\nexport function hello(who: string): string {\n  return `hi ${who}`;\n}\n",
    "src/main.ts": "import { hello } from './lib.js';\nexport const msg = hello('latch');\nexport const bad: number = 'oops';\n",
  });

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
    assert.equal(res.status, 200);
    return res.json();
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

    // Complete OAuth PKCE to mint access token
    const regRes = await fetch(`${base}/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "intel-test", redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: "none" }),
    });
    const { client_id } = await regRes.json();
    const verifier = b64url(randomBytes(32));
    const challenge = b64url(createHash("sha256").update(verifier).digest());
    const authRes = await fetch(`${base}/authorize`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form({
        client_id,
        redirect_uri: REDIRECT_URI,
        response_type: "code",
        code_challenge: challenge,
        code_challenge_method: "S256",
        state: "s1",
        scope: "mcp",
        passphrase: PASSPHRASE,
      }),
      redirect: "manual",
    });
    const code = new URL(authRes.headers.get("location")).searchParams.get("code");
    const tokRes = await fetch(`${base}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form({ grant_type: "authorization_code", code, redirect_uri: REDIRECT_URI, client_id, code_verifier: verifier }),
    });
    accessToken = (await tokRes.json()).access_token;
  });

  after(async () => {
    await new Promise((r) => server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test("tools/list exposes all 5 intelligence tools with outputSchema and readOnlyHint", async () => {
    const body = await rpc("tools/list", {});
    const byName = new Map(body.result.tools.map((t) => [t.name, t]));
    for (const name of ["list_symbols", "read_symbol", "find_definition", "find_references", "get_diagnostics"]) {
      const tool = byName.get(name);
      assert.ok(tool, `tool ${name} missing from tools/list`);
      assert.ok(tool.outputSchema, `tool ${name} missing outputSchema`);
      assert.equal(tool.annotations?.readOnlyHint, true, `tool ${name} should be readOnlyHint`);
    }
  });

  test("all 5 tools return both text content and validated structuredContent over MCP", async () => {
    const call = async (name, args) => {
      const body = await rpc("tools/call", { name, arguments: args });
      assert.ok(body.result, `${name} returned no result: ${JSON.stringify(body)}`);
      return body.result;
    };

    const ls = await call("list_symbols", { path: "src/lib.ts" });
    assert.notEqual(ls.isError, true);
    assert.match(ls.content[0].text, /hello/);
    assert.equal(ls.structuredContent.symbols[0].name, "hello");

    const rs = await call("read_symbol", { path: "src/lib.ts", symbol: "hello" });
    assert.notEqual(rs.isError, true);
    assert.match(rs.content[0].text, /Greeting helper/);
    assert.equal(rs.structuredContent.symbol.name, "hello");
    assert.match(rs.structuredContent.code, /return `hi \$\{who\}`/);

    const fd = await call("find_definition", { path: "src/main.ts", line: 2, symbol: "hello" });
    assert.notEqual(fd.isError, true);
    assert.match(fd.content[0].text, /src\/lib\.ts:2/);
    assert.equal(fd.structuredContent.engine, "typescript");
    assert.equal(fd.structuredContent.definitions[0].file, "src/lib.ts");

    const fr = await call("find_references", { path: "src/lib.ts", line: 2, symbol: "hello" });
    assert.notEqual(fr.isError, true);
    assert.match(fr.content[0].text, /src\/main\.ts/);
    assert.equal(fr.structuredContent.engine, "typescript");
    assert.equal(fr.structuredContent.accuracy, "semantic");
    assert.ok(fr.structuredContent.references.some((r) => r.file === "src/main.ts" && r.line === 2));

    const gd = await call("get_diagnostics", { path: "src/main.ts" });
    assert.notEqual(gd.isError, true);
    assert.match(gd.content[0].text, /TS2322/);
    assert.equal(gd.structuredContent.error_count, 1);
    assert.equal(gd.structuredContent.diagnostics[0].code, "TS2322");

    // Error handling returns isError: true
    const bad = await call("read_symbol", { path: "src/lib.ts", symbol: "doesNotExist" });
    assert.equal(bad.isError, true);
    assert.match(bad.content[0].text, /not found/);
  });
});
