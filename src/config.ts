import os from "node:os";
import path from "node:path";

export interface Config {
  port: number;
  host: string;
  publicBaseUrl: string;
  adminPassphrase: string;
  jwtSecret: string;
  oauthClientId?: string;
  oauthClientSecret?: string;
  oauthRedirectUris: string[];
  workspaceDir: string;
  stateDir: string;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const publicBaseUrl = required(env, "PUBLIC_BASE_URL").replace(/\/+$/, "");
  const parsed = new URL(publicBaseUrl);
  if (parsed.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname)) {
    throw new Error("PUBLIC_BASE_URL must use https:// (http:// is allowed only for localhost)");
  }

  const adminPassphrase = required(env, "ADMIN_PASSPHRASE");
  if (adminPassphrase.length < 12) throw new Error("ADMIN_PASSPHRASE must be at least 12 characters");

  const jwtSecret = required(env, "JWT_SECRET");
  if (jwtSecret.length < 32) throw new Error("JWT_SECRET must be at least 32 characters");

  const port = Number(env.PORT?.trim() || "8787");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`PORT must be 1-65535, got "${env.PORT}"`);

  const home = os.homedir();
  return {
    port,
    host: env.HOST?.trim() || "0.0.0.0",
    publicBaseUrl,
    adminPassphrase,
    jwtSecret,
    oauthClientId: env.OAUTH_CLIENT_ID?.trim() || undefined,
    oauthClientSecret: env.OAUTH_CLIENT_SECRET?.trim() || undefined,
    oauthRedirectUris: (env.OAUTH_REDIRECT_URIS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    workspaceDir: env.WORKSPACE_DIR?.trim() || path.join(home, "workspace"),
    stateDir: env.STATE_DIR?.trim() || path.join(home, ".latch-mcp"),
  };
}
