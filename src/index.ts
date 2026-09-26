#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { TransipClient } from "./client.js";
import { loadConfig, type Config } from "./config.js";
import { createApp, loadHttpConfig, VERSION } from "./http.js";
import { registerTools, SERVER_INSTRUCTIONS } from "./tools.js";

function modeText(config: Config): string {
  const mode = [
    config.readOnly && "read-only",
    config.testMode && "test mode",
    config.allowOrders && !config.readOnly && "orders enabled",
  ]
    .filter(Boolean)
    .join(", ");
  return mode ? ` (${mode})` : "";
}

async function main(): Promise<void> {
  // HTTP mode has no credentials of its own: every user brings theirs through OAuth.
  if (process.argv.includes("--http") || process.env.MCP_TRANSPORT === "http") {
    const http = loadHttpConfig();
    const server = createApp(http).listen(http.port, http.host, () => {
      console.error(`transip-mcp listening on http://${http.host}:${http.port}/mcp for ${http.baseUrl.origin}`);
    });
    const stop = () => server.close(() => process.exit(0));
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
    return;
  }

  const config = loadConfig();
  const server = new McpServer({ name: "transip-mcp", version: VERSION }, { instructions: SERVER_INSTRUCTIONS });
  registerTools(server, new TransipClient(config), config);
  await server.connect(new StdioServerTransport());
  // stdout is the MCP channel, so log to stderr only.
  console.error(`transip-mcp running on stdio${modeText(config)}`);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
