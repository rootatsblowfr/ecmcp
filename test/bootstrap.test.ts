import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileAuthStore } from "../src/ecoledirecte/auth/fileStore.js";
import { seedCredentialsFromEnv } from "../src/bootstrap.js";

describe("seedCredentialsFromEnv", () => {
  let dir: string;
  let store: FileAuthStore;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "ed-seed-"));
    store = new FileAuthStore({ dir });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("does nothing when no credentials are given", async () => {
    await seedCredentialsFromEnv(store, {});
    expect(await store.loadCredentials()).toBeUndefined();
  });

  it("refuses a half-configured environment", async () => {
    await expect(seedCredentialsFromEnv(store, { ECOLEDIRECTE_IDENTIFIANT: "eleve" })).rejects.toThrow(/both/);
  });

  it("writes the credentials file with 0600 permissions", async () => {
    await seedCredentialsFromEnv(store, { ECOLEDIRECTE_IDENTIFIANT: "eleve", ECOLEDIRECTE_MOTDEPASSE: "pw" });
    expect(await store.loadCredentials()).toEqual({ identifiant: "eleve", motdepasse: "pw" });
    expect((await stat(join(dir, "credentials.json"))).mode & 0o777).toBe(0o600);
  });

  it("keeps saved secure-question factors when only the password changes", async () => {
    const fa = [{ cn: "cn", cv: "cv" }];
    await store.saveCredentials({ identifiant: "eleve", motdepasse: "old", fa });

    await seedCredentialsFromEnv(store, { ECOLEDIRECTE_IDENTIFIANT: "eleve", ECOLEDIRECTE_MOTDEPASSE: "new" });

    expect(await store.loadCredentials()).toEqual({ identifiant: "eleve", motdepasse: "new", fa });
  });

  it("drops saved factors when the account changes", async () => {
    await store.saveCredentials({ identifiant: "eleve", motdepasse: "pw", fa: [{ cn: "cn", cv: "cv" }] });

    await seedCredentialsFromEnv(store, { ECOLEDIRECTE_IDENTIFIANT: "autre", ECOLEDIRECTE_MOTDEPASSE: "pw" });

    expect(await store.loadCredentials()).toEqual({ identifiant: "autre", motdepasse: "pw" });
  });

  it("leaves an identical file (and its factors) untouched", async () => {
    const fa = [{ cn: "cn", cv: "cv" }];
    await store.saveCredentials({ identifiant: "eleve", motdepasse: "pw", fa });

    await seedCredentialsFromEnv(store, { ECOLEDIRECTE_IDENTIFIANT: "eleve", ECOLEDIRECTE_MOTDEPASSE: "pw" });

    expect(await store.loadCredentials()).toEqual({ identifiant: "eleve", motdepasse: "pw", fa });
  });
});
