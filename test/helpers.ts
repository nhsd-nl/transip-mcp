import { generateKeyPairSync } from "node:crypto";
import type { Config } from "../src/config.js";
import type { DnsEntry } from "../src/client.js";

export const keys = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

export function makeJwt(exp: number): string {
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "RS256" })}.${b64({ exp })}.sig`;
}

export function config(overrides: Partial<Config> = {}): Config {
  return {
    apiUrl: "https://api.test/v6",
    credentials: { kind: "token", token: makeJwt(9_999_999_999) },
    readOnly: false,
    testMode: false,
    whitelistOnly: false,
    allowOrders: false,
    tokenExpiration: "30 minutes",
    allowedDomains: [],
    ...overrides,
  };
}

export interface Call {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: unknown;
}

/** In-memory fake of the TransIP DNS API. */
export class FakeTransip {
  calls: Call[] = [];
  zones = new Map<string, DnsEntry[]>();
  failNext: { method: string; status: number; error: string } | undefined;
  authStatus = 200;
  availability = new Map<string, { status: string; actions: string[] }>();
  tlds = new Map<string, object>([[".nl", { name: ".nl", price: 399, recurringPrice: 749, registrationPeriodLength: 12 }]]);
  orders: unknown[] = [];
  tokenExp = 9_999_999_999;

  /** Requests left in the fake rate limit window; each API call (not /auth) uses one. */
  rateRemaining = 1000;

  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    this.calls.push({ method, url, headers, body });

    if (url.pathname !== "/v6/auth") this.rateRemaining--;
    const json = (status: number, data?: unknown) =>
      new Response(data === undefined ? null : JSON.stringify(data), {
        status,
        headers:
          url.pathname === "/v6/auth"
            ? {}
            : { "X-Rate-Limit-Limit": "1000", "X-Rate-Limit-Remaining": String(this.rateRemaining), "X-Rate-Limit-Reset": "2000000000" },
      });

    if (url.pathname === "/v6/api-test") return json(200, { ping: "pong" });

    if (url.pathname === "/v6/auth") {
      return this.authStatus === 200 ? json(200, { token: makeJwt(this.tokenExp) }) : json(this.authStatus, { error: "bad" });
    }
    if (this.failNext && this.failNext.method === method) {
      const f = this.failNext;
      this.failNext = undefined;
      return json(f.status, { error: f.error });
    }
    const avail = /^\/v6\/domain-availability\/([^/]+)$/.exec(url.pathname);
    if (avail) {
      const name = decodeURIComponent(avail[1]);
      const a = this.availability.get(name) ?? { status: "free", actions: ["register"] };
      return json(200, { availability: { domainName: name, ...a } });
    }
    const tld = /^\/v6\/tlds\/([^/]+)$/.exec(url.pathname);
    if (tld) {
      const t = this.tlds.get(decodeURIComponent(tld[1]));
      return t ? json(200, { tld: t }) : json(404, { error: "TLD not found" });
    }
    if (url.pathname === "/v6/domains" && method === "POST") {
      this.orders.push(body);
      return json(201);
    }
    if (url.pathname === "/v6/domains") {
      return json(200, { domains: [...this.zones.keys()].map((name) => ({ name, authCode: "SECRET" })) });
    }
    const m = /^\/v6\/domains\/([^/]+)\/dns$/.exec(url.pathname);
    if (!m) return json(404, { error: "not found" });
    const zone = this.zones.get(m[1]);
    if (!zone) return json(404, { error: "domain not found" });
    const same = (a: DnsEntry, b: DnsEntry) =>
      a.name === b.name && a.type === b.type && a.expire === b.expire && a.content === b.content;

    switch (method) {
      case "GET":
        return json(200, { dnsEntries: structuredClone(zone) });
      case "POST":
        zone.push(body.dnsEntry);
        return json(201);
      case "PATCH": {
        const e = body.dnsEntry as DnsEntry;
        const hit = zone.filter((z) => z.name === e.name && z.type === e.type && z.expire === e.expire);
        if (hit.length !== 1) return json(406, { error: "not unique" });
        hit[0].content = e.content;
        return json(204);
      }
      case "DELETE": {
        const i = zone.findIndex((z) => same(z, body.dnsEntry));
        if (i < 0) return json(404, { error: "entry not found" });
        zone.splice(i, 1);
        return json(204);
      }
      case "PUT":
        this.zones.set(m[1], body.dnsEntries);
        return json(204);
    }
    return json(405);
  };
}
