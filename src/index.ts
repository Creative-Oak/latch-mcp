import { createApp } from "./app.js";
import { loadConfig } from "./config.js";

let config;
try {
  config = loadConfig();
} catch (err) {
  console.error(`[config] ${(err as Error).message}`);
  process.exit(1);
}

const app = createApp(config);
const server = app.listen(config.port, config.host, () => {
  console.log(`[latch-mcp] listening on http://${config.host}:${config.port} (public: ${config.publicBaseUrl}/mcp)`);
});
// Stay above typical reverse-proxy idle timeouts (60 s) so upstream keep-alive sockets stay warm.
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;
server.requestTimeout = 135_000;

const shutdown = (signal: string) => {
  console.log(`[latch-mcp] ${signal} received, shutting down`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
};
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
