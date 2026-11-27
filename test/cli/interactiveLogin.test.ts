import { describe, expect, it, vi } from "vitest";
import { interactiveLogin, type Terminal } from "../../src/cli/interactiveLogin.js";
import type { AuthState } from "../../src/ecoledirecte/auth/types.js";

const authenticated: AuthState = {
  status: "authenticated",
  token: "t",
  accounts: [{
    id: 4242,
    type: "E",
    name: "Alex Doe",
    students: [{ id: 4242, name: "Alex Doe", className: "Seconde 3" }],
  }],
};

const question: AuthState = {
  status: "doubleauth-required",
  question: "Quelle est votre année de naissance ?",
  choices: [{ label: "2008", value: "a" }, { label: "2009", value: "b" }, { label: "2010", value: "c" }],
};

function terminal(answers: string[]) {
  const output: string[] = [];
  const asked: string[] = [];
  const term: Terminal = {
    ask: vi.fn(async (prompt: string) => {
      asked.push(prompt);
      const next = answers.shift();
      if (next === undefined) throw new Error(`unexpected prompt: ${prompt}`);
      return next;
    }),
    print: (message: string) => output.push(message),
  };
  return { term, output, asked };
}

function auth(overrides: Partial<Record<"restore" | "loginFromStore" | "submitDoubleAuthChoice" | "submitTotp", () => Promise<AuthState>>>) {
  return {
    restore: vi.fn(overrides.restore ?? (async () => ({ status: "logged-out" }) as AuthState)),
    loginFromStore: vi.fn(overrides.loginFromStore ?? (async () => authenticated)),
    submitDoubleAuthChoice: vi.fn(overrides.submitDoubleAuthChoice ?? (async () => authenticated)),
    submitTotp: vi.fn(overrides.submitTotp ?? (async () => authenticated)),
  };
}

describe("interactiveLogin", () => {
  it("reuses a valid saved session without asking anything", async () => {
    const a = auth({ restore: async () => authenticated });
    const { term, output } = terminal([]);

    expect(await interactiveLogin(a, term)).toBe(true);
    expect(a.loginFromStore).not.toHaveBeenCalled();
    expect(output.at(-1)).toContain("Alex Doe (Seconde 3)");
  });

  it("asks the security question, re-prompts on invalid input and submits the 1-based choice", async () => {
    const a = auth({ restore: async () => question });
    const { term, output, asked } = terminal(["", "4", "abc", "2"]);

    expect(await interactiveLogin(a, term)).toBe(true);
    expect(a.submitDoubleAuthChoice).toHaveBeenCalledExactlyOnceWith(2);
    expect(asked).toHaveLength(4);
    expect(output).toContain("Question de sécurité EcoleDirecte : Quelle est votre année de naissance ?");
    expect(output).toContain("  2. 2009");
  });

  it("handles chained questions", async () => {
    const submit = vi.fn<() => Promise<AuthState>>()
      .mockResolvedValueOnce(question)
      .mockResolvedValueOnce(authenticated);
    const a = auth({ restore: async () => question, submitDoubleAuthChoice: submit });
    const { term } = terminal(["1", "3"]);

    expect(await interactiveLogin(a, term)).toBe(true);
    expect(submit).toHaveBeenNthCalledWith(1, 1);
    expect(submit).toHaveBeenNthCalledWith(2, 3);
  });

  it("asks a TOTP code", async () => {
    const a = auth({ restore: async () => ({ status: "totp-required", challenge: {}, totp: true }) });
    const { term } = terminal(["123456"]);

    expect(await interactiveLogin(a, term)).toBe(true);
    expect(a.submitTotp).toHaveBeenCalledExactlyOnceWith("123456");
  });

  it("logs in from saved credentials when there is no session", async () => {
    const a = auth({});
    const { term } = terminal([]);

    expect(await interactiveLogin(a, term)).toBe(true);
    expect(a.loginFromStore).toHaveBeenCalledOnce();
  });

  it("skips the saved session with force", async () => {
    const a = auth({ restore: async () => authenticated, loginFromStore: async () => question });
    const { term } = terminal(["1"]);

    expect(await interactiveLogin(a, term, { force: true })).toBe(true);
    expect(a.restore).not.toHaveBeenCalled();
    expect(a.submitDoubleAuthChoice).toHaveBeenCalledWith(1);
  });

  it("reports an error and fails", async () => {
    const a = auth({ restore: async () => ({ status: "error", message: "Identifiant ou mot de passe invalide", recoverable: false }) });
    const { term, output } = terminal([]);

    expect(await interactiveLogin(a, term)).toBe(false);
    expect(output.at(-1)).toBe("✘ Identifiant ou mot de passe invalide");
  });

  it("gives up after too many chained questions", async () => {
    const a = auth({ restore: async () => question, submitDoubleAuthChoice: async () => question });
    const { term, output } = terminal(Array(10).fill("1"));

    expect(await interactiveLogin(a, term)).toBe(false);
    expect(output.at(-1)).toContain("Trop de vérifications");
  });
});
