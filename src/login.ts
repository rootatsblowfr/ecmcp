/**
 * EcoleDirecte MCP — interactive login from a terminal.
 *
 *   node dist/login.js          reuse the saved session if still valid, else log in
 *   node dist/login.js --force  always log in again
 *
 * Asks the security question / TOTP code on the terminal, then saves the
 * session and the reusable answer under the data directory, where the HTTP
 * server picks them up on its next start.
 */

import { createInterface } from "node:readline/promises";
import { createServices, seedCredentialsFromEnv } from "./bootstrap.js";
import { interactiveLogin } from "./cli/interactiveLogin.js";

// Keep the prompts readable: only warnings and errors from the auth layer (read at log time).
process.env.LOG_LEVEL ??= "warn";

async function main(): Promise<number> {
  if (!process.stdin.isTTY) {
    process.stderr.write("Ce script est interactif : lance-le dans un terminal (docker compose run sans -T).\n");
    return 1;
  }

  const services = createServices();
  await seedCredentialsFromEnv(services.store);

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const ok = await interactiveLogin(
      services.auth,
      { ask: (question) => rl.question(question), print: (message) => console.log(message) },
      { force: process.argv.includes("--force") },
    );
    return ok ? 0 : 1;
  } finally {
    rl.close();
  }
}

main().then(
  (code) => process.exit(code),
  (err) => {
    process.stderr.write(`Erreur : ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  },
);
