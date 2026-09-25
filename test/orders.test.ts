import { describe, expect, it } from "vitest";
import { TransipClient } from "../src/client.js";
import { checkAvailability, orderDomain, quote, tldOf, validateDomainName } from "../src/orders.js";
import { config, FakeTransip } from "./helpers.js";

function setup() {
  const api = new FakeTransip();
  return { api, client: new TransipClient(config(), api.fetch) };
}

describe("domain names", () => {
  it("validates and normalizes", () => {
    expect(validateDomainName("Example.NL.")).toBe("example.nl");
    expect(() => validateDomainName("nodot")).toThrow();
    expect(() => validateDomainName("-bad.nl")).toThrow();
  });

  it("finds the TLD", () => {
    expect(tldOf("example.nl")).toBe(".nl");
    expect(tldOf("example.co.uk")).toBe(".co.uk");
  });
});

describe("checkAvailability", () => {
  it("returns a result or an error per name", async () => {
    const { api, client } = setup();
    api.availability.set("taken.nl", { status: "notfree", actions: ["transfer"] });
    const res = await checkAvailability(client, ["free.nl", "taken.nl", "bad name"]);
    expect(res[0]).toEqual({ domainName: "free.nl", status: "free", actions: ["register"] });
    expect(res[1]).toEqual({ domainName: "taken.nl", status: "notfree", actions: ["transfer"] });
    expect(res[2]).toHaveProperty("error");
  });
});

describe("quote", () => {
  it("includes the TLD price", async () => {
    const { client } = setup();
    const q = await quote(client, "example.nl", "register");
    expect(q.canOrder).toBe(true);
    expect(q.tld).toMatchObject({ name: ".nl", price: 399, recurringPrice: 749 });
  });

  it("works without TLD information", async () => {
    const { client } = setup();
    const q = await quote(client, "example.xyz", "register");
    expect(q.tld).toBeUndefined();
  });
});

describe("orderDomain", () => {
  it("orders nothing without confirm", async () => {
    const { api, client } = setup();
    const res = await orderDomain(client, { domain: "example.nl", action: "register" });
    expect(res.ordered).toBe(false);
    expect(api.orders).toHaveLength(0);
  });

  it("registers with confirm, including DNS records", async () => {
    const { api, client } = setup();
    const res = await orderDomain(client, {
      domain: "example.nl",
      action: "register",
      dnsRecords: [{ name: "www.example.nl.", type: "A", content: "192.0.2.1", expire: 300 }],
      confirm: true,
    });
    expect(res.ordered).toBe(true);
    expect(api.orders).toEqual([
      { domainName: "example.nl", dnsEntries: [{ name: "www", type: "A", content: "192.0.2.1", expire: 300 }] },
    ]);
  });

  it("refuses a domain that cannot be registered", async () => {
    const { api, client } = setup();
    api.availability.set("taken.nl", { status: "notfree", actions: ["transfer"] });
    await expect(orderDomain(client, { domain: "taken.nl", action: "register", confirm: true })).rejects.toThrow(
      'status is "notfree"',
    );
    expect(api.orders).toHaveLength(0);
  });

  it("transfers with the auth code", async () => {
    const { api, client } = setup();
    api.availability.set("taken.nl", { status: "notfree", actions: ["transfer"] });
    await orderDomain(client, { domain: "taken.nl", action: "transfer", authCode: " ABC123 ", confirm: true });
    expect(api.orders).toEqual([{ domainName: "taken.nl", authCode: "ABC123" }]);
  });

  it("requires an auth code for a transfer", async () => {
    const { client } = setup();
    await expect(orderDomain(client, { domain: "taken.nl", action: "transfer", confirm: true })).rejects.toThrow(
      "auth code",
    );
  });

  it("validates DNS records before ordering", async () => {
    const { api, client } = setup();
    await expect(
      orderDomain(client, {
        domain: "example.nl",
        action: "register",
        dnsRecords: [{ name: "@", type: "A", content: "nope", expire: 300 }],
        confirm: true,
      }),
    ).rejects.toThrow("IPv4");
    expect(api.orders).toHaveLength(0);
  });
});
