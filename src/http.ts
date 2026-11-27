/**
 * EcoleDirecte MCP Server — remote entrypoint (Streamable HTTP + OAuth).
 *
 * Meant to run behind an HTTPS reverse proxy and be added as a custom
 * connector in Claude.ai. See README "Déploiement sur un VPS".
 */

import { createServices, restoreAuth, seedCredentialsFromEnv } from "./bootstrap.js";
import { createHttpApp, MCP_PATH } from "./http/app.js";
import { loadHttpConfig } from "./http/config.js";
import { log } from "./ecoledirecte/logging.js";

async function main(): Promise<void> {
  const config = loadHttpConfig();
  log("info", "Starting EcoleDirecte MCP server (HTTP)");

  const services = createServices();
  await seedCredentialsFromEnv(services.store);
  await restoreAuth(services.auth);

  const app = await createHttpApp(config, services);
  const server = app.listen(config.port, config.host, () => {
    log("info", `MCP endpoint ready at ${new URL(MCP_PATH, config.publicUrl).href} (listening on ${config.host}:${config.port})`);
  });

  const shutdown = (signal: string) => {
    log("info", `Received ${signal}, shutting down`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

main().catch((err) => {
  process.stderr.write(`Fatal: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
