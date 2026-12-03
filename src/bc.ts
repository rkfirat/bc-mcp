// Thin, read-only Business Central client. Only GET is ever issued.

export interface BcConfig {
  baseUrl: string;        // e.g. https://api.businesscentral.dynamics.com/v2.0/<tenant>/<env>/api  or  http://host:7048/BC/api
  tenant?: string;        // on-prem / container: ?tenant=default
  company?: string;       // company id (GUID); first company if omitted
  auth: { kind: "basic"; user: string; password: string } | { kind: "bearer"; token: string };
  apiPath: string;        // custom API route, e.g. rkf/partner/v1.0
  timeoutMs: number;
}

export class BcError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export function configFromEnv(env = process.env): BcConfig {
  const baseUrl = env.BC_BASE_URL;
  if (!baseUrl) throw new Error("BC_BASE_URL is required");
  const token = env.BC_TOKEN;
  const auth = token
    ? { kind: "bearer" as const, token }
    : { kind: "basic" as const, user: env.BC_USER ?? "", password: env.BC_PASSWORD ?? "" };
  if (auth.kind === "basic" && (!auth.user || !auth.password)) throw new Error("Set BC_TOKEN, or BC_USER and BC_PASSWORD");
  return {
    baseUrl: baseUrl.replace(/\/$/, ""),
    tenant: env.BC_TENANT,
    company: env.BC_COMPANY_ID,
    auth,
    apiPath: env.BC_API_PATH ?? "rkf/partner/v1.0",
    timeoutMs: Number(env.BC_TIMEOUT_MS ?? 30000),
  };
}

// OData string literal: single quotes doubled. Prevents filter injection from model input.
export function odataString(v: string): string {
  return `'${v.replace(/'/g, "''")}'`;
}

export class BcClient {
  private companyId?: string;
  constructor(private cfg: BcConfig, private fetchImpl: typeof fetch = fetch) {
    this.companyId = cfg.company;
  }

  private url(path: string, query: Record<string, string | undefined> = {}): string {
    const u = new URL(`${this.cfg.baseUrl}/${path}`);
    for (const [k, v] of Object.entries(query)) if (v !== undefined) u.searchParams.set(k, v);
    if (this.cfg.tenant) u.searchParams.set("tenant", this.cfg.tenant);
    return u.toString();
  }

  private headers(): Record<string, string> {
    const a = this.cfg.auth;
    const authz = a.kind === "bearer"
      ? `Bearer ${a.token}`
      : `Basic ${Buffer.from(`${a.user}:${a.password}`).toString("base64")}`;
    return { Authorization: authz, Accept: "application/json" };
  }

  async get<T = any>(path: string, query: Record<string, string | undefined> = {}): Promise<T> {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), this.cfg.timeoutMs);
    try {
      const res = await this.fetchImpl(this.url(path, query), { method: "GET", headers: this.headers(), signal: ctl.signal });
      const text = await res.text();
      if (!res.ok) {
        let msg = text.slice(0, 300);
        try { msg = JSON.parse(text)?.error?.message ?? msg; } catch { /* not json */ }
        throw new BcError(res.status, `Business Central returned ${res.status}: ${msg}`);
      }
      return JSON.parse(text) as T;
    } catch (e: any) {
      if (e?.name === "AbortError") throw new BcError(504, `Business Central did not answer within ${this.cfg.timeoutMs} ms`);
      throw e;
    } finally {
      clearTimeout(t);
    }
  }

  async company(): Promise<string> {
    if (this.companyId) return this.companyId;
    const r = await this.get<{ value: { id: string; name: string }[] }>("v2.0/companies");
    if (!r.value.length) throw new BcError(404, "No company found");
    this.companyId = r.value[0].id;
    return this.companyId;
  }

  async custom<T = any>(entity: string, query: Record<string, string | undefined> = {}): Promise<T[]> {
    const cid = await this.company();
    const r = await this.get<{ value: T[] }>(`${this.cfg.apiPath}/companies(${cid})/${entity}`, query);
    return r.value;
  }
}
