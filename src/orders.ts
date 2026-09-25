import { TransipApiError, type DnsEntry, type DomainOrder, type Nameserver, type Tld, type TransipClient } from "./client.js";
import { normalizeDomain } from "./config.js";
import { DnsInputError, normalizeRecordName, validateContent, validateExpire, type AddInput } from "./dns.js";

export type OrderAction = "register" | "transfer";

export function validateDomainName(domain: string): string {
  const d = normalizeDomain(domain);
  const label = "[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?";
  if (!new RegExp(`^${label}(\\.${label})+$`).test(d) || d.length > 253) {
    throw new DnsInputError(`"${domain}" is not a valid domain name`);
  }
  return d;
}

/** Everything after the first label: "example.co.uk" gives ".co.uk". */
export function tldOf(domain: string): string {
  return domain.slice(domain.indexOf("."));
}

/** Looks up TLD information. TransIP names TLDs with a leading dot, so try that first. */
async function lookupTld(client: TransipClient, domain: string): Promise<Tld | undefined> {
  const tld = tldOf(domain);
  for (const name of [tld, tld.slice(1)]) {
    try {
      return await client.getTld(name);
    } catch (err) {
      if (!(err instanceof TransipApiError && err.status === 404)) throw err;
    }
  }
  return undefined;
}

export interface Quote {
  domain: string;
  action: OrderAction;
  status: string;
  possibleActions: string[];
  canOrder: boolean;
  tld?: Pick<Tld, "name" | "price" | "recurringPrice" | "registrationPeriodLength" | "capabilities">;
  priceNote: string;
}

export async function quote(client: TransipClient, domain: string, action: OrderAction): Promise<Quote> {
  const [availability, tld] = await Promise.all([client.checkAvailability(domain), lookupTld(client, domain)]);
  return {
    domain,
    action,
    status: availability.status,
    possibleActions: availability.actions ?? [],
    canOrder: (availability.actions ?? []).includes(action),
    tld: tld && {
      name: tld.name,
      price: tld.price,
      recurringPrice: tld.recurringPrice,
      registrationPeriodLength: tld.registrationPeriodLength,
      capabilities: tld.capabilities,
    },
    priceNote:
      "Prices are as returned by TransIP (euro cents, excluding VAT). " +
      "registrationPeriodLength is in months. Check the TransIP website for the final price.",
  };
}

export async function checkAvailability(client: TransipClient, domains: string[]) {
  return Promise.all(
    domains.map(async (raw) => {
      try {
        const d = validateDomainName(raw);
        const a = await client.checkAvailability(d);
        return { domainName: a.domainName ?? d, status: a.status, actions: a.actions ?? [] };
      } catch (err) {
        return { domainName: raw, error: err instanceof Error ? err.message : String(err) };
      }
    }),
  );
}

export interface OrderInput {
  domain: string;
  action: OrderAction;
  authCode?: string;
  nameservers?: Nameserver[];
  dnsRecords?: AddInput[];
  confirm?: boolean;
}

/**
 * Registers or transfers a domain. Without `confirm: true` it only returns the quote,
 * so the user can see the price before anything is ordered.
 */
export async function orderDomain(client: TransipClient, input: OrderInput) {
  const domain = validateDomainName(input.domain);
  if (input.action === "transfer" && !input.authCode?.trim()) {
    throw new DnsInputError("A transfer needs the auth code (verhuiscode) from the current registrar");
  }

  const warnings: string[] = [];
  const dnsEntries: DnsEntry[] | undefined = input.dnsRecords?.map((r) => {
    const entry: DnsEntry = {
      name: normalizeRecordName(r.name, domain),
      type: r.type,
      content: r.content.trim(),
      expire: r.expire,
    };
    validateExpire(entry.expire);
    warnings.push(...validateContent(entry.type, entry.content));
    return entry;
  });

  const q = await quote(client, domain, input.action);
  if (!q.canOrder) {
    throw new DnsInputError(
      `Cannot ${input.action} ${domain}: status is "${q.status}", possible actions: ` +
        (q.possibleActions.length ? q.possibleActions.join(", ") : "none"),
    );
  }

  if (input.confirm !== true) {
    return {
      ordered: false,
      quote: q,
      warnings,
      message: `Nothing was ordered. Show the price to the user. To ${input.action} the domain, call this tool again with confirm: true.`,
    };
  }

  const order: DomainOrder = { domainName: domain };
  if (input.action === "transfer") order.authCode = input.authCode!.trim();
  if (input.nameservers?.length) order.nameservers = input.nameservers;
  if (dnsEntries?.length) order.dnsEntries = dnsEntries;

  await client.orderDomain(order);
  return { ordered: true, quote: q, warnings };
}
