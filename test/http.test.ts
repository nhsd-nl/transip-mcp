import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import { TransipClient } from "../src/client.js";
import { ConfigError } from "../src/config.js";
import { createHttpServer, loadHttpConfig, tokenMatches, type HttpConfig } from "../src/http.js";
import { config, FakeTransip } from "./helpers.js";

const TOKEN = "a".repeat(64);
const servers: { close(): void }[] = [];
afterEach(() => servers.splice(0).forEach((s) => s.close()));

async function start(overrides: Partial<HttpConfig> = {}) {
  const api = new FakeTransip();
  api.zones.set("example.com", [{ name: "@", type: "A", expire: 300, content: "192.0.2.1" }]);
  const cfg = config();
  const http: HttpConfig = { host: "127.0.0.1", port: 0, authToken: TOKEN, allowedHosts: [], ...overrides };
  const server = createHttpServer(cfg, http, new TransipClient(cfg, api.fetch));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url };
}

const initialize = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } },
};

function post(url: string, headers: Record<string, string> = {}, body: string = JSON.stringify(initialize)) {
  return fetch(`${url}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body,
  });
}

describe("HTTP transport", () => {
  it("serves tools to a client with the token", async () => {
    const { url } = await start();
    const client = new Client({ name: "t", version: "0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } },
      }),
    );
    const tools = (await client.listTools()).tools.map((t) => t.name);
    expect(tools).toContain("list_dns_records");
    const res = await client.callTool({ name: "list_dns_records", arguments: { domain: "example.com" } });
    expect((res.content as { text: string }[])[0].text).toContain("192.0.2.1");
    await client.close();
  });

  it("rejects a missing or wrong token", async () => {
    const { url } = await start();
    expect((await post(url)).status).toBe(401);
    expect((await post(url, { authorization: `Bearer ${"b".repeat(64)}` })).status).toBe(401);
    expect((await post(url, { authorization: TOKEN })).status).toBe(401);
  });

  it("rejects other hosts when allowedHosts is set", async () => {
    const { url } = await start({ allowedHosts: ["mcp.example.com"] });
    expect((await post(url, { authorization: `Bearer ${TOKEN}` })).status).toBe(403);
  });

  it("rejects GET, bad JSON and large bodies", async () => {
    const { url } = await start();
    const auth = { authorization: `Bearer ${TOKEN}` };
    expect((await fetch(`${url}/mcp`, { headers: auth })).status).toBe(405);
    expect((await post(url, auth, "{nope")).status).toBe(400);
    expect((await post(url, auth, JSON.stringify({ x: "y".repeat(1_100_000) }))).status).toBe(413);
  });

  it("answers health without the token and 404 elsewhere", async () => {
    const { url } = await start();
    expect((await fetch(`${url}/health`)).status).toBe(200);
    expect((await fetch(`${url}/`)).status).toBe(404);
  });
});

describe("HTTP config", () => {
  it("requires a long token", () => {
    expect(() => loadHttpConfig({})).toThrow(ConfigError);
    expect(() => loadHttpConfig({ MCP_AUTH_TOKEN: "short" })).toThrow(ConfigError);
    const c = loadHttpConfig({ MCP_AUTH_TOKEN: TOKEN, MCP_ALLOWED_HOSTS: "A.example.com, b.example.com" });
    expect(c).toMatchObject({ host: "127.0.0.1", port: 8780, allowedHosts: ["a.example.com", "b.example.com"] });
  });

  it("matches bearer tokens only", () => {
    expect(tokenMatches(`Bearer ${TOKEN}`, TOKEN)).toBe(true);
    expect(tokenMatches(`bearer ${TOKEN}`, TOKEN)).toBe(true);
    expect(tokenMatches(TOKEN, TOKEN)).toBe(false);
    expect(tokenMatches(undefined, TOKEN)).toBe(false);
  });
});
