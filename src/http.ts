import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { TransipClient } from "./client.js";
import { ConfigError, type Config } from "./config.js";
import { registerTools } from "./tools.js";

export const VERSION = "0.2.0";
const MAX_BODY_BYTES = 1_000_000;
const MIN_TOKEN_LENGTH = 32;

export interface HttpConfig {
  host: string;
  port: number;
  /** Bearer token every request must send. */
  authToken: string;
  /** Host header values to accept, lowercase. Empty accepts any host. */
  allowedHosts: string[];
}

export function loadHttpConfig(env: NodeJS.ProcessEnv = process.env): HttpConfig {
  let authToken = env.MCP_AUTH_TOKEN?.trim();
  if (!authToken && env.MCP_AUTH_TOKEN_FILE) authToken = readFileSync(env.MCP_AUTH_TOKEN_FILE, "utf8").trim();
  if (!authToken || authToken.length < MIN_TOKEN_LENGTH) {
    throw new ConfigError(
      `HTTP mode needs MCP_AUTH_TOKEN or MCP_AUTH_TOKEN_FILE with at least ${MIN_TOKEN_LENGTH} characters, ` +
        "for example from: openssl rand -hex 32",
    );
  }
  const port = Number(env.MCP_PORT ?? 8780);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ConfigError(`MCP_PORT is not a port: ${env.MCP_PORT}`);
  return {
    host: env.MCP_HOST?.trim() || "127.0.0.1",
    port,
    authToken,
    allowedHosts: (env.MCP_ALLOWED_HOSTS ?? "")
      .split(",")
      .map((h) => h.trim().toLowerCase())
      .filter((h) => h !== ""),
  };
}

const digest = (s: string) => createHash("sha256").update(s).digest();

/** Compares in constant time. Hashing first makes the lengths equal. */
export function tokenMatches(header: string | undefined, token: string): boolean {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header ?? "");
  return match !== null && timingSafeEqual(digest(match[1]!), digest(token));
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
  res.end(JSON.stringify(body));
}

function rpcError(res: ServerResponse, status: number, message: string, headers?: Record<string, string>): void {
  send(res, status, { jsonrpc: "2.0", error: { code: -32000, message }, id: null }, headers);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new RangeError("body too large");
    chunks.push(chunk as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/**
 * Streamable HTTP in stateless mode: every POST gets its own McpServer and transport. The TransIP
 * client is shared, so its access token is reused across requests.
 */
export function createHttpServer(config: Config, http: HttpConfig, client = new TransipClient(config)): Server {
  return createServer(async (req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    try {
      if (path === "/health" && req.method === "GET") return send(res, 200, { ok: true });
      if (path !== "/mcp") return send(res, 404, { error: "not found" });

      const host = (req.headers.host ?? "").toLowerCase();
      if (http.allowedHosts.length > 0 && !http.allowedHosts.includes(host)) {
        return rpcError(res, 403, "Host not allowed");
      }
      if (!tokenMatches(req.headers.authorization, http.authToken)) {
        return rpcError(res, 401, "Unauthorized", { "www-authenticate": 'Bearer realm="transip-mcp"' });
      }
      // Stateless: no server-initiated streams and no sessions to end.
      if (req.method !== "POST") return rpcError(res, 405, "Method not allowed", { allow: "POST" });

      let body: unknown;
      try {
        body = await readJson(req);
      } catch (err) {
        return err instanceof RangeError ? rpcError(res, 413, "Body too large") : rpcError(res, 400, "Invalid JSON");
      }

      const server = new McpServer({ name: "transip-mcp", version: VERSION });
      registerTools(server, client, config);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (err) {
      console.error("request failed:", err instanceof Error ? err.message : err);
      if (!res.headersSent) rpcError(res, 500, "Internal error");
      else res.end();
    }
  });
}
