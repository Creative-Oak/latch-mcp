import { promisify } from "node:util";
import { brotliCompress, constants as zlibConstants, gzip } from "node:zlib";
import express, { type Request as ExpressRequest, type Response as ExpressResponse } from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { Config } from "./config.js";
import { applyCorsHeaders, clientIp, createOAuth } from "./oauth.js";
import { createIntelligenceRegistrar } from "./intelligence.js";
import type { ProcessManager } from "./processes.js";
import { createToolRegistrar } from "./tools.js";

export const SERVER_NAME = "latch-mcp";
export const SERVER_VERSION = "1.0.0";

const COMPRESS_MIN_BYTES = 1024;
const gzipAsync = promisify(gzip);
const brotliAsync = promisify(brotliCompress);
const BROTLI_OPTS = {
  params: {
    [zlibConstants.BROTLI_PARAM_QUALITY]: 4,
    [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
  },
};

function negotiateEncoding(acceptEncoding: string | undefined): "br" | "gzip" | undefined {
  if (!acceptEncoding) return undefined;
  let brQ = 0;
  let gzipQ = 0;
  for (const part of acceptEncoding.split(",")) {
    const [rawName, ...params] = part.trim().toLowerCase().split(";");
    const name = rawName?.trim();
    if (name !== "br" && name !== "gzip") continue;
    let q = 1;
    for (const p of params) {
      const m = /^q=([0-9.]+)$/.exec(p.trim());
      if (m) q = Number(m[1]);
    }
    if (!Number.isFinite(q) || q <= 0) continue;
    if (name === "br" && q > brQ) brQ = q;
    if (name === "gzip" && q > gzipQ) gzipQ = q;
  }
  if (brQ === 0 && gzipQ === 0) return undefined;
  return brQ >= gzipQ ? "br" : "gzip";
}

function summarizeRpc(body: unknown): Record<string, unknown> {
  if (Array.isArray(body)) {
    const methods = body
      .map((item) => (item && typeof item === "object" && typeof (item as { method?: unknown }).method === "string"
        ? (item as { method: string }).method
        : undefined))
      .filter((m): m is string => m !== undefined);
    return { batch: body.length, methods };
  }
  if (body && typeof body === "object") {
    const msg = body as { method?: unknown; params?: { name?: unknown } };
    const method = typeof msg.method === "string" ? msg.method : undefined;
    const tool = method === "tools/call" && typeof msg.params?.name === "string" ? msg.params.name : undefined;
    return { ...(method ? { method } : {}), ...(tool ? { tool } : {}) };
  }
  return {};
}

function toWebRequest(req: ExpressRequest, baseUrl: string): Request {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const v of value) headers.append(key, v);
    } else {
      headers.set(key, value);
    }
  }
  return new Request(`${baseUrl}${req.originalUrl}`, { method: req.method, headers });
}

