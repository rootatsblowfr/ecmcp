import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm, stat, readFile } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createHttpApp } from "../../src/http/app.js";
import { loadHttpConfig, type HttpConfig } from "../../src/http/config.js";
import { createServices } from "../../src/bootstrap.js";

const PASSWORD = "correct-horse-battery";
const REDIRECT_URI = "https://claude.ai/api/mcp/auth_callback";

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

describe("HTTP app (OAuth + Streamable HTTP)", () => {
  let dir: string;
  let base: string;
  let config: HttpConfig;
  let server: Server | undefined;

  async function start(): Promise<void> {
    const app = await createHttpApp(config, createServices({ ECOLEDIRECTE_DATA_DIR: dir }));
    server = await new Promise<Server>((resolve) => {
      const s = app.listen(config.port, "127.0.0.1", () => resolve(s));
    });
  }

  async function stop(): Promise<void> {
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "ed-http-"));
    const port = await freePort();
    base = `http://localhost:${port}`;
    config = loadHttpConfig({
      PUBLIC_URL: base,
      ADMIN_PASSWORD: PASSWORD,
      PORT: String(port),
      ECOLEDIRECTE_DATA_DIR: dir,
    });
    await start();
  });

  afterEach(async () => {
    await stop();
    await rm(dir, { recursive: true, force: true });
  });

  async function register(redirectUris = [REDIRECT_URI]) {
    return fetch(`${base}/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Claude",
        redirect_uris: redirectUris,
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      }),
    });
  }

  async function startAuthorize(clientId: string, challenge: string): Promise<string> {
    const url = new URL(`${base}/authorize`);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", clientId);
    url.searchParams.set("redirect_uri", REDIRECT_URI);
    url.searchParams.set("code_challenge", challenge);
    url.searchParams.set("code_challenge_method", "S256");
    url.searchParams.set("state", "state-123");
    url.searchParams.set("resource", `${base}/mcp`);
    const res = await fetch(url, { redirect: "manual" });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    const html = await res.text();
    const match = html.match(/name="request_id" value="([^"]+)"/);
    expect(match).not.toBeNull();
    return match![1]!;
  }

  function approve(requestId: string, password: string, action = "approve") {
    return fetch(`${base}/oauth/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ request_id: requestId, password, action }),
      redirect: "manual",
    });
  }

  async function tokenRequest(params: Record<string, string>) {
    return fetch(`${base}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params),
    });
  }

  async function fullLogin(): Promise<{ clientId: string; accessToken: string; refreshToken: string }> {
    const reg = await register();
    expect(reg.status).toBe(201);
    const { client_id: clientId } = (await reg.json()) as { client_id: string };
    const { verifier, challenge } = pkce();
    const requestId = await startAuthorize(clientId, challenge);
    const approved = await approve(requestId, PASSWORD);
    expect(approved.status).toBe(302);
    const location = new URL(approved.headers.get("location")!);
    expect(`${location.origin}${location.pathname}`).toBe(REDIRECT_URI);
    expect(location.searchParams.get("state")).toBe("state-123");
    const code = location.searchParams.get("code")!;

    const tokenRes = await tokenRequest({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      resource: `${base}/mcp`,
    });
    expect(tokenRes.status).toBe(200);
    const tokens = (await tokenRes.json()) as { access_token: string; refresh_token: string };
    return { clientId, accessToken: tokens.access_token, refreshToken: tokens.refresh_token };
  }

  it("answers the health check without auth", async () => {
    const res = await fetch(`${base}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });

  it("advertises OAuth metadata for the MCP resource", async () => {
    const as = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json() as Record<string, unknown>;
    expect(as.issuer).toBe(`${base}/`);
    expect(as.registration_endpoint).toBe(`${base}/register`);
    expect(as.code_challenge_methods_supported).toEqual(["S256"]);

    const pr = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json() as Record<string, unknown>;
    expect(pr.resource).toBe(`${base}/mcp`);
  });

  it("rejects MCP calls without a token and points to the resource metadata", async () => {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain(`resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`);
  });

  it("refuses to register a client whose redirect_uri is not allowlisted", async () => {
    const res = await register(["https://evil.example.com/callback"]);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("invalid_client_metadata");
  });

  it("rejects a wrong admin password and does not issue a code", async () => {
    const reg = (await (await register()).json()) as { client_id: string };
    const requestId = await startAuthorize(reg.client_id, pkce().challenge);

    const wrong = await approve(requestId, "not-the-password");
    expect(wrong.status).toBe(401);
    expect(await wrong.text()).toContain("Mot de passe incorrect");
  });

  it("shows which connector asks for access on the consent page", async () => {
    const reg = (await (await register()).json()) as { client_id: string };
    const url = new URL(`${base}/authorize`);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", reg.client_id);
    url.searchParams.set("redirect_uri", REDIRECT_URI);
    url.searchParams.set("code_challenge", pkce().challenge);
    url.searchParams.set("code_challenge_method", "S256");
    const html = await (await fetch(url, { redirect: "manual" })).text();
    expect(html).toContain(reg.client_id.slice(0, 12));
    expect(html).toContain("claude.ai");
    expect(html).toContain("enregistré");
  });

  it("redirects with access_denied when the user refuses", async () => {
    const reg = (await (await register()).json()) as { client_id: string };
    const requestId = await startAuthorize(reg.client_id, pkce().challenge);

    const denied = await approve(requestId, "", "deny");
    expect(denied.status).toBe(302);
    const location = new URL(denied.headers.get("location")!);
    expect(location.searchParams.get("error")).toBe("access_denied");
    expect(location.searchParams.get("code")).toBeNull();
  });

  it("locks the request after too many wrong passwords", async () => {
    const reg = (await (await register()).json()) as { client_id: string };
    const requestId = await startAuthorize(reg.client_id, pkce().challenge);
    for (let i = 0; i < 4; i++) {
      expect((await approve(requestId, "bad")).status).toBe(401);
    }
    const last = await approve(requestId, "bad");
    expect(last.status).toBe(302);
    expect(new URL(last.headers.get("location")!).searchParams.get("error")).toBe("access_denied");
    // Even the right password no longer works for that request.
    expect((await approve(requestId, PASSWORD)).status).toBe(400);
  });

  it("rejects a token exchange with the wrong PKCE verifier", async () => {
    const reg = (await (await register()).json()) as { client_id: string };
    const requestId = await startAuthorize(reg.client_id, pkce().challenge);
    const location = new URL((await approve(requestId, PASSWORD)).headers.get("location")!);

    const res = await tokenRequest({
      grant_type: "authorization_code",
      code: location.searchParams.get("code")!,
      code_verifier: pkce().verifier,
      client_id: reg.client_id,
      redirect_uri: REDIRECT_URI,
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("invalid_grant");
  });

  it("completes the OAuth flow and serves MCP tools with the access token", async () => {
    const { accessToken } = await fullLogin();

    const client = new Client({ name: "test", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${accessToken}` } },
    });
    await client.connect(transport);

    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(["login", "submit_doubleauth", "get_student_notes", "get_student_cahier_de_textes"]));
    // Local-only and destructive tools are not offered remotely.
    expect(names).not.toContain("import_session");
    expect(names).not.toContain("logout");
    expect(names).not.toContain("logout_full");
    const notes = tools.find((tool) => tool.name === "get_student_notes")!;
    expect(notes.inputSchema.type).toBe("object");
    expect(Object.keys(notes.inputSchema.properties ?? {})).toContain("students");

    const status = await client.callTool({ name: "auth_status", arguments: {} });
    expect(status.isError).toBeFalsy();
    expect(JSON.stringify(status.content)).toContain("Not authenticated");

    await client.close();
  });

  it("rotates refresh tokens", async () => {
    const { clientId, refreshToken } = await fullLogin();

    const first = await tokenRequest({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId });
    expect(first.status).toBe(200);
    const rotated = (await first.json()) as { access_token: string; refresh_token: string };
    expect(rotated.refresh_token).not.toBe(refreshToken);

    const reused = await tokenRequest({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId });
    expect(reused.status).toBe(400);
  });

  it("keeps tokens across a restart and stores only their hashes", async () => {
    const { accessToken, refreshToken } = await fullLogin();

    const stateFile = join(dir, "oauth.json");
    expect((await stat(stateFile)).mode & 0o777).toBe(0o600);
    const raw = await readFile(stateFile, "utf-8");
    expect(raw).not.toContain(accessToken);
    expect(raw).not.toContain(refreshToken);

    await stop();
    await start();

    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
      }),
    });
    expect(res.status).toBe(200);
  });

  it("rejects requests whose Host header is not the public host", async () => {
    const port = Number(new URL(base).port);
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        { host: "127.0.0.1", port, path: "/.well-known/oauth-authorization-server", headers: { Host: "attacker.example" } },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(status).toBe(403);
  });
});

describe("loadHttpConfig", () => {
  it("refuses to start without a strong admin password or with a non-https public URL", () => {
    expect(() => loadHttpConfig({ PUBLIC_URL: "https://ed.example.com", ADMIN_PASSWORD: "short" })).toThrow(/ADMIN_PASSWORD/);
    expect(() => loadHttpConfig({ PUBLIC_URL: "http://ed.example.com", ADMIN_PASSWORD: PASSWORD })).toThrow(/https/);
    expect(() => loadHttpConfig({ PUBLIC_URL: "https://ed.example.com/sub", ADMIN_PASSWORD: PASSWORD })).toThrow(/origin/);
    expect(() => loadHttpConfig({ ADMIN_PASSWORD: PASSWORD })).toThrow(/PUBLIC_URL/);
  });

  it("derives defaults from PUBLIC_URL", () => {
    const config = loadHttpConfig({ PUBLIC_URL: "https://ed.example.com", ADMIN_PASSWORD: PASSWORD, ECOLEDIRECTE_DATA_DIR: "/data" });
    expect(config.allowedHosts).toEqual(["ed.example.com"]);
    expect(config.allowedRedirectHosts).toEqual(["claude.ai", "claude.com"]);
    expect(config.oauthStateFile).toBe("/data/oauth.json");
    expect(config.trustProxy).toBe(1);
    expect(config.port).toBe(3000);
  });
});
