# bc-mcp

Read-only [MCP](https://modelcontextprotocol.io) server for **Microsoft Dynamics 365 Business Central**.
Lets Claude, ChatGPT, Cursor or any MCP client answer questions like:

- "What does Trey Research still have open, and what's the total?"
- "Which open orders were due before 1 May?"
- "Can we ship 40 ATHENS desks today?"

## Tools

| Tool | What it answers |
|---|---|
| `find_customers` | Find a customer by name or number: balance, contact, blocked status |
| `customer_overview` | One call: customer master data + open orders + total |
| `list_open_orders` | Open sales orders, filter by customer and due date |
| `check_item_availability` | Inventory, on sales/purchase orders, available, and "can we cover N" |

Tools are shaped around what a sales or support person asks, not one per endpoint. Responses drop OData noise (etags, ids) and are capped to fit a model's context.

## Safety

- **Only GET** is ever sent. All tools carry `readOnlyHint`.
- Runs as a **Business Central user with a narrow permission set** (only the three API pages it reads). Even if the model tried, BC itself refuses writes (405) and other tables (403).
- Model input is **escaped before it goes into OData filters**, so `x') or (1 eq 1` matches nothing instead of everything. A test covers this.
- Errors come back as clear messages with a hint (401 credentials, 403 permission set, 404 not found, timeout), not stack traces.

## Setup

```bash
npm install && npm run build
```

Environment:

| Variable | Example |
|---|---|
| `BC_BASE_URL` | `https://api.businesscentral.dynamics.com/v2.0/<tenant>/<env>/api` or `http://bc:7048/BC/api` |
| `BC_TOKEN` | OAuth access token (SaaS), **or** |
| `BC_USER` / `BC_PASSWORD` | Basic auth (on-prem / container) |
| `BC_TENANT` | `default` for containers |
| `BC_COMPANY_ID` | optional; first company if omitted |
| `BC_API_PATH` | custom API route, default `rkf/partner/v1.0` |

Claude Desktop (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "business-central": {
      "command": "node",
      "args": ["/path/to/bc-mcp/dist/index.js"],
      "env": { "BC_BASE_URL": "…", "BC_USER": "…", "BC_PASSWORD": "…", "BC_TENANT": "default" }
    }
  }
}
```

The API pages and permission set it reads are in the companion AL extension (`03-api` in the bc-portfolio repo).

## Tests

End to end, no mocks: a real MCP client starts the server over stdio and calls it against a real Business Central 28 container.

```bash
BC_BASE_URL=… BC_USER=… BC_PASSWORD=… BC_TENANT=default npm test
```

| Test | Result |
|---|---|
| lists four read-only tools | pass |
| find customer by name (case handling) | pass |
| overview total equals sum of returned orders | pass |
| due-date filter returns only due orders | pass |
| can-we-ship answers both ways | pass |
| quote in model input cannot widen the filter | pass |
| unknown customer is a clear error | pass |
| wrong password returns a 401 hint | pass |

Control run: with filter escaping removed, the injection test fails; restored, it passes.
