/**
 * Persistence for the single-user OAuth server: registered clients plus
 * access/refresh tokens, kept in one JSON file (mode 0600) so a container
 * restart does not force the Claude.ai connector to re-authorize.
 *
 * Tokens are never written in clear: only their SHA-256 hash is stored.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";

export interface TokenRecord {
  clientId: string;
  scopes: string[];
  /** Seconds since epoch. */
  expiresAt: number;
}

interface PersistedState {
  version: 1;
  clients: Record<string, OAuthClientInformationFull>;
  accessTokens: Record<string, TokenRecord>;
  refreshTokens: Record<string, TokenRecord>;
}

/** Dynamic registration is open, so cap how many clients can pile up on disk. */
export const MAX_CLIENTS = 50;

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

export class OAuthStateStore {
  private state: PersistedState = emptyState();
  private writes: Promise<void> = Promise.resolve();

  constructor(private readonly filePath: string) {}

  async load(): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf-8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
    const parsed = JSON.parse(raw) as Partial<PersistedState>;
    if (parsed.version !== 1) {
      throw new Error(`Unsupported OAuth state file version in ${this.filePath}`);
    }
    this.state = {
      version: 1,
      clients: parsed.clients ?? {},
      accessTokens: parsed.accessTokens ?? {},
      refreshTokens: parsed.refreshTokens ?? {},
    };
  }

  getClient(clientId: string): OAuthClientInformationFull | undefined {
    return this.state.clients[clientId];
  }

  async addClient(client: OAuthClientInformationFull): Promise<void> {
    this.state.clients[client.client_id] = client;
    this.evictOldClients();
    await this.save();
  }

  getAccessToken(token: string): TokenRecord | undefined {
    return live(this.state.accessTokens[hashToken(token)]);
  }

  getRefreshToken(token: string): TokenRecord | undefined {
    return live(this.state.refreshTokens[hashToken(token)]);
  }

  async putTokens(
    access: { token: string; record: TokenRecord },
    refresh: { token: string; record: TokenRecord },
    replacedRefreshToken?: string,
  ): Promise<void> {
    if (replacedRefreshToken) delete this.state.refreshTokens[hashToken(replacedRefreshToken)];
    this.state.accessTokens[hashToken(access.token)] = access.record;
    this.state.refreshTokens[hashToken(refresh.token)] = refresh.record;
    await this.save();
  }

  /** Remove a token (access or refresh) if it belongs to `clientId`. */
  async revoke(token: string, clientId: string): Promise<void> {
    const key = hashToken(token);
    let changed = false;
    for (const map of [this.state.accessTokens, this.state.refreshTokens]) {
      if (map[key]?.clientId === clientId) {
        delete map[key];
        changed = true;
      }
    }
    if (changed) await this.save();
  }

  /** Drop every access and refresh token; registered clients stay. Returns how many were removed. */
  async revokeAllTokens(): Promise<number> {
    const count = Object.keys(this.state.accessTokens).length + Object.keys(this.state.refreshTokens).length;
    this.state.accessTokens = {};
    this.state.refreshTokens = {};
    await this.save();
    return count;
  }

  private evictOldClients(): void {
    const clients = Object.values(this.state.clients);
    if (clients.length <= MAX_CLIENTS) return;
    const inUse = new Set(
      [...Object.values(this.state.accessTokens), ...Object.values(this.state.refreshTokens)]
        .filter((record) => record.expiresAt > nowSeconds())
        .map((record) => record.clientId),
    );
    const evictable = clients
      .filter((client) => !inUse.has(client.client_id))
      .sort((a, b) => (a.client_id_issued_at ?? 0) - (b.client_id_issued_at ?? 0));
    for (const client of evictable.slice(0, clients.length - MAX_CLIENTS)) {
      delete this.state.clients[client.client_id];
    }
  }

  private pruneExpired(): void {
    const now = nowSeconds();
    for (const map of [this.state.accessTokens, this.state.refreshTokens]) {
      for (const [key, record] of Object.entries(map)) {
        if (record.expiresAt <= now) delete map[key];
      }
    }
  }

  /** Writes are chained so two concurrent saves never interleave. */
  private save(): Promise<void> {
    this.pruneExpired();
    const snapshot = JSON.stringify(this.state, null, 2);
    const next = this.writes.then(async () => {
      await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
      const tmp = `${this.filePath}.tmp`;
      await writeFile(tmp, snapshot, { mode: 0o600, encoding: "utf-8" });
      await rename(tmp, this.filePath);
    });
    this.writes = next.catch(() => {});
    return next;
  }
}

function emptyState(): PersistedState {
  return { version: 1, clients: {}, accessTokens: {}, refreshTokens: {} };
}

function live(record: TokenRecord | undefined): TokenRecord | undefined {
  return record && record.expiresAt > nowSeconds() ? record : undefined;
}
