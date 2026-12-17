import os from "node:os";
import path from "node:path";

export interface Config {
  port: number;
  host: string;
  publicBaseUrl: string;
  adminPassphrase: string;
  adminTotpSecret?: string;
  jwtSecret: string;
  oauthClientId?: string;
  oauthClientSecret?: string;
  oauthRedirectUris: string[];
  oauthAllowedRedirectHosts: string[];
  oauthDisableRegistration: boolean;
  corsAllowedOrigins: string[];
  trustProxy: number;
  trustCfConnectingIp: boolean;
  workspaceDir: string;
  stateDir: string;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

function parseList(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseBool(raw: string | undefined): boolean {
  const v = raw?.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const publicBaseUrl = required(env, "PUBLIC_BASE_URL").replace(/\/+$/, "");
  const parsed = new URL(publicBaseUrl);
  if (parsed.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname)) {
    throw new Error("PUBLIC_BASE_URL must use https:// (http:// is allowed only for localhost)");
  }

  const adminPassphrase = required(env, "ADMIN_PASSPHRASE");
  if (adminPassphrase.length < 12) throw new Error("ADMIN_PASSPHRASE must be at least 12 characters");

  const adminTotpSecretRaw = env.ADMIN_TOTP_SECRET?.trim();
  let adminTotpSecret: string | undefined;
  if (adminTotpSecretRaw) {
    const cleaned = adminTotpSecretRaw.toUpperCase().replace(/[\s-]+/g, "").replace(/=+$/, "");
    if (!/^[A-Z2-7]{16,}$/.test(cleaned)) {
      throw new Error("ADMIN_TOTP_SECRET must be a valid Base32 secret of at least 16 characters");
    }
    adminTotpSecret = cleaned;
  }

  const jwtSecret = required(env, "JWT_SECRET");
  if (jwtSecret.length < 32) throw new Error("JWT_SECRET must be at least 32 characters");

  const port = Number(env.PORT?.trim() || "8787");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`PORT must be 1-65535, got "${env.PORT}"`);

  const trustProxy = Number(env.TRUST_PROXY?.trim() || "1");
  if (!Number.isInteger(trustProxy) || trustProxy < 0 || trustProxy > 10) {
    throw new Error(`TRUST_PROXY must be 0-10, got "${env.TRUST_PROXY}"`);
  }

  const home = os.homedir();
  return {
    port,
    host: env.HOST?.trim() || "0.0.0.0",
    publicBaseUrl,
    adminPassphrase,
    adminTotpSecret,
    jwtSecret,
    oauthClientId: env.OAUTH_CLIENT_ID?.trim() || undefined,
    oauthClientSecret: env.OAUTH_CLIENT_SECRET?.trim() || undefined,
    oauthRedirectUris: parseList(env.OAUTH_REDIRECT_URIS),
    oauthAllowedRedirectHosts: parseList(env.OAUTH_ALLOWED_REDIRECT_HOSTS).map((h) => h.toLowerCase()),
    oauthDisableRegistration: parseBool(env.OAUTH_DISABLE_REGISTRATION),
    corsAllowedOrigins: parseList(env.CORS_ALLOWED_ORIGINS).map((o) => o.replace(/\/+$/, "")),
    trustProxy,
    trustCfConnectingIp: parseBool(env.TRUST_CF_CONNECTING_IP),
    workspaceDir: env.WORKSPACE_DIR?.trim() || path.join(home, "workspace"),
    stateDir: env.STATE_DIR?.trim() || path.join(home, ".latch-mcp"),
  };
}
