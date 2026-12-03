// Tool definitions. Designed around what a sales or support person asks,
// not one tool per endpoint. Responses are trimmed for an LLM context window.
import { z } from "zod";
import { BcClient, BcError, odataString } from "./bc.js";

const MAX = 25;

const customerFields = "number,name,city,countryCode,email,currencyCode,balanceLCY,blocked";
const orderFields = "number,customerNumber,orderDate,requestedDeliveryDate,status,currencyCode,amount,amountIncludingVAT,externalDocumentNumber";
const itemFields = "number,description,baseUnitOfMeasure,unitPrice,inventory,qtyOnSalesOrder,qtyOnPurchOrder,available";

const clean = (r: any) => {
  const { ["@odata.etag"]: _e, id: _i, ...rest } = r;
  if (rest.blocked !== undefined) rest.blocked = String(rest.blocked).trim().replace(/^_x0020_$/, "") || "no";
  return rest;
};

export type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

const ok = (data: unknown, note?: string): ToolResult => ({
  content: [{ type: "text", text: JSON.stringify(note ? { note, data } : data, null, 1) }],
});

export const fail = (e: unknown): ToolResult => {
  const status = e instanceof BcError ? e.status : 0;
  const hint =
    status === 401 ? "Credentials were rejected. Check BC_USER/BC_PASSWORD or BC_TOKEN." :
    status === 403 ? "This user's permission set does not allow this data. Ask an admin to extend it." :
    status === 404 ? "Not found. Check the number, or the API path/company id." :
    status === 504 ? "Business Central is slow or unreachable. Try again or narrow the search." : "";
  return { isError: true, content: [{ type: "text", text: `${(e as Error).message}${hint ? `\n${hint}` : ""}` }] };
};

export const tools = {
  find_customers: {
    description:
      "Find customers by name or number. Returns number, name, city, country, email, balance (local currency) and blocked status. Use this first when the user mentions a customer by name.",
    input: {
      query: z.string().min(1).max(100).describe("Part of the customer name, or an exact customer number"),
      limit: z.number().int().min(1).max(MAX).default(10),
    },
    async run(bc: BcClient, a: { query: string; limit: number }) {
      const q = a.query.trim();
      const filter = /^[A-Z0-9-]{3,20}$/i.test(q) && /\d/.test(q)
        ? `number eq ${odataString(q.toUpperCase())}`
        : `contains(name,${odataString(q)})`;
      const rows = await bc.custom("customers", { $filter: filter, $select: customerFields, $top: String(a.limit) });
      if (!rows.length && !filter.startsWith("number")) {
        // BC 'contains' is case-sensitive. Retry with a capitalised first letter before giving up.
        const cap = q.charAt(0).toUpperCase() + q.slice(1);
        if (cap !== q) {
          const r2 = await bc.custom("customers", { $filter: `contains(name,${odataString(cap)})`, $select: customerFields, $top: String(a.limit) });
          return ok(r2.map(clean), r2.length ? undefined : "No customer matched. Search is case-sensitive in Business Central.");
        }
        return ok([], "No customer matched. Search is case-sensitive in Business Central.");
      }
      return ok(rows.map(clean));
    },
  },

  customer_overview: {
    description:
      "Everything about one customer in a single call: master data, balance, and open sales orders with totals. Use when the user asks 'how is customer X doing' or 'what does X still have open'.",
    input: { customerNumber: z.string().min(1).max(20).describe("Exact customer number, e.g. 10000") },
    async run(bc: BcClient, a: { customerNumber: string }) {
      const n = odataString(a.customerNumber.trim().toUpperCase());
      const [cust] = await bc.custom("customers", { $filter: `number eq ${n}`, $select: customerFields });
      if (!cust) throw new BcError(404, `Customer ${a.customerNumber} not found`);
      const orders = await bc.custom("openOrders", { $filter: `customerNumber eq ${n}`, $select: orderFields, $orderby: "orderDate desc", $top: String(MAX) });
      const total = orders.reduce((s: number, o: any) => s + (o.amountIncludingVAT ?? 0), 0);
      return ok({
        customer: clean(cust),
        openOrders: { count: orders.length, totalIncludingVAT: Math.round(total * 100) / 100, latest: orders.map(clean) },
      }, orders.length === MAX ? `Showing the ${MAX} most recent open orders only.` : undefined);
    },
  },

  list_open_orders: {
    description:
      "List open sales orders, newest first. Optional filters: customer number, and only orders whose requested delivery date is on or before a date (to find late or due orders).",
    input: {
      customerNumber: z.string().max(20).optional(),
      dueOnOrBefore: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("YYYY-MM-DD"),
      limit: z.number().int().min(1).max(MAX).default(10),
    },
    async run(bc: BcClient, a: { customerNumber?: string; dueOnOrBefore?: string; limit: number }) {
      const f: string[] = [];
      if (a.customerNumber) f.push(`customerNumber eq ${odataString(a.customerNumber.trim().toUpperCase())}`);
      if (a.dueOnOrBefore) f.push(`requestedDeliveryDate le ${a.dueOnOrBefore}`);
      const rows = await bc.custom("openOrders", {
        $filter: f.length ? f.join(" and ") : undefined, $select: orderFields, $orderby: "orderDate desc", $top: String(a.limit),
      });
      return ok(rows.map(clean));
    },
  },

  check_item_availability: {
    description:
      "Check stock for items by number or description: inventory, quantity already on sales orders, quantity on purchase orders, and available quantity. Use for 'do we have X in stock' or 'can we ship N of X'.",
    input: {
      query: z.string().min(1).max(100).describe("Item number, or part of the description"),
      quantity: z.number().positive().optional().describe("If given, says whether this quantity can be covered from available stock"),
      limit: z.number().int().min(1).max(MAX).default(10),
    },
    async run(bc: BcClient, a: { query: string; quantity?: number; limit: number }) {
      const q = a.query.trim();
      let rows = await bc.custom("itemAvailabilities", { $filter: `number eq ${odataString(q.toUpperCase())}`, $select: itemFields });
      if (!rows.length) rows = await bc.custom("itemAvailabilities", { $filter: `contains(description,${odataString(q)})`, $select: itemFields, $top: String(a.limit) });
      if (!rows.length) {
        const cap = q.charAt(0).toUpperCase() + q.slice(1);
        if (cap !== q) rows = await bc.custom("itemAvailabilities", { $filter: `contains(description,${odataString(cap)})`, $select: itemFields, $top: String(a.limit) });
      }
      const out = rows.map((r: any) => {
        const c = clean(r);
        if (a.quantity !== undefined) c.canCover = c.available >= a.quantity;
        return c;
      });
      return ok(out, out.length ? undefined : "No item matched. Search is case-sensitive in Business Central.");
    },
  },
} as const;
