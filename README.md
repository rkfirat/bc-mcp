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

Two ways to run it:

| Mode | Command | For |
|---|---|---|
| **stdio** (default) | `node dist/index.js` | Claude Desktop, Cursor, local use |
| **Remote** | `node dist/index.js --http` | Shared server for a team, ChatGPT/Claude connectors |

### Remote mode: Streamable HTTP + OAuth

The server is an OAuth 2.1 **resource server**. It does not issue tokens; it trusts your identity provider (Keycloak, Microsoft Entra ID, Auth0, ...) and verifies every access token against the provider's JWKS:

- signature, issuer, expiry and **audience** (a token minted for another app is refused)
- required scope `bc.read` (missing scope: 403)
- serves RFC 9728 metadata at `/.well-known/oauth-protected-resource/mcp`, and a 401 carries `WWW-Authenticate: ... resource_metadata=...`, so MCP clients can discover where to log in
- each MCP session is **bound to the user** (`sub`) who opened it; another user presenting that session id gets 403

| Variable | Example |
|---|---|
| `OIDC_ISSUER` | `https://login.example.com/realms/acme` |
| `MCP_PUBLIC_URL` | `https://bc-mcp.example.com/mcp` (also the expected `aud`) |
| `OIDC_AUDIENCE` | optional override of the expected audience |
| `MCP_SCOPE` | default `bc.read` |
| `PORT` | default `3333` |

A ready Keycloak realm for local testing is in `demo/keycloak/` (users `alice`/`bob`, scope `bc.read`):

```bash
podman run -d -p 18080:8080 -e KC_BOOTSTRAP_ADMIN_USERNAME=admin -e KC_BOOTSTRAP_ADMIN_PASSWORD=admin \
  -v "$PWD/demo/keycloak:/opt/keycloak/data/import" quay.io/keycloak/keycloak:26.0 start-dev --import-realm
OIDC_ISSUER=http://localhost:18080/realms/bc-demo node dist/index.js --http
```

### Business Central connection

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

End to end, no mocks: a real MCP client calls the server (over stdio and over HTTP), a real Keycloak issues the tokens, and the server queries a real Business Central 28 container.

```bash
BC_BASE_URL=… BC_USER=… BC_PASSWORD=… BC_TENANT=default OIDC_ISSUER=http://localhost:18080/realms/bc-demo npm test
```

**15/15 pass.**

| Test | Result |
|---|---|
| lists four read-only tools | pass |
| find customer by name (case handling) | pass |
| overview total equals sum of returned orders | pass |
| due-date filter returns only due orders | pass |
| can-we-ship answers both ways | pass |
| quote in model input cannot widen the filter | pass |
| unknown customer is a clear error | pass |
| wrong BC password returns a 401 hint | pass |
| HTTP: no token returns 401 pointing to OAuth metadata | pass |
| HTTP: protected resource metadata names issuer and scope | pass |
| HTTP: token for another audience is rejected | pass |
| HTTP: forged signature is rejected | pass |
| HTTP: right audience but missing `bc.read` scope gets 403 | pass |
| HTTP: valid token, client lists tools and reads BC | pass |
| HTTP: another user cannot reuse someone's session id | pass |

Control runs (the guard removed, the test must fail):
- filter escaping removed: the injection test fails; restored, it passes
- session-to-user binding removed: the session-reuse test fails; restored, it passes

Found while testing: Keycloak 26 does not put `sub` in access tokens unless the `basic` scope or a sub mapper is present. Without `sub` a session cannot be bound to a user, so the server now **refuses tokens without a subject** instead of silently sharing sessions.
