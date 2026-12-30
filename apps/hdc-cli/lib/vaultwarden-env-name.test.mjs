import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "./cli-app.mjs";
import { createMemoryCliDeps } from "../test/memory-cli-deps.mjs";
import { writeVault } from "../vault.mjs";
import {
  clearVaultPassphraseProcessCache,
  createVaultAccess,
  vaultDepsFromCli,
} from "./vault-access.mjs";
import { syncVaultKeyUris } from "./vaultwarden-sync-uris.mjs";
import { buildAllVaultKeyUris } from "./vault-key-uris.mjs";
import { repoRoot } from "../paths.mjs";
import {
  bwDeleteItem,
  bwGetLoginCredentials,
  bwGetLoginUris,
  bwGetPassword,
  bwListOrgItemEntries,
  bwReadOrgSecrets,
  bwSetPassword,
  bwUpdateLoginUris,
  clearBwSessionProcessCache,
} from "./vaultwarden-cli.mjs";

const ORG_ID = "org-1111-aaaa-bbbb-cccc";
const COLL_ID = "coll-2222-dddd-eeee-ffff";
const OTHER_COLL = "coll-other";
const FAKE_BW = join(dirname(fileURLToPath(import.meta.url)), "..", "test", "fake-bw.mjs");

chmodSync(FAKE_BW, 0o755);

/**
 * @param {Record<string, unknown>} extra
 */
function loginItem(extra) {
  return {
    object: "item",
    type: 1,
    organizationId: ORG_ID,
    collectionIds: [COLL_ID],
    favorite: false,
    folderId: null,
    notes: null,
    deletedDate: null,
    login: {
      username: extra.name,
      password: "secret-value",
      totp: null,
      uris: [],
      passwordHistory: [],
    },
    fields: [],
    ...extra,
  };
}

