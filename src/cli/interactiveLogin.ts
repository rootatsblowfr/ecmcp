/**
 * Terminal version of the login / submit_doubleauth / submit_totp MCP tools:
 * logs in with the saved credentials and asks the security question (or TOTP
 * code) on the terminal until EcoleDirecte accepts the session.
 */

import type { AuthService } from "../ecoledirecte/auth/service.js";
import type { AccountInfo, AuthState } from "../ecoledirecte/auth/types.js";

export interface Terminal {
  ask(question: string): Promise<string>;
  print(message: string): void;
}

type LoginAuth = Pick<AuthService, "restore" | "loginFromStore" | "submitDoubleAuthChoice" | "submitTotp">;

/** Questions answered in one run before giving up (EcoleDirecte may chain a few). */
const MAX_STEPS = 6;

export async function interactiveLogin(
  auth: LoginAuth,
  term: Terminal,
  options: { force?: boolean } = {},
): Promise<boolean> {
  let state: AuthState;
  if (options.force) {
    term.print("Connexion à EcoleDirecte…");
    state = await auth.loginFromStore();
  } else {
    term.print("Vérification de la session EcoleDirecte…");
    state = await auth.restore();
    if (state.status === "logged-out") {
      state = await auth.loginFromStore();
    }
  }

  for (let step = 0; step < MAX_STEPS; step++) {
    switch (state.status) {
      case "authenticated":
        term.print(`✔ Connecté à EcoleDirecte : ${describeAccounts(state.accounts)}`);
        return true;

      case "doubleauth-required": {
        const choiceIndex = await askChoice(term, state.question, state.choices.map((choice) => choice.label));
        state = await auth.submitDoubleAuthChoice(choiceIndex);
        break;
      }

      case "totp-required": {
        const code = await askNonEmpty(term, "Code de l'application d'authentification (TOTP) : ");
        state = await auth.submitTotp(code);
        break;
      }

      case "error":
        term.print(`✘ ${state.message}`);
        return false;

      case "logged-out":
        term.print("✘ Aucun identifiant EcoleDirecte enregistré (ECOLEDIRECTE_IDENTIFIANT / ECOLEDIRECTE_MOTDEPASSE).");
        return false;

      default:
        term.print(`✘ État inattendu : ${state.status}`);
        return false;
    }
  }

  term.print("✘ Trop de vérifications successives, abandon. Relance la commande.");
  return false;
}

async function askChoice(term: Terminal, question: string, labels: string[]): Promise<number> {
  term.print("");
  term.print(`Question de sécurité EcoleDirecte : ${question}`);
  labels.forEach((label, index) => term.print(`  ${index + 1}. ${label}`));
  for (;;) {
    const answer = (await term.ask(`Ta réponse (1-${labels.length}) : `)).trim();
    const value = Number(answer);
    if (Number.isInteger(value) && value >= 1 && value <= labels.length) return value;
    term.print(`Réponds par un numéro entre 1 et ${labels.length}.`);
  }
}

async function askNonEmpty(term: Terminal, prompt: string): Promise<string> {
  for (;;) {
    const answer = (await term.ask(prompt)).trim();
    if (answer) return answer;
  }
}

function describeAccounts(accounts: AccountInfo[]): string {
  if (accounts.length === 0) return "aucun compte renvoyé";
  return accounts
    .map((account) => {
      const students = account.students?.map((student) =>
        student.className ? `${student.name} (${student.className})` : student.name,
      );
      return students && students.length > 0 ? `${account.name} → ${students.join(", ")}` : account.name;
    })
    .join(" ; ");
}
