/**
 * Express application for the remote (Streamable HTTP) MCP endpoint,
 * protected by the single-user OAuth server.
 *
 * Routes:
 * - GET  /healthz                              liveness probe (no auth, no data)
 * - OAuth metadata, /authorize, /token, /register, /revoke (MCP SDK router)
 * - POST /oauth/approve                        consent form (admin password)
 * - POST /mcp                                  MCP over Streamable HTTP (Bearer token)
 */

import express, { type Express, type Request, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { hostHeaderValidation } from "@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js";
import { createMcpServer, type Services } from "../bootstrap.js";
import { APPROVE_PATH, SingleUserOAuthProvider } from "./oauthProvider.js";
import { OAuthStateStore } from "./oauthStore.js";
import type { HttpConfig } from "./config.js";
import { log } from "../ecoledirecte/logging.js";

export const MCP_PATH = "/mcp";

export async function createHttpApp(config: HttpConfig, services: Services): Promise<Express> {
  const mcpUrl = new URL(MCP_PATH, config.publicUrl);

  const store = new OAuthStateStore(config.oauthStateFile);
  await store.load();
  const provider = new SingleUserOAuthProvider({
    adminPassword: config.adminPassword,
    resource: mcpUrl,
    store,
    allowedRedirectHosts: config.allowedRedirectHosts,
  });

  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", config.trustProxy);

  // Before host validation so a container healthcheck on localhost works.
  app.get("/healthz", (_req, res) => {
    res.json({ status: "ok" });
  });

  app.use(hostHeaderValidation(config.allowedHosts));

  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: config.publicUrl,
      resourceServerUrl: mcpUrl,
      resourceName: "EcoleDirecte MCP",
      // Claude.ai keeps the client it registered: do not let its secret expire.
      clientRegistrationOptions: { clientSecretExpirySeconds: 0 },
    }),
  );

  app.post(
    APPROVE_PATH,
    rateLimit({
      windowMs: 15 * 60 * 1000,
      limit: 20,
      standardHeaders: true,
      legacyHeaders: false,
    }),
    express.urlencoded({ extended: false, limit: "10kb" }),
    provider.handleApprove,
  );

  const bearer = requireBearerAuth({
    verifier: provider,
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl),
    expectedResource: mcpUrl,
  });

  // Stateless: one MCP server + transport per request. The EcoleDirecte
  // session lives in the shared services, and tool calls are serialized there.
  app.post(MCP_PATH, bearer, async (req: Request, res: Response) => {
    const server = createMcpServer(services, { remote: true });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch (err) {
      log("error", `MCP request failed: ${err instanceof Error ? err.message : String(err)}`);
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
      }
    }
  });

  const methodNotAllowed = (_req: Request, res: Response) => {
    res
      .status(405)
      .set("Allow", "POST")
      .json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed (stateless server)" }, id: null });
  };
  app.get(MCP_PATH, bearer, methodNotAllowed);
  app.delete(MCP_PATH, bearer, methodNotAllowed);

  return app;
}
