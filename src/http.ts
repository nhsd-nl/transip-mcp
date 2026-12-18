import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import express, { type Express } from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { TransipClient } from "./client.js";
import { ConfigError, DEFAULT_API_URL } from "./config.js";
import { grantConfig, StatelessOAuthProvider, type Grant } from "./oauth.js";
import { Sealer } from "./seal.js";
import { registerTools, SERVER_INSTRUCTIONS } from "./tools.js";

export const VERSION = "0.3.1";

export interface HttpConfig {
  host: string;
  port: number;
  /** Public URL of this server, for example https://transip-mcp.nhsd.dev */
  baseUrl: URL;
  sealKey: Buffer;
  apiUrl: string;
  redirectHosts: string[];
}

export function loadHttpConfig(env: NodeJS.ProcessEnv = process.env): HttpConfig {
  if (!env.MCP_BASE_URL) throw new ConfigError("HTTP mode needs MCP_BASE_URL, for example https://transip-mcp.example.com");
  let hex = env.MCP_SEAL_KEY?.trim();
  if (!hex && env.MCP_SEAL_KEY_FILE) hex = readFileSync(env.MCP_SEAL_KEY_FILE, "utf8").trim();
  if (!hex || !/^[0-9a-f]{64}$/i.test(hex)) {
    throw new ConfigError("HTTP mode needs MCP_SEAL_KEY or MCP_SEAL_KEY_FILE with 64 hex characters (openssl rand -hex 32)");
  }
  const port = Number(env.MCP_PORT ?? 8780);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ConfigError(`MCP_PORT is not a port: ${env.MCP_PORT}`);
  return {
    host: env.MCP_HOST?.trim() || "127.0.0.1",
    port,
    baseUrl: new URL(env.MCP_BASE_URL),
    sealKey: Buffer.from(hex, "hex"),
    apiUrl: (env.TRANSIP_API_URL ?? DEFAULT_API_URL).replace(/\/+$/, ""),
    redirectHosts: (env.MCP_REDIRECT_HOSTS ?? "claude.ai,claude.com,chatgpt.com")
      .split(",")
      .map((h) => h.trim().toLowerCase())
      .filter((h) => h !== ""),
  };
}

/** TransIP clients per grant, so a TransIP access token is reused across requests. */
class ClientCache {
  private readonly entries = new Map<string, { client: TransipClient; used: number }>();

  constructor(
    private readonly apiUrl: string,
    private readonly fetchFn?: typeof fetch,
  ) {}

  get(grant: Grant): TransipClient {
    const key = createHash("sha256").update(JSON.stringify(grant)).digest("hex");
    const now = Date.now();
    let entry = this.entries.get(key);
    if (!entry) {
      for (const [k, e] of this.entries) if (now - e.used > 60 * 60 * 1000) this.entries.delete(k);
      if (this.entries.size >= 200) this.entries.delete(this.entries.keys().next().value!);
      entry = { client: new TransipClient(grantConfig(grant, this.apiUrl), this.fetchFn), used: now };
      this.entries.set(key, entry);
    }
    entry.used = now;
    return entry.client;
  }
}

/**
 * Streamable HTTP in stateless mode behind OAuth. The server holds no TransIP credentials: each
 * access token carries the user's own, sealed with the server's key.
 */
export function createApp(http: HttpConfig, fetchFn?: typeof fetch): Express {
  const provider = new StatelessOAuthProvider({
    sealer: new Sealer(http.sealKey),
    apiUrl: http.apiUrl,
    redirectHosts: http.redirectHosts,
    fetchFn,
  });
  const clients = new ClientCache(http.apiUrl, fetchFn);
  const mcpUrl = new URL("/mcp", http.baseUrl);

  const app = express();
  app.disable("x-powered-by");
  // nginx on the same machine sets X-Forwarded-For; the rate limiters key on it.
  app.set("trust proxy", "loopback");

  app.get("/health", (_req, res) => void res.json({ ok: true }));
  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: http.baseUrl,
      resourceServerUrl: mcpUrl,
      scopesSupported: ["transip"],
      resourceName: "TransIP",
      // The SDK lets a client secret expire after 30 days by default. claude.ai registers once per
      // connector and never renews it, so an expiring secret logs the user out after a month.
      clientRegistrationOptions: { clientSecretExpirySeconds: 0 },
    }),
  );
  app.post("/consent", express.urlencoded({ extended: false, limit: "32kb" }), (req, res, next) => {
    provider.consent(req, res).catch(next);
  });

  const auth = requireBearerAuth({ verifier: provider, resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl) });
  app.post("/mcp", auth, express.json({ limit: "1mb" }), async (req, res) => {
    const grant = req.auth!.extra!.grant as Grant;
    const config = grantConfig(grant, http.apiUrl);
    const server = new McpServer({ name: "transip-mcp", version: VERSION }, { instructions: SERVER_INSTRUCTIONS });
    registerTools(server, clients.get(grant), config);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    // Log rejected requests by method and protocol version only; arguments may hold DNS data.
    res.on("finish", () => {
      if (res.statusCode < 400) return;
      const messages = (Array.isArray(req.body) ? req.body : [req.body]) as { method?: unknown }[];
      const methods = messages.map((m) => (typeof m?.method === "string" ? m.method : "response")).join(",");
      console.error(`mcp ${res.statusCode}: ${methods} (protocol ${req.headers["mcp-protocol-version"] ?? "none"})`);
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error("request failed:", err instanceof Error ? err.message : err);
      if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
    }
  });
  // Stateless: no server-initiated streams and no sessions to end.
  app.all("/mcp", auth, (_req, res) => {
    res.set("allow", "POST").status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null });
  });

  app.use((_req, res) => void res.status(404).json({ error: "not found" }));
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = (err as { status?: number }).status ?? 500;
    if (status >= 500) console.error("request failed:", err instanceof Error ? err.message : err);
    res.status(status).json({ error: status === 413 ? "body too large" : status < 500 ? "bad request" : "internal error" });
  });
  return app;
}
