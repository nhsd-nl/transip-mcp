import { describe, expect, it } from "vitest";
import { TransipClient } from "../src/client.js";
import {
  addRecord,
  deleteRecord,
  DnsInputError,
  normalizeRecordName,
  replaceZone,
  updateRecord,
  validateContent,
} from "../src/dns.js";
import { config, FakeTransip } from "./helpers.js";

function setup() {
  const api = new FakeTransip();
  api.zones.set("example.com", [
    { name: "@", type: "A", expire: 300, content: "192.0.2.1" },
    { name: "www", type: "CNAME", expire: 300, content: "@" },
    { name: "@", type: "TXT", expire: 300, content: "v=spf1 -all" },
    { name: "@", type: "TXT", expire: 300, content: "google-site-verification=x" },
  ]);
  return { api, client: new TransipClient(config(), api.fetch), zone: () => api.zones.get("example.com")! };
}

describe("normalizeRecordName", () => {
  it.each([
    ["", "@"],
    ["@", "@"],
    ["example.com.", "@"],
    ["WWW.example.com.", "www"],
    ["_acme-challenge", "_acme-challenge"],
    ["*", "*"],
  ])("%s -> %s", (input, expected) => {
    expect(normalizeRecordName(input, "example.com")).toBe(expected);
  });

  it("rejects invalid names", () => {
    expect(() => normalizeRecordName("bad name", "example.com")).toThrow(DnsInputError);
  });
});

describe("validateContent", () => {
  it("checks IP addresses", () => {
    expect(() => validateContent("A", "300.1.1.1")).toThrow(DnsInputError);
    expect(() => validateContent("AAAA", "192.0.2.1")).toThrow(DnsInputError);
    expect(validateContent("AAAA", "2001:db8::1")).toEqual([]);
  });

  it("checks MX and SRV format", () => {
    expect(() => validateContent("MX", "mail.example.com.")).toThrow(DnsInputError);
    expect(validateContent("MX", "10 mail.example.com.")).toEqual([]);
    expect(() => validateContent("SRV", "10 5 sip.example.com.")).toThrow(DnsInputError);
  });

  it("warns about a hostname without trailing dot", () => {
    expect(validateContent("CNAME", "target.example.net")).toHaveLength(1);
    expect(validateContent("CNAME", "target.example.net.")).toEqual([]);
  });
});

describe("addRecord", () => {
  it("adds a record", async () => {
    const { client, zone } = setup();
    await addRecord(client, "example.com", { name: "mail", type: "A", content: "192.0.2.2", expire: 3600 });
    expect(zone()).toContainEqual({ name: "mail", type: "A", content: "192.0.2.2", expire: 3600 });
  });

  it("refuses an exact duplicate", async () => {
    const { client } = setup();
    await expect(
      addRecord(client, "example.com", { name: "@", type: "A", content: "192.0.2.1", expire: 300 }),
    ).rejects.toThrow("already exists");
  });
});

describe("updateRecord", () => {
  it("uses PATCH when only the content changes", async () => {
    const { api, client, zone } = setup();
    const res = await updateRecord(client, "example.com", { name: "@", type: "A", content: "192.0.2.9" });
    expect(res.method).toBe("patch");
    expect(api.calls.some((c) => c.method === "PATCH")).toBe(true);
    expect(zone()).toContainEqual({ name: "@", type: "A", content: "192.0.2.9", expire: 300 });
  });

  it("replaces the record when the TTL changes", async () => {
    const { client, zone } = setup();
    const res = await updateRecord(client, "example.com", { name: "@", type: "A", content: "192.0.2.9", expire: 3600 });
    expect(res.method).toBe("replace");
    expect(zone().filter((e) => e.type === "A")).toEqual([{ name: "@", type: "A", content: "192.0.2.9", expire: 3600 }]);
  });

  it("requires current_content when the selection is ambiguous", async () => {
    const { client } = setup();
    await expect(updateRecord(client, "example.com", { name: "@", type: "TXT", content: "x" })).rejects.toThrow(
      "2 records match",
    );
  });

  it("replaces one of several records with the same name and type", async () => {
    const { client, zone } = setup();
    const res = await updateRecord(client, "example.com", {
      name: "@",
      type: "TXT",
      content: "v=spf1 mx -all",
      currentContent: "v=spf1 -all",
    });
    expect(res.method).toBe("replace");
    expect(zone().filter((e) => e.type === "TXT").map((e) => e.content)).toEqual([
      "google-site-verification=x",
      "v=spf1 mx -all",
    ]);
  });

  it("restores the old record when adding the new one fails", async () => {
    const { api, client, zone } = setup();
    const before = structuredClone(zone());
    api.failNext = { method: "POST", status: 406, error: "rejected" };
    await expect(
      updateRecord(client, "example.com", { name: "@", type: "A", content: "192.0.2.9", expire: 3600 }),
    ).rejects.toThrow("rejected");
    expect(zone()).toEqual(expect.arrayContaining(before));
    expect(zone()).toHaveLength(before.length);
  });
});

describe("deleteRecord", () => {
  it("deletes the exact record", async () => {
    const { client, zone } = setup();
    await deleteRecord(client, "example.com", { name: "@", type: "TXT", content: "v=spf1 -all" });
    expect(zone().filter((e) => e.type === "TXT")).toHaveLength(1);
  });

  it("fails when nothing matches", async () => {
    const { client } = setup();
    await expect(deleteRecord(client, "example.com", { name: "nope", type: "A" })).rejects.toThrow("No A record");
  });
});

describe("replaceZone", () => {
  it("returns the previous records", async () => {
    const { client, zone } = setup();
    const before = structuredClone(zone());
    const res = await replaceZone(client, "example.com", [{ name: "@", type: "A", content: "192.0.2.5", expire: 300 }]);
    expect(res.previous).toEqual(before);
    expect(zone()).toEqual([{ name: "@", type: "A", content: "192.0.2.5", expire: 300 }]);
  });
});
