/**
 * Single-user OAuth 2.1 authorization server for the remote MCP endpoint.
 *
 * The MCP SDK router handles metadata, dynamic client registration, PKCE
 * verification and the token endpoint; this provider supplies the pieces it
 * delegates: a password-gated consent page, authorization codes and tokens.
 *
 * Only the owner knows ADMIN_PASSWORD, so only they can approve a connector.
 * Redirect URIs are restricted to an allowlist (Claude.ai by default) so the
 * consent page cannot be used to hand a code to a third-party site.
 */

import { randomBytes, createHash, timingSafeEqual } from "node:crypto";
import type { Request, Response } from "express";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import type { AuthorizationParams, OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidTargetError,
  InvalidTokenError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthStateStore, TokenRecord } from "./oauthStore.js";
import { log } from "../ecoledirecte/logging.js";

export const APPROVE_PATH = "/oauth/approve";

const ACCESS_TOKEN_TTL_SECONDS = 60 * 60;
const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;
const CODE_TTL_MS = 5 * 60 * 1000;
const PENDING_TTL_MS = 10 * 60 * 1000;
const MAX_PASSWORD_ATTEMPTS = 5;
const MAX_PENDING = 100;
/** Wrong passwords allowed across all requests and IPs before the consent page locks. */
export const MAX_FAILURES_PER_WINDOW = 50;
const FAILURE_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface SingleUserOAuthOptions {
  adminPassword: string;
  /** The protected MCP endpoint URL; every token is issued for it. */
  resource: URL;
  store: OAuthStateStore;
  /** Hostnames a client may register as redirect targets (exact match). */
  allowedRedirectHosts: string[];
}

interface PendingAuthorization {
  clientId: string;
  clientName: string;
  client: ConsentClientInfo;
  params: AuthorizationParams;
  expiresAt: number;
  attempts: number;
}

interface AuthorizationCode {
  clientId: string;
  codeChallenge: string;
  redirectUri: string;
  scopes: string[];
  expiresAt: number;
}

export class SingleUserOAuthProvider implements OAuthServerProvider {
  private readonly pending = new Map<string, PendingAuthorization>();
  private readonly codes = new Map<string, AuthorizationCode>();
  /** Timestamps of wrong admin passwords, all requests and IPs together. */
  private failures: number[] = [];
  private readonly passwordDigest: Buffer;

  readonly clientsStore: OAuthRegisteredClientsStore;

