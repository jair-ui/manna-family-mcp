import express, { Response } from "express";
import { createHmac, timingSafeEqual } from "crypto";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { InvalidGrantError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthServerProvider, AuthorizationParams } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { OAuthClientInformationFull, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`❌ ${name} is not set.`);
    process.exit(1);
  }
  return value;
}

const PORT = Number(process.env.PORT);
const PUBLIC_URL = requireEnv("PUBLIC_URL").replace(/\/$/, "");
const GOOGLE_CLIENT_ID = requireEnv("GOOGLE_CLIENT_ID");
const GOOGLE_CLIENT_SECRET = requireEnv("GOOGLE_CLIENT_SECRET");
const TOKEN_SECRET = requireEnv("TOKEN_SECRET");
const ALLOWED_DOMAIN = process.env.ALLOWED_DOMAIN ?? "wearemanna.org";

const GOOGLE_CALLBACK = `${PUBLIC_URL}/oauth/google/callback`;
const MCP_URL = new URL(`${PUBLIC_URL}/mcp`);
// ChatGPT may be registered with the bare service URL, so "/" is a resource too.
const ROOT_URL = new URL(`${PUBLIC_URL}/`);
const ACCESS_TTL = 60 * 60;
const REFRESH_TTL = 30 * 24 * 60 * 60;

// ─── Signed tokens ──────────────────────────────────────────────────────────
// Everything (client registrations, auth codes, tokens) is an HMAC-signed blob,
// so Cloud Run instances can restart or scale without shared storage.
// Rotating TOKEN_SECRET invalidates every outstanding token at once.

function sign(kind: string, payload: Record<string, unknown>, ttlSeconds: number): string {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const body = Buffer.from(JSON.stringify({ ...payload, k: kind, exp })).toString("base64url");
  const sig = createHmac("sha256", TOKEN_SECRET).update(body).digest("base64url");
  return `${body}.${sig}`;
}

function verify(kind: string, token: string): Record<string, any> | null {
  const [body, sig] = token.split(".");
  if (!body || !sig) return null;
  const expected = createHmac("sha256", TOKEN_SECRET).update(body).digest();
  const given = Buffer.from(sig, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (payload.k !== kind || payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
}

// ─── OAuth provider (our server ↔ ChatGPT/Claude, delegating login to Google) ─

const clientsStore: OAuthRegisteredClientsStore = {
  getClient(clientId) {
    const payload = verify("client", clientId);
    if (!payload) return undefined;
    return { ...(payload.info as object), client_id: clientId } as OAuthClientInformationFull;
  },
  registerClient(client) {
    // All clients are public (PKCE only) so no secret ever has to be stored.
    const info = {
      redirect_uris: client.redirect_uris,
      client_name: client.client_name,
      grant_types: client.grant_types,
      response_types: client.response_types,
      token_endpoint_auth_method: "none",
    };
    const clientId = sign("client", { info }, 10 * 365 * 24 * 60 * 60);
    return { ...info, client_id: clientId, client_id_issued_at: Math.floor(Date.now() / 1000) };
  },
};

function issueTokens(email: string, clientId: string): OAuthTokens {
  return {
    access_token: sign("access", { email, cid: clientId }, ACCESS_TTL),
    token_type: "Bearer",
    expires_in: ACCESS_TTL,
    refresh_token: sign("refresh", { email, cid: clientId }, REFRESH_TTL),
  };
}

function readCode(client: OAuthClientInformationFull, code: string) {
  const payload = verify("code", code);
  if (!payload || payload.cid !== client.client_id) {
    throw new InvalidGrantError("Invalid or expired authorization code");
  }
  return payload;
}

const provider: OAuthServerProvider = {
  clientsStore,

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response) {
    const state = sign("state", {
      cid: client.client_id,
      ru: params.redirectUri,
      cc: params.codeChallenge,
      st: params.state,
    }, 10 * 60);
    const google = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    google.search = new URLSearchParams({
      client_id: GOOGLE_CLIENT_ID,
      redirect_uri: GOOGLE_CALLBACK,
      response_type: "code",
      scope: "openid email profile",
      hd: ALLOWED_DOMAIN,
      prompt: "select_account",
      state,
    }).toString();
    res.redirect(google.toString());
  },

  async challengeForAuthorizationCode(client, code) {
    return readCode(client, code).cc;
  },

  async exchangeAuthorizationCode(client, code, _verifier, redirectUri) {
    const payload = readCode(client, code);
    if (redirectUri && redirectUri !== payload.ru) {
      throw new InvalidGrantError("redirect_uri does not match the authorization request");
    }
    return issueTokens(payload.email, client.client_id);
  },

  async exchangeRefreshToken(client, refreshToken) {
    const payload = verify("refresh", refreshToken);
    if (!payload || payload.cid !== client.client_id) {
      throw new InvalidGrantError("Invalid or expired refresh token");
    }
    return issueTokens(payload.email, client.client_id);
  },

  async verifyAccessToken(token): Promise<AuthInfo> {
    const payload = verify("access", token);
    if (!payload) throw new InvalidTokenError("Invalid or expired access token");
    return {
      token,
      clientId: payload.cid,
      scopes: [],
      expiresAt: payload.exp,
      extra: { email: payload.email },
    };
  },
};

// ─── Google callback ────────────────────────────────────────────────────────

async function emailFromGoogleCode(code: string): Promise<string> {
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: GOOGLE_CLIENT_ID,
      client_secret: GOOGLE_CLIENT_SECRET,
      redirect_uri: GOOGLE_CALLBACK,
      grant_type: "authorization_code",
    }),
  });
  const data = await response.json() as { id_token?: string; error?: string };
  if (!response.ok || !data.id_token) throw new Error(`Google sign-in failed: ${data.error ?? response.status}`);

  // The id_token came straight from Google over TLS, so its claims can be trusted without re-verifying the signature.
  const claims = JSON.parse(Buffer.from(data.id_token.split(".")[1], "base64url").toString("utf8"));
  const email = String(claims.email ?? "").toLowerCase();
  if (claims.aud !== GOOGLE_CLIENT_ID || !claims.email_verified ||
      claims.hd !== ALLOWED_DOMAIN || !email.endsWith(`@${ALLOWED_DOMAIN}`)) {
    throw new Error(`Only @${ALLOWED_DOMAIN} accounts can use this app.`);
  }
  return email;
}

