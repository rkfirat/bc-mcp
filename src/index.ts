#!/usr/bin/env node
// bc-mcp: read-only MCP server for Microsoft Dynamics 365 Business Central (stdio transport).
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { BcClient, configFromEnv } from "./bc.js";
import { tools, fail } from "./tools.js";

const bc = new BcClient(configFromEnv());
const server = new McpServer({ name: "bc-mcp", version: "0.1.0" });

for (const [name, t] of Object.entries(tools)) {
  server.registerTool(
    name,
    { description: t.description, inputSchema: t.input as any, annotations: { readOnlyHint: true, openWorldHint: false } },
    async (args: any) => {
      try { return await (t.run as any)(bc, args); }
      catch (e) { return fail(e); }
    },
  );
}

await server.connect(new StdioServerTransport());
