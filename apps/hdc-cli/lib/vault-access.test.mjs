import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readVault, writeVault } from "../vault.mjs";
import { CliExit } from "./cli-exit.mjs";
import { clearVaultPassphraseProcessCache, createVaultAccess, vaultDepsFromCli } from "./vault-access.mjs";
import { clearBwSessionProcessCache } from "./vaultwarden-cli.mjs";

describe("createVaultAccess secret backend", () => {
  let root = "";
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    root = "";
    clearVaultPassphraseProcessCache();
    clearBwSessionProcessCache();
    vi.restoreAllMocks();
  });

  function makeDeps(/** @type {Record<string, unknown>} */ o) {
    const capture = { log: [], warn: [], err: [] };
    const env = { ...(o.envVars ?? {}) };
    const vaultPath = () => join(root, "vault.enc");
    return {
      env,
      log: (...a) => capture.log.push(a.join(" ")),
      error: (...a) => capture.err.push(a.join(" ")),
      warn: (...a) => capture.warn.push(a.join(" ")),
      defaultVaultPath: vaultPath,
      existsSync: o.existsSync ?? existsSync,
      readLineQuestion: o.readLineQuestion ?? (async () => ""),
      spawnSync: o.spawnSync,
      _capture: capture,
    };
  }

  it("local-only keys bypass vaultwarden backend", async () => {
    root = mkdtempSync(join(tmpdir(), "hdc-va-"));
    writeVault(join(root, "vault.enc"), "p", { HDC_VAULTWARDEN_ADMIN_TOKEN: "admin" });
    const spawnSync = vi.fn(() => ({ status: 1, stdout: "", stderr: "should not run" }));
    const deps = makeDeps({
      envVars: {
        HDC_VAULT_PASSPHRASE: "p",
        HDC_SECRET_BACKEND: "vaultwarden",
        HDC_VAULTWARDEN_URL: "https://vault.example.test",
        HDC_VAULTWARDEN_EMAIL: "ops@example.test",
      },
      spawnSync,
    });
    const a = createVaultAccess(vaultDepsFromCli(deps));
    const v = await a.getSecret("HDC_VAULTWARDEN_ADMIN_TOKEN");
    expect(v).toBe("admin");
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it("auto backend uses the local vault when a resolved item has no password or notes", async () => {
    root = mkdtempSync(join(tmpdir(), "hdc-va-"));
    writeVault(join(root, "vault.enc"), "p", {
      HDC_VAULTWARDEN_MASTER_PASSWORD: "master-pass",
      HDC_EMPTY_SHELL: "local-shell-value",
    });
    const ORG_ID = "org-1111-aaaa-bbbb-cccc";
    const COLL_ID = "coll-2222-dddd-eeee-ffff";
    const emptyItem = {
      id: "item-empty",
      name: "Intentionally empty shell",
      organizationId: ORG_ID,
      fields: [{ name: "ENV_NAME", value: "HDC_EMPTY_SHELL", type: 0 }],
      login: { username: "HDC_EMPTY_SHELL", password: "", uris: [] },
      notes: null,
    };
    const spawnSync = vi.fn((exe, args) => {
      const key = args.join(" ");
      if (key === "--version" || key === "bw --version") {
        return { status: 0, stdout: "2024.1.0", stderr: "" };
      }
      if (key === "config server https://vault.example.test") {
        return { status: 0, stdout: "", stderr: "" };
      }
      if (key === "login --check") return { status: 0, stdout: "", stderr: "" };
      if (key === "unlock --passwordenv BW_PASSWORD --raw") {
        return { status: 0, stdout: "session-key", stderr: "" };
      }
      if (key === "list organizations") {
        return { status: 0, stdout: JSON.stringify([{ id: ORG_ID, name: "HDC" }]), stderr: "" };
      }
      if (key === `list org-collections --organizationid ${ORG_ID}`) {
        return { status: 0, stdout: JSON.stringify([{ id: COLL_ID, name: "HDC" }]), stderr: "" };
      }
      if (key === `list items --collectionid ${COLL_ID}`) {
        return { status: 0, stdout: JSON.stringify([emptyItem]), stderr: "" };
      }
      if (key === "get item item-empty") {
        return { status: 0, stdout: JSON.stringify(emptyItem), stderr: "" };
      }
      return { status: 1, stdout: "", stderr: `unexpected: ${key}` };
    });
    const deps = makeDeps({
      envVars: {
        HDC_VAULT_PASSPHRASE: "p",
        HDC_SECRET_BACKEND: "auto",
        HDC_VAULTWARDEN_URL: "https://vault.example.test",
        HDC_VAULTWARDEN_EMAIL: "ops@example.test",
        HDC_VAULTWARDEN_ORGANIZATION_ID: ORG_ID,
        HDC_VAULTWARDEN_COLLECTION_ID: COLL_ID,
      },
      spawnSync,
    });
    const a = createVaultAccess(vaultDepsFromCli(deps));
    await expect(a.getSecret("HDC_EMPTY_SHELL")).resolves.toBe("local-shell-value");
    expect(
      deps._capture.warn.some(
        (m) =>
          m.includes("HDC_EMPTY_SHELL") &&
          m.includes("no password or notes") &&
          m.includes("using local vault copy"),
      ),
    ).toBe(true);
  });

  it("auto backend uses the local login password when a resolved login item has no password", async () => {
    root = mkdtempSync(join(tmpdir(), "hdc-va-"));
    writeVault(join(root, "vault.enc"), "p", {
      HDC_VAULTWARDEN_MASTER_PASSWORD: "master-pass",
      HDC_MESHCENTRAL_USER: "local-login-pass",
    });
    const ORG_ID = "org-1111-aaaa-bbbb-cccc";
    const COLL_ID = "coll-2222-dddd-eeee-ffff";
    const emptyLogin = {
      id: "item-login-empty",
      name: "MeshCentral user",
      organizationId: ORG_ID,
      fields: [{ name: "ENV_NAME", value: "HDC_MESHCENTRAL_USER", type: 0 }],
      login: { username: "mc-admin", password: "", uris: [] },
    };
    const spawnSync = vi.fn((exe, args) => {
      const key = args.join(" ");
      if (key === "--version" || key === "bw --version") {
        return { status: 0, stdout: "2024.1.0", stderr: "" };
      }
      if (key === "config server https://vault.example.test") {
        return { status: 0, stdout: "", stderr: "" };
      }
      if (key === "login --check") return { status: 0, stdout: "", stderr: "" };
      if (key === "unlock --passwordenv BW_PASSWORD --raw") {
        return { status: 0, stdout: "session-key", stderr: "" };
      }
      if (key === "list organizations") {
        return { status: 0, stdout: JSON.stringify([{ id: ORG_ID, name: "HDC" }]), stderr: "" };
      }
      if (key === `list org-collections --organizationid ${ORG_ID}`) {
        return { status: 0, stdout: JSON.stringify([{ id: COLL_ID, name: "HDC" }]), stderr: "" };
      }
      if (key === `list items --collectionid ${COLL_ID}`) {
        return { status: 0, stdout: JSON.stringify([emptyLogin]), stderr: "" };
      }
      if (key === "get item item-login-empty") {
        return { status: 0, stdout: JSON.stringify(emptyLogin), stderr: "" };
      }
      return { status: 1, stdout: "", stderr: `unexpected: ${key}` };
    });
    const deps = makeDeps({
      envVars: {
        HDC_VAULT_PASSPHRASE: "p",
        HDC_SECRET_BACKEND: "auto",
        HDC_VAULTWARDEN_URL: "https://vault.example.test",
        HDC_VAULTWARDEN_EMAIL: "ops@example.test",
        HDC_VAULTWARDEN_ORGANIZATION_ID: ORG_ID,
        HDC_VAULTWARDEN_COLLECTION_ID: COLL_ID,
      },
      spawnSync,
    });
    const a = createVaultAccess(vaultDepsFromCli(deps));
    await expect(
      a.getSecretLogin("HDC_MESHCENTRAL_USER", { fallbackUsername: "mc-admin" }),
    ).resolves.toEqual({ username: "mc-admin", password: "local-login-pass" });
  });

  it("auto backend does not use the local vault when get item returns Not found", async () => {
    root = mkdtempSync(join(tmpdir(), "hdc-va-"));
    writeVault(join(root, "vault.enc"), "p", {
      HDC_VAULTWARDEN_MASTER_PASSWORD: "master-pass",
      HDC_HOMEPAGE_HA_TOKEN: "local-token",
    });
    const ORG_ID = "org-1111-aaaa-bbbb-cccc";
    const COLL_ID = "coll-2222-dddd-eeee-ffff";
    const spawnSync = vi.fn((exe, args) => {
      const key = args.join(" ");
      if (key === "--version" || key === "bw --version") {
        return { status: 0, stdout: "2024.1.0", stderr: "" };
      }
      if (key === "config server https://vault.example.test") {
        return { status: 0, stdout: "", stderr: "" };
      }
      if (key === "login --check") return { status: 0, stdout: "", stderr: "" };
      if (key === "unlock --passwordenv BW_PASSWORD --raw") {
        return { status: 0, stdout: "session-key", stderr: "" };
      }
      if (key === "list organizations") {
        return { status: 0, stdout: JSON.stringify([{ id: ORG_ID, name: "HDC" }]), stderr: "" };
      }
      if (key === `list org-collections --organizationid ${ORG_ID}`) {
        return { status: 0, stdout: JSON.stringify([{ id: COLL_ID, name: "HDC" }]), stderr: "" };
      }
      if (key === `list items --collectionid ${COLL_ID}`) {
        return {
          status: 0,
          stdout: JSON.stringify([
            {
              id: "item-ha",
              name: "Home Assistant token",
              organizationId: ORG_ID,
              fields: [{ name: "ENV_NAME", value: "HDC_HOMEPAGE_HA_TOKEN", type: 0 }],
            },
          ]),
          stderr: "",
        };
      }
      if (key === "get password item-ha") {
        return { status: 1, stdout: "", stderr: "Not found." };
      }
      if (key === "get item item-ha") {
        return { status: 1, stdout: "", stderr: "Not found." };
      }
      return { status: 1, stdout: "", stderr: `unexpected: ${key}` };
    });
    const deps = makeDeps({
      envVars: {
        HDC_VAULT_PASSPHRASE: "p",
        HDC_SECRET_BACKEND: "auto",
        HDC_VAULTWARDEN_URL: "https://vault.example.test",
        HDC_VAULTWARDEN_EMAIL: "ops@example.test",
        HDC_VAULTWARDEN_ORGANIZATION_ID: ORG_ID,
        HDC_VAULTWARDEN_COLLECTION_ID: COLL_ID,
      },
      spawnSync,
    });
    const a = createVaultAccess(vaultDepsFromCli(deps));
    await expect(a.getSecret("HDC_HOMEPAGE_HA_TOKEN")).rejects.toThrow(/bw get item item-ha failed: Not found/);
    expect(deps._capture.warn.some((m) => m.includes("using local vault"))).toBe(false);
    expect(spawnSync.mock.calls.some((c) => Array.isArray(c[1]) && c[1][0] === "get" && c[1][1] === "password")).toBe(
      false,
    );
  });

  it("auto backend falls back to local vault when bw missing", async () => {
    root = mkdtempSync(join(tmpdir(), "hdc-va-"));
    writeVault(join(root, "vault.enc"), "p", { HDC_X: "local-val" });
    const spawnSync = vi.fn(() => ({ status: 1, stdout: "", stderr: "not found" }));
    const deps = makeDeps({
      envVars: {
        HDC_VAULT_PASSPHRASE: "p",
        HDC_SECRET_BACKEND: "auto",
        HDC_VAULTWARDEN_URL: "https://vault.example.test",
        HDC_VAULTWARDEN_EMAIL: "ops@example.test",
      },
      spawnSync,
    });
    const a = createVaultAccess(vaultDepsFromCli(deps));
    const v = await a.getSecret("HDC_X");
    expect(v).toBe("local-val");
    expect(deps._capture.warn.some((m) => m.includes("Vaultwarden backend unavailable"))).toBe(true);
  });

  it("readSecrets bulk-reads vaultwarden collection in one list items call", async () => {
    root = mkdtempSync(join(tmpdir(), "hdc-va-"));
    writeVault(join(root, "vault.enc"), "p", { HDC_VAULTWARDEN_MASTER_PASSWORD: "master-pass" });
    const ORG_ID = "org-1111-aaaa-bbbb-cccc";
    const COLL_ID = "coll-2222-dddd-eeee-ffff";
    const spawnSync = vi.fn((exe, args) => {
      const key = args.join(" ");
      if (key === "--version" || key === "bw --version") {
        return { status: 0, stdout: "2024.1.0", stderr: "" };
      }
      if (key === "config server https://vault.example.test") {
        return { status: 0, stdout: "", stderr: "" };
      }
      if (key === "login --check") return { status: 0, stdout: "", stderr: "" };
      if (key === "unlock --passwordenv BW_PASSWORD --raw") {
        return { status: 0, stdout: "session-key", stderr: "" };
      }
      if (key === "list organizations") {
        return { status: 0, stdout: JSON.stringify([{ id: ORG_ID, name: "HDC" }]), stderr: "" };
      }
      if (key === `list org-collections --organizationid ${ORG_ID}`) {
        return { status: 0, stdout: JSON.stringify([{ id: COLL_ID, name: "HDC" }]), stderr: "" };
      }
      if (key === `list items --collectionid ${COLL_ID}`) {
        return {
          status: 0,
          stdout: JSON.stringify([
            {
              id: "i1",
              name: "HDC_ONE",
              organizationId: ORG_ID,
              login: { username: "HDC_ONE", password: "one", uris: [] },
            },
            {
              id: "i2",
              name: "HDC_TWO",
              organizationId: ORG_ID,
              login: { username: "HDC_TWO", password: "two", uris: [] },
            },
          ]),
          stderr: "",
        };
      }
      return { status: 1, stdout: "", stderr: `unexpected: ${key}` };
    });
    const deps = makeDeps({
      envVars: {
        HDC_VAULT_PASSPHRASE: "p",
        HDC_SECRET_BACKEND: "vaultwarden",
        HDC_VAULTWARDEN_URL: "https://vault.example.test",
        HDC_VAULTWARDEN_EMAIL: "ops@example.test",
        HDC_VAULTWARDEN_ORGANIZATION_ID: ORG_ID,
        HDC_VAULTWARDEN_COLLECTION_ID: COLL_ID,
      },
      spawnSync,
    });
    const a = createVaultAccess(vaultDepsFromCli(deps));
    const secrets = await a.readSecrets({ createIfMissing: false });
    expect(secrets).toMatchObject({ HDC_ONE: "one", HDC_TWO: "two" });
    const getPasswordCalls = spawnSync.mock.calls.filter(
      (c) => Array.isArray(c[1]) && c[1][0] === "get" && c[1][1] === "password",
    );
    expect(getPasswordCalls.length).toBe(0);
  });

  it("readSecrets fills missing Vaultwarden keys from local vault", async () => {
    root = mkdtempSync(join(tmpdir(), "hdc-va-"));
    writeVault(join(root, "vault.enc"), "p", {
      HDC_VAULTWARDEN_MASTER_PASSWORD: "master-pass",
      HDC_SYNOLOGY_SSH_PASSWORD_NAS_B: "local-only-secret",
    });
    const ORG_ID = "org-1111-aaaa-bbbb-cccc";
    const COLL_ID = "coll-2222-dddd-eeee-ffff";
    const spawnSync = vi.fn((exe, args) => {
      const key = args.join(" ");
      if (key === "--version" || key === "bw --version") {
        return { status: 0, stdout: "2024.1.0", stderr: "" };
      }
      if (key === "config server https://vault.example.test") {
        return { status: 0, stdout: "", stderr: "" };
      }
      if (key === "login --check") return { status: 0, stdout: "", stderr: "" };
      if (key === "unlock --passwordenv BW_PASSWORD --raw") {
        return { status: 0, stdout: "session-key", stderr: "" };
      }
      if (key === "list organizations") {
        return { status: 0, stdout: JSON.stringify([{ id: ORG_ID, name: "HDC" }]), stderr: "" };
      }
      if (key === `list org-collections --organizationid ${ORG_ID}`) {
        return { status: 0, stdout: JSON.stringify([{ id: COLL_ID, name: "HDC" }]), stderr: "" };
      }
      if (key === `list items --collectionid ${COLL_ID}`) {
        return {
          status: 0,
          stdout: JSON.stringify([
            {
              id: "i1",
              name: "HDC_ONE",
              organizationId: ORG_ID,
              login: { username: "HDC_ONE", password: "one", uris: [] },
            },
          ]),
          stderr: "",
        };
      }
      return { status: 1, stdout: "", stderr: `unexpected: ${key}` };
    });
    const deps = makeDeps({
      envVars: {
        HDC_VAULT_PASSPHRASE: "p",
        HDC_SECRET_BACKEND: "vaultwarden",
        HDC_VAULTWARDEN_URL: "https://vault.example.test",
        HDC_VAULTWARDEN_EMAIL: "ops@example.test",
        HDC_VAULTWARDEN_ORGANIZATION_ID: ORG_ID,
        HDC_VAULTWARDEN_COLLECTION_ID: COLL_ID,
      },
      spawnSync,
    });
    const a = createVaultAccess(vaultDepsFromCli(deps));
    const secrets = await a.readSecrets({ createIfMissing: false });
    expect(secrets).toMatchObject({
      HDC_ONE: "one",
      HDC_SYNOLOGY_SSH_PASSWORD_NAS_B: "local-only-secret",
    });
  });

  it("getSecret caches vaultwarden values within the same vault access instance", async () => {
    root = mkdtempSync(join(tmpdir(), "hdc-va-"));
    writeVault(join(root, "vault.enc"), "p", { HDC_VAULTWARDEN_MASTER_PASSWORD: "master-pass" });
    const ORG_ID = "org-1111-aaaa-bbbb-cccc";
    const COLL_ID = "coll-2222-dddd-eeee-ffff";
    let listItemsCalls = 0;
    const spawnSync = vi.fn((exe, args) => {
      const key = args.join(" ");
      if (key === "--version" || key === "bw --version") {
        return { status: 0, stdout: "2024.1.0", stderr: "" };
      }
      if (key === "config server https://vault.example.test") {
        return { status: 0, stdout: "", stderr: "" };
      }
      if (key === "login --check") return { status: 0, stdout: "", stderr: "" };
      if (key === "unlock --passwordenv BW_PASSWORD --raw") {
        return { status: 0, stdout: "session-key", stderr: "" };
      }
      if (key === "list organizations") {
        return { status: 0, stdout: JSON.stringify([{ id: ORG_ID, name: "HDC" }]), stderr: "" };
      }
      if (key === `list org-collections --organizationid ${ORG_ID}`) {
        return { status: 0, stdout: JSON.stringify([{ id: COLL_ID, name: "HDC" }]), stderr: "" };
      }
      if (key === `list items --collectionid ${COLL_ID}`) {
        listItemsCalls += 1;
        return {
          status: 0,
          stdout: JSON.stringify([
            {
              id: "i1",
              name: "HDC_CACHED",
              organizationId: ORG_ID,
              login: { username: "HDC_CACHED", password: "cached-val", uris: [] },
            },
          ]),
          stderr: "",
        };
      }
      return { status: 1, stdout: "", stderr: `unexpected: ${key}` };
    });
    const deps = makeDeps({
      envVars: {
        HDC_VAULT_PASSPHRASE: "p",
        HDC_SECRET_BACKEND: "vaultwarden",
        HDC_VAULTWARDEN_URL: "https://vault.example.test",
        HDC_VAULTWARDEN_EMAIL: "ops@example.test",
        HDC_VAULTWARDEN_ORGANIZATION_ID: ORG_ID,
        HDC_VAULTWARDEN_COLLECTION_ID: COLL_ID,
      },
      spawnSync,
    });
    const a = createVaultAccess(vaultDepsFromCli(deps));
    expect(await a.getSecret("HDC_CACHED", { optional: true })).toBe("cached-val");
    expect(await a.getSecret("HDC_CACHED", { optional: true })).toBe("cached-val");
    expect(listItemsCalls).toBe(2);
  });

  it("getSecretLogin returns username and password from Vaultwarden login item", async () => {
    root = mkdtempSync(join(tmpdir(), "hdc-va-"));
    writeVault(join(root, "vault.enc"), "p", { HDC_VAULTWARDEN_MASTER_PASSWORD: "master-pass" });
    const ORG_ID = "org-1111-aaaa-bbbb-cccc";
    const COLL_ID = "coll-2222-dddd-eeee-ffff";
    const spawnSync = vi.fn((exe, args) => {
      const key = args.join(" ");
      if (key === "--version" || key === "bw --version") {
        return { status: 0, stdout: "2024.1.0", stderr: "" };
      }
      if (key === "config server https://vault.example.test") {
        return { status: 0, stdout: "", stderr: "" };
      }
      if (key === "login --check") return { status: 0, stdout: "", stderr: "" };
      if (key === "unlock --passwordenv BW_PASSWORD --raw") {
        return { status: 0, stdout: "session-key", stderr: "" };
      }
      if (key === "list organizations") {
        return { status: 0, stdout: JSON.stringify([{ id: ORG_ID, name: "HDC" }]), stderr: "" };
      }
      if (key === `list org-collections --organizationid ${ORG_ID}`) {
        return { status: 0, stdout: JSON.stringify([{ id: COLL_ID, name: "HDC" }]), stderr: "" };
      }
      if (key === `list items --collectionid ${COLL_ID}`) {
        return {
          status: 0,
          stdout: JSON.stringify([
            {
              id: "i-mc",
              name: "HDC_MESHCENTRAL_USER",
              organizationId: ORG_ID,
              login: { username: "mc-admin", password: "mc-secret", uris: [] },
            },
          ]),
          stderr: "",
        };
      }
      return { status: 1, stdout: "", stderr: `unexpected: ${key}` };
    });
    const deps = makeDeps({
      envVars: {
        HDC_VAULT_PASSPHRASE: "p",
        HDC_SECRET_BACKEND: "vaultwarden",
        HDC_VAULTWARDEN_URL: "https://vault.example.test",
        HDC_VAULTWARDEN_EMAIL: "ops@example.test",
        HDC_VAULTWARDEN_ORGANIZATION_ID: ORG_ID,
        HDC_VAULTWARDEN_COLLECTION_ID: COLL_ID,
      },
      spawnSync,
    });
    const a = createVaultAccess(vaultDepsFromCli(deps));
    expect(await a.getSecretLogin("HDC_MESHCENTRAL_USER")).toEqual({
      username: "mc-admin",
      password: "mc-secret",
    });
  });
});

