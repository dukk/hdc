import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readVault, writeVault } from "../vault.mjs";
import {
  clearVaultPassphraseProcessCache,
  createVaultAccess,
  vaultDepsFromCli,
} from "./vault-access.mjs";
import { clearBwSessionProcessCache } from "./vaultwarden-cli.mjs";

const ORG_ID = "org-1111-aaaa-bbbb-cccc";
const COLL_ID = "coll-2222-dddd-eeee-ffff";
const FAKE_BW = join(dirname(fileURLToPath(import.meta.url)), "..", "test", "fake-bw.mjs");
const NEW_VALUE = "rotate-new-secret-aaa";
const OLD_VALUE = "rotate-old-secret-bbb";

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
      password: OLD_VALUE,
      totp: null,
      uris: [],
      passwordHistory: [],
    },
    fields: [],
    ...extra,
  };
}

describe("confirmed secret save and full delete", () => {
  let root = "";
  let vaultFile = "";
  let argvLog = "";
  let localVault = "";

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "hdc-confirmed-"));
    vaultFile = join(root, "vault.json");
    argvLog = join(root, "argv.log");
    localVault = join(root, "hdc-vault.enc");
    writeFileSync(argvLog, "");
    writeVault(localVault, "pw", { HDC_VAULTWARDEN_MASTER_PASSWORD: "master-pass" });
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
   */
  function writeBwVault(items) {
    writeFileSync(
      vaultFile,
      JSON.stringify(
        {
          nextId: 100,
          organizations: [{ id: ORG_ID, name: "HDC" }],
          collections: [{ id: COLL_ID, name: "HDC", organizationId: ORG_ID }],
          items,
        },
        null,
        2,
      ),
    );
  }

  function storedItems() {
    return JSON.parse(readFileSync(vaultFile, "utf8")).items ?? [];
  }

  function localSecrets() {
    return readVault(localVault, "pw");
  }

  /**
   * @param {Record<string, string>} [envExtra]
   */
  function makeAccess(envExtra = {}) {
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
        ...envExtra,
      },
      log: (...a) => capture.log.push(a.join(" ")),
      error: (...a) => capture.err.push(a.join(" ")),
      warn: (...a) => capture.warn.push(a.join(" ")),
      defaultVaultPath: () => localVault,
      existsSync,
      readLineQuestion: async () => "",
      spawnSync,
    };
    return { access: createVaultAccess(vaultDepsFromCli(deps)), capture, deps };
  }

  function assertNoSecretLeak(text) {
    expect(text).not.toContain(NEW_VALUE);
    expect(text).not.toContain(OLD_VALUE);
    expect(text).not.toContain("stored-different-value");
  }

  it("rejects a failed create of a missing key and does not save locally", async () => {
    writeBwVault([]);
    const { access, capture } = makeAccess({ FAKE_BW_CREATE_FAIL: "1" });
    await expect(access.setSecretConfirmed("HDC_ROTATE", NEW_VALUE)).rejects.toThrow(
      /setSecretConfirmed: HDC_ROTATE/,
    );
    expect(storedItems()).toEqual([]);
    expect(localSecrets().HDC_ROTATE).toBeUndefined();
    assertNoSecretLeak(capture.warn.join("\n"));
    assertNoSecretLeak(capture.log.join("\n"));
    assertNoSecretLeak(readFileSync(argvLog, "utf8"));
    await expect(access.setSecretConfirmed("HDC_ROTATE", NEW_VALUE)).rejects.toSatisfy((err) => {
      assertNoSecretLeak(String(err));
      return true;
    });
  });

  it("setSecret does not fall back to the local vault when a Vaultwarden edit fails", async () => {
    writeBwVault([loginItem({ id: "item-rotate", name: "HDC_ROTATE" })]);
    writeVault(localVault, "pw", {
      HDC_VAULTWARDEN_MASTER_PASSWORD: "master-pass",
      HDC_ROTATE: OLD_VALUE,
    });
    const { access, capture } = makeAccess({ FAKE_BW_EDIT_FAIL: "1" });
    await expect(access.setSecret("HDC_ROTATE", NEW_VALUE)).rejects.toThrow(/bw edit item failed/);
    expect(storedItems()[0].login.password).toBe(OLD_VALUE);
    expect(localSecrets().HDC_ROTATE).toBe(OLD_VALUE);
    expect(capture.warn.join("\n")).not.toMatch(/using local vault|saving .* to local vault/);
  });

  it("rejects a failed edit of an existing key and leaves both copies unchanged", async () => {
    writeBwVault([loginItem({ id: "item-rotate", name: "HDC_ROTATE" })]);
    writeVault(localVault, "pw", {
      HDC_VAULTWARDEN_MASTER_PASSWORD: "master-pass",
      HDC_ROTATE: OLD_VALUE,
    });
    const { access, capture } = makeAccess({ FAKE_BW_EDIT_FAIL: "1" });
    await expect(access.setSecretConfirmed("HDC_ROTATE", NEW_VALUE)).rejects.toThrow(
      /setSecretConfirmed: HDC_ROTATE/,
    );
    expect(storedItems()[0].login.password).toBe(OLD_VALUE);
    expect(localSecrets().HDC_ROTATE).toBe(OLD_VALUE);
    assertNoSecretLeak(capture.warn.join("\n"));
    assertNoSecretLeak(readFileSync(argvLog, "utf8"));
  });

  it("rejects a create that reports success but stores a different value", async () => {
    writeBwVault([]);
    const { access, capture } = makeAccess({ FAKE_BW_CREATE_WRONG_VALUE: "1" });
    await expect(access.setSecretConfirmed("HDC_ROTATE", NEW_VALUE)).rejects.toThrow(
      /readback for HDC_ROTATE did not match/,
    );
    expect(storedItems()[0].login.password).toBe("stored-different-value");
    expect(localSecrets().HDC_ROTATE).toBeUndefined();
    assertNoSecretLeak(capture.warn.join("\n"));
    assertNoSecretLeak(readFileSync(argvLog, "utf8"));
  });

  it("rejects an ambiguous key without writing a new item", async () => {
    writeBwVault([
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
    const { access } = makeAccess();
    await expect(access.setSecretConfirmed("HDC_DUP", NEW_VALUE)).rejects.toThrow(/ambiguous/);
    expect(storedItems()).toHaveLength(2);
    expect(JSON.stringify(storedItems())).not.toContain(NEW_VALUE);
    expect(localSecrets().HDC_DUP).toBeUndefined();
  });

  it("writes and re-reads the local vault when the backend is local", async () => {
    const { access } = makeAccess({ HDC_SECRET_BACKEND: "local" });
    await access.setSecretConfirmed("HDC_ROTATE", NEW_VALUE);
    expect(localSecrets().HDC_ROTATE).toBe(NEW_VALUE);
    await expect(access.getSecret("HDC_ROTATE")).resolves.toBe(NEW_VALUE);
  });

  it("confirms a Vaultwarden write and updates the local copy", async () => {
    writeBwVault([]);
    const { access } = makeAccess();
    await access.setSecretConfirmed("HDC_ROTATE", NEW_VALUE);
    expect(storedItems()[0].login.password).toBe(NEW_VALUE);
    expect(localSecrets().HDC_ROTATE).toBe(NEW_VALUE);
    assertNoSecretLeak(readFileSync(argvLog, "utf8"));
  });

  it("includeLocal removes the Vaultwarden item and the local copy in auto mode", async () => {
    writeBwVault([]);
    const { access } = makeAccess();
    await access.setSecretConfirmed("HDC_ROTATE", NEW_VALUE);

    const kept = await access.deleteSecret("HDC_ROTATE");
    expect(kept).toBe(true);
    expect(storedItems().every((it) => it.deletedDate)).toBe(true);
    expect(localSecrets().HDC_ROTATE).toBe(NEW_VALUE);
    await expect(access.getSecret("HDC_ROTATE", { optional: true })).resolves.toBe(NEW_VALUE);

    await access.setSecretConfirmed("HDC_ROTATE", NEW_VALUE);
    const removed = await access.deleteSecret("HDC_ROTATE", { includeLocal: true });
    expect(removed).toEqual({ vaultwarden: true, local: true });
    expect(localSecrets().HDC_ROTATE).toBeUndefined();
    await expect(access.getSecret("HDC_ROTATE", { optional: true })).resolves.toBe("");
  });
});
