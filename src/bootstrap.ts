/**
 * Shared wiring for every entrypoint (stdio and HTTP).
 *
 * One set of services (HTTP client, auth, data) is created per process so the
 * EcoleDirecte session is shared by every MCP connection.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { EdHttpClient } from "./ecoledirecte/http/client.js";
import { AuthService } from "./ecoledirecte/auth/service.js";
import { FileAuthStore } from "./ecoledirecte/auth/fileStore.js";
import { EdDataService } from "./ecoledirecte/data/service.js";
import { registerDataTools } from "./server/dataTools.js";
import { registerTools } from "./server/tools.js";
import { log } from "./ecoledirecte/logging.js";

export const SERVER_NAME = "ecoledirecte-mcp";
export const SERVER_VERSION = "0.1.0";

export interface Services {
  auth: AuthService;
  data: EdDataService;
}

export function createServices(env: NodeJS.ProcessEnv = process.env): Services {
  const http = new EdHttpClient();
  const credentialsFile = env.ECOLEDIRECTE_CREDENTIALS_FILE || undefined;
  const dir = env.ECOLEDIRECTE_DATA_DIR || undefined;
  const store = new FileAuthStore({
    ...(dir ? { dir } : {}),
    ...(credentialsFile ? { credentialsFile } : {}),
  });
  const auth = new AuthService(http, store);
  const data = new EdDataService(http, auth);
  return { auth, data };
}

/** Restore a previous session or log in again with saved credentials. Never throws. */
export async function restoreAuth(auth: AuthService): Promise<void> {
  try {
    const restored = await auth.restore();
    log("info", `Auth restore result: ${restored.status}`);
    if (restored.status === "error") {
      log("warn", `Restore ended in error: ${restored.message}`);
    }
  } catch (err) {
    log("warn", `Session restore failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function createMcpServer(services: Services): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  registerTools(server, services.auth);
  registerDataTools(server, services.data);
  return server;
}