  constructor(private readonly options: SingleUserOAuthOptions) {
    this.passwordDigest = sha256(options.adminPassword);
    const allowed = new Set(options.allowedRedirectHosts.map((host) => host.toLowerCase()));
    const store = options.store;

    this.clientsStore = {
      getClient: (clientId) => store.getClient(clientId),
      registerClient: async (client) => {
        for (const uri of client.redirect_uris) {
          if (!isAllowedRedirect(String(uri), allowed)) {
            throw new InvalidClientMetadataError(`redirect_uri not allowed by this server: ${String(uri)}`);
          }
        }
        const full = client as OAuthClientInformationFull;
        await store.addClient(full);
        log("info", "OAuth client registered", { clientId: full.client_id, clientName: full.client_name });
        return full;
      },
    };
  }

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    if (params.resource && !sameResource(params.resource, this.options.resource)) {
      throw new InvalidTargetError("Unknown resource");
    }
    this.prunePending();
    const requestId = randomToken();
    const info = consentClientInfo(client, params);
    this.pending.set(requestId, {
      clientId: client.client_id,
      clientName: info.name,
      client: info,
      params,
      expiresAt: Date.now() + PENDING_TTL_MS,
      attempts: 0,
    });
    sendPage(res, 200, renderConsentPage(requestId, info));
  }

  /** POST handler of the consent form (urlencoded body). */
  readonly handleApprove = (req: Request, res: Response): void => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const requestId = typeof body.request_id === "string" ? body.request_id : "";
    const pending = this.pending.get(requestId);

    if (!pending || pending.expiresAt <= Date.now()) {
      this.pending.delete(requestId);
      sendPage(res, 400, renderMessagePage("Demande expirée", "Relance la connexion depuis Claude."));
      return;
    }

    if (body.action === "deny") {
      this.pending.delete(requestId);
      redirectWith(res, pending.params, { error: "access_denied", error_description: "Refusé par l'utilisateur" });
      return;
    }

    if (this.isLockedOut()) {
      log("warn", "OAuth consent locked: too many wrong admin passwords", { ip: req.ip });
      sendPage(
        res,
        429,
        renderMessagePage(
          "Connexion bloquée",
          "Trop de mots de passe faux ces dernières 24 heures. Attends, ou redémarre le serveur pour débloquer.",
        ),
      );
      return;
    }

    const password = typeof body.password === "string" ? body.password : "";
    if (!timingSafeEqual(sha256(password), this.passwordDigest)) {
      this.failures.push(Date.now());
      pending.attempts += 1;
      log("warn", "OAuth consent: wrong admin password", { attempts: pending.attempts, ip: req.ip });
      if (pending.attempts >= MAX_PASSWORD_ATTEMPTS) {
        this.pending.delete(requestId);
        redirectWith(res, pending.params, { error: "access_denied", error_description: "Trop d'essais" });
        return;
      }
      sendPage(res, 401, renderConsentPage(requestId, pending.client, "Mot de passe incorrect."));
      return;
    }

    this.pending.delete(requestId);
    this.pruneCodes();
    const code = randomToken();
    this.codes.set(code, {
      clientId: pending.clientId,
      codeChallenge: pending.params.codeChallenge,
      redirectUri: pending.params.redirectUri,
      scopes: pending.params.scopes ?? [],
      expiresAt: Date.now() + CODE_TTL_MS,
    });
    log("info", "OAuth consent approved", { clientId: pending.clientId });
    redirectWith(res, pending.params, { code });
  };

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string): Promise<string> {
    return this.liveCode(client, authorizationCode).codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    const code = this.liveCode(client, authorizationCode);
    // Single use, even when the exchange fails below.
    this.codes.delete(authorizationCode);
    if (redirectUri !== undefined && redirectUri !== code.redirectUri) {
      throw new InvalidGrantError("redirect_uri does not match the authorization request");
    }
    this.checkResource(resource);
    return this.issueTokens(client.client_id, code.scopes);
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    _scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    const record = this.options.store.getRefreshToken(refreshToken);
    if (!record || record.clientId !== client.client_id) {
      throw new InvalidGrantError("Invalid refresh token");
    }
    this.checkResource(resource);
    return this.issueTokens(client.client_id, record.scopes, refreshToken);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const record = this.options.store.getAccessToken(token);
    if (!record) throw new InvalidTokenError("Invalid or expired access token");
    return {
      token,
      clientId: record.clientId,
      scopes: record.scopes,
      expiresAt: record.expiresAt,
      resource: this.options.resource,
    };
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    await this.options.store.revoke(request.token, client.client_id);
  }

  private liveCode(client: OAuthClientInformationFull, authorizationCode: string): AuthorizationCode {
    const code = this.codes.get(authorizationCode);
    if (!code || code.clientId !== client.client_id || code.expiresAt <= Date.now()) {
      throw new InvalidGrantError("Invalid or expired authorization code");
    }
    return code;
  }

  private checkResource(resource?: URL): void {
    if (resource && !sameResource(resource, this.options.resource)) {
      throw new InvalidTargetError("Unknown resource");
    }
  }

  private async issueTokens(clientId: string, scopes: string[], replacedRefreshToken?: string): Promise<OAuthTokens> {
    const now = Math.floor(Date.now() / 1000);
    const accessToken = randomToken();
    const refreshToken = randomToken();
    const accessRecord: TokenRecord = { clientId, scopes, expiresAt: now + ACCESS_TOKEN_TTL_SECONDS };
    const refreshRecord: TokenRecord = { clientId, scopes, expiresAt: now + REFRESH_TOKEN_TTL_SECONDS };
    await this.options.store.putTokens(
      { token: accessToken, record: accessRecord },
      { token: refreshToken, record: refreshRecord },
      replacedRefreshToken,
    );
    return {
      access_token: accessToken,
      token_type: "bearer",
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
      refresh_token: refreshToken,
      ...(scopes.length > 0 ? { scope: scopes.join(" ") } : {}),
    };
  }

  private isLockedOut(): boolean {
    const since = Date.now() - FAILURE_WINDOW_MS;
    this.failures = this.failures.filter((time) => time > since);
    return this.failures.length >= MAX_FAILURES_PER_WINDOW;
  }

  private prunePending(): void {
    const now = Date.now();
    for (const [id, entry] of this.pending) {
      if (entry.expiresAt <= now) this.pending.delete(id);
    }
    // Drop the oldest requests if someone floods the authorize endpoint.
    while (this.pending.size >= MAX_PENDING) {
      const oldest = this.pending.keys().next().value;
      if (oldest === undefined) break;
      this.pending.delete(oldest);
    }
  }

  private pruneCodes(): void {
    const now = Date.now();
    for (const [code, entry] of this.codes) {
      if (entry.expiresAt <= now) this.codes.delete(code);
    }
  }
}

