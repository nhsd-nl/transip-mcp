import { createHash, randomBytes } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigError } from "../src/config.js";
import { createApp, loadHttpConfig, type HttpConfig } from "../src/http.js";
import { redirectAllowed } from "../src/oauth.js";
import { Sealer } from "../src/seal.js";
import { FakeTransip, makeJwt } from "./helpers.js";

const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const servers: Server[] = [];
afterEach(() => servers.splice(0).forEach((s) => s.close()));

async function start() {
  const api = new FakeTransip();
  api.zones.set("example.com", [{ name: "@", type: "A", expire: 300, content: "192.0.2.1" }]);
  api.zones.set("other.nl", []);
  // Placeholder base; the real port is only known after listen, and the tests never follow issuer URLs.
  const http: HttpConfig = {
    host: "127.0.0.1",
    port: 0,
    baseUrl: new URL("http://localhost"),
    sealKey: randomBytes(32),
    apiUrl: "https://api.test/v6",
    redirectHosts: ["claude.ai"],
  };
  const server = createApp(http, api.fetch).listen(0, "127.0.0.1");
  servers.push(server);
  await new Promise((r) => server.once("listening", r));
  return { api, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, sealKey: http.sealKey };
}

const form = (data: Record<string, string>) => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(data).toString(),
  redirect: "manual" as const,
});

interface Client {
  client_id: string;
  client_secret?: string;
  client_secret_expires_at?: number;
}

async function register(url: string, authMethod = "none"): Promise<Client> {
  const reg = await fetch(`${url}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Claude", redirect_uris: [REDIRECT], token_endpoint_auth_method: authMethod }),
  });
  expect(reg.status).toBe(201);
  return (await reg.json()) as Client;
}

/** Runs the whole OAuth flow the way claude.ai does and returns the tokens. */
async function connect(
  url: string,
  fields: Record<string, string> = { access_token: makeJwt(9_999_999_999) },
  client?: Client,
) {
  const { client_id, client_secret } = client ?? (await register(url));
  const secret: Record<string, string> = client_secret ? { client_secret } : {};

  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const q = new URLSearchParams({
    client_id,
    redirect_uri: REDIRECT,
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "xyz",
  });
  const page = await fetch(`${url}/authorize?${q}`);
  const html = await page.text();
  expect(page.status).toBe(200);
  expect(html).toContain("TransIP koppelen");
  const request = /name="request" value="([^"]+)"/.exec(html)![1];

  const consent = await fetch(`${url}/consent`, form({ request, ...fields }));
  if (consent.status !== 302) return { consent, client_id };
  const back = new URL(consent.headers.get("location")!);
  expect(back.origin + back.pathname).toBe(REDIRECT);
  expect(back.searchParams.get("state")).toBe("xyz");
  const code = back.searchParams.get("code")!;

  const tokenRequest = () =>
    fetch(`${url}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        client_id,
        ...secret,
        redirect_uri: REDIRECT,
      }),
    });
  const tokenRes = await tokenRequest();
  expect(tokenRes.status).toBe(200);
  const tokens = (await tokenRes.json()) as { access_token: string; refresh_token: string };
  return { consent, client_id, tokens, reuse: tokenRequest };
}