// ─── HTTP server ────────────────────────────────────────────────────────────

export function startHttpServer(createServer: () => Server) {
  const app = express();
  app.set("trust proxy", 1);

  app.use(mcpAuthRouter({
    provider,
    issuerUrl: new URL(PUBLIC_URL),
    resourceServerUrl: MCP_URL,
    resourceName: "Manna Family",
  }));

  app.get("/oauth/google/callback", async (req, res) => {
    const state = verify("state", String(req.query.state ?? ""));
    if (!state) {
      res.status(400).send("Sign-in link expired. Please try connecting again.");
      return;
    }
    const back = new URL(state.ru);
    if (state.st) back.searchParams.set("state", state.st);
    try {
      if (req.query.error) throw new Error(String(req.query.error));
      const email = await emailFromGoogleCode(String(req.query.code ?? ""));
      back.searchParams.set("code", sign("code", { email, cid: state.cid, ru: state.ru, cc: state.cc }, 5 * 60));
    } catch (err) {
      back.searchParams.set("error", "access_denied");
      back.searchParams.set("error_description", err instanceof Error ? err.message : String(err));
    }
    res.redirect(back.toString());
  });

  // RFC 9728 metadata for the root resource ("/.well-known/oauth-protected-resource").
  // Without it, a client registered at "/" finds no metadata for its own URL and
  // the "/mcp" metadata names a different resource, which ChatGPT rejects.
  app.get("/.well-known/oauth-protected-resource", (_req, res) => {
    res.set("Access-Control-Allow-Origin", "*").json({
      resource: ROOT_URL.href,
      authorization_servers: [ROOT_URL.href],
      resource_name: "Manna Family",
    });
  });

  const bearerFor = (resource: URL) => requireBearerAuth({
    verifier: provider,
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resource),
  });

  // Also served at "/" because ChatGPT apps may be registered with the bare service URL.
  app.post("/mcp", bearerFor(MCP_URL), express.json(), handleMcp);
  app.post("/", bearerFor(ROOT_URL), express.json(), handleMcp);

  async function handleMcp(req: express.Request, res: Response) {
    const rpc = Array.isArray(req.body) ? req.body[0] : req.body;
    const label = [rpc?.method, rpc?.params?.name].filter(Boolean).join(" ") || "unknown";
    const user = (req as express.Request & { auth?: AuthInfo }).auth?.extra?.email ?? "unknown";
    res.on("finish", () => {
      console.error(`MCP ${req.path} ${label} by ${user} -> ${res.statusCode} (protocol ${req.get("mcp-protocol-version") ?? "none"})`);
    });
    const server = createServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      transport.close();
      server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  }

  const methodNotAllowed = (_req: express.Request, res: Response) => {
    res.status(405).set("Allow", "POST").send("Method Not Allowed");
  };

  // This server is stateless: no standalone SSE stream (GET) or sessions (DELETE).
  // MCP clients must get 405 here, not an HTML page, or they treat the endpoint as broken.
  app.get("/", (req, res, next) => {
    if (req.accepts(["text/html", "text/event-stream"]) === "text/event-stream") return methodNotAllowed(req, res);
    next();
  });
  app.delete("/", methodNotAllowed);
  app.all("/mcp", methodNotAllowed);

  app.get("/", (_req, res) => {
    res.send("Manna Family MCP is running.");
  });

  app.listen(PORT, () => {
    console.error(`✅ Manna Family MCP (HTTP) listening on ${PORT} — ${MCP_URL}`);
  });
}
