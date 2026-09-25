import { isIPv4, isIPv6 } from "node:net";
import type { DnsEntry, DnsRecordType, TransipClient } from "./client.js";

export class DnsInputError extends Error {}

/**
 * Converts a record name to the relative form TransIP uses.
 * "", "@", "example.com" and "example.com." become "@"; "www.example.com." becomes "www".
 */
export function normalizeRecordName(name: string, domain: string): string {
  let n = name.trim().toLowerCase().replace(/\.+$/, "");
  if (n === "" || n === "@" || n === domain) return "@";
  if (n.endsWith(`.${domain}`)) n = n.slice(0, -(domain.length + 1));
  if (!/^[a-z0-9_*]([a-z0-9_\-*]*[a-z0-9_*])?(\.[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?)*$/.test(n)) {
    throw new DnsInputError(`Invalid record name "${name}"`);
  }
  return n;
}

const PATTERNS: Partial<Record<DnsRecordType, [RegExp, string]>> = {
  MX: [/^\d+\s+\S+$/, '"<priority> <host>", for example "10 mail.example.com."'],
  SRV: [/^\d+\s+\d+\s+\d+\s+\S+$/, '"<priority> <weight> <port> <target>", for example "10 5 5060 sip.example.com."'],
  CAA: [/^\d+\s+[a-z0-9]+\s+\S.*$/i, '"<flags> <tag> <value>", for example "0 issue \\"letsencrypt.org\\""'],
  SSHFP: [/^\d+\s+\d+\s+[0-9a-f]+$/i, '"<algorithm> <fp-type> <fingerprint>"'],
  TLSA: [/^\d+\s+\d+\s+\d+\s+[0-9a-f]+$/i, '"<usage> <selector> <matching-type> <data>"'],
};

/** Validates record content. Returns warnings for content that is valid but possibly not what the user wants. */
export function validateContent(type: DnsRecordType, content: string): string[] {
  const warnings: string[] = [];
  const c = content.trim();
  if (c === "") throw new DnsInputError("Record content must not be empty");

  switch (type) {
    case "A":
      if (!isIPv4(c)) throw new DnsInputError(`"${content}" is not a valid IPv4 address`);
      break;
    case "AAAA":
      if (!isIPv6(c)) throw new DnsInputError(`"${content}" is not a valid IPv6 address`);
      break;
    case "CNAME":
    case "ALIAS":
    case "NS":
      if (/\s/.test(c)) throw new DnsInputError(`${type} content must be one hostname, got "${content}"`);
      if (c !== "@" && c.includes(".") && !c.endsWith(".")) {
        warnings.push(
          `${type} content "${c}" has no trailing dot, so TransIP may treat it as relative to the domain. ` +
            `Use "${c}." for an absolute hostname.`,
        );
      }
      break;
    default: {
      const pattern = PATTERNS[type];
      if (pattern && !pattern[0].test(c)) {
        throw new DnsInputError(`Invalid ${type} content "${content}". Expected ${pattern[1]}`);
      }
    }
  }
  return warnings;
}

export function validateExpire(expire: number): void {
  if (!Number.isInteger(expire) || expire < 60 || expire > 2_592_000) {
    throw new DnsInputError(`TTL (expire) must be an integer between 60 and 2592000 seconds, got ${expire}`);
  }
}

export interface RecordFilter {
  name?: string;
  type?: DnsRecordType;
  content?: string;
}

export function filterEntries(entries: DnsEntry[], filter: RecordFilter): DnsEntry[] {
  return entries.filter(
    (e) =>
      (filter.name === undefined || e.name.toLowerCase() === filter.name) &&
      (filter.type === undefined || e.type === filter.type) &&
      (filter.content === undefined || e.content.trim() === filter.content.trim()),
  );
}

function sameEntry(a: DnsEntry, b: DnsEntry): boolean {
  return a.name === b.name && a.type === b.type && a.expire === b.expire && a.content === b.content;
}

function describe(entries: DnsEntry[]): string {
  return entries.map((e) => `${e.name} ${e.expire} ${e.type} ${e.content}`).join("; ");
}

/** Finds exactly one entry. Throws when there is no match or more than one. */
export function findSingle(entries: DnsEntry[], filter: RecordFilter): DnsEntry {
  const matches = filterEntries(entries, filter);
  if (matches.length === 0) {
    const what = [filter.type, "record"].filter(Boolean).join(" ");
    const withContent = filter.content === undefined ? "" : ` with content "${filter.content}"`;
    throw new DnsInputError(`No ${what} found for name "${filter.name}"${withContent}`);
  }
  if (matches.length > 1) {
    throw new DnsInputError(
      `${matches.length} records match. Give the current content to select one: ${describe(matches)}`,
    );
  }
  return matches[0];
}

export interface AddInput {
  name: string;
  type: DnsRecordType;
  content: string;
  expire: number;
}

export async function addRecord(client: TransipClient, domain: string, input: AddInput) {
  const entry: DnsEntry = {
    name: normalizeRecordName(input.name, domain),
    type: input.type,
    content: input.content.trim(),
    expire: input.expire,
  };
  validateExpire(entry.expire);
  const warnings = validateContent(entry.type, entry.content);

  const existing = await client.listDnsEntries(domain);
  if (existing.some((e) => sameEntry(e, entry))) {
    throw new DnsInputError(`This record already exists: ${describe([entry])}`);
  }
  if (entry.type === "CNAME" && existing.some((e) => e.name === entry.name)) {
    warnings.push(`Name "${entry.name}" already has other records. A CNAME must be the only record for a name.`);
  }
  await client.addDnsEntry(domain, entry);
  return { added: entry, warnings };
}

export interface UpdateInput {
  name: string;
  type: DnsRecordType;
  content: string;
  expire?: number;
  currentContent?: string;
}

export async function updateRecord(client: TransipClient, domain: string, input: UpdateInput) {
  const name = normalizeRecordName(input.name, domain);
  const content = input.content.trim();
  const warnings = validateContent(input.type, content);
  if (input.expire !== undefined) validateExpire(input.expire);

  const entries = await client.listDnsEntries(domain);
  const old = findSingle(entries, { name, type: input.type, content: input.currentContent });
  const updated: DnsEntry = { ...old, content, expire: input.expire ?? old.expire };

  if (sameEntry(old, updated)) return { previous: old, updated, method: "none", warnings };

  // PATCH identifies the entry by name, type and expire, and changes only the content.
  const patchable =
    updated.expire === old.expire &&
    entries.filter((e) => e.name === old.name && e.type === old.type && e.expire === old.expire).length === 1;

  if (patchable) {
    await client.updateDnsEntry(domain, updated);
    return { previous: old, updated, method: "patch", warnings };
  }

  // Otherwise replace the entry. Restore the old entry when adding the new one fails.
  await client.removeDnsEntry(domain, old);
  try {
    await client.addDnsEntry(domain, updated);
  } catch (err) {
    try {
      await client.addDnsEntry(domain, old);
    } catch (restoreErr) {
      throw new Error(
        `Update failed and the old record could not be restored. Old record: ${describe([old])}. ` +
          `Update error: ${String(err)}. Restore error: ${String(restoreErr)}`,
      );
    }
    throw err;
  }
  return { previous: old, updated, method: "replace", warnings };
}

export interface DeleteInput {
  name: string;
  type: DnsRecordType;
  content?: string;
}

export async function deleteRecord(client: TransipClient, domain: string, input: DeleteInput) {
  const name = normalizeRecordName(input.name, domain);
  const entries = await client.listDnsEntries(domain);
  const target = findSingle(entries, { name, type: input.type, content: input.content });
  await client.removeDnsEntry(domain, target);
  return { deleted: target };
}

export async function replaceZone(client: TransipClient, domain: string, records: AddInput[]) {
  const warnings: string[] = [];
  const entries: DnsEntry[] = records.map((r) => {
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
  const previous = await client.listDnsEntries(domain);
  await client.replaceDnsEntries(domain, entries);
  return { previous, replacedWith: entries, warnings };
}
