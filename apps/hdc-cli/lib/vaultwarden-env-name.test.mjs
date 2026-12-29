import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "./cli-app.mjs";
import { createMemoryCliDeps } from "../test/memory-cli-deps.mjs";
import { writeVault } from "../vault.mjs";
import { clearVaultPassphraseProcessCache } from "./vault-access.mjs";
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
});
