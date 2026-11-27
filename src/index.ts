/**
 * EcoleDirecte MCP Server — stdio entrypoint.
 *
 * Initializes the auth subsystem, attempts session restore, then starts
 * the MCP server on stdin/stdout.
 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMcpServer, createServices, restoreAuth } from "./bootstrap.js";
import { log } from "./ecoledirecte/logging.js";

async function main(): Promise<void> {
  log("info", "Starting EcoleDirecte MCP server");

  const services = createServices();
  await restoreAuth(services.auth);

  const server = createMcpServer(services);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  log("info", "MCP server connected via stdio");
}

main().catch((err) => {
  process.stderr.write(`Fatal: ${err}\n`);
  process.exit(1);
});
