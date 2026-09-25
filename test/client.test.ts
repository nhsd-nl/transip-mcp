import { createPublicKey, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createSignature, normalizePrivateKey, tokenExpiry } from "../src/auth.js";
import { TransipApiError, TransipClient } from "../src/client.js";
import { ConfigError, loadConfig, TRANSIP_DEMO_TOKEN } from "../src/config.js";
import { config, FakeTransip, keys, makeJwt } from "./helpers.js";

describe("auth", () => {
  it("signs the body with RSA-SHA512 so the public key verifies it", () => {
    const body = JSON.stringify({ login: "me", nonce: "abc" });
    const sig = createSignature(keys.privateKey, body);
    expect(verify("sha512", Buffer.from(body), createPublicKey(keys.publicKey), Buffer.from(sig, "base64"))).toBe(true);
  });

  it("repairs a key with broken line wrapping", () => {
    const flat = keys.privateKey.replace(/\n/g, " ");
    expect(normalizePrivateKey(flat)).toBe(keys.privateKey);
  });

  it("reads exp from a JWT", () => {
    expect(tokenExpiry(makeJwt(1234))).toBe(1234);
    expect(tokenExpiry("garbage")).toBe(0);
  });
});

describe("TransipClient", () => {
  it("requests a signed token with the key pair and reuses it", async () => {
    const api = new FakeTransip();
    api.zones.set("example.com", []);
    const client = new TransipClient(
      config({ credentials: { kind: "keypair", login: "me", privateKey: keys.privateKey }, readOnly: true }),
      api.fetch,
      () => 1000,
    );
    api.tokenExp = 1000 + 1800;
    await client.listDnsEntries("example.com");
    await client.listDnsEntries("example.com");

    const auths = api.calls.filter((c) => c.url.pathname === "/v6/auth");
    expect(auths).toHaveLength(1);
    const auth = auths[0];
    expect(auth.body).toMatchObject({ login: "me", read_only: true, global_key: true, expiration_time: "30 minutes" });
    const raw = JSON.stringify(auth.body);
    expect(
      verify("sha512", Buffer.from(raw), createPublicKey(keys.publicKey), Buffer.from(auth.headers.Signature, "base64")),
    ).toBe(true);
    expect(api.calls[1].headers.Authorization).toMatch(/^Bearer /);
  });

  it("refreshes a token that is about to expire", async () => {
    const api = new FakeTransip();
    api.zones.set("example.com", []);
    let now = 1000;
    api.tokenExp = 1100;
    const client = new TransipClient(
      config({ credentials: { kind: "keypair", login: "me", privateKey: keys.privateKey } }),
      api.fetch,
      () => now,
    );
    await client.listDnsEntries("example.com");
    now = 1050; // 50s left, below the 60s margin
    await client.listDnsEntries("example.com");
    expect(api.calls.filter((c) => c.url.pathname === "/v6/auth")).toHaveLength(2);
  });

  it("adds test=1 in test mode", async () => {
    const api = new FakeTransip();
    api.zones.set("example.com", []);
    const client = new TransipClient(config({ testMode: true }), api.fetch);
    await client.listDnsEntries("example.com");
    expect(api.calls[0].url.searchParams.get("test")).toBe("1");
  });

  it("throws TransipApiError with the API message", async () => {
    const api = new FakeTransip();
    const client = new TransipClient(config(), api.fetch);
    await expect(client.listDnsEntries("missing.com")).rejects.toThrow(TransipApiError);
    await expect(client.listDnsEntries("missing.com")).rejects.toThrow("domain not found");
  });
});

describe("loadConfig", () => {
  it("uses the demo token and forces test mode", () => {
    const c = loadConfig({ TRANSIP_DEMO: "true" });
    expect(c.credentials).toEqual({ kind: "token", token: TRANSIP_DEMO_TOKEN });
    expect(c.testMode).toBe(true);
  });

  it("parses key pair settings and allowed domains", () => {
    const c = loadConfig({
      TRANSIP_LOGIN: "me",
      TRANSIP_PRIVATE_KEY: keys.privateKey,
      TRANSIP_ALLOWED_DOMAINS: "Example.com., other.nl",
      TRANSIP_READ_ONLY: "yes",
    });
    expect(c.credentials.kind).toBe("keypair");
    expect(c.allowedDomains).toEqual(["example.com", "other.nl"]);
    expect(c.readOnly).toBe(true);
  });

  it("fails without credentials", () => {
    expect(() => loadConfig({})).toThrow(ConfigError);
  });
});
