import { buildAuthBody, createSignature, tokenExpiry } from "./auth.js";
import type { Config } from "./config.js";

export const DNS_RECORD_TYPES = [
  "A",
  "AAAA",
  "CNAME",
  "MX",
  "NS",
  "TXT",
  "SRV",
  "SSHFP",
  "TLSA",
  "CAA",
  "NAPTR",
  "ALIAS",
] as const;
export type DnsRecordType = (typeof DNS_RECORD_TYPES)[number];

export interface DnsEntry {
  name: string;
  expire: number;
  type: DnsRecordType;
  content: string;
}

export interface Domain {
  name: string;
  [key: string]: unknown;
}

export interface Nameserver {
  hostname: string;
  ipv4?: string;
  ipv6?: string;
}

export interface DnsSecEntry {
  keyTag: number;
  flags: number;
  algorithm: number;
  publicKey: string;
}

export interface DomainAvailability {
  domainName: string;
  /** free, notfree, inyouraccount, unavailable, internalpull or internalpush */
  status: string;
  /** Possible actions, for example register, transfer or internalpull */
  actions: string[];
}

export interface Tld {
  name: string;
  price?: number;
  recurringPrice?: number;
  capabilities?: string[];
  minLength?: number;
  maxLength?: number;
  registrationPeriodLength?: number;
  cancelTimeFrame?: number;
}

export interface DomainOrder {
  domainName: string;
  authCode?: string;
  nameservers?: Nameserver[];
  dnsEntries?: DnsEntry[];
}

/** Rate limit as TransIP last reported it in the X-Rate-Limit-* headers. */
export interface RateLimit {
  limit: number;
  remaining: number;
  /** Seconds since epoch when the window resets. */
  reset: number;
  /** Seconds since epoch when TransIP reported this. */
  observedAt: number;
}

export class TransipApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "TransipApiError";
  }
}

type FetchFn = typeof fetch;

/** Refresh the token when it expires within this many seconds. */
const TOKEN_REFRESH_MARGIN = 60;

export class TransipClient {
  private token: string | undefined;
  private tokenExp = 0;
  /** Last rate limit TransIP reported, if any request has been made yet. */
  rateLimit: RateLimit | undefined;

  constructor(
    private readonly config: Config,
    private readonly fetchFn: FetchFn = fetch,
    private readonly now: () => number = () => Math.floor(Date.now() / 1000),
  ) {
    if (config.credentials.kind === "token") {
      this.token = config.credentials.token;
      this.tokenExp = tokenExpiry(this.token);
    }
  }

  // ---- DNS ----

  async listDnsEntries(domain: string): Promise<DnsEntry[]> {
    const res = await this.request<{ dnsEntries: DnsEntry[] }>("GET", `/domains/${enc(domain)}/dns`);
    return res?.dnsEntries ?? [];
  }

  async addDnsEntry(domain: string, entry: DnsEntry): Promise<void> {
    await this.request("POST", `/domains/${enc(domain)}/dns`, { dnsEntry: entry });
  }

  /** Updates the content of one entry. TransIP matches the entry on name, type and expire. */
  async updateDnsEntry(domain: string, entry: DnsEntry): Promise<void> {
    await this.request("PATCH", `/domains/${enc(domain)}/dns`, { dnsEntry: entry });
  }

  async removeDnsEntry(domain: string, entry: DnsEntry): Promise<void> {
    await this.request("DELETE", `/domains/${enc(domain)}/dns`, { dnsEntry: entry });
  }

  async replaceDnsEntries(domain: string, entries: DnsEntry[]): Promise<void> {
    await this.request("PUT", `/domains/${enc(domain)}/dns`, { dnsEntries: entries });
  }

  // ---- Domains ----

  async listDomains(): Promise<Domain[]> {
    const res = await this.request<{ domains: Domain[] }>("GET", "/domains");
    return res?.domains ?? [];
  }

  async getNameservers(domain: string): Promise<Nameserver[]> {
    const res = await this.request<{ nameservers: Nameserver[] }>("GET", `/domains/${enc(domain)}/nameservers`);
    return res?.nameservers ?? [];
  }

