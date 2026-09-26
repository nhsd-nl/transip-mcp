import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { DNS_RECORD_TYPES, type Domain, type TransipClient } from "./client.js";
import { normalizeDomain, type Config } from "./config.js";
import { addRecord, deleteRecord, filterEntries, normalizeRecordName, replaceZone, updateRecord } from "./dns.js";
import { checkAvailability, orderDomain, quote, validateDomainName, type OrderAction } from "./orders.js";

const domainArg = z.string().min(1).describe('Domain name, for example "example.com"');
const nameArg = z
  .string()
  .describe('Record name relative to the domain. Use "@" for the domain itself, for example "www" or "@"');
const typeArg = z.enum(DNS_RECORD_TYPES).describe("Record type");
const contentArg = z
  .string()
  .min(1)
  .describe(
    'Record content. A: IPv4, AAAA: IPv6, CNAME/NS/ALIAS: hostname with trailing dot, MX: "10 mail.example.com.", ' +
      'SRV: "prio weight port target", TXT: text without quotes',
  );
const expireArg = z.number().int().min(60).max(2_592_000).describe("TTL in seconds, for example 300 or 3600");
const recordArg = z.object({ name: nameArg, type: typeArg, content: contentArg, expire: expireArg.default(300) });
const nameserversArg = z
  .array(
    z.object({
      hostname: z.string().min(1),
      ipv4: z.string().optional().describe("Glue record, only for nameservers inside this domain"),
      ipv6: z.string().optional().describe("Glue record, only for nameservers inside this domain"),
    }),
  )
  .optional()
  .describe("Nameservers to use. Omit to use the TransIP nameservers");
const confirmArg = z
  .boolean()
  .optional()
  .describe("Omit first to get the price. Set to true only after the user has seen the price and agreed to pay");

/** Fields of a domain that are safe and useful to show. The auth code is left out on purpose. */
const DOMAIN_FIELDS = ["name", "registrationDate", "renewalDate", "cancellationDate", "isDnsOnly", "isTransferLocked", "tags"];

function pick(domain: Domain): Record<string, unknown> {
  return Object.fromEntries(DOMAIN_FIELDS.filter((k) => k in domain).map((k) => [k, domain[k]]));
}

/** Sent to the client as server instructions: the TransIP API limits requests per time window. */
export const SERVER_INSTRUCTIONS =
  "The TransIP API allows a limited number of requests per time window (get_rate_limit shows the numbers). " +
  "Each tool description says how many requests it costs. Be economical: fetch a zone once with list_dns_records " +
  "and reuse it, do not poll, and do not loop over many domains without need. For more than a handful of record " +
  "changes on one domain, prefer one replace_dns_zone (2 requests) over many single-record calls, but only when the " +
  "user agrees to replacing the zone. If a result has rateLimitWarning, tell the user and slow down. On a rate limit " +
  "error, wait until the reset time it mentions instead of retrying.";

