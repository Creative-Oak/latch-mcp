import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import express, { type NextFunction, type Request, type RequestHandler, type Response } from "express";
import { SignJWT, jwtVerify } from "jose";
import type { Config } from "./config.js";

const ACCESS_TOKEN_TTL_S = 60 * 60; // 1 hour
const REFRESH_TOKEN_TTL_S = 30 * 24 * 60 * 60; // 30 days
const AUTH_CODE_TTL_MS = 60 * 1000; // 60 seconds
const REFRESH_REUSE_GRACE_MS = 30 * 1000; // a replayed refresh token gets the same answer for 30 s
const MAX_DYNAMIC_CLIENTS = 200;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES_PER_IP = 10;
const LOGIN_MAX_FAILURES_GLOBAL = 50;
const REGISTER_WINDOW_MS = 60 * 60 * 1000;
const REGISTER_MAX_PER_IP = 20;
const REGISTER_MAX_GLOBAL = 200;
const TOKEN_WINDOW_MS = 15 * 60 * 1000;
const TOKEN_MAX_FAILURES_PER_IP = 30;
const TOKEN_MAX_FAILURES_GLOBAL = 150;
const AUTHORIZE_GET_WINDOW_MS = 15 * 60 * 1000;
const AUTHORIZE_GET_MAX_PER_IP = 60;
const AUTHORIZE_GET_MAX_GLOBAL = 300;
const MAX_REDIRECT_URIS = 10;
const MAX_REDIRECT_URI_LENGTH = 2048;
const SCOPE = "mcp";
const PKCE_VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;
const PKCE_CHALLENGE_RE = /^[A-Za-z0-9\-_]{43}$/;

type AuthMethod = "none" | "client_secret_post" | "client_secret_basic";

interface Client {
  client_id: string;
  client_secret?: string;
  client_id_issued_at: number;
  redirect_uris: string[];
  token_endpoint_auth_method: AuthMethod;
  client_name?: string;
  grant_types: string[];
  response_types: string[];
  preconfigured?: boolean;
  /** Last time the admin approved this client (unix seconds); clients never approved are evicted first. */
  last_authorized_at?: number;
}

interface AuthCode {
  clientId: string;
  redirectUri: string;
  redirectUriProvided: boolean;
  codeChallenge: string;
  scope: string;
  expiresAt: number;
}

interface AuthorizeParams {
  response_type: string;
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  code_challenge_method: string;
  state: string;
  scope: string;
  resource: string;
}

class OAuthError extends Error {
  constructor(
    public readonly error: string,
    public readonly description: string,
    public readonly status = 400,
  ) {
    super(description);
  }
}

// ---------- helpers ----------

/** Constant-time string comparison (hashing first removes the length side channel). */
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a, "utf8").digest();
  const hb = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(ha, hb);
}

export function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function decodeBase32(input: string): Buffer {
  const cleaned = input.toUpperCase().replace(/[\s-]+/g, "").replace(/=+$/, "");
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const ch of cleaned) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx < 0) throw new Error("Invalid Base32 character");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

/** RFC 6238 6-digit TOTP (HMAC-SHA1, 30 s step). */
export function generateTotp(secretBase32: string, nowMs = Date.now(), stepOffset = 0): string {
  const key = decodeBase32(secretBase32);
  const counter = BigInt(Math.floor(nowMs / 1000 / 30) + stepOffset);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(counter);
  const digest = createHmac("sha1", key).update(msg).digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const binCode =
    ((digest[offset]! & 0x7f) << 24) |
    ((digest[offset + 1]! & 0xff) << 16) |
    ((digest[offset + 2]! & 0xff) << 8) |
    (digest[offset + 3]! & 0xff);
  return String(binCode % 1_000_000).padStart(6, "0");
}

/** Verifies a 6-digit TOTP code with +/-1 time-step (+/-30 s) clock skew tolerance. */
export function verifyTotp(secretBase32: string, code: string, nowMs = Date.now()): boolean {
  const normalized = code.replace(/[\s-]+/g, "");
  if (!/^\d{6}$/.test(normalized)) return false;
  let matched = false;
  for (const offset of [-1, 0, 1]) {
    if (safeEqual(normalized, generateTotp(secretBase32, nowMs, offset))) matched = true;
  }
  return matched;
}

