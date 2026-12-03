// End-to-end test: starts the real server over stdio with a real MCP client,
// against a real Business Central (set BC_* env). No mocks.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const env = Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== undefined)) as Record<string, string>;

import { after } from "node:test";
const open: Client[] = [];
after(async () => { await Promise.all(open.map(c => c.close().catch(() => {}))); });

async function connect(extraEnv: Record<string, string> = {}) {
  const client = new Client({ name: "e2e", version: "0" });
  await client.connect(new StdioClientTransport({ command: "node", args: ["dist/index.js"], env: { ...env, ...extraEnv } }));
  open.push(client);
  return client;
}
const json = (r: any) => {
  const d = JSON.parse(r.content[0].text);
  return d.data ?? d;
};

test("lists four read-only tools", async () => {
  const c = await connect();
  const { tools } = await c.listTools();
  assert.deepEqual(tools.map(t => t.name).sort(), ["check_item_availability", "customer_overview", "find_customers", "list_open_orders"]);
  assert.ok(tools.every(t => t.annotations?.readOnlyHint === true));
  await c.close();
});

test("find_customers by name, case-insensitive first letter", async () => {
  const c = await connect();
  const rows = json(await c.callTool({ name: "find_customers", arguments: { query: "adatum" } }));
  assert.ok(rows.length >= 1);
  assert.match(rows[0].name, /Adatum/);
  assert.equal(rows[0]["@odata.etag"], undefined, "etag must be stripped");
  await c.close();
});

test("customer_overview totals match the orders it returns", async () => {
  const c = await connect();
  const d = json(await c.callTool({ name: "customer_overview", arguments: { customerNumber: "30000" } }));
  assert.equal(d.customer.number, "30000");
  const sum = d.openOrders.latest.reduce((s: number, o: any) => s + o.amountIncludingVAT, 0);
  assert.equal(d.openOrders.count, d.openOrders.latest.length);
  assert.ok(Math.abs(sum - d.openOrders.totalIncludingVAT) < 0.01);
  await c.close();
});

test("list_open_orders due filter only returns due orders", async () => {
  const c = await connect();
  const rows = json(await c.callTool({ name: "list_open_orders", arguments: { dueOnOrBefore: "2026-05-01", limit: 25 } }));
  assert.ok(rows.length > 0);
  assert.ok(rows.every((o: any) => o.requestedDeliveryDate <= "2026-05-01"));
  await c.close();
});

test("check_item_availability answers can-we-ship", async () => {
  const c = await connect();
  const [item] = json(await c.callTool({ name: "check_item_availability", arguments: { query: "1896-S", quantity: 10 } }));
  assert.equal(item.number, "1896-S");
  assert.equal(item.canCover, item.available >= 10);
  const [big] = json(await c.callTool({ name: "check_item_availability", arguments: { query: "1896-S", quantity: 1e9 } }));
  assert.equal(big.canCover, false);
  await c.close();
});

test("quote in model input cannot break the OData filter", async () => {
  const c = await connect();
  const r: any = await c.callTool({ name: "find_customers", arguments: { query: "x') or (1 eq 1" } });
  assert.notEqual(r.isError, true);
  assert.deepEqual(json(r), []);
  await c.close();
});

test("unknown customer is a clear error, not a crash", async () => {
  const c = await connect();
  const r: any = await c.callTool({ name: "customer_overview", arguments: { customerNumber: "NOPE-999" } });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /not found/);
  await c.close();
});

test("wrong password gives a 401 hint", async () => {
  const c = await connect({ BC_PASSWORD: "wrong" });
  const r: any = await c.callTool({ name: "find_customers", arguments: { query: "Adatum" } });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /401[\s\S]*Credentials/);
  await c.close();
});
