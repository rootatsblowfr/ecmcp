/**
 * Environment configuration for the HTTP entrypoint. Fails fast with a clear
 * message instead of starting an unprotected or half-configured server.
 */

import { homedir } from "node:os";
import { join } from "node:path";

export interface HttpConfig {
  /** Public origin seen by clients, e.g. https://ed.example.com */
  publicUrl: URL;
  adminPassword: string;
  host: string;
  port: number;
  /** Host header values accepted (DNS rebinding protection). */
  allowedHosts: string[];
  /** Redirect URI hostnames OAuth clients may register. */
  allowedRedirectHosts: string[];
  /** Express "trust proxy" setting. */
  trustProxy: boolean | number | string;
  oauthStateFile: string;
}

export const MIN_ADMIN_PASSWORD_LENGTH = 12;
const DEFAULT_REDIRECT_HOSTS = ["claude.ai", "claude.com"];

export function loadHttpConfig(env: NodeJS.ProcessEnv = process.env): HttpConfig {
  const errors: string[] = [];

  let publicUrl: URL | undefined;
  const rawPublicUrl = env.PUBLIC_URL?.trim();
  if (!rawPublicUrl) {
    errors.push("PUBLIC_URL is required (e.g. https://ecoledirecte.example.com).");
  } else {
    try {
      publicUrl = new URL(rawPublicUrl);
      const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(publicUrl.hostname);
      if (publicUrl.protocol !== "https:" && !loopback) {
        errors.push("PUBLIC_URL must use https:// (Claude.ai requires it).");
      }
      if (publicUrl.pathname !== "/" || publicUrl.search || publicUrl.hash) {
        errors.push("PUBLIC_URL must be an origin without path, query or fragment (the server is mounted at the root).");
      }
    } catch {
      errors.push(`PUBLIC_URL is not a valid URL: ${rawPublicUrl}`);
    }
  }

  const adminPassword = env.ADMIN_PASSWORD ?? "";
  if (adminPassword.length < MIN_ADMIN_PASSWORD_LENGTH) {
    errors.push(`ADMIN_PASSWORD is required and must be at least ${MIN_ADMIN_PASSWORD_LENGTH} characters.`);
  }

  const port = Number(env.PORT ?? "3000");
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    errors.push(`PORT must be a valid TCP port, got: ${env.PORT}`);
  }

  if (errors.length > 0 || !publicUrl) {
    throw new Error(`Invalid configuration:\n- ${errors.join("\n- ")}`);
  }

  return {
    publicUrl,
    adminPassword,
    host: env.HOST || "0.0.0.0",
    port,
    allowedHosts: list(env.ALLOWED_HOSTS) ?? [publicUrl.hostname],
    allowedRedirectHosts: list(env.OAUTH_ALLOWED_REDIRECT_HOSTS) ?? DEFAULT_REDIRECT_HOSTS,
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
    oauthStateFile: oauthStateFilePath(env),
  };
}

/** Where the OAuth clients and token hashes are kept. */
export function oauthStateFilePath(env: NodeJS.ProcessEnv = process.env): string {
  const dataDir = env.ECOLEDIRECTE_DATA_DIR || join(homedir(), ".ecoledirecte");
  return env.OAUTH_STATE_FILE || join(dataDir, "oauth.json");
}

function list(value: string | undefined): string[] | undefined {
  const items = value?.split(",").map((item) => item.trim()).filter(Boolean);
  return items && items.length > 0 ? items : undefined;
}

/** "1" → 1 hop (default: one reverse proxy in front), "true"/"false", or an IP/subnet list. */
function parseTrustProxy(value: string | undefined): boolean | number | string {
  if (value === undefined || value.trim() === "") return 1;
  const trimmed = value.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  return trimmed;
}