describe("createVaultAccess local vault", () => {
  let root = "";
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    root = "";
    clearVaultPassphraseProcessCache();
    vi.restoreAllMocks();
  });

  function makeDeps(/** @type {Record<string, unknown>} */ o) {
    const capture = { log: [], warn: [], err: [] };
    const env = { ...(o.envVars ?? {}) };
    const vaultPath = () => join(root, "vault.enc");
    return {
      env,
      log: (...a) => capture.log.push(a.join(" ")),
      error: (...a) => capture.err.push(a.join(" ")),
      warn: (...a) => capture.warn.push(a.join(" ")),
      defaultVaultPath: vaultPath,
      existsSync: o.existsSync ?? existsSync,
      readLineQuestion: o.readLineQuestion ?? (async () => ""),
      _capture: capture,
    };
  }

  it("creates vault with env passphrase when file missing", async () => {
    root = mkdtempSync(join(tmpdir(), "hdc-va-"));
    const deps = makeDeps({ envVars: { HDC_VAULT_PASSPHRASE: "from-env" } });
    const a = createVaultAccess(vaultDepsFromCli(deps));
    await a.unlock({});
    expect(readVault(deps.defaultVaultPath(), "from-env")).toEqual({});
  });

  it("getSecret returns stored value without prompting", async () => {
    root = mkdtempSync(join(tmpdir(), "hdc-va-"));
    writeVault(join(root, "vault.enc"), "p", { HDC_X: "stored" });
    const deps = makeDeps({ envVars: { HDC_VAULT_PASSPHRASE: "p" } });
    const a = createVaultAccess(vaultDepsFromCli(deps));
    const v = await a.getSecret("HDC_X", { promptLabel: "nope" });
    expect(v).toBe("stored");
  });

  it("getSecret optional returns empty without prompting when missing", async () => {
    root = mkdtempSync(join(tmpdir(), "hdc-va-"));
    writeVault(join(root, "vault.enc"), "p", {});
    const q = vi.fn(async () => "should-not-prompt");
    const deps = makeDeps({ envVars: { HDC_VAULT_PASSPHRASE: "p" }, readLineQuestion: q });
    const a = createVaultAccess(vaultDepsFromCli(deps));
    const v = await a.getSecret("HDC_CROWDSEC_ENROLL_KEY", { optional: true });
    expect(v).toBe("");
    expect(q).not.toHaveBeenCalled();
  });

  it("getSecret optional prefers env over vault", async () => {
    root = mkdtempSync(join(tmpdir(), "hdc-va-"));
    writeVault(join(root, "vault.enc"), "p", { HDC_CROWDSEC_ENROLL_KEY: "vault-key" });
    const deps = makeDeps({
      envVars: { HDC_VAULT_PASSPHRASE: "p", HDC_CROWDSEC_ENROLL_KEY: "env-key" },
    });
    const a = createVaultAccess(vaultDepsFromCli(deps));
    const v = await a.getSecret("HDC_CROWDSEC_ENROLL_KEY", { optional: true });
    expect(v).toBe("env-key");
  });

  it("throws CliExit on empty interactive vault passphrase", async () => {
    root = mkdtempSync(join(tmpdir(), "hdc-va-"));
    writeVault(join(root, "vault.enc"), "p", {});
    const q = vi.fn(async () => "");
    const deps = makeDeps({ envVars: {}, readLineQuestion: q });
    const a = createVaultAccess(vaultDepsFromCli(deps));
    await expect(a.readSecrets({ createIfMissing: false })).rejects.toBeInstanceOf(CliExit);
  });
});