/** Returns the real client IP, honoring CF-Connecting-IP only when TRUST_CF_CONNECTING_IP=true. */
export function clientIp(req: Request, config: Config): string {
  if (config.trustCfConnectingIp) {
    const cf = req.headers["cf-connecting-ip"];
    const val = Array.isArray(cf) ? cf[0] : cf;
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return req.ip ?? "unknown";
}

/** Applies CORS headers respecting an optional origin allowlist (empty = '*'). Returns true if OPTIONS was answered. */
export function applyCorsHeaders(
  req: Request,
  res: Response,
  allowedOrigins: string[],
  opts: { methods: string; headers: string; exposeHeaders?: string },
): boolean {
  if (allowedOrigins.length === 0) {
    res.setHeader("Access-Control-Allow-Origin", "*");
  } else {
    const origin = typeof req.headers.origin === "string" ? req.headers.origin.replace(/\/+$/, "") : "";
    if (origin && allowedOrigins.includes(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.append("Vary", "Origin");
    }
  }
  res.setHeader("Access-Control-Allow-Methods", opts.methods);
  res.setHeader("Access-Control-Allow-Headers", opts.headers);
  if (opts.exposeHeaders) res.setHeader("Access-Control-Expose-Headers", opts.exposeHeaders);
  res.setHeader("Access-Control-Max-Age", "600");
  if (req.method === "OPTIONS") {
    res.sendStatus(204);
    return true;
  }
  return false;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

/** A redirect URI is acceptable if it is https, or http on a loopback host, and has no fragment. */
function isAcceptableRedirectUri(uri: string): boolean {
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.hash) return false;
  if (u.protocol === "https:") return true;
  return u.protocol === "http:" && isLoopbackHost(u.hostname);
}

/** Checks a redirect URI's host against an optional allowlist (exact hosts or `*.domain.com` wildcards). */
function isAllowedRedirectHost(uri: string, allowedHosts: string[]): boolean {
  if (allowedHosts.length === 0) return true;
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  const hostname = u.hostname.toLowerCase();
  const host = u.host.toLowerCase();
  for (const pattern of allowedHosts) {
    if (pattern.startsWith("*.")) {
      const suffix = pattern.slice(1); // includes leading dot
      if (hostname.endsWith(suffix) && hostname.length > suffix.length) return true;
    } else if (pattern.includes(":") && !pattern.startsWith("[")) {
      if (host === pattern) return true;
    } else if (hostname === pattern) {
      return true;
    }
  }
  return false;
}

/** Exact match, except loopback http redirect URIs may use any port (RFC 8252 §7.3). */
function redirectUriMatches(registered: string, requested: string): boolean {
  if (registered === requested) return true;
  try {
    const a = new URL(registered);
    const b = new URL(requested);
    return (
      a.protocol === "http:" &&
      b.protocol === "http:" &&
      isLoopbackHost(a.hostname) &&
      a.hostname === b.hostname &&
      a.pathname === b.pathname &&
      a.search === b.search &&
      !b.hash &&
      a.username === b.username &&
      a.password === b.password
    );
  } catch {
    return false;
  }
}

// ---------- client store (in memory, mirrored to disk so restarts do not orphan clients) ----------

class ClientStore {
  private clients = new Map<string, Client>();
  private readonly file: string;

  constructor(config: Config) {
    this.file = path.join(config.stateDir, "clients.json");
    this.load();
    if (config.oauthClientId) {
      this.clients.set(config.oauthClientId, {
        client_id: config.oauthClientId,
        client_secret: config.oauthClientSecret,
        client_id_issued_at: 0,
        redirect_uris: config.oauthRedirectUris,
        token_endpoint_auth_method: config.oauthClientSecret ? "client_secret_post" : "none",
        client_name: "Pre-configured client",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        preconfigured: true,
      });
    }
  }

  get(id: string): Client | undefined {
    return this.clients.get(id);
  }

  add(client: Client): void {
    const dynamic = [...this.clients.values()].filter((c) => !c.preconfigured);
    if (dynamic.length >= MAX_DYNAMIC_CLIENTS) {
      // Evict never-approved registrations first, so anonymous /register calls cannot push out a working client.
      const victim = dynamic.sort(
        (a, b) =>
          Number(a.last_authorized_at !== undefined) - Number(b.last_authorized_at !== undefined) ||
          (a.last_authorized_at ?? a.client_id_issued_at) - (b.last_authorized_at ?? b.client_id_issued_at),
      )[0];
      if (victim) this.clients.delete(victim.client_id);
    }
    this.clients.set(client.client_id, client);
    this.save();
  }

  markAuthorized(id: string): void {
    const client = this.clients.get(id);
    if (!client || client.preconfigured) return;
    client.last_authorized_at = Math.floor(Date.now() / 1000);
    this.save();
  }

  delete(id: string): boolean {
    const existed = this.clients.delete(id);
    if (existed) this.save();
    return existed;
  }

  private load(): void {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, "utf8")) as Client[];
      for (const c of raw) if (c?.client_id && Array.isArray(c.redirect_uris)) this.clients.set(c.client_id, c);
    } catch {
      // No saved state yet, or unreadable: start empty.
    }
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.${process.pid}.tmp`;
      const data = [...this.clients.values()].filter((c) => !c.preconfigured);
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch (err) {
      console.warn(`[oauth] could not persist clients to ${this.file}: ${(err as Error).message}`);
    }
  }
}

// ---------- rate limiting (failed logins, registrations) ----------

class WindowLimiter {
  private perIp = new Map<string, { count: number; resetAt: number }>();
  private global = { count: 0, resetAt: 0 };

  constructor(
    private readonly maxPerIp: number,
    private readonly maxGlobal: number,
    private readonly windowMs: number,
  ) {}

  blocked(ip: string): boolean {
    const now = Date.now();
    if (this.global.resetAt <= now) this.global = { count: 0, resetAt: now + this.windowMs };
    for (const [k, v] of this.perIp) if (v.resetAt <= now) this.perIp.delete(k);
    return this.global.count >= this.maxGlobal || (this.perIp.get(ip)?.count ?? 0) >= this.maxPerIp;
  }

  hit(ip: string): void {
    const now = Date.now();
    this.global.count++;
    const entry = this.perIp.get(ip);
    if (!entry || entry.resetAt <= now) this.perIp.set(ip, { count: 1, resetAt: now + this.windowMs });
    else entry.count++;
  }
}

// ---------- login page ----------

function renderLoginPage(opts: {
  params: AuthorizeParams;
  clientName: string;
  redirectHost: string;
  requireTotp?: boolean;
  error?: string;
}): string {
  const hidden = Object.entries(opts.params)
    .map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}">`)
    .join("\n        ");
  const error = opts.error
    ? `<p class="error" role="alert">${escapeHtml(opts.error)}</p>`
    : "";
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex">
  <title>Authorize — latch-mcp</title>
  <style>
    :root {
      --paper: #fbfbfa; --raised: #ffffff; --ink: #0b0b0c; --muted: #4a4a4f; --faint: #6b6b70;
      --rule: #dcdcd7; --teal: #2f7f7a; --on-teal: #fbfbfa; --error: #b42318; --focus: #2c3f9e;
      --sans: "Familjen Grotesk", ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
      --serif: "Source Serif 4", ui-serif, Georgia, serif;
      --mono: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
    }
    @media (prefers-color-scheme: dark) {
      :root { --paper: #111112; --raised: #202023; --ink: #f2f2ef; --muted: #b4b4b0; --faint: #8e8e8a;
              --rule: #323235; --error: #f0715f; --focus: #9fb0f5; }
    }
    * { box-sizing: border-box; border-radius: 0; }
    body { margin: 0; background: var(--paper); color: var(--ink); font-family: var(--serif); line-height: 1.5; }
    header { background: var(--teal); color: var(--on-teal); padding: 1rem 1.5rem; font-family: var(--sans);
             font-weight: 600; letter-spacing: .02em; }
    main { max-width: 32rem; margin: 0 auto; padding: 2.5rem 1.5rem; }
    h1 { font-family: var(--sans); font-size: 1.75rem; margin: 0 0 .5rem; }
    p { margin: 0 0 1rem; color: var(--muted); }
    code { font-family: var(--mono); font-size: .875em; color: var(--ink); }
    hr { border: 0; border-top: 1px solid var(--rule); margin: 1.5rem 0; }
    label { display: block; font-family: var(--sans); font-weight: 600; margin-bottom: .375rem; }
    label + input { margin-bottom: .75rem; }
    input[type=password], input[type=text] { width: 100%; padding: .625rem .75rem; font: 1rem var(--mono); color: var(--ink);
             background: var(--raised); border: 1px solid var(--ink); }
    input[aria-invalid=true] { border-width: 2px; border-color: var(--error); }
    input:focus-visible, button:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
    button { margin-top: 1rem; width: 100%; padding: .75rem 1rem; font: 600 1rem var(--sans); cursor: pointer;
             background: var(--ink); color: var(--paper); border: 2px solid var(--ink);
             transition: background 160ms cubic-bezier(.16,1,.3,1), color 160ms cubic-bezier(.16,1,.3,1); }
    button:hover { background: var(--paper); color: var(--ink); }
    .error { color: var(--error); font-family: var(--sans); border-left: 2px solid var(--error); padding-left: .75rem; }
    @media (prefers-reduced-motion: reduce) { button { transition: none; } }
  </style>
</head>
<body>
  <header>latch-mcp</header>
  <main>
    <h1>Authorize access</h1>
    <p><strong>${escapeHtml(opts.clientName)}</strong> asks for full developer access to this container.</p>
    <p>After you sign in, the authorization code goes to <code>${escapeHtml(opts.redirectHost)}</code>. Continue only if you started this connection.</p>
    <hr>
    <form method="post" action="/authorize" autocomplete="off">
        ${hidden}
        <label for="passphrase">Admin passphrase</label>
        <input id="passphrase" name="passphrase" type="password" required autofocus${opts.error ? ' aria-invalid="true" aria-describedby="err"' : ""}>
        ${opts.requireTotp ? `<label for="totp">Authenticator code (6 digits)</label>\n        <input id="totp" name="totp" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]{6}" required${opts.error ? ' aria-invalid="true" aria-describedby="err"' : ""}>` : ""}
        ${error.replace('class="error"', 'id="err" class="error"')}
        <button type="submit">Authorize</button>
    </form>
  </main>
</body>
</html>`;
}

function renderErrorPage(message: string): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Authorization error</title>
<style>body{font-family:ui-sans-serif,system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1.5rem;color:#0b0b0c;background:#fbfbfa}
h1{font-size:1.5rem}p{border-left:2px solid #b42318;padding-left:.75rem}</style></head>
<body><h1>Authorization error</h1><p>${escapeHtml(message)}</p></body></html>`;
}