  async getDnsSec(domain: string): Promise<DnsSecEntry[]> {
    const res = await this.request<{ dnsSecEntries: DnsSecEntry[] }>("GET", `/domains/${enc(domain)}/dnssec`);
    return res?.dnsSecEntries ?? [];
  }

  // ---- Ordering ----

  async checkAvailability(domain: string): Promise<DomainAvailability> {
    const res = await this.request<{ availability: DomainAvailability }>(
      "GET",
      `/domain-availability/${enc(domain)}`,
    );
    if (!res?.availability) throw new TransipApiError(200, "Availability response did not contain a result");
    return res.availability;
  }

  async getTld(tld: string): Promise<Tld> {
    const res = await this.request<{ tld: Tld }>("GET", `/tlds/${enc(tld)}`);
    if (!res?.tld) throw new TransipApiError(200, `No information for TLD "${tld}"`);
    return res.tld;
  }

  /** Registers a new domain, or transfers it when `authCode` is set. This costs money. */
  async orderDomain(order: DomainOrder): Promise<void> {
    await this.request("POST", "/domains", order);
  }

  // ---- HTTP ----

  /** Makes a cheap request so the rate limit headers are fresh, then returns them. */
  async refreshRateLimit(): Promise<RateLimit | undefined> {
    await this.request("GET", "/api-test");
    return this.rateLimit;
  }

  async request<T = unknown>(method: string, path: string, body?: unknown): Promise<T | undefined> {
    let res = await this.send(method, path, body);
    // A key pair can mint a new token, so retry once when the current one is rejected.
    if (res.status === 401 && this.config.credentials.kind === "keypair") {
      this.token = undefined;
      res = await this.send(method, path, body);
    }
    return parseResponse<T>(res);
  }

  private async send(method: string, path: string, body?: unknown): Promise<Response> {
    const token = await this.getToken();
    const url = new URL(this.config.apiUrl + path);
    if (this.config.testMode) url.searchParams.set("test", "1");
    const res = await this.fetchFn(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const limit = Number(res.headers.get("X-Rate-Limit-Limit"));
    const remaining = Number(res.headers.get("X-Rate-Limit-Remaining"));
    const reset = Number(res.headers.get("X-Rate-Limit-Reset"));
    if (res.headers.has("X-Rate-Limit-Remaining") && Number.isFinite(remaining)) {
      this.rateLimit = { limit, remaining, reset, observedAt: this.now() };
    }
    return res;
  }

  private async getToken(): Promise<string> {
    const creds = this.config.credentials;
    if (creds.kind === "token") return creds.token;
    if (this.token && this.tokenExp - this.now() > TOKEN_REFRESH_MARGIN) return this.token;

    const body = buildAuthBody({
      login: creds.login,
      readOnly: this.config.readOnly,
      expirationTime: this.config.tokenExpiration,
      whitelistOnly: this.config.whitelistOnly,
    });
    const res = await this.fetchFn(new URL(this.config.apiUrl + "/auth"), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Signature: createSignature(creds.privateKey, body),
      },
      body,
    });
    const data = await parseResponse<{ token?: string }>(res);
    if (!data?.token) throw new TransipApiError(res.status, "Authentication response did not contain a token");
    this.token = data.token;
    this.tokenExp = tokenExpiry(data.token);
    return data.token;
  }
}

async function parseResponse<T>(res: Response): Promise<T | undefined> {
  const text = await res.text();
  let data: unknown;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = undefined;
    }
  }
  if (!res.ok) {
    let message =
      (data && typeof data === "object" && "error" in data && String((data as { error: unknown }).error)) ||
      text ||
      res.statusText;
    if (res.status === 429) {
      const reset = res.headers.get("X-Rate-Limit-Reset");
      message = `Rate limit reached${reset ? ` (resets at ${new Date(Number(reset) * 1000).toISOString()})` : ""}: ${message}`;
    }
    throw new TransipApiError(res.status, `TransIP API error ${res.status}: ${message}`);
  }
  return data as T | undefined;
}

function enc(segment: string): string {
  return encodeURIComponent(segment);
}