// ── Helpers ────────────────────────────────────────────────────

/** What the consent page shows so the owner can tell their own connector from someone else's. */
interface ConsentClientInfo {
  name: string;
  /** Short form of the client id, enough to compare with the one Claude shows. */
  shortId: string;
  registeredAt?: string;
  redirectHost: string;
}

function consentClientInfo(client: OAuthClientInformationFull, params: AuthorizationParams): ConsentClientInfo {
  let redirectHost = params.redirectUri;
  try {
    redirectHost = new URL(params.redirectUri).host;
  } catch {
    // keep the raw value
  }
  const issued = client.client_id_issued_at;
  return {
    name: client.client_name ?? client.client_id,
    shortId: client.client_id.length > 12 ? `${client.client_id.slice(0, 12)}...` : client.client_id,
    ...(issued
      ? { registeredAt: new Date(issued * 1000).toLocaleString("fr-FR", { timeZone: "Europe/Paris" }) }
      : {}),
    redirectHost,
  };
}

function randomToken(): string {
  return randomBytes(32).toString("base64url");
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf-8").digest();
}

function isAllowedRedirect(uri: string, allowedHosts: Set<string>): boolean {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  const isLoopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback)) return false;
  return allowedHosts.has(url.hostname.toLowerCase());
}

/** Compare resource indicators, ignoring a fragment and one trailing slash. */
export function sameResource(a: URL, b: URL): boolean {
  const normalize = (url: URL) => {
    const copy = new URL(url.href);
    copy.hash = "";
    return copy.href.endsWith("/") ? copy.href.slice(0, -1) : copy.href;
  };
  return normalize(a) === normalize(b);
}

function redirectWith(res: Response, params: AuthorizationParams, values: Record<string, string>): void {
  const target = new URL(params.redirectUri);
  for (const [key, value] of Object.entries(values)) target.searchParams.set(key, value);
  if (params.state !== undefined) target.searchParams.set("state", params.state);
  res.redirect(302, target.href);
}

function sendPage(res: Response, status: number, html: string): void {
  res.status(status);
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https: http://localhost:* http://127.0.0.1:*; frame-ancestors 'none'; base-uri 'none'",
  );
  res.send(html);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Gruvbox theme: square corners, monospace, dark by default with a light variant.
