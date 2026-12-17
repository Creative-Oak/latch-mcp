import express, { type Request, type Response } from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Config } from "./config.js";
import { createOAuth } from "./oauth.js";
import { registerTools } from "./tools.js";

export const SERVER_NAME = "latch-mcp";
export const SERVER_VERSION = "1.0.0";

function createMcpServer(config: Config): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      instructions:
        `Developer tools inside an isolated Ubuntu container. The user is devagent with passwordless sudo. ` +
        `The default working directory is ${config.workspaceDir}.`,
    },
  );
  registerTools(server, { workspaceDir: config.workspaceDir });
  return server;
}

export function createApp(config: Config): express.Express {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1); // Coolify / Traefik terminates TLS in front of us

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

  // Stateless Streamable HTTP: each POST gets a fresh server + transport, so there is no
  // session to lose on reconnect or container restart.
  const handleMcp = async (req: Request, res: Response) => {
    const server = createMcpServer(config);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error("[mcp] request failed", err);
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
      }
    }
  };

  app.post("/mcp", oauth.requireBearer, express.json({ limit: "20mb" }), handleMcp);
  // No standalone SSE stream (GET) and no session to end (DELETE): the MCP spec allows 405 for both.
  const methodNotAllowed = (_req: Request, res: Response) => {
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