export function createApp(config: Config, processManager?: ProcessManager): express.Express {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", config.trustProxy);

  if (config.publicBaseUrl.startsWith("https://")) {
    app.use((_req, res, next) => {
      res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
      next();
    });
  }

  const intelligence = createIntelligenceRegistrar({ workspaceDir: config.workspaceDir });
  app.locals.disposeIntelligence = intelligence.dispose;
  const attachTools = createToolRegistrar({ workspaceDir: config.workspaceDir, processManager, intelligence });
  const serverInfo = { name: SERVER_NAME, version: SERVER_VERSION };
  const serverOptions = {
    instructions:
      `Developer tools inside an isolated Ubuntu container. The user is devagent with passwordless sudo. ` +
      `The default working directory is ${config.workspaceDir}. ` +
      `Minimize tool calls and turns: use discover_workspaces to locate repos, inspect_workspace for orientation, git_overview and git_diff for changes, ` +
      `list_symbols and read_symbol for targeted reads, combine multiple reads/searches with batch_read, ` +
      `apply multi-file/multi-hunk changes (plus tests via verify) with edit_files, use context_lines on search_workspace grep, ` +
      `chain short shell commands with && in run_shell, and use start_process for long jobs.`,
  };

  app.get("/health", (_req, res) => {
    res.json({ status: "ok" });
  });

  const oauth = createOAuth(config);
  app.use(oauth.router);

  // CORS for browser-based MCP clients.
  app.use("/mcp", (req, res, next) => {
    if (
      applyCorsHeaders(req, res, config.corsAllowedOrigins, {
        methods: "GET, POST, DELETE, OPTIONS",
        headers: "Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID",
        exposeHeaders: "Mcp-Session-Id, WWW-Authenticate",
      })
    ) {
      return;
    }
    next();
  });

  // Stateless Streamable HTTP: each POST gets a lightweight server + Web Standard transport,
  // avoiding the Node<->Web adapter and allowing direct response compression + timing logs.
  const startRequestTimer = (req: ExpressRequest, res: ExpressResponse, next: express.NextFunction) => {
    res.locals.mcpStart = performance.now();
    next();
  };

  const handleMcp = async (req: ExpressRequest, res: ExpressResponse) => {
    const reqStart = typeof res.locals.mcpStart === "number" ? (res.locals.mcpStart as number) : performance.now();
    const handlerStart = performance.now();
    const rpcInfo = summarizeRpc(req.body);
    const server = new McpServer(serverInfo, serverOptions);
    attachTools(server);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    let status = 500;
    let rawBytes = 0;
    let wireBytes = 0;
    let encoding: "br" | "gzip" | undefined;
    let handlerMs = 0;
    let logged = false;
    const emitLog = (aborted = false) => {
      if (logged) return;
      logged = true;
      console.log(
        JSON.stringify({
          at: new Date().toISOString(),
          mcp: "request",
          client_id: typeof res.locals.oauthClientId === "string" ? res.locals.oauthClientId : undefined,
          ip: clientIp(req, config),
          ...rpcInfo,
          status,
          ms: Number((performance.now() - reqStart).toFixed(2)),
          handler_ms: handlerMs,
          bytes: rawBytes,
          wire_bytes: wireBytes,
          ...(encoding ? { encoding } : {}),
          ...(aborted ? { aborted: true } : {}),
        }),
      );
    };
    res.once("finish", () => emitLog(false));
    res.once("close", () => emitLog(!res.writableEnded));

    try {
      await server.connect(transport);
      const webRes = await transport.handleRequest(toWebRequest(req, config.publicBaseUrl), { parsedBody: req.body });
      const raw = Buffer.from(await webRes.arrayBuffer());
      status = webRes.status;
      rawBytes = raw.byteLength;

      let payload: Buffer = raw;
      if (raw.byteLength >= COMPRESS_MIN_BYTES && !webRes.headers.has("content-encoding")) {
        const chosen = negotiateEncoding(req.headers["accept-encoding"]);
        if (chosen === "br") {
          payload = await brotliAsync(raw, BROTLI_OPTS);
          encoding = "br";
        } else if (chosen === "gzip") {
          payload = await gzipAsync(raw);
          encoding = "gzip";
        }
      }
      wireBytes = payload.byteLength;
      handlerMs = Number((performance.now() - handlerStart).toFixed(2));

      if (!res.headersSent) {
        res.status(webRes.status);
        webRes.headers.forEach((value, key) => {
          const lower = key.toLowerCase();
          if (lower === "content-length" || lower === "transfer-encoding") return;
          res.setHeader(key, value);
        });
        res.setHeader("Vary", "Accept-Encoding");
        if (encoding) res.setHeader("Content-Encoding", encoding);
        res.setHeader("Content-Length", String(payload.byteLength));
        res.end(payload);
      }
    } catch (err) {
      console.error("[mcp] request failed", err);
      status = 500;
      handlerMs = Number((performance.now() - handlerStart).toFixed(2));
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
      }
    } finally {
      await Promise.allSettled([transport.close(), server.close()]);
    }
  };

  app.post("/mcp", startRequestTimer, oauth.requireBearer, express.json({ limit: "20mb" }), handleMcp);
  // No standalone SSE stream (GET) and no session to end (DELETE): the MCP spec allows 405 for both.
  const methodNotAllowed = (_req: ExpressRequest, res: ExpressResponse) => {
    res.status(405).setHeader("Allow", "POST").json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed: this server is stateless and accepts POST only." },
      id: null,
    });
  };
  app.get("/mcp", oauth.requireBearer, methodNotAllowed);
  app.delete("/mcp", oauth.requireBearer, methodNotAllowed);

  app.use((_req, res) => {
    res.status(404).json({ error: "not_found" });
  });

  return app;
}
