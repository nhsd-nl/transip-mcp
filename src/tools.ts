import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { DNS_RECORD_TYPES, type Domain, type TransipClient } from "./client.js";
import { normalizeDomain, type Config } from "./config.js";
import { addRecord, deleteRecord, filterEntries, normalizeRecordName, replaceZone, updateRecord } from "./dns.js";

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

/** Fields of a domain that are safe and useful to show. The auth code is left out on purpose. */
const DOMAIN_FIELDS = ["name", "registrationDate", "renewalDate", "cancellationDate", "isDnsOnly", "isTransferLocked", "tags"];

function pick(domain: Domain): Record<string, unknown> {
  return Object.fromEntries(DOMAIN_FIELDS.filter((k) => k in domain).map((k) => [k, domain[k]]));
}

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
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    } catch (err) {
      return { isError: true, content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }] };
    }
  }

  // ---- Read tools ----

  server.registerTool(
    "list_domains",
    {
      title: "List domains",
      description: "List the domains in the TransIP account.",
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
      description: "List the DNS records of a domain. Optionally filter on name and type.",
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
      description: "Show the nameservers of a domain. DNS records at TransIP only work with the TransIP nameservers.",
      inputSchema: { domain: domainArg },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ domain }) => run(() => client.getNameservers(checkDomain(domain))),
  );

  server.registerTool(
    "get_dnssec",
    {
      title: "Get DNSSEC entries",
      description: "Show the DNSSEC entries of a domain.",
      inputSchema: { domain: domainArg },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ domain }) => run(() => client.getDnsSec(checkDomain(domain))),
  );

  if (config.readOnly) return;

  // ---- Write tools ----

  server.registerTool(
    "add_dns_record",
    {
      title: "Add DNS record",
      description: "Add one DNS record to a domain. Existing records are not changed.",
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
        "When more than one record has that name and type, give current_content to select one.",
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
        "When more than one record has that name and type, give content to select one.",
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
        "The result contains the previous records, so they can be restored.",
      inputSchema: {
        domain: domainArg,
        records: z
          .array(z.object({ name: nameArg, type: typeArg, content: contentArg, expire: expireArg.default(300) }))
          .min(1)
          .describe("The complete new set of records"),
        confirm: z.literal(true).describe("Must be true. Confirms that all other records will be deleted"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    ({ domain, records }) => run(() => replaceZone(client, checkDomain(domain), records), true),
  );
}