// The CSP allows no external resources, so fonts fall back to local monospace faces.
const PAGE_STYLE = `
  :root { --bg: #1d2021; --card: #282828; --line: #3c3836; --line2: #504945; --fg: #ebdbb2;
          --muted: #a89984; --dim: #928374; --yellow: #fabd2f; --red: #fb4934; --aqua: #8ec07c;
          --ink: #1d2021; color-scheme: dark; }
  @media (prefers-color-scheme: light) {
    :root { --bg: #f9f5d7; --card: #fbf1c7; --line: #d5c4a1; --line2: #bdae93; --fg: #3c3836;
            --muted: #7c6f64; --dim: #928374; --yellow: #b57614; --red: #9d0006; --aqua: #427b58;
            --ink: #fbf1c7; color-scheme: light; }
  }
  * { box-sizing: border-box; border-radius: 0; }
  body { font-family: "JetBrains Mono", "Fira Code", "Cascadia Mono", Consolas, "DejaVu Sans Mono", monospace;
         background: var(--bg); color: var(--fg); margin: 0; min-height: 100vh;
         display: flex; align-items: center; justify-content: center; font-size: 15px; }
  main { background: var(--card); border: 2px solid var(--line); border-top: 4px solid var(--yellow);
         width: min(420px, 92vw); }
  .bar { display: flex; align-items: center; gap: 6px; padding: 10px 16px; border-bottom: 2px solid var(--line);
         color: var(--dim); font-size: 12px; }
  .bar i { width: 10px; height: 10px; display: inline-block; }
  .bar span { margin-left: auto; }
  .body { padding: 24px; }
  .prompt { color: var(--aqua); font-size: 13px; margin: 0 0 14px; }
  .prompt b { color: var(--fg); font-weight: 400; }
  h1 { font-size: 1.2rem; margin: 0 0 10px; color: var(--yellow); }
  p { margin: 0 0 20px; line-height: 1.55; color: var(--muted); }
  strong { color: var(--aqua); }
  label { display: block; font-weight: 700; margin-bottom: 8px; font-size: 13px; }
  label::before { content: "> "; color: var(--yellow); }
  input[type=password] { width: 100%; padding: 11px 12px; font: inherit; color: var(--fg);
         background: var(--bg); border: 2px solid var(--line2); margin-bottom: 18px; outline: none; }
  input[type=password]:focus { border-color: var(--yellow); }
  .error { color: var(--red); border-left: 4px solid var(--red); background: var(--bg);
           padding: 8px 12px; font-weight: 700; margin-bottom: 16px; }
  /* Approve comes first in the DOM so Enter submits it; shown on the right. */
  .actions { display: flex; flex-direction: row-reverse; gap: 10px; }
  button { flex: 1; padding: 11px; font: inherit; font-weight: 700; cursor: pointer;
           color: var(--fg); background: transparent; border: 2px solid var(--line2); }
  button:hover, button:focus-visible { border-color: var(--fg); outline: none; }
  button.primary { background: var(--yellow); border-color: var(--yellow); color: var(--ink); }
  button.primary:hover, button.primary:focus-visible { filter: brightness(1.08); border-color: var(--yellow); }
  dl { margin: 0 0 18px; padding: 10px 12px; background: var(--bg); border: 2px solid var(--line);
       display: grid; grid-template-columns: auto 1fr; gap: 4px 12px; font-size: 12px; }
  dt { color: var(--dim); }
  dd { margin: 0; color: var(--fg); overflow-wrap: anywhere; }
  .warn { font-size: 12px; color: var(--muted); border-left: 4px solid var(--yellow); padding-left: 10px; }
  footer { padding: 10px 16px; border-top: 2px solid var(--line); color: var(--dim); font-size: 11px; }
`;

function layout(title: string, content: string): string {
  return `<!DOCTYPE html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark light">
<title>${escapeHtml(title)}</title>
<style>${PAGE_STYLE}</style>
</head>
<body><main>
<div class="bar" aria-hidden="true"><i style="background:#fb4934"></i><i style="background:#fabd2f"></i><i style="background:#b8bb26"></i><span>ecmcp / oauth</span></div>
<div class="body">${content}</div>
<footer>OAuth 2.1 + PKCE, connexion réservée au propriétaire</footer>
</main></body>
</html>`;
}

function renderConsentPage(requestId: string, client: ConsentClientInfo, error?: string): string {
  return layout(
    "Autoriser l'accès à EcoleDirecte",
    `<div class="prompt" aria-hidden="true">root@ecmcp:~$ <b>./autoriser</b></div>
<h1>Autoriser l'accès à EcoleDirecte</h1>
<p><strong>${escapeHtml(client.name)}</strong> demande l'accès à ton serveur MCP EcoleDirecte.</p>
<dl>
  <dt>connecteur</dt><dd>${escapeHtml(client.shortId)}</dd>
  ${client.registeredAt ? `<dt>enregistré</dt><dd>${escapeHtml(client.registeredAt)}</dd>` : ""}
  <dt>retour vers</dt><dd>${escapeHtml(client.redirectHost)}</dd>
</dl>
<p class="warn">Autorise seulement si tu viens d'ajouter ou de reconnecter ce connecteur toi-même. Un lien reçu par quelqu'un d'autre peut ouvrir cette page pour son propre compte Claude.</p>
${error ? `<div class="error" role="alert">${escapeHtml(error)}</div>` : ""}
<form method="post" action="${APPROVE_PATH}">
  <input type="hidden" name="request_id" value="${escapeHtml(requestId)}">
  <label for="password">Mot de passe admin</label>
  <input id="password" name="password" type="password" autocomplete="current-password" autofocus>
  <div class="actions">
    <button type="submit" name="action" value="approve" class="primary">Autoriser</button>
    <button type="submit" name="action" value="deny" formnovalidate>Refuser</button>
  </div>
</form>`,
  );
}

function renderMessagePage(title: string, message: string): string {
  return layout(title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>`);
}
