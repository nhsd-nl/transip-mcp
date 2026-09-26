import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describe, expect, it } from "vitest";
import { TransipClient } from "../src/client.js";
import type { Config } from "../src/config.js";
import { registerTools } from "../src/tools.js";
import { config, FakeTransip } from "./helpers.js";

async function connect(overrides: Partial<Config> = {}) {
  const api = new FakeTransip();
  api.zones.set("example.com", [{ name: "@", type: "A", expire: 300, content: "192.0.2.1" }]);
  api.zones.set("other.nl", []);
  const cfg = config(overrides);
  const server = new McpServer({ name: "test", version: "0" });
  registerTools(server, new TransipClient(cfg, api.fetch), cfg);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await client.callTool({ name, arguments: args });
    const text = (res.content as { text: string }[])[0].text;
    return { isError: Boolean(res.isError), text, json: res.isError ? undefined : JSON.parse(text) };
  };
  return { api, client, call };
}

describe("MCP tools", () => {
  it("registers all tools", async () => {
    const { client } = await connect();
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "add_dns_record",
      "check_domain_availability",
      "delete_dns_record",
      "get_dnssec",
      "get_domain_price",
      "get_nameservers",
      "get_rate_limit",
      "list_dns_records",
      "list_domains",
      "replace_dns_zone",
      "update_dns_record",
    ]);
  });

  it("hides write tools in read-only mode", async () => {
    const { client } = await connect({ readOnly: true });
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).not.toContain("add_dns_record");
    expect(names).toContain("list_dns_records");
  });

  it("does not expose the domain auth code", async () => {
    const { call } = await connect();
    const res = await call("list_domains");
    expect(res.text).not.toContain("SECRET");
    expect(res.json).toEqual([{ name: "example.com" }, { name: "other.nl" }]);
  });

  it("enforces the allowed domains", async () => {
    const { call } = await connect({ allowedDomains: ["example.com"] });
    expect((await call("list_domains")).json).toEqual([{ name: "example.com" }]);
    const res = await call("list_dns_records", { domain: "other.nl" });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("TRANSIP_ALLOWED_DOMAINS");
  });

  it("adds and lists a record", async () => {
    const { call } = await connect();
    const add = await call("add_dns_record", { domain: "Example.com", name: "www", type: "A", content: "192.0.2.7" });
    expect(add.isError).toBe(false);
    expect(add.json.added).toEqual({ name: "www", type: "A", content: "192.0.2.7", expire: 300 });
    const list = await call("list_dns_records", { domain: "example.com", name: "www" });
    expect(list.json).toEqual([{ name: "www", type: "A", content: "192.0.2.7", expire: 300 }]);
  });

  it("returns validation errors as tool errors", async () => {
    const { call } = await connect();
    const res = await call("add_dns_record", { domain: "example.com", name: "www", type: "A", content: "not-an-ip" });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("not a valid IPv4");
  });

  it("requires confirm for replace_dns_zone", async () => {
    const { call, api } = await connect();
    const res = await call("replace_dns_zone", {
      domain: "example.com",
      records: [{ name: "@", type: "A", content: "192.0.2.5" }],
    });
    expect(res.isError).toBe(true);
    expect(api.calls.some((c) => c.method === "PUT")).toBe(false);
  });

  it("adds a note in test mode", async () => {
    const { call } = await connect({ testMode: true });
    const res = await call("add_dns_record", { domain: "example.com", name: "x", type: "A", content: "192.0.2.8" });
    expect(res.json.note).toContain("Test mode");
  });

  it("shows order tools only with allowOrders and not in read-only mode", async () => {
    const names = async (o: Partial<Config>) => (await (await connect(o)).client.listTools()).tools.map((t) => t.name);
    expect(await names({})).not.toContain("register_domain");
    expect(await names({ allowOrders: true })).toEqual(expect.arrayContaining(["register_domain", "transfer_domain"]));
    expect(await names({ allowOrders: true, readOnly: true })).not.toContain("register_domain");
  });

  it("quotes first, then registers with confirm", async () => {
    const { call, api } = await connect({ allowOrders: true });
    const first = await call("register_domain", { domain: "new.nl" });
    expect(first.json.ordered).toBe(false);
    expect(first.json.quote.tld.price).toBe(399);
    expect(api.orders).toHaveLength(0);
    const second = await call("register_domain", { domain: "new.nl", confirm: true });
    expect(second.json.ordered).toBe(true);
    expect(api.orders).toEqual([{ domainName: "new.nl" }]);
  });

  it("applies the allowed domains to orders", async () => {
    const { call, api } = await connect({ allowOrders: true, allowedDomains: ["example.com"] });
    const res = await call("register_domain", { domain: "new.nl", confirm: true });
    expect(res.isError).toBe(true);
    expect(api.orders).toHaveLength(0);
  });

  it("does not echo the auth code", async () => {
    const { call, api } = await connect({ allowOrders: true });
    api.availability.set("taken.nl", { status: "notfree", actions: ["transfer"] });
    const res = await call("transfer_domain", { domain: "taken.nl", auth_code: "SECRETCODE", confirm: true });
    expect(res.json.ordered).toBe(true);
    expect(res.text).not.toContain("SECRETCODE");
  });

  it("reports the TransIP rate limit", async () => {
    const { call } = await connect();
    const res = await call("get_rate_limit");
    expect(res.json).toMatchObject({ limit: 1000, remaining: 999, used: 1, resetsAt: "2033-05-18T03:33:20.000Z" });
  });

  it("warns when the rate limit is nearly used up", async () => {
    const { api, call } = await connect();
    expect((await call("list_domains")).json).toBeInstanceOf(Array);
    api.rateRemaining = 50;
    const res = await call("list_dns_records", { domain: "example.com" });
    expect(res.json.rateLimitWarning).toContain("Only 49 of 1000");
    expect(res.json.result).toHaveLength(1);
  });
});
