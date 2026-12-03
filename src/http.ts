// Remote transport: Streamable HTTP + OAuth 2.1 resource server.
// The server does not issue tokens. It trusts an external OpenID provider
// (Keycloak, Microsoft Entra ID, Auth0...) and verifies access tokens against its JWKS.
import { randomUUID } from "node:crypto";
import express from "express";
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { mcpAuthMetadataRouter, getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { BcClient, configFromEnv } from "./bc.js";
import { tools, fail } from "./tools.js";

export interface HttpOptions {
  port: number;
  publicUrl: URL;           // e.g. https://bc-mcp.example.com/mcp
  issuer: string;           // OIDC issuer, e.g. https://kc.example.com/realms/acme
  audience?: string;        // expected "aud" (defaults to publicUrl origin + path)
  scope: string;            // required scope, default bc.read
}

export function optionsFromEnv(env = process.env): HttpOptions {
  const port = Number(env.PORT ?? 3333);
  const publicUrl = new URL(env.MCP_PUBLIC_URL ?? `http://localhost:${port}/mcp`);
  const issuer = env.OIDC_ISSUER;
  if (!issuer) throw new Error("OIDC_ISSUER is required for HTTP mode");
  return { port, publicUrl, issuer: issuer.replace(/\/$/, ""), audience: env.OIDC_AUDIENCE, scope: env.MCP_SCOPE ?? "bc.read" };
}

function buildServer(bc: BcClient): McpServer {
  const server = new McpServer({ name: "bc-mcp", version: "0.2.0" });
  for (const [name, t] of Object.entries(tools)) {
    server.registerTool(
      name,
      { description: t.description, inputSchema: t.input as any, annotations: { readOnlyHint: true, openWorldHint: false } },
      async (args: any) => {
        try { return await (t.run as any)(bc, args); } catch (e) { return fail(e); }
      },
    );
  }
  return server;
}

export async function createApp(opts: HttpOptions, bc = new BcClient(configFromEnv())) {
  const disc = await (await fetch(`${opts.issuer}/.well-known/openid-configuration`)).json() as any;
  if (!disc.jwks_uri) throw new Error(`No jwks_uri at ${opts.issuer}`);
  const jwks = createRemoteJWKSet(new URL(disc.jwks_uri));
  const audience = opts.audience ?? opts.publicUrl.href;

  const verifier = {
    async verifyAccessToken(token: string): Promise<AuthInfo> {
      let p: JWTPayload & { scope?: string; azp?: string; client_id?: string };
      try {
        ({ payload: p } = await jwtVerify(token, jwks, { issuer: disc.issuer, audience }));
      } catch (e: any) {
        throw new InvalidTokenError(`Token rejected: ${e.code ?? e.message}`);
      }
      // Sessions are bound to the user. A token without a subject cannot be bound, so refuse it.
      if (!p.sub) throw new InvalidTokenError("Token has no subject (sub); cannot bind the session to a user");
      return {
        token,
        clientId: String(p.azp ?? p.client_id ?? ""),
        scopes: String(p.scope ?? "").split(" ").filter(Boolean),
        expiresAt: p.exp,
        extra: { sub: p.sub },
      };
    },
  };

  const app = express();
  app.use(express.json({ limit: "1mb" }));

  // RFC 9728 protected resource metadata, so clients can discover where to log in.
  app.use(mcpAuthMetadataRouter({
    oauthMetadata: {
      issuer: disc.issuer,
      authorization_endpoint: disc.authorization_endpoint,
      token_endpoint: disc.token_endpoint,
      response_types_supported: disc.response_types_supported ?? ["code"],
      code_challenge_methods_supported: disc.code_challenge_methods_supported ?? ["S256"],
      registration_endpoint: disc.registration_endpoint,
      jwks_uri: disc.jwks_uri,
    } as any,
    resourceServerUrl: opts.publicUrl,
    scopesSupported: [opts.scope],
    resourceName: "Business Central (read-only)",
  }));

  const auth = requireBearerAuth({
    verifier,
    requiredScopes: [opts.scope],
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(opts.publicUrl),
  });

  // Session per client; each session is bound to the user who opened it.
  const sessions = new Map<string, { transport: StreamableHTTPServerTransport; sub: unknown }>();
  const path = opts.publicUrl.pathname;

  app.post(path, auth, async (req: any, res) => {
    const sid = req.headers["mcp-session-id"] as string | undefined;
    const sub = req.auth?.extra?.sub;
    if (sid) {
      const s = sessions.get(sid);
      if (!s) return res.status(404).json({ jsonrpc: "2.0", error: { code: -32001, message: "Unknown session" }, id: null });
      if (s.sub !== sub) return res.status(403).json({ jsonrpc: "2.0", error: { code: -32002, message: "Session belongs to another user" }, id: null });
      return s.transport.handleRequest(req, res, req.body);
    }
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => { sessions.set(id, { transport, sub }); },
    });
    transport.onclose = () => { if (transport.sessionId) sessions.delete(transport.sessionId); };
    await buildServer(bc).connect(transport);
    await transport.handleRequest(req, res, req.body);
  });

  const bySession = async (req: any, res: any) => {
    const s = sessions.get(req.headers["mcp-session-id"] as string);
    if (!s) return res.status(404).end();
    if (s.sub !== req.auth?.extra?.sub) return res.status(403).end();
    await s.transport.handleRequest(req, res);
  };
  app.get(path, auth, bySession);
  app.delete(path, auth, bySession);
  app.get("/healthz", (_req, res) => res.json({ ok: true }));

  return { app, sessions };
}
