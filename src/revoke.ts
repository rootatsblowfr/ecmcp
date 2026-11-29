/**
 * Revoke every OAuth access and refresh token of the remote server.
 *
 *   node dist/revoke.js
 *
 * Run it while the HTTP server is stopped (`./deploy.sh revoke` does): the
 * server keeps the token list in memory and would write it back otherwise.
 * Registered clients stay, so Claude.ai only has to authorize again.
 */

import { OAuthStateStore } from "./http/oauthStore.js";
import { oauthStateFilePath } from "./http/config.js";

async function main(): Promise<void> {
  const file = oauthStateFilePath();
  const store = new OAuthStateStore(file);
  await store.load();
  const removed = await store.revokeAllTokens();
  process.stdout.write(`${removed} jeton(s) révoqué(s) dans ${file}.\n`);
}

main().catch((err) => {
  process.stderr.write(`Échec : ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
