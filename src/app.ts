import { promisify } from "node:util";
import { brotliCompress, constants as zlibConstants, gzip } from "node:zlib";
import express, { type Request as ExpressRequest, type Response as ExpressResponse } from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { Config } from "./config.js";
import { createOAuth } from "./oauth.js";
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

export function createApp(config: Config): express.Express {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1); // Coolify / Traefik terminates TLS in front of us

  const attachTools = createToolRegistrar({ workspaceDir: config.workspaceDir });
  const serverInfo = { name: SERVER_NAME, version: SERVER_VERSION };
  const serverOptions = {
    instructions:
      `Developer tools inside an isolated Ubuntu container. The user is devagent with passwordless sudo. ` +
      `The default working directory is ${config.workspaceDir}.`,
  };

  app.get("/health", (_req, res) => {
    res.json({ status: "ok", name: SERVER_NAME, version: SERVER_VERSION });
  });

  const oauth = createOAuth(config);
  app.use(oauth.router);

  // CORS for browser-based MCP clients.
  app.use("/mcp", (req, res, next) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID",
    );
    res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id, WWW-Authenticate");
    if (req.method === "OPTIONS") {
      res.sendStatus(204);
      return;
    }
    next();
  });

  // Stateless Streamable HTTP: each POST gets a lightweight server + Web Standard transport,
  // avoiding the Node<->Web adapter and allowing direct response compression + timing logs.
  const handleMcp = async (req: ExpressRequest, res: ExpressResponse) => {
    const start = performance.now();
    const rpcInfo = summarizeRpc(req.body);
    const server = new McpServer(serverInfo, serverOptions);
    attachTools(server);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    try {
      await server.connect(transport);
      const webRes = await transport.handleRequest(toWebRequest(req, config.publicBaseUrl), { parsedBody: req.body });
      const raw = Buffer.from(await webRes.arrayBuffer());

      let payload: Buffer = raw;
      let encoding: "br" | "gzip" | undefined;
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

      console.log(
        JSON.stringify({
          at: new Date().toISOString(),
          mcp: "request",
          ...rpcInfo,
          status: webRes.status,
          ms: Number((performance.now() - start).toFixed(2)),
          bytes: raw.byteLength,
          wire_bytes: payload.byteLength,
          ...(encoding ? { encoding } : {}),
        }),
      );
    } catch (err) {
      console.error("[mcp] request failed", err);
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
      }
      console.log(
        JSON.stringify({
          at: new Date().toISOString(),
          mcp: "request",
          ...rpcInfo,
          status: 500,
          ms: Number((performance.now() - start).toFixed(2)),
        }),
      );
    } finally {
      await Promise.allSettled([transport.close(), server.close()]);
    }
  };

  app.post("/mcp", oauth.requireBearer, express.json({ limit: "20mb" }), handleMcp);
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
