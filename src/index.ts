#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { TransipClient } from "./client.js";
import { loadConfig } from "./config.js";
import { registerTools } from "./tools.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const server = new McpServer({ name: "transip-mcp", version: "0.1.0" });
  registerTools(server, new TransipClient(config), config);
  await server.connect(new StdioServerTransport());

  // stdout is the MCP channel, so log to stderr only.
  const mode = [
    config.readOnly && "read-only",
    config.testMode && "test mode",
    config.allowOrders && !config.readOnly && "orders enabled",
  ]
    .filter(Boolean)
    .join(", ");
  console.error(`transip-mcp running on stdio${mode ? ` (${mode})` : ""}`);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
