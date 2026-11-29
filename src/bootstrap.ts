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
import type { AuthStore } from "./ecoledirecte/auth/store.js";
import { log } from "./ecoledirecte/logging.js";

export const SERVER_NAME = "ecoledirecte-mcp";
export const SERVER_VERSION = "0.1.0";

export interface Services {
  auth: AuthService;
  data: EdDataService;
  store: AuthStore;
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
  return { auth, data, store };
}

/**
 * Write the default credentials file from ECOLEDIRECTE_IDENTIFIANT /
 * ECOLEDIRECTE_MOTDEPASSE so a container can be configured from its env file.
 *
 * The saved secure-question replay data (`fa`) is kept as long as the
 * identifiant does not change; nothing is written when the file already holds
 * the same identifiant and password.
 */
export async function seedCredentialsFromEnv(store: AuthStore, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const identifiant = env.ECOLEDIRECTE_IDENTIFIANT?.trim();
  const motdepasse = env.ECOLEDIRECTE_MOTDEPASSE;
  if (!identifiant && !motdepasse) return;
  if (!identifiant || !motdepasse) {
    throw new Error("Set both ECOLEDIRECTE_IDENTIFIANT and ECOLEDIRECTE_MOTDEPASSE, or neither.");
  }

  const existing = await store.loadCredentials();
  if (existing?.identifiant === identifiant && existing.motdepasse === motdepasse) return;

  const keepFactors = existing?.identifiant === identifiant && existing.fa;
  await store.saveCredentials({ identifiant, motdepasse, ...(keepFactors ? { fa: existing.fa } : {}) });
  log("info", existing ? "EcoleDirecte credentials updated from environment" : "EcoleDirecte credentials saved from environment");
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

export function createMcpServer(services: Services, options: { remote?: boolean } = {}): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  registerTools(server, services.auth, { remote: options.remote ?? false });
  registerDataTools(server, services.data);
  return server;
}
