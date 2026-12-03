// HTTP + OAuth end to end: real Keycloak issues tokens, real MCP client calls
// the server over Streamable HTTP, server queries a real Business Central.
// Needs BC_* env and OIDC_ISSUER (see demo/keycloak). Skips if OIDC_ISSUER is unset.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createApp } from "../http.js";

const issuer = process.env.OIDC_ISSUER;
const PORT = 3333;
const URL_MCP = new URL(`http://localhost:${PORT}/mcp`);
const skip = !issuer && "OIDC_ISSUER not set";

let server: Server;
before(async () => {
  if (skip) return;
  const { app } = await createApp({ port: PORT, publicUrl: URL_MCP, issuer: issuer!, scope: "bc.read" });
  await new Promise<void>(r => { server = app.listen(PORT, () => r()); });
});
after(() => server?.close());

async function token(user: string, scope = "openid bc.read"): Promise<string> {
  const r = await fetch(`${issuer}/protocol/openid-connect/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "password", client_id: "mcp-client", username: user, password: `${user}-demo`, scope }),
  });
  const j: any = await r.json();
  if (!j.access_token) throw new Error(JSON.stringify(j));
  return j.access_token;
}

async function client(tok: string) {
  const c = new Client({ name: "http-e2e", version: "0" });
  const t = new StreamableHTTPClientTransport(URL_MCP, { requestInit: { headers: { Authorization: `Bearer ${tok}` } } });
  await c.connect(t);
  return { c, t };
}

test("no token: 401 with a pointer to the OAuth metadata", { skip }, async () => {
  const r = await fetch(URL_MCP, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(r.status, 401);
  assert.match(r.headers.get("www-authenticate") ?? "", /resource_metadata=".*oauth-protected-resource/);
});

test("protected resource metadata names the issuer and scope", { skip }, async () => {
  const r = await fetch(`http://localhost:${PORT}/.well-known/oauth-protected-resource/mcp`);
  assert.equal(r.status, 200);
  const m: any = await r.json();
  assert.equal(m.resource, URL_MCP.href);
  assert.ok(m.authorization_servers.some((s: string) => s.startsWith(issuer!)));
  assert.deepEqual(m.scopes_supported, ["bc.read"]);
});

test("token issued for another audience is rejected (401)", { skip }, async () => {
  const t = await token("alice", "openid");
  const r = await fetch(URL_MCP, { method: "POST", headers: { "content-type": "application/json", Authorization: `Bearer ${t}` }, body: "{}" });
  assert.equal(r.status, 401);
});

test("forged token is rejected", { skip }, async () => {
  const real = await token("alice");
  const [h, p] = real.split(".");
  const r = await fetch(URL_MCP, { method: "POST", headers: { "content-type": "application/json", Authorization: `Bearer ${h}.${p}.AAAA` }, body: "{}" });
  assert.equal(r.status, 401);
});

test("token for this server but without bc.read scope is refused (403)", { skip }, async () => {
  const t = await token("alice", "openid bc.other");
  const r = await fetch(URL_MCP, { method: "POST", headers: { "content-type": "application/json", Authorization: `Bearer ${t}` }, body: "{}" });
  assert.equal(r.status, 403);
});

test("valid token: MCP client lists tools and reads Business Central", { skip }, async () => {
  const { c } = await client(await token("alice"));
  const { tools } = await c.listTools();
  assert.equal(tools.length, 4);
  const r: any = await c.callTool({ name: "check_item_availability", arguments: { query: "1896-S", quantity: 5 } });
  const [item] = JSON.parse(r.content[0].text);
  assert.equal(item.number, "1896-S");
  assert.equal(typeof item.canCover, "boolean");
  await c.close();
});

test("another user cannot reuse someone's session id", { skip }, async () => {
  const { c, t } = await client(await token("alice"));
  const sid = t.sessionId!;
  assert.ok(sid);
  const bob = await token("bob");
  const r = await fetch(URL_MCP, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", Authorization: `Bearer ${bob}`, "mcp-session-id": sid, "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list" }),
  });
  assert.equal(r.status, 403);
  await c.close();
});
