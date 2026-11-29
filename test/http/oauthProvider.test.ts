import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Request, Response } from "express";
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { AuthorizationParams } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import { MAX_FAILURES_PER_WINDOW, SingleUserOAuthProvider } from "../../src/http/oauthProvider.js";
import { OAuthStateStore } from "../../src/http/oauthStore.js";

const PASSWORD = "correct-horse-battery";

interface Captured {
  status: number;
  html: string;
  location?: string;
}

function fakeResponse(out: Captured): Response {
  const res = {
    status(code: number) {
      out.status = code;
      return res;
    },
    setHeader() {},
    send(html: string) {
      out.html = html;
    },
    redirect(code: number, location: string) {
      out.status = code;
      out.location = location;
    },
  };
  return res as unknown as Response;
}

const client = {
  client_id: "client-abcdefghijklmnop",
  client_name: "Claude",
  client_id_issued_at: 1_780_000_000,
  redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
} as unknown as OAuthClientInformationFull;

const params: AuthorizationParams = {
  redirectUri: "https://claude.ai/api/mcp/auth_callback",
  codeChallenge: "challenge",
  state: "s",
};

describe("SingleUserOAuthProvider", () => {
  let dir: string;
  let provider: SingleUserOAuthProvider;
  let store: OAuthStateStore;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "ed-oauth-"));
    store = new OAuthStateStore(join(dir, "oauth.json"));
    provider = new SingleUserOAuthProvider({
      adminPassword: PASSWORD,
      resource: new URL("https://ed.example.test/mcp"),
      store,
      allowedRedirectHosts: ["claude.ai"],
    });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function newRequest(): Promise<string> {
    const page: Captured = { status: 0, html: "" };
    await provider.authorize(client, params, fakeResponse(page));
    return page.html.match(/name="request_id" value="([^"]+)"/)![1]!;
  }

  function approve(requestId: string, password: string): Captured {
    const out: Captured = { status: 0, html: "" };
    provider.handleApprove({ body: { request_id: requestId, password, action: "approve" }, ip: "203.0.113.1" } as Request, fakeResponse(out));
    return out;
  }

  it("locks the consent page after too many wrong passwords across requests", async () => {
    for (let i = 0; i < MAX_FAILURES_PER_WINDOW; i++) {
      expect(approve(await newRequest(), "wrong").status).toBe(401);
    }
    const locked = approve(await newRequest(), PASSWORD);
    expect(locked.status).toBe(429);
    expect(locked.html).toContain("Connexion bloquée");
    expect(locked.location).toBeUndefined();
  });

  it("still approves with the right password below the limit", async () => {
    expect(approve(await newRequest(), "wrong").status).toBe(401);
    const ok = approve(await newRequest(), PASSWORD);
    expect(ok.status).toBe(302);
    expect(new URL(ok.location!).searchParams.get("code")).toBeTruthy();
  });
});

describe("OAuthStateStore.revokeAllTokens", () => {
  it("drops every token but keeps registered clients", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ed-oauth-"));
    try {
      const file = join(dir, "oauth.json");
      const store = new OAuthStateStore(file);
      await store.addClient(client);
      const record = { clientId: client.client_id, scopes: [], expiresAt: Math.floor(Date.now() / 1000) + 3600 };
      await store.putTokens({ token: "access", record }, { token: "refresh", record });

      expect(await store.revokeAllTokens()).toBe(2);

      const reloaded = new OAuthStateStore(file);
      await reloaded.load();
      expect(reloaded.getAccessToken("access")).toBeUndefined();
      expect(reloaded.getRefreshToken("refresh")).toBeUndefined();
      expect(reloaded.getClient(client.client_id)).toBeDefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