export function registerTools(server: McpServer, client: TransipClient, config: Config): void {
  const testNote = config.testMode
    ? "Test mode is on: TransIP validated this request but did not apply it."
    : undefined;

  function checkDomain(domain: string): string {
    const d = normalizeDomain(domain);
    if (config.allowedDomains.length > 0 && !config.allowedDomains.includes(d)) {
      throw new Error(`Domain "${d}" is not in TRANSIP_ALLOWED_DOMAINS`);
    }
    return d;
  }

  async function run(fn: () => Promise<unknown>, write = false): Promise<CallToolResult> {
    try {
      let result = await fn();
      if (write && testNote && result && typeof result === "object") result = { ...result, note: testNote };
      const warning = rateLimitWarning();
      if (warning) result = Array.isArray(result) ? { result, rateLimitWarning: warning } : { ...(result as object), rateLimitWarning: warning };
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    } catch (err) {
      return { isError: true, content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }] };
    }
  }

  /** Warns once less than 10% of the TransIP rate limit is left in the current window. */
  function rateLimitWarning(): string | undefined {
    const rl = client.rateLimit;
    if (!rl || !rl.limit || rl.remaining > rl.limit * 0.1) return undefined;
    return `Only ${rl.remaining} of ${rl.limit} TransIP API requests left until ${new Date(rl.reset * 1000).toISOString()}`;
  }

  // ---- Read tools ----

  server.registerTool(
    "get_rate_limit",
    {
      title: "Get API rate limit",
      description:
        "Show the TransIP API rate limit: requests allowed per window, requests left and when the window resets. " +
        "Costs 1 API request. Only call it when the user asks about limits or after a rate limit error; other tools add a rateLimitWarning by themselves when the limit runs low.",
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    () =>
      run(async () => {
        const rl = await client.refreshRateLimit();
        if (!rl) return { note: "TransIP did not send rate limit headers" };
        return {
          limit: rl.limit,
          remaining: rl.remaining,
          used: rl.limit - rl.remaining,
          resetsAt: new Date(rl.reset * 1000).toISOString(),
          resetsInSeconds: Math.max(0, rl.reset - rl.observedAt),
        };
      }),
  );

  server.registerTool(
    "list_domains",
    {
      title: "List domains",
      description: "List the domains in the TransIP account. Costs 1 API request; reuse the result instead of calling again.",
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    () =>
      run(async () => {
        const domains = (await client.listDomains()).map(pick);
        if (config.allowedDomains.length === 0) return domains;
        return domains.filter((d) => config.allowedDomains.includes(normalizeDomain(String(d.name))));
      }),
  );

  server.registerTool(
    "list_dns_records",
    {
      title: "List DNS records",
      description:
        "List the DNS records of a domain. Optionally filter on name and type. " +
        "Costs 1 API request for the whole zone, filtered or not: fetch a zone once and reuse it rather than calling per record.",
      inputSchema: { domain: domainArg, name: nameArg.optional(), type: typeArg.optional() },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ domain, name, type }) =>
      run(async () => {
        const d = checkDomain(domain);
        const entries = await client.listDnsEntries(d);
        return filterEntries(entries, { name: name === undefined ? undefined : normalizeRecordName(name, d), type });
      }),
  );

  server.registerTool(
    "get_nameservers",
    {
      title: "Get nameservers",
      description:
        "Show the nameservers of a domain. DNS records at TransIP only work with the TransIP nameservers. Costs 1 API request.",
      inputSchema: { domain: domainArg },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ domain }) => run(() => client.getNameservers(checkDomain(domain))),
  );

  server.registerTool(
    "get_dnssec",
    {
      title: "Get DNSSEC entries",
      description: "Show the DNSSEC entries of a domain. Costs 1 API request.",
      inputSchema: { domain: domainArg },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ domain }) => run(() => client.getDnsSec(checkDomain(domain))),
  );

  server.registerTool(
    "check_domain_availability",
    {
      title: "Check domain availability",
      description:
        "Check if domain names are free to register or can be transferred. " +
        "Status is free, notfree, inyouraccount, unavailable, internalpull or internalpush. " +
        "Costs 1 API request per domain name, so only check names the user is interested in.",
      inputSchema: { domains: z.array(z.string().min(1)).min(1).max(20).describe('Domain names, for example ["example.nl"]') },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ domains }) => run(() => checkAvailability(client, domains)),
  );

  server.registerTool(
    "get_domain_price",
    {
      title: "Get domain price",
      description:
        "Show availability, price and TLD rules for registering or transferring a domain. Orders nothing. Costs 2 to 3 API requests.",
      inputSchema: {
        domain: domainArg,
        action: z.enum(["register", "transfer"]).default("register"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ domain, action }) => run(() => quote(client, validateDomainName(domain), action)),
  );

  if (config.readOnly) return;

  // ---- Write tools ----

  server.registerTool(
    "add_dns_record",
    {
      title: "Add DNS record",
      description:
        "Add one DNS record to a domain. Existing records are not changed. " +
        "Costs 2 API requests (read zone, add). To add or change many records at once, replace_dns_zone costs only 2 in total.",
      inputSchema: { domain: domainArg, name: nameArg, type: typeArg, content: contentArg, expire: expireArg.default(300) },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    ({ domain, name, type, content, expire }) =>
      run(() => addRecord(client, checkDomain(domain), { name, type, content, expire }), true),
  );

  server.registerTool(
    "update_dns_record",
    {
      title: "Update DNS record",
      description:
        "Change the content and/or TTL of one existing DNS record, selected by name and type. " +
        "When more than one record has that name and type, give current_content to select one. " +
        "Costs 2 API requests, or 3 to 4 when the TTL changes.",
      inputSchema: {
        domain: domainArg,
        name: nameArg,
        type: typeArg,
        content: contentArg.describe("New record content"),
        expire: expireArg.optional().describe("New TTL in seconds. Omit to keep the current TTL"),
        current_content: z.string().optional().describe("Current content of the record to change"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    ({ domain, name, type, content, expire, current_content }) =>
      run(
        () => updateRecord(client, checkDomain(domain), { name, type, content, expire, currentContent: current_content }),
        true,
      ),
  );

  server.registerTool(
    "delete_dns_record",
    {
      title: "Delete DNS record",
      description:
        "Delete one DNS record, selected by name and type. " +
        "When more than one record has that name and type, give content to select one. Costs 2 API requests.",
      inputSchema: {
        domain: domainArg,
        name: nameArg,
        type: typeArg,
        content: z.string().optional().describe("Content of the record to delete"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    ({ domain, name, type, content }) => run(() => deleteRecord(client, checkDomain(domain), { name, type, content }), true),
  );

  server.registerTool(
    "replace_dns_zone",
    {
      title: "Replace all DNS records",
      description:
        "Replace ALL DNS records of a domain with the given list. Records not in the list are deleted. " +
        "Only use this when the user explicitly asks to replace the whole zone. " +
        "The result contains the previous records, so they can be restored. " +
        "Costs 2 API requests regardless of the number of records.",
      inputSchema: {
        domain: domainArg,
        records: z
          .array(recordArg)
          .min(1)
          .describe("The complete new set of records"),
        confirm: z.literal(true).describe("Must be true. Confirms that all other records will be deleted"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    ({ domain, records }) => run(() => replaceZone(client, checkDomain(domain), records), true),
  );

  if (!config.allowOrders) return;

  // ---- Order tools (cost money) ----

  function order(action: OrderAction) {
    return (args: {
      domain: string;
      auth_code?: string;
      nameservers?: { hostname: string; ipv4?: string; ipv6?: string }[];
      dns_records?: z.infer<typeof recordArg>[];
      confirm?: boolean;
    }) =>
      run(
        () =>
          orderDomain(client, {
            domain: checkDomain(args.domain),
            action,
            authCode: args.auth_code,
            nameservers: args.nameservers,
            dnsRecords: args.dns_records,
            confirm: args.confirm,
          }),
        true,
      );
  }

  server.registerTool(
    "register_domain",
    {
      title: "Register domain",
      description:
        "Register a new domain at TransIP. THIS COSTS MONEY. " +
        "First call without confirm: this returns the price and orders nothing. " +
        "Show the price to the user, and call again with confirm: true only after the user agrees. " +
        "Each call costs 2 to 4 API requests.",
      inputSchema: {
        domain: domainArg,
        nameservers: nameserversArg,
        dns_records: z.array(recordArg).optional().describe("DNS records to create with the domain"),
        confirm: confirmArg,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    order("register"),
  );

  server.registerTool(
    "transfer_domain",
    {
      title: "Transfer domain",
      description:
        "Transfer a domain from another registrar to TransIP. THIS COSTS MONEY. " +
        "First call without confirm: this returns the price and orders nothing. " +
        "Show the price to the user, and call again with confirm: true only after the user agrees. " +
        "Each call costs 2 to 4 API requests.",
      inputSchema: {
        domain: domainArg,
        auth_code: z.string().min(1).describe("Auth code (verhuiscode / EPP code) from the current registrar"),
        nameservers: nameserversArg,
        dns_records: z.array(recordArg).optional().describe("DNS records to create with the domain"),
        confirm: confirmArg,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    order("transfer"),
  );
}