describe("vaultwarden ENV_NAME lookup via fake bw", () => {
  let root = "";
  let vaultFile = "";
  let argvLog = "";

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "hdc-fake-bw-"));
    vaultFile = join(root, "vault.json");
    argvLog = join(root, "argv.log");
    writeFileSync(argvLog, "");
    clearBwSessionProcessCache();
    clearVaultPassphraseProcessCache();
  });

  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    root = "";
    clearBwSessionProcessCache();
    clearVaultPassphraseProcessCache();
  });

  /**
   * @param {Array<Record<string, unknown>>} items
   * @param {Record<string, string>} [envExtra]
   */
  function writeVaultFile(items, envExtra = {}) {
    writeFileSync(
      vaultFile,
      JSON.stringify(
        {
          nextId: 100,
          organizations: [{ id: ORG_ID, name: "HDC" }],
          collections: [
            { id: COLL_ID, name: "HDC", organizationId: ORG_ID },
            { id: OTHER_COLL, name: "Other", organizationId: ORG_ID },
          ],
          items,
        },
        null,
        2,
      ),
    );
    return envExtra;
  }

  /**
   * @param {Record<string, string>} [envExtra]
   */
  function makeDeps(envExtra = {}) {
    const capture = { log: [], warn: [], err: [] };
    return {
      env: {
        ...process.env,
        HDC_BW_EXECUTABLE: FAKE_BW,
        HDC_VAULTWARDEN_URL: "https://vault.example.test",
        HDC_VAULTWARDEN_EMAIL: "ops@example.test",
        HDC_VAULTWARDEN_ORGANIZATION_ID: ORG_ID,
        HDC_VAULTWARDEN_COLLECTION_ID: COLL_ID,
        FAKE_BW_VAULT: vaultFile,
        FAKE_BW_ARGV_LOG: argvLog,
        ...envExtra,
      },
      log: (...a) => capture.log.push(a.join(" ")),
      error: (...a) => capture.err.push(a.join(" ")),
      warn: (...a) => capture.warn.push(a.join(" ")),
      readLineQuestion: async () => "",
      spawnSync,
      _capture: capture,
    };
  }

  function argvLines() {
    return readFileSync(argvLog, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  }

  function storedItems() {
    return JSON.parse(readFileSync(vaultFile, "utf8")).items;
  }

  it("finds a renamed item by text ENV_NAME, including names with spaces and URLs", () => {
    writeVaultFile([
      loginItem({
        id: "item-renamed",
        name: "Proxmox API token https://pve.example.test",
        fields: [{ name: "ENV_NAME", value: "HDC_PROXMOX_API_TOKEN", type: 0 }],
        login: {
          username: "hdc",
          password: "token-secret",
          totp: null,
          uris: [{ uri: "https://pve.example.test", match: null }],
        },
      }),
    ]);
    const deps = makeDeps();
    expect(bwGetPassword(deps, "sess", "HDC_PROXMOX_API_TOKEN")).toBe("token-secret");
    expect(bwGetLoginUris(deps, "sess", "HDC_PROXMOX_API_TOKEN")).toEqual(["https://pve.example.test"]);
  });

  it("falls back to an exact item name when no text ENV_NAME is set", () => {
    writeVaultFile([
      loginItem({
        id: "item-legacy",
        name: "HDC_LEGACY",
        login: { username: "HDC_LEGACY", password: "legacy-secret", totp: null, uris: [] },
      }),
    ]);
    expect(bwGetPassword(makeDeps(), "sess", "HDC_LEGACY")).toBe("legacy-secret");
  });

  it("ignores a hidden ENV_NAME field and does not match a different letter case", () => {
    writeVaultFile([
      loginItem({
        id: "item-hidden",
        name: "Readable hidden",
        fields: [{ name: "ENV_NAME", value: "HDC_HIDDEN", type: 1 }],
        login: { username: "x", password: "hidden-secret", totp: null, uris: [] },
      }),
      loginItem({
        id: "item-case",
        name: "Readable case",
        fields: [{ name: "env_name", value: "HDC_CASE", type: 0 }],
        login: { username: "x", password: "case-secret", totp: null, uris: [] },
      }),
      loginItem({
        id: "item-value-case",
        name: "Readable value",
        fields: [{ name: "ENV_NAME", value: "hdc_value", type: 0 }],
        login: { username: "x", password: "value-secret", totp: null, uris: [] },
      }),
    ]);
    const deps = makeDeps();
    expect(bwGetPassword(deps, "sess", "HDC_HIDDEN")).toBeNull();
    expect(bwGetPassword(deps, "sess", "HDC_CASE")).toBeNull();
    expect(bwGetPassword(deps, "sess", "HDC_VALUE")).toBeNull();
    expect(bwGetPassword(deps, "sess", "hdc_value")).toBe("value-secret");
  });

  it("does not match by name when ENV_NAME is a different key", () => {
    writeVaultFile([
      loginItem({
        id: "item-other",
        name: "HDC_WANTED",
        fields: [{ name: "ENV_NAME", value: "HDC_OTHER", type: 0 }],
        login: { username: "x", password: "other-secret", totp: null, uris: [] },
      }),
    ]);
    expect(bwGetPassword(makeDeps(), "sess", "HDC_WANTED")).toBeNull();
    expect(bwGetPassword(makeDeps(), "sess", "HDC_OTHER")).toBe("other-secret");
  });

  it("lets ENV_NAME win over a leftover name match and warns with both item names", () => {
    writeVaultFile([
      loginItem({
        id: "item-field",
        name: "Proxmox token",
        fields: [{ name: "ENV_NAME", value: "HDC_PROXMOX_API_TOKEN", type: 0 }],
        login: { username: "x", password: "field-secret", totp: null, uris: [] },
      }),
      loginItem({
        id: "item-name",
        name: "HDC_PROXMOX_API_TOKEN",
        login: { username: "x", password: "name-secret", totp: null, uris: [] },
      }),
    ]);
    const deps = makeDeps();
    expect(bwGetPassword(deps, "sess", "HDC_PROXMOX_API_TOKEN")).toBe("field-secret");
    expect(deps._capture.warn.join("\n")).toMatch(/Proxmox token/);
    expect(deps._capture.warn.join("\n")).toMatch(/HDC_PROXMOX_API_TOKEN/);
    expect(deps._capture.warn.join("\n")).not.toMatch(/field-secret|name-secret/);
  });

  it("stops on two items with the same ENV_NAME and names them without values", () => {
    writeVaultFile([
      loginItem({
        id: "item-a",
        name: "First copy",
        fields: [{ name: "ENV_NAME", value: "HDC_DUP", type: 0 }],
        login: { username: "x", password: "secret-a", totp: null, uris: [] },
      }),
      loginItem({
        id: "item-b",
        name: "Second copy",
        fields: [{ name: "ENV_NAME", value: "HDC_DUP", type: 0 }],
        login: { username: "x", password: "secret-b", totp: null, uris: [] },
      }),
    ]);
    expect(() => bwGetPassword(makeDeps(), "sess", "HDC_DUP")).toThrow(/ambiguous.*First copy.*Second copy/s);
    try {
      bwGetPassword(makeDeps(), "sess", "HDC_DUP");
    } catch (e) {
      expect(String(e)).not.toMatch(/secret-a|secret-b/);
    }
  });

  it("stops on two items with the same name when no field matches", () => {
    writeVaultFile([
      loginItem({
        id: "item-a",
        name: "HDC_SAME",
        login: { username: "x", password: "secret-a", totp: null, uris: [] },
      }),
      loginItem({
        id: "item-b",
        name: "HDC_SAME",
        login: { username: "x", password: "secret-b", totp: null, uris: [] },
      }),
    ]);
    expect(() => bwGetPassword(makeDeps(), "sess", "HDC_SAME")).toThrow(/ambiguous/);
  });

  it("does not treat a locked vault or a failed list as a missing item", () => {
    writeVaultFile([
      loginItem({
        id: "item-1",
        name: "HDC_X",
        login: { username: "HDC_X", password: "secret-value", totp: null, uris: [] },
      }),
    ]);
    expect(() => bwGetPassword(makeDeps({ FAKE_BW_LOCKED: "1" }), "sess", "HDC_X")).toThrow(/locked/i);
    clearBwSessionProcessCache();
    expect(() => bwGetPassword(makeDeps({ FAKE_BW_LIST_FAIL: "1" }), "sess", "HDC_MISSING")).toThrow(
      /list items failed/,
    );
  });

  it("ignores trash and items outside the configured collection", () => {
    writeVaultFile([
      loginItem({
        id: "item-trash",
        name: "HDC_TRASH",
        deletedDate: "2026-01-01T00:00:00.000Z",
        login: { username: "x", password: "trash-secret", totp: null, uris: [] },
      }),
      loginItem({
        id: "item-other-coll",
        name: "HDC_OTHER_COLL",
        collectionIds: [OTHER_COLL],
        login: { username: "x", password: "other-secret", totp: null, uris: [] },
      }),
    ]);
    const deps = makeDeps();
    expect(bwGetPassword(deps, "sess", "HDC_TRASH")).toBeNull();
    expect(bwGetPassword(deps, "sess", "HDC_OTHER_COLL")).toBeNull();
  });

  it("creates an item with a text ENV_NAME field and keeps secrets off argv", () => {
    writeVaultFile([]);
    const deps = makeDeps();
    bwSetPassword(deps, "sess", "HDC_NEW", "created-secret", {
      uris: ["https://svc.example.test"],
    });
    const created = storedItems().find((it) => it.name === "HDC_NEW");
    expect(created.fields).toEqual([{ name: "ENV_NAME", value: "HDC_NEW", type: 0 }]);
    expect(created.login.password).toBe("created-secret");
    expect(created.login.uris).toEqual([{ uri: "https://svc.example.test", match: null }]);
    const flat = argvLines().flat().join(" ");
    expect(flat).not.toContain("created-secret");
    expect(argvLines().some((args) => args[0] === "create" && args[1] === "item" && args.length === 2)).toBe(
      true,
    );
  });

  it("updates only the secret and keeps every other field on the full item", () => {
    writeVaultFile([
      loginItem({
        id: "item-keep",
        name: "Proxmox API token",
        favorite: true,
        folderId: "folder-1",
        notes: "keep notes",
        fields: [
          { name: "ENV_NAME", value: "HDC_PROXMOX_API_TOKEN", type: 0 },
          { name: "owner", value: "ops", type: 0 },
        ],
        login: {
          username: "root@pam",
          password: "old-secret",
          totp: "otpauth://totp/hdc",
          uris: [{ uri: "https://pve.example.test", match: null }],
          passwordHistory: [{ password: "older-secret", lastUsedDate: "2026-01-01T00:00:00.000Z" }],
        },
        passwordHistory: [{ password: "older-secret", lastUsedDate: "2026-01-01T00:00:00.000Z" }],
      }),
    ]);
    const deps = makeDeps();
    bwSetPassword(deps, "sess", "HDC_PROXMOX_API_TOKEN", "new-secret", {
      uris: ["https://should-not-replace.example.test"],
    });
    const item = storedItems()[0];
    expect(item.name).toBe("Proxmox API token");
    expect(item.notes).toBe("keep notes");
    expect(item.favorite).toBe(true);
    expect(item.folderId).toBe("folder-1");
    expect(item.collectionIds).toEqual([COLL_ID]);
    expect(item.fields).toEqual([
      { name: "ENV_NAME", value: "HDC_PROXMOX_API_TOKEN", type: 0 },
      { name: "owner", value: "ops", type: 0 },
    ]);
    expect(item.login.username).toBe("root@pam");
    expect(item.login.totp).toBe("otpauth://totp/hdc");
    expect(item.login.uris).toEqual([{ uri: "https://pve.example.test", match: null }]);
    expect(item.login.password).toBe("new-secret");
    expect(item.login.passwordHistory).toEqual([
      { password: "older-secret", lastUsedDate: "2026-01-01T00:00:00.000Z" },
    ]);
    expect(item.passwordHistory).toEqual([
      { password: "older-secret", lastUsedDate: "2026-01-01T00:00:00.000Z" },
    ]);
    const flat = argvLines().flat().join(" ");
    expect(flat).not.toContain("new-secret");
    expect(flat).not.toContain("old-secret");
    expect(bwGetPassword(deps, "sess", "HDC_PROXMOX_API_TOKEN")).toBe("new-secret");
  });

  it("does not add ENV_NAME to an existing item on update", () => {
    writeVaultFile([
      loginItem({
        id: "item-legacy",
        name: "HDC_LEGACY",
        fields: [],
        login: { username: "HDC_LEGACY", password: "old", totp: null, uris: [] },
      }),
    ]);
    bwSetPassword(makeDeps(), "sess", "HDC_LEGACY", "new");
    expect(storedItems()[0].fields).toEqual([]);
  });

  it("reads login credentials, updates URIs, deletes, and bulk-reads by resolved key", () => {
    writeVaultFile([
      loginItem({
        id: "item-mc",
        name: "MeshCentral admin",
        fields: [{ name: "ENV_NAME", value: "HDC_MESHCENTRAL_USER", type: 0 }],
        login: { username: "mc-admin", password: "mc-pass", totp: null, uris: [] },
      }),
    ]);
    const deps = makeDeps();
    expect(bwGetLoginCredentials(deps, "sess", "HDC_MESHCENTRAL_USER")).toEqual({
      username: "mc-admin",
      password: "mc-pass",
    });
    bwUpdateLoginUris(deps, "sess", "HDC_MESHCENTRAL_USER", ["https://mesh.example.test"]);
    expect(storedItems()[0].login.uris).toEqual([{ uri: "https://mesh.example.test", match: null }]);
    expect(bwReadOrgSecrets(deps, "sess")).toEqual({ HDC_MESHCENTRAL_USER: "mc-pass" });
    expect(bwDeleteItem(deps, "sess", "HDC_MESHCENTRAL_USER")).toBe(true);
    expect(bwGetPassword(deps, "sess", "HDC_MESHCENTRAL_USER")).toBeNull();
  });

  it("lists ENV_NAME beside the item name and flags duplicates without values", () => {
    writeVaultFile([
      loginItem({
        id: "item-a",
        name: "Proxmox token",
        fields: [{ name: "ENV_NAME", value: "HDC_PROXMOX_API_TOKEN", type: 0 }],
        login: { username: "x", password: "secret-a", totp: null, uris: [] },
      }),
      loginItem({
        id: "item-b",
        name: "HDC_LEGACY",
        login: { username: "x", password: "secret-b", totp: null, uris: [] },
      }),
    ]);
    const rows = bwListOrgItemEntries(makeDeps(), "sess");
    expect(rows).toEqual([
      {
        id: "item-b",
        name: "HDC_LEGACY",
        envName: null,
        key: "HDC_LEGACY",
        duplicate: false,
      },
      {
        id: "item-a",
        name: "Proxmox token",
        envName: "HDC_PROXMOX_API_TOKEN",
        key: "HDC_PROXMOX_API_TOKEN",
        duplicate: false,
      },
    ]);
    expect(JSON.stringify(rows)).not.toMatch(/secret-a|secret-b/);
  });

  it("hdc secrets list and --check report field, name, missing, and ambiguous", async () => {
    writeVaultFile([
      loginItem({
        id: "item-field",
        name: "Proxmox token",
        fields: [{ name: "ENV_NAME", value: "HDC_FIELD", type: 0 }],
        login: { username: "x", password: "secret-field", totp: null, uris: [] },
      }),
      loginItem({
        id: "item-name",
        name: "HDC_NAME",
        login: { username: "x", password: "secret-name", totp: null, uris: [] },
      }),
      loginItem({
        id: "item-dup-a",
        name: "Dup A",
        fields: [{ name: "ENV_NAME", value: "HDC_DUP", type: 0 }],
        login: { username: "x", password: "secret-dup-a", totp: null, uris: [] },
      }),
      loginItem({
        id: "item-dup-b",
        name: "Dup B",
        fields: [{ name: "ENV_NAME", value: "HDC_DUP", type: 0 }],
        login: { username: "x", password: "secret-dup-b", totp: null, uris: [] },
      }),
    ]);
    const vaultPath = join(root, "hdc-vault.enc");
    writeVault(vaultPath, "pw", { HDC_VAULTWARDEN_MASTER_PASSWORD: "master-pass" });
    const capture = { logLines: [], errorLines: [], warnLines: [] };
    const deps = createMemoryCliDeps({
      root,
      capture,
      defaultVaultPath: () => vaultPath,
      envVars: {
        HDC_VAULT_PASSPHRASE: "pw",
        HDC_SECRET_BACKEND: "vaultwarden",
        HDC_BW_EXECUTABLE: FAKE_BW,
        HDC_VAULTWARDEN_URL: "https://vault.example.test",
        HDC_VAULTWARDEN_EMAIL: "ops@example.test",
        HDC_VAULTWARDEN_ORGANIZATION_ID: ORG_ID,
        HDC_VAULTWARDEN_COLLECTION_ID: COLL_ID,
        FAKE_BW_VAULT: vaultFile,
        FAKE_BW_ARGV_LOG: argvLog,
      },
    });

    expect(await runCli(["secrets", "list"], deps)).toBe(0);
    const listed = capture.logLines.join("\n");
    expect(listed).toContain("HDC_FIELD\tProxmox token\tENV_NAME=HDC_FIELD");
    expect(listed).toContain("HDC_NAME\tHDC_NAME\tENV_NAME=-");
    expect(listed).toContain("DUPLICATE");
    expect(listed).not.toMatch(/secret-field|secret-name|secret-dup/);

    capture.logLines.length = 0;
    expect(await runCli(["secrets", "list", "--json"], deps)).toBe(0);
    const json = JSON.parse(capture.logLines.join("\n"));
    expect(json.vaultwarden.some((row) => row.key === "HDC_FIELD" && row.envName === "HDC_FIELD")).toBe(
      true,
    );
    expect(JSON.stringify(json)).not.toMatch(/secret-field|secret-name|secret-dup/);

    capture.logLines.length = 0;
    capture.errorLines.length = 0;
    expect(
      await runCli(
        ["secrets", "list", "--check", "HDC_FIELD", "HDC_NAME", "HDC_MISSING", "HDC_DUP"],
        deps,
      ),
    ).toBe(1);
    const checkOut = capture.logLines.join("\n");
    expect(checkOut).toMatch(/HDC_FIELD\tfield/);
    expect(checkOut).toMatch(/HDC_NAME\tname/);
    expect(checkOut).toMatch(/HDC_MISSING\tmissing/);
    expect(checkOut).toMatch(/HDC_DUP\tambiguous/);
    expect(checkOut).not.toMatch(/secret-field|secret-name|secret-dup/);
  });

  it("bulk read, list, and check agree when a field wins over a leftover name", () => {
    writeVaultFile([
      loginItem({
        id: "item-field",
        name: "Proxmox token",
        fields: [{ name: "ENV_NAME", value: "HDC_PROXMOX_API_TOKEN", type: 0 }],
        login: { username: "x", password: "field-secret", totp: null, uris: [] },
      }),
      loginItem({
        id: "item-name",
        name: "HDC_PROXMOX_API_TOKEN",
        login: { username: "x", password: "name-secret", totp: null, uris: [] },
      }),
    ]);
    const deps = makeDeps();
    expect(bwReadOrgSecrets(deps, "sess")).toEqual({ HDC_PROXMOX_API_TOKEN: "field-secret" });
    const rows = bwListOrgItemEntries(makeDeps(), "sess");
    expect(rows.every((row) => row.duplicate === false)).toBe(true);
    expect(rows.map((row) => row.id).sort()).toEqual(["item-field", "item-name"]);
  });

  it("bulk read leaves an ambiguous key out and still returns the other secrets", () => {
    writeVaultFile([
      loginItem({
        id: "item-ok",
        name: "HDC_OK",
        login: { username: "HDC_OK", password: "ok-secret", totp: null, uris: [] },
      }),
      loginItem({
        id: "item-dup-a",
        name: "Dup A",
        fields: [{ name: "ENV_NAME", value: "HDC_DUP", type: 0 }],
        login: { username: "x", password: "secret-dup-a", totp: null, uris: [] },
      }),
      loginItem({
        id: "item-dup-b",
        name: "Dup B",
        fields: [{ name: "ENV_NAME", value: "HDC_DUP", type: 0 }],
        login: { username: "x", password: "secret-dup-b", totp: null, uris: [] },
      }),
    ]);
    const deps = makeDeps();
    expect(bwReadOrgSecrets(deps, "sess")).toEqual({ HDC_OK: "ok-secret" });
    expect(deps._capture.warn.join("\n")).toMatch(/HDC_DUP is ambiguous/);
    expect(deps._capture.warn.join("\n")).toMatch(/Dup A/);
    expect(deps._capture.warn.join("\n")).toMatch(/Dup B/);
    expect(deps._capture.warn.join("\n")).not.toMatch(/ok-secret|secret-dup-a|secret-dup-b/);
    expect(() => bwGetPassword(deps, "sess", "HDC_DUP")).toThrow(/ambiguous/);
    expect(bwGetPassword(deps, "sess", "HDC_OK")).toBe("ok-secret");
  });

  it("readSecrets does not fill an ambiguous key from the local vault or treat it as missing", async () => {
    writeVaultFile([
      loginItem({
        id: "item-ok",
        name: "HDC_OK",
        login: { username: "HDC_OK", password: "ok-secret", totp: null, uris: [] },
      }),
      loginItem({
        id: "item-dup-a",
        name: "Dup A",
        fields: [{ name: "ENV_NAME", value: "HDC_DUP", type: 0 }],
        login: { username: "x", password: "secret-dup-a", totp: null, uris: [] },
      }),
      loginItem({
        id: "item-dup-b",
        name: "Dup B",
        fields: [{ name: "ENV_NAME", value: "HDC_DUP", type: 0 }],
        login: { username: "x", password: "secret-dup-b", totp: null, uris: [] },
      }),
    ]);
    const vaultPath = join(root, "hdc-vault.enc");
    writeVault(vaultPath, "pw", {
      HDC_VAULTWARDEN_MASTER_PASSWORD: "master-pass",
      HDC_DUP: "local-dup",
      HDC_OK: "local-ok",
    });
    const capture = { log: [], warn: [], err: [] };
    const deps = {
      env: {
        ...process.env,
        HDC_VAULT_PASSPHRASE: "pw",
        HDC_SECRET_BACKEND: "auto",
        HDC_BW_EXECUTABLE: FAKE_BW,
        HDC_VAULTWARDEN_URL: "https://vault.example.test",
        HDC_VAULTWARDEN_EMAIL: "ops@example.test",
        HDC_VAULTWARDEN_ORGANIZATION_ID: ORG_ID,
        HDC_VAULTWARDEN_COLLECTION_ID: COLL_ID,
        FAKE_BW_VAULT: vaultFile,
        FAKE_BW_ARGV_LOG: argvLog,
      },
      log: (...a) => capture.log.push(a.join(" ")),
      error: (...a) => capture.err.push(a.join(" ")),
      warn: (...a) => capture.warn.push(a.join(" ")),
      defaultVaultPath: () => vaultPath,
      existsSync: () => true,
      readLineQuestion: async () => "",
      spawnSync,
    };
    const access = createVaultAccess(vaultDepsFromCli(deps));
    const secrets = await access.readSecrets({ createIfMissing: false });
    expect(secrets.HDC_OK).toBe("ok-secret");
    expect(secrets.HDC_DUP).toBeUndefined();
    expect(capture.warn.join("\n")).toMatch(/HDC_DUP is ambiguous/);
    expect(capture.warn.join("\n")).not.toMatch(/using local vault/);
    await expect(access.getSecret("HDC_DUP", { optional: true })).rejects.toThrow(/ambiguous/);
    await expect(access.getSecret("HDC_OK")).resolves.toBe("ok-secret");
    await expect(access.setSecret("HDC_DUP", "created-again")).rejects.toThrow(/ambiguous/);
    expect(storedItems().filter((it) => it.fields?.some((f) => f.value === "HDC_DUP")).length).toBe(2);
    expect(JSON.stringify(storedItems())).not.toContain("created-again");
  });

  it("list and --check warn about hidden, spaced, and repeated ENV_NAME fields", async () => {
    writeVaultFile([
      loginItem({
        id: "item-hidden",
        name: "Hidden field item",
        fields: [{ name: "ENV_NAME", value: "HDC_HIDDEN", type: 1 }],
        login: { username: "x", password: "hidden-secret", totp: null, uris: [] },
      }),
      loginItem({
        id: "item-spaced",
        name: "Spaced field item",
        fields: [{ name: "ENV_NAME", value: " HDC_SPACED ", type: 0 }],
        login: { username: "x", password: "spaced-secret", totp: null, uris: [] },
      }),
      loginItem({
        id: "item-two",
        name: "Two fields item",
        fields: [
          { name: "ENV_NAME", value: "HDC_TWO_A", type: 0 },
          { name: "ENV_NAME", value: "HDC_TWO_B", type: 0 },
        ],
        login: { username: "x", password: "two-secret", totp: null, uris: [] },
      }),
    ]);
    const vaultPath = join(root, "hdc-vault.enc");
    writeVault(vaultPath, "pw", { HDC_VAULTWARDEN_MASTER_PASSWORD: "master-pass" });
    const capture = { logLines: [], errorLines: [], warnLines: [] };
    const deps = createMemoryCliDeps({
      root,
      capture,
      defaultVaultPath: () => vaultPath,
      envVars: {
        HDC_VAULT_PASSPHRASE: "pw",
        HDC_SECRET_BACKEND: "vaultwarden",
        HDC_BW_EXECUTABLE: FAKE_BW,
        HDC_VAULTWARDEN_URL: "https://vault.example.test",
        HDC_VAULTWARDEN_EMAIL: "ops@example.test",
        HDC_VAULTWARDEN_ORGANIZATION_ID: ORG_ID,
        HDC_VAULTWARDEN_COLLECTION_ID: COLL_ID,
        FAKE_BW_VAULT: vaultFile,
        FAKE_BW_ARGV_LOG: argvLog,
      },
    });
    expect(await runCli(["secrets", "list"], deps)).toBe(0);
    const listWarn = capture.warnLines.join("\n");
    expect(listWarn).toMatch(/Hidden field item/);
    expect(listWarn).toMatch(/hidden ENV_NAME/);
    expect(listWarn).toMatch(/Spaced field item/);
    expect(listWarn).toMatch(/leading or trailing spaces/);
    expect(listWarn).toMatch(/Two fields item/);
    expect(listWarn).toMatch(/2 ENV_NAME fields/);
    expect(listWarn).not.toMatch(/hidden-secret|spaced-secret|two-secret/);
    expect(bwGetPassword(makeDeps(), "sess", "HDC_HIDDEN")).toBeNull();
    expect(bwGetPassword(makeDeps(), "sess", "HDC_SPACED")).toBeNull();

    capture.warnLines.length = 0;
    expect(await runCli(["secrets", "list", "--check", "HDC_TWO_A"], deps)).toBe(0);
    expect(capture.warnLines.join("\n")).toMatch(/Two fields item/);
  });

  it("secrets list reports a clear error when Vaultwarden unlock fails", async () => {
    writeVaultFile([]);
    const vaultPath = join(root, "hdc-vault.enc");
    writeVault(vaultPath, "pw", { HDC_VAULTWARDEN_MASTER_PASSWORD: "master-pass" });
    const capture = { logLines: [], errorLines: [], warnLines: [] };
    const deps = createMemoryCliDeps({
      root,
      capture,
      defaultVaultPath: () => vaultPath,
      envVars: {
        HDC_VAULT_PASSPHRASE: "pw",
        HDC_SECRET_BACKEND: "vaultwarden",
        HDC_BW_EXECUTABLE: FAKE_BW,
        HDC_VAULTWARDEN_URL: "https://vault.example.test",
        HDC_VAULTWARDEN_EMAIL: "ops@example.test",
        HDC_VAULTWARDEN_ORGANIZATION_ID: ORG_ID,
        HDC_VAULTWARDEN_COLLECTION_ID: COLL_ID,
        FAKE_BW_VAULT: vaultFile,
        FAKE_BW_ARGV_LOG: argvLog,
        FAKE_BW_LOCKED: "1",
      },
    });
    expect(await runCli(["secrets", "list"], deps)).toBe(1);
    expect(capture.errorLines.join("\n")).toMatch(/^secrets list:/);
    expect(capture.logLines.join("\n")).not.toMatch(/local bootstrap/);
  });

  it("sync-uris finds a renamed item by ENV_NAME and leaves hand-set URLs unless --force", async () => {
    const uriMap = buildAllVaultKeyUris(repoRoot());
    const key = [...uriMap.keys()].find((k) => (uriMap.get(k) ?? []).length > 0);
    expect(key).toBeTruthy();
    const desired = uriMap.get(key);
    writeVaultFile([
      loginItem({
        id: "item-renamed",
        name: "Readable renamed item",
        fields: [{ name: "ENV_NAME", value: key, type: 0 }],
        login: {
          username: "x",
          password: "renamed-secret",
          totp: null,
          uris: [{ uri: "https://owner-set.example.test", match: null }],
        },
      }),
    ]);
    const vaultPath = join(root, "hdc-vault.enc");
    writeVault(vaultPath, "pw", { HDC_VAULTWARDEN_MASTER_PASSWORD: "master-pass" });
    const deps = makeDeps({ HDC_VAULT_PASSPHRASE: "pw", HDC_SECRET_BACKEND: "vaultwarden" });
    deps.defaultVaultPath = () => vaultPath;
    deps.existsSync = () => true;
    const access = createVaultAccess(vaultDepsFromCli(deps));
    const vwCli = {
      env: deps.env,
      log: deps.log,
      error: deps.error,
      warn: deps.warn,
      readLineQuestion: deps.readLineQuestion,
      spawnSync,
    };
    const kept = await syncVaultKeyUris(access, vwCli, { keyFilter: key, publicRoot: repoRoot() });
    expect(kept.unchangedKeys).toContain(key);
    expect(storedItems()[0].login.uris).toEqual([{ uri: "https://owner-set.example.test", match: null }]);

    const forced = await syncVaultKeyUris(access, vwCli, {
      keyFilter: key,
      publicRoot: repoRoot(),
      force: true,
    });
    expect(forced.updatedKeys).toContain(key);
    expect(storedItems()[0].login.uris.map((u) => u.uri)).toEqual(desired);
  });

  it("reads a renamed login item and a renamed secure note without get password", () => {
    writeVaultFile([
      loginItem({
        id: "item-login-renamed",
        name: "Home Assistant token",
        fields: [{ name: "ENV_NAME", value: "HDC_HOMEPAGE_HA_TOKEN", type: 0 }],
        login: { username: "ha", password: "ha-login-secret", totp: null, uris: [] },
      }),
      {
        object: "item",
        id: "item-note-renamed",
        type: 2,
        name: "Audiobookshelf admin token",
        organizationId: ORG_ID,
        collectionIds: [COLL_ID],
        favorite: false,
        folderId: null,
        notes: "note-only-secret",
        deletedDate: null,
        login: null,
        secureNote: { type: 0 },
        fields: [{ name: "ENV_NAME", value: "HDC_HOMEPAGE_AUDIOBOOKSHELF_TOKEN", type: 0 }],
      },
    ]);
    const deps = makeDeps({ FAKE_BW_STRIP_LIST_SECRETS: "1" });
    expect(bwGetPassword(deps, "sess", "HDC_HOMEPAGE_HA_TOKEN")).toBe("ha-login-secret");
    clearBwSessionProcessCache();
    expect(bwGetPassword(makeDeps({ FAKE_BW_STRIP_LIST_SECRETS: "1" }), "sess", "HDC_HOMEPAGE_AUDIOBOOKSHELF_TOKEN")).toBe(
      "note-only-secret",
    );
    const calls = argvLines().map((args) => args.join(" "));
    expect(calls.some((line) => line.startsWith("get password"))).toBe(false);
    expect(calls.some((line) => line === "get item item-note-renamed")).toBe(true);
  });

  it("does not read a secret that lives only in a custom field", () => {
    writeVaultFile([
      loginItem({
        id: "item-field-secret",
        name: "Custom field token",
        fields: [
          { name: "ENV_NAME", value: "HDC_FIELD_ONLY", type: 0 },
          { name: "TOKEN", value: "field-secret", type: 1 },
        ],
        login: { username: "x", password: "", totp: null, uris: [] },
        notes: null,
      }),
    ]);
    expect(bwGetPassword(makeDeps(), "sess", "HDC_FIELD_ONLY")).toBeNull();
  });

  it("ignores a trashed duplicate when the live item has the same ENV_NAME", () => {
    writeVaultFile([
      loginItem({
        id: "item-trashed-dup",
        name: "Old homepage token",
        deletedDate: "2026-01-01T00:00:00.000Z",
        fields: [{ name: "ENV_NAME", value: "HDC_HOMEPAGE_HA_TOKEN", type: 0 }],
        login: { username: "x", password: "trashed-secret", totp: null, uris: [] },
      }),
      loginItem({
        id: "item-live-dup",
        name: "Homepage HA token",
        fields: [{ name: "ENV_NAME", value: "HDC_HOMEPAGE_HA_TOKEN", type: 0 }],
        login: { username: "x", password: "live-secret", totp: null, uris: [] },
      }),
    ]);
    expect(bwGetPassword(makeDeps(), "sess", "HDC_HOMEPAGE_HA_TOKEN")).toBe("live-secret");
  });

  it("getSecret does not fall back to the local vault when a renamed note resolves", async () => {
    writeVaultFile([
      {
        object: "item",
        id: "item-note-live",
        type: 2,
        name: "Audiobookshelf admin token",
        organizationId: ORG_ID,
        collectionIds: [COLL_ID],
        notes: "vaultwarden-note",
        deletedDate: null,
        login: null,
        fields: [{ name: "ENV_NAME", value: "HDC_HOMEPAGE_AUDIOBOOKSHELF_TOKEN", type: 0 }],
      },
    ]);
    const vaultPath = join(root, "hdc-vault.enc");
    writeVault(vaultPath, "pw", {
      HDC_VAULTWARDEN_MASTER_PASSWORD: "master-pass",
      HDC_HOMEPAGE_AUDIOBOOKSHELF_TOKEN: "local-should-not-win",
    });
    const deps = makeDeps({
      HDC_VAULT_PASSPHRASE: "pw",
      HDC_SECRET_BACKEND: "auto",
      FAKE_BW_STRIP_LIST_SECRETS: "1",
    });
    deps.defaultVaultPath = () => vaultPath;
    deps.existsSync = () => true;
    const access = createVaultAccess(vaultDepsFromCli(deps));
    await expect(access.getSecret("HDC_HOMEPAGE_AUDIOBOOKSHELF_TOKEN")).resolves.toBe("vaultwarden-note");
    expect(deps._capture.warn.join("\n")).not.toMatch(/using local vault/);
    expect(argvLines().some((args) => args[0] === "get" && args[1] === "password")).toBe(false);
  });
});