function rpc(url: string, token: string | undefined, method: string, params: object = {}) {
  return fetch(`${url}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

async function callTool(url: string, token: string, name: string, args: object = {}) {
  const res = await rpc(url, token, "tools/call", { name, arguments: args });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { result: { isError?: boolean; content: { text: string }[] } };
  return { isError: Boolean(body.result.isError), text: body.result.content[0].text };
}

describe("HTTP transport with OAuth", () => {
  it("publishes OAuth metadata and challenges without a token", async () => {
    const { url } = await start();
    const meta = (await (await fetch(`${url}/.well-known/oauth-authorization-server`)).json()) as Record<string, unknown>;
    expect(meta.registration_endpoint).toBeDefined();
    expect(meta.code_challenge_methods_supported).toEqual(["S256"]);
    const res = await rpc(url, undefined, "tools/list");
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("resource_metadata=");
  });

  it("runs the flow and serves tools with the user's own credentials", async () => {
    const { url, api } = await start();
    const { tokens } = await connect(url);
    const init = await rpc(url, tokens!.access_token, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "t", version: "0" },
    });
    expect(((await init.json()) as { result: { instructions: string } }).result.instructions).toContain("get_rate_limit");
    const list = await callTool(url, tokens!.access_token, "list_domains");
    expect(list.text).toContain("example.com");
    const records = await callTool(url, tokens!.access_token, "list_dns_records", { domain: "example.com" });
    expect(records.text).toContain("192.0.2.1");
    expect(api.calls.length).toBeGreaterThan(0);
  });

  it("applies read-only and domain limits from the consent form", async () => {
    const { url } = await start();
    const { tokens } = await connect(url, { access_token: makeJwt(9_999_999_999), read_only: "on", domains: "example.com" });
    const res = await rpc(url, tokens!.access_token, "tools/list");
    const names = ((await res.json()) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
    expect(names).not.toContain("add_dns_record");
    expect((await callTool(url, tokens!.access_token, "list_dns_records", { domain: "other.nl" })).isError).toBe(true);
  });

  it("offers order tools only when the consent form allows orders", async () => {
    const { url } = await start();
    const names = async (fields: Record<string, string>) => {
      const { tokens } = await connect(url, { access_token: makeJwt(9_999_999_999), ...fields });
      const res = await rpc(url, tokens!.access_token, "tools/list");
      return ((await res.json()) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
    };
    expect(await names({})).not.toContain("register_domain");
    expect(await names({ allow_orders: "on" })).toEqual(expect.arrayContaining(["register_domain", "transfer_domain"]));
    expect(await names({ allow_orders: "on", read_only: "on" })).not.toContain("register_domain");
  });

  it("uses a code once and refreshes tokens", async () => {
    const { url } = await start();
    const { tokens, reuse, client_id } = await connect(url);
    expect((await reuse!()).status).toBe(400);
    const refreshed = await fetch(`${url}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens!.refresh_token, client_id }),
    });
    expect(refreshed.status).toBe(200);
    const next = (await refreshed.json()) as { access_token: string };
    expect((await callTool(url, next.access_token, "list_domains")).isError).toBe(false);
  });

  it("gives confidential clients a secret that never expires", async () => {
    const { url } = await start();
    const client = await register(url, "client_secret_post");
    expect(client.client_secret).toBeTruthy();
    expect(client.client_secret_expires_at).toBe(0);
    expect((await connect(url, undefined, client)).tokens).toBeDefined();
  });

  it("keeps clients working whose sealed registration carries an expired secret", async () => {
    // Before 0.3.1 the SDK's 30-day expiry was sealed into the client ID, so after a month every
    // token request failed with "Client secret has expired" and claude.ai logged the user out.
    const { url, sealKey } = await start();
    const issued = Math.floor(Date.now() / 1000) - 31 * 24 * 60 * 60;
    const info = {
      client_name: "Claude",
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "client_secret_post",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      client_secret: "s3cret",
      client_id_issued_at: issued,
      client_secret_expires_at: issued + 30 * 24 * 60 * 60,
    };
    const client = { client_id: new Sealer(sealKey).seal("client", info, 3600), client_secret: "s3cret" };
    const { tokens } = await connect(url, undefined, client);
    const refreshed = await fetch(`${url}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens!.refresh_token, ...client }),
    });
    expect(refreshed.status).toBe(200);
  });

  it("rejects forged tokens and refresh tokens used as access tokens", async () => {
    const { url } = await start();
    const { tokens } = await connect(url);
    expect((await rpc(url, "tmcp_forged", "tools/list")).status).toBe(401);
    expect((await rpc(url, tokens!.refresh_token, "tools/list")).status).toBe(401);
    const other = new Sealer(randomBytes(32)).seal("access", { clientId: "x", grant: {} }, 3600);
    expect((await rpc(url, other, "tools/list")).status).toBe(401);
  });

  it("shows the form again when fields are missing or the key does not work", async () => {
    const { url } = await start();
    const empty = (await connect(url, { login: "", private_key: "" })).consent;
    expect(empty.status).toBe(400);
    expect(await empty.text()).toContain("Vul je klantnaam");
    const bad = (await connect(url, { login: "niels", private_key: "not a key" })).consent;
    expect(bad.status).toBe(400);
    const html = await bad.text();
    expect(html).toContain("TransIP accepteert deze gegevens niet");
    expect(html).not.toContain("not a key");
  });

  it("refuses redirect URIs outside Claude and loopback", async () => {
    const { url } = await start();
    const reg = await fetch(`${url}/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["https://evil.example/cb"], token_endpoint_auth_method: "none" }),
    });
    expect(reg.status).toBe(400);
    expect(redirectAllowed("http://localhost:4312/callback", [])).toBe(true);
    expect(redirectAllowed("http://evil.example/cb", ["evil.example"])).toBe(false);
    expect(redirectAllowed("https://claude.ai/api/mcp/auth_callback", ["claude.ai"])).toBe(true);
  });

  it("answers health, 405 on GET and 404 elsewhere", async () => {
    const { url } = await start();
    const { tokens } = await connect(url);
    expect((await fetch(`${url}/health`)).status).toBe(200);
    expect((await fetch(`${url}/mcp`, { headers: { authorization: `Bearer ${tokens!.access_token}` } })).status).toBe(405);
    expect((await fetch(`${url}/nope`)).status).toBe(404);
  });
});

describe("HTTP config and sealing", () => {
  it("requires a base URL and a seal key", () => {
    expect(() => loadHttpConfig({})).toThrow(ConfigError);
    expect(() => loadHttpConfig({ MCP_BASE_URL: "https://x.test", MCP_SEAL_KEY: "short" })).toThrow(ConfigError);
    const c = loadHttpConfig({ MCP_BASE_URL: "https://x.test", MCP_SEAL_KEY: "ab".repeat(32) });
    expect(c).toMatchObject({ host: "127.0.0.1", port: 8780, redirectHosts: ["claude.ai", "claude.com", "chatgpt.com"] });
  });

  it("seals, binds the kind and expires", () => {
    const s = new Sealer(randomBytes(32));
    const t = s.seal("access", { a: 1 }, 60);
    expect(s.open<{ a: number }>("access", t)?.a).toBe(1);
    expect(s.open("refresh", t)).toBeUndefined();
    expect(s.open("access", s.seal("access", { a: 1 }, -1))).toBeUndefined();
    const i = 20;
    const flipped = t.slice(0, i) + (t[i] === "A" ? "B" : "A") + t.slice(i + 1);
    expect(s.open("access", flipped)).toBeUndefined();
  });
});