// ---------- provider ----------

export interface OAuth {
  router: express.Router;
  requireBearer: RequestHandler;
  resourceUrl: string;
  resourceMetadataUrl: string;
}

export function createOAuth(config: Config): OAuth {
  const issuer = config.publicBaseUrl;
  const resourceUrl = `${issuer}/mcp`;
  const resourceMetadataUrl = `${issuer}/.well-known/oauth-protected-resource`;
  const secret = new TextEncoder().encode(config.jwtSecret);
  const clients = new ClientStore(config);
  const codes = new Map<string, AuthCode>();
  type TokenResponse = Awaited<ReturnType<typeof mintTokens>>;
  // jti -> expiry (ms); `response` is kept only during the reuse grace window
  const usedRefreshJtis = new Map<string, { expiresAt: number; reuseUntil: number; response?: Promise<TokenResponse> }>();
  const revokedJtis = new Map<string, number>();
  const loginLimiter = new WindowLimiter(LOGIN_MAX_FAILURES_PER_IP, LOGIN_MAX_FAILURES_GLOBAL, LOGIN_WINDOW_MS);
  const registerLimiter = new WindowLimiter(REGISTER_MAX_PER_IP, REGISTER_MAX_GLOBAL, REGISTER_WINDOW_MS);
  const tokenLimiter = new WindowLimiter(TOKEN_MAX_FAILURES_PER_IP, TOKEN_MAX_FAILURES_GLOBAL, TOKEN_WINDOW_MS);
  const authorizeGetLimiter = new WindowLimiter(AUTHORIZE_GET_MAX_PER_IP, AUTHORIZE_GET_MAX_GLOBAL, AUTHORIZE_GET_WINDOW_MS);

  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of codes) if (v.expiresAt <= now) codes.delete(k);
    for (const [k, exp] of revokedJtis) if (exp <= now) revokedJtis.delete(k);
    for (const [k, used] of usedRefreshJtis) {
      if (used.expiresAt <= now) usedRefreshJtis.delete(k);
      else if (used.reuseUntil <= now) delete used.response;
    }
  }, 60_000);
  sweep.unref();

  const router = express.Router();

  /** One JSON line per OAuth event. Never pass secrets, codes or tokens. */
  function logEvent(event: string, fields: Record<string, unknown>): void {
    console.log(JSON.stringify({ at: new Date().toISOString(), oauth: event, ...fields }));
  }

  // Log every OAuth JSON error (/register, /token, bearer 401 on /mcp): these calls come from the client's servers, not a browser.
  router.use((req, res, next) => {
    const json = res.json.bind(res);
    res.json = (body: unknown) => {
      const b = body as { error?: unknown; error_description?: unknown } | undefined;
      if (res.statusCode >= 400 && typeof b?.error === "string") {
        const reqBody = (req.body ?? {}) as Record<string, unknown>;
        logEvent("error", {
          path: req.path,
          status: res.statusCode,
          error: b.error,
          error_description: b.error_description,
          grant_type: str(reqBody.grant_type) || undefined,
          client_id: str(reqBody.client_id) || undefined,
          basic_auth: /^Basic\s/i.test(req.headers.authorization ?? "") || undefined,
          ip: clientIp(req, config),
        });
      }
      return json(body);
    };
    next();
  });
  const formAndJson = [express.urlencoded({ extended: false, limit: "64kb" }), express.json({ limit: "64kb" })];

  // CORS for metadata, registration, token and revocation endpoints (browser-based MCP clients need it).
  const cors: RequestHandler = (req, res, next) => {
    if (
      applyCorsHeaders(req, res, config.corsAllowedOrigins, {
        methods: "GET, POST, OPTIONS",
        headers: "Authorization, Content-Type, MCP-Protocol-Version",
      })
    ) {
      return;
    }
    next();
  };

  // ----- metadata -----

  const protectedResourceMetadata = {
    resource: resourceUrl,
    authorization_servers: [issuer],
    bearer_methods_supported: ["header"],
    scopes_supported: [SCOPE],
    resource_name: "latch-mcp",
  };
  const authorizationServerMetadata = {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    revocation_endpoint: `${issuer}/revoke`,
    ...(config.oauthDisableRegistration ? {} : { registration_endpoint: `${issuer}/register` }),
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    scopes_supported: [SCOPE],
  };

  router.all(["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"], cors, (_req, res) => {
    res.json(protectedResourceMetadata);
  });
  router.all("/.well-known/oauth-authorization-server", cors, (_req, res) => {
    res.json(authorizationServerMetadata);
  });

  // ----- dynamic client registration (RFC 7591) -----

  router.options(["/register", "/token", "/revoke"], cors);

  router.post("/register", cors, ...formAndJson, (req: Request, res: Response) => {
    if (config.oauthDisableRegistration) {
      res.status(403).json({ error: "registration_disabled", error_description: "Dynamic client registration is disabled" });
      return;
    }
    const ip = clientIp(req, config);
    if (registerLimiter.blocked(ip)) {
      res.status(429).setHeader("Retry-After", "3600").json({ error: "too_many_requests", error_description: "Too many registrations. Try again later." });
      return;
    }
    registerLimiter.hit(ip);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const redirectUris = body.redirect_uris;
    if (
      !Array.isArray(redirectUris) ||
      redirectUris.length === 0 ||
      redirectUris.length > MAX_REDIRECT_URIS ||
      !redirectUris.every((u) => typeof u === "string" && u.length <= MAX_REDIRECT_URI_LENGTH)
    ) {
      res.status(400).json({
        error: "invalid_redirect_uri",
        error_description: `redirect_uris must be 1-${MAX_REDIRECT_URIS} strings of at most ${MAX_REDIRECT_URI_LENGTH} characters`,
      });
      return;
    }
    const bad = (redirectUris as string[]).find((u) => !isAcceptableRedirectUri(u));
    if (bad) {
      res.status(400).json({
        error: "invalid_redirect_uri",
        error_description: `Redirect URI not allowed (use https, or http on localhost): ${bad}`,
      });
      return;
    }
    const disallowedHost = (redirectUris as string[]).find((u) => !isAllowedRedirectHost(u, config.oauthAllowedRedirectHosts));
    if (disallowedHost) {
      res.status(400).json({
        error: "invalid_redirect_uri",
        error_description: "Redirect URI host is not in OAUTH_ALLOWED_REDIRECT_HOSTS",
      });
      return;
    }
    const requestedMethod = str(body.token_endpoint_auth_method) || "client_secret_basic";
    if (!["none", "client_secret_post", "client_secret_basic"].includes(requestedMethod)) {
      res.status(400).json({ error: "invalid_client_metadata", error_description: "Unsupported token_endpoint_auth_method" });
      return;
    }
    const method = requestedMethod as AuthMethod;
    const grantTypes = Array.isArray(body.grant_types) ? (body.grant_types as unknown[]).map(String) : ["authorization_code", "refresh_token"];
    if (grantTypes.some((g) => !["authorization_code", "refresh_token"].includes(g))) {
      res.status(400).json({ error: "invalid_client_metadata", error_description: "Unsupported grant_types" });
      return;
    }
    const client: Client = {
      client_id: randomUUID(),
      client_secret: method === "none" ? undefined : randomBytes(32).toString("base64url"),
      client_id_issued_at: Math.floor(Date.now() / 1000),
      redirect_uris: redirectUris as string[],
      token_endpoint_auth_method: method,
      client_name: str(body.client_name).slice(0, 200) || undefined,
      grant_types: grantTypes,
      response_types: ["code"],
    };
    clients.add(client);
    logEvent("register", {
      client_id: client.client_id,
      client_name: client.client_name,
      token_endpoint_auth_method: method,
      grant_types: grantTypes,
      redirect_hosts: client.redirect_uris.map((u) => new URL(u).host),
    });
    const { preconfigured: _p, ...publicClient } = client;
    res.status(201).setHeader("Cache-Control", "no-store").json({
      ...publicClient,
      ...(client.client_secret ? { client_secret_expires_at: 0 } : {}),
    });
  });

  // ----- authorization endpoint -----

  function readAuthorizeParams(src: Record<string, unknown>): AuthorizeParams {
    return {
      response_type: str(src.response_type),
      client_id: str(src.client_id),
      redirect_uri: str(src.redirect_uri),
      code_challenge: str(src.code_challenge),
      code_challenge_method: str(src.code_challenge_method),
      state: str(src.state),
      scope: str(src.scope),
      resource: str(src.resource),
    };
  }

  /** Validates client + redirect URI. Errors here must NOT redirect (the target is untrusted). */
  function resolveClient(p: AuthorizeParams): { client: Client; redirectUri: string } {
    const client = p.client_id ? clients.get(p.client_id) : undefined;
    if (!client) throw new OAuthError("invalid_client", "Unknown client_id. Register the client first.");
    let redirectUri = p.redirect_uri;
    if (!redirectUri) {
      if (client.redirect_uris.length !== 1) throw new OAuthError("invalid_request", "redirect_uri is required");
      redirectUri = client.redirect_uris[0]!;
    }
    if (!client.redirect_uris.some((r) => redirectUriMatches(r, redirectUri))) {
      throw new OAuthError("invalid_request", "redirect_uri is not registered for this client");
    }
    if (!isAllowedRedirectHost(redirectUri, config.oauthAllowedRedirectHosts)) {
      throw new OAuthError("invalid_request", "redirect_uri host is not allowed");
    }
    return { client, redirectUri };
  }

  /** Validates the rest. Errors here are reported to the client by redirect. */
  function validateRequest(p: AuthorizeParams): void {
    if (p.response_type !== "code") throw new OAuthError("unsupported_response_type", "response_type must be 'code'");
    if (p.code_challenge_method !== "S256") throw new OAuthError("invalid_request", "code_challenge_method must be S256");
    if (!PKCE_CHALLENGE_RE.test(p.code_challenge)) throw new OAuthError("invalid_request", "code_challenge is missing or malformed");
    if (p.resource && !isOurResource(p.resource)) throw new OAuthError("invalid_target", "Unknown resource");
  }

  function isOurResource(resource: string): boolean {
    const r = resource.replace(/\/+$/, "");
    return r === resourceUrl || r === issuer;
  }

  function redirectWith(res: Response, redirectUri: string, params: Record<string, string>, status = 302): void {
    const url = new URL(redirectUri);
    for (const [k, v] of Object.entries(params)) if (v) url.searchParams.set(k, v);
    url.searchParams.set("iss", issuer); // RFC 9207
    res.redirect(status, url.toString());
  }

  /**
   * No form-action: browsers apply it to every redirect after the POST, and the client's callback may
   * redirect on to origins we cannot know. The passphrase and the checked redirect_uri protect the login.
   */
  function securePageHeaders(res: Response): void {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader(
      "Content-Security-Policy",
      `default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'`,
    );
  }

  function handleAuthorize(req: Request, res: Response): void {
    const source = (req.method === "POST" ? req.body : req.query) as Record<string, unknown>;
    const params = readAuthorizeParams(source ?? {});
    securePageHeaders(res);

    if (req.method === "GET") {
      const ip = clientIp(req, config);
      if (authorizeGetLimiter.blocked(ip)) {
        logEvent("authorize_rate_limited", { ip });
        res.status(429).setHeader("Retry-After", "900").type("html").send(renderErrorPage("Too many authorization requests. Wait 15 minutes and try again."));
        return;
      }
      authorizeGetLimiter.hit(ip);
    }

    let client: Client;
    let redirectUri: string;
    const redirectUriWasProvided = params.redirect_uri !== "";
    try {
      ({ client, redirectUri } = resolveClient(params));
    } catch (err) {
      logEvent("authorize_rejected", { client_id: params.client_id, reason: (err as Error).message });
      res.status(400).type("html").send(renderErrorPage((err as Error).message));
      return;
    }
    params.redirect_uri = redirectUri;

    try {
      validateRequest(params);
    } catch (err) {
      const e = err as OAuthError;
      logEvent("authorize_error", { client_id: client.client_id, error: e.error, error_description: e.description });
      redirectWith(res, redirectUri, { error: e.error, error_description: e.description, state: params.state }, req.method === "POST" ? 303 : 302);
      return;
    }

    const page = (error?: string) =>
      renderLoginPage({
        params,
        clientName: client.client_name || "An MCP client",
        redirectHost: new URL(redirectUri).host,
        requireTotp: Boolean(config.adminTotpSecret),
        error,
      });

    if (req.method === "GET") {
      res.type("html").send(page());
      return;
    }

    const ip = clientIp(req, config);
    if (loginLimiter.blocked(ip)) {
      logEvent("login_rate_limited", { client_id: client.client_id, ip });
      res.status(429).type("html").send(page("Too many failed attempts. Wait 15 minutes and try again."));
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const passOk = safeEqual(str(body.passphrase), config.adminPassphrase);
    const totpOk = config.adminTotpSecret ? verifyTotp(config.adminTotpSecret, str(body.totp)) : true;
    if (!passOk || !totpOk) {
      loginLimiter.hit(ip);
      logEvent("login_failed", { client_id: client.client_id, ip });
      res
        .status(401)
        .type("html")
        .send(page(config.adminTotpSecret ? "Invalid passphrase or authenticator code." : "Wrong passphrase."));
      return;
    }

    const code = randomBytes(32).toString("base64url");
    clients.markAuthorized(client.client_id);
    codes.set(code, {
      clientId: client.client_id,
      redirectUri,
      redirectUriProvided: redirectUriWasProvided,
      codeChallenge: params.code_challenge,
      scope: SCOPE,
      expiresAt: Date.now() + AUTH_CODE_TTL_MS,
    });
    logEvent("login_ok", { client_id: client.client_id, redirect_host: new URL(redirectUri).host });
    redirectWith(res, redirectUri, { code, state: params.state }, 303);
  }

  router.get("/authorize", handleAuthorize);
  router.post("/authorize", express.urlencoded({ extended: false, limit: "64kb" }), handleAuthorize);

  // ----- token endpoint -----

  function authenticateClient(req: Request): Client {
    const body = (req.body ?? {}) as Record<string, unknown>;
    let clientId = str(body.client_id);
    let clientSecret = str(body.client_secret);
    let usedBasic = false;
    const basic = /^Basic\s+(\S+)$/i.exec(req.headers.authorization ?? "");
    if (basic) {
      const decoded = Buffer.from(basic[1]!, "base64").toString("utf8");
      const idx = decoded.indexOf(":");
      if (idx < 0) throw new OAuthError("invalid_client", "Malformed Basic authorization", 401);
      // RFC 6749 §2.3.1: both parts are form-urlencoded.
      const formDecode = (v: string) => {
        try {
          return decodeURIComponent(v.replace(/\+/g, " "));
        } catch {
          throw new OAuthError("invalid_client", "Malformed Basic authorization", 401);
        }
      };
      clientId = formDecode(decoded.slice(0, idx));
      clientSecret = formDecode(decoded.slice(idx + 1));
      usedBasic = true;
    }
    const client = clientId ? clients.get(clientId) : undefined;
    if (!client) throw new OAuthError("invalid_client", "Client authentication failed", 401);
    if (client.client_secret) {
      if (!clientSecret || !safeEqual(clientSecret, client.client_secret)) {
        throw new OAuthError("invalid_client", "Client authentication failed", 401);
      }
    } else if (usedBasic && clientSecret) {
      throw new OAuthError("invalid_client", "Client authentication failed", 401);
    }
    return client;
  }

  async function mintTokens(clientId: string, scope: string) {
    const now = Math.floor(Date.now() / 1000);
    const accessToken = await new SignJWT({ typ: "access", client_id: clientId, scope })
      .setProtectedHeader({ alg: "HS256", typ: "at+jwt" })
      .setIssuer(issuer)
      .setAudience(resourceUrl)
      .setSubject("admin")
      .setJti(randomUUID())
      .setIssuedAt(now)
      .setExpirationTime(now + ACCESS_TOKEN_TTL_S)
      .sign(secret);
    const refreshToken = await new SignJWT({ typ: "refresh", client_id: clientId, scope })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setIssuer(issuer)
      .setAudience(`${issuer}/token`)
      .setSubject("admin")
      .setJti(randomUUID())
      .setIssuedAt(now)
      .setExpirationTime(now + REFRESH_TOKEN_TTL_S)
      .sign(secret);
    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL_S,
      refresh_token: refreshToken,
      scope,
    };
  }

  router.post("/token", cors, ...formAndJson, async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Pragma", "no-cache");
    const ip = clientIp(req, config);
    if (tokenLimiter.blocked(ip)) {
      res.status(429).setHeader("Retry-After", "900").json({ error: "too_many_requests", error_description: "Too many failed token attempts. Try again later." });
      return;
    }
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const grantType = str(body.grant_type);
      if (grantType !== "authorization_code" && grantType !== "refresh_token") {
        throw new OAuthError("unsupported_grant_type", "grant_type must be authorization_code or refresh_token");
      }
      const client = authenticateClient(req);
      if (str(body.resource) && !isOurResource(str(body.resource))) {
        throw new OAuthError("invalid_target", "Unknown resource");
      }

      if (grantType === "authorization_code") {
        const code = str(body.code);
        const record = code ? codes.get(code) : undefined;
        if (code) codes.delete(code); // single use, even on failure
        if (!record || record.expiresAt <= Date.now()) throw new OAuthError("invalid_grant", "Invalid or expired authorization code");
        if (record.clientId !== client.client_id) throw new OAuthError("invalid_grant", "Code was issued to another client");
        const redirectUri = str(body.redirect_uri);
        if (record.redirectUriProvided ? redirectUri !== record.redirectUri : redirectUri && redirectUri !== record.redirectUri) {
          throw new OAuthError("invalid_grant", "redirect_uri mismatch");
        }
        const verifier = str(body.code_verifier);
        if (!PKCE_VERIFIER_RE.test(verifier)) throw new OAuthError("invalid_grant", "code_verifier is missing or malformed");
        if (!safeEqual(pkceChallenge(verifier), record.codeChallenge)) throw new OAuthError("invalid_grant", "PKCE verification failed");
        res.json(await mintTokens(client.client_id, record.scope));
        logEvent("token", { grant_type: grantType, client_id: client.client_id });
        return;
      }

      // refresh_token grant with rotation: each refresh token is single use, but a replay inside
      // REFRESH_REUSE_GRACE_MS gets the same new tokens (parallel or retried refreshes do not log the client out)
      const token = str(body.refresh_token);
      if (!token) throw new OAuthError("invalid_request", "refresh_token is required");
      let payload;
      try {
        ({ payload } = await jwtVerify(token, secret, { issuer, audience: `${issuer}/token`, algorithms: ["HS256"] }));
      } catch {
        throw new OAuthError("invalid_grant", "Invalid or expired refresh token");
      }
      if (payload.typ !== "refresh" || payload.client_id !== client.client_id || !payload.jti) {
        throw new OAuthError("invalid_grant", "Refresh token was not issued to this client");
      }
      if (revokedJtis.has(payload.jti)) {
        throw new OAuthError("invalid_grant", "Refresh token has been revoked");
      }
      const used = usedRefreshJtis.get(payload.jti);
      if (used) {
        if (!used.response || used.reuseUntil <= Date.now()) throw new OAuthError("invalid_grant", "Refresh token already used");
        res.json(await used.response);
        logEvent("token", { grant_type: grantType, client_id: client.client_id, reused: true });
        return;
      }
      const response = mintTokens(client.client_id, str(payload.scope) || SCOPE);
      usedRefreshJtis.set(payload.jti, { expiresAt: (payload.exp ?? 0) * 1000, reuseUntil: Date.now() + REFRESH_REUSE_GRACE_MS, response });
      res.json(await response);
      logEvent("token", { grant_type: grantType, client_id: client.client_id });
    } catch (err) {
      if (err instanceof OAuthError) {
        tokenLimiter.hit(ip);
        if (err.status === 401) res.setHeader("WWW-Authenticate", 'Basic realm="latch-mcp"');
        res.status(err.status).json({ error: err.error, error_description: err.description });
        return;
      }
      console.error("[oauth] token endpoint error", err);
      res.status(500).json({ error: "server_error" });
    }
  });

  // ----- revocation endpoint (RFC 7009 + admin client revocation) -----

  async function revokeJwt(token: string, expectedClientId?: string): Promise<string | undefined> {
    for (const audience of [resourceUrl, `${issuer}/token`]) {
      try {
        const { payload } = await jwtVerify(token, secret, { issuer, audience, algorithms: ["HS256"] });
        if (expectedClientId && payload.client_id !== expectedClientId) return undefined;
        if (typeof payload.jti === "string") {
          revokedJtis.set(payload.jti, (payload.exp ?? Math.floor(Date.now() / 1000) + ACCESS_TOKEN_TTL_S) * 1000);
          return typeof payload.client_id === "string" ? payload.client_id : undefined;
        }
      } catch {
        // try next audience or ignore invalid token per RFC 7009 §2.2
      }
    }
    return undefined;
  }

  router.post("/revoke", cors, ...formAndJson, async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Pragma", "no-cache");
    const ip = clientIp(req, config);
    const body = (req.body ?? {}) as Record<string, unknown>;

    // Admin mode: passphrase (+ optional TOTP) revokes an entire client_id or a token immediately.
    if (typeof body.passphrase === "string") {
      if (loginLimiter.blocked(ip)) {
        res.status(429).setHeader("Retry-After", "900").json({ error: "too_many_requests", error_description: "Too many failed attempts. Wait 15 minutes and try again." });
        return;
      }
      const passOk = safeEqual(body.passphrase, config.adminPassphrase);
      const totpOk = config.adminTotpSecret ? verifyTotp(config.adminTotpSecret, str(body.totp)) : true;
      if (!passOk || !totpOk) {
        loginLimiter.hit(ip);
        logEvent("revoke_failed", { ip });
        res.status(401).json({ error: "unauthorized", error_description: "Admin authentication failed" });
        return;
      }
      const targetClientId = str(body.client_id);
      const token = str(body.token);
      if (!targetClientId && !token) {
        res.status(400).json({ error: "invalid_request", error_description: "Provide client_id or token to revoke" });
        return;
      }
      let clientRevoked = false;
      if (targetClientId) {
        clientRevoked = clients.delete(targetClientId);
        logEvent("client_revoked", { client_id: targetClientId, existed: clientRevoked, ip });
      }
      if (token) {
        const cid = await revokeJwt(token);
        logEvent("token_revoked", { client_id: cid, admin: true, ip });
      }
      res.json({ revoked: true, ...(targetClientId ? { client_id: targetClientId, client_existed: clientRevoked } : {}) });
      return;
    }

    // Standard RFC 7009 client token revocation.
    if (tokenLimiter.blocked(ip)) {
      res.status(429).setHeader("Retry-After", "900").json({ error: "too_many_requests", error_description: "Too many failed attempts. Try again later." });
      return;
    }
    try {
      const client = authenticateClient(req);
      const token = str(body.token);
      if (token) {
        await revokeJwt(token, client.client_id);
        logEvent("token_revoked", { client_id: client.client_id, ip });
      }
      res.status(200).json({});
    } catch (err) {
      if (err instanceof OAuthError) {
        tokenLimiter.hit(ip);
        if (err.status === 401) res.setHeader("WWW-Authenticate", 'Basic realm="latch-mcp"');
        res.status(err.status).json({ error: err.error, error_description: err.description });
        return;
      }
      console.error("[oauth] revoke endpoint error", err);
      res.status(500).json({ error: "server_error" });
    }
  });

  // ----- bearer middleware for /mcp -----

  const requireBearer: RequestHandler = async (req: Request, res: Response, next: NextFunction) => {
    const header = req.headers.authorization ?? "";
    const match = /^Bearer\s+(.+)$/i.exec(header);
    const challenge = (extra = "") => `Bearer resource_metadata="${resourceMetadataUrl}"${extra}`;
    if (!match) {
      res.setHeader("WWW-Authenticate", challenge());
      res.status(401).json({ error: "unauthorized", error_description: "Missing bearer token" });
      return;
    }
    try {
      const { payload } = await jwtVerify(match[1]!.trim(), secret, { issuer, audience: resourceUrl, algorithms: ["HS256"] });
      const clientId = typeof payload.client_id === "string" ? payload.client_id : "";
      if (
        payload.typ !== "access" ||
        !clientId ||
        !clients.get(clientId) ||
        (typeof payload.jti === "string" && revokedJtis.has(payload.jti))
      ) {
        throw new Error("token invalid or revoked");
      }
      res.locals.oauthClientId = clientId;
      next();
    } catch {
      res.setHeader("WWW-Authenticate", challenge(', error="invalid_token", error_description="The access token is invalid or expired"'));
      res.status(401).json({ error: "invalid_token", error_description: "The access token is invalid or expired" });
    }
  };

  return { router, requireBearer, resourceUrl, resourceMetadataUrl };
}
