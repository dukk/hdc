import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "./cli-app.mjs";
import { createMemoryCliDeps } from "../test/memory-cli-deps.mjs";
import { writeVault } from "../vault.mjs";
import {
  clearVaultPassphraseProcessCache,
} from "./vault-access.mjs";
import { clearBwSessionProcessCache } from "./vaultwarden-cli.mjs";
import { readSecretsBaseline } from "./secrets-baseline.mjs";
import {
  classifySecretReferences,
  collectSecretReferences,
} from "./secrets-references.mjs";

const ORG_ID = "org-1111-aaaa-bbbb-cccc";
const COLL_ID = "coll-2222-dddd-eeee-ffff";
const FAKE_BW = join(dirname(fileURLToPath(import.meta.url)), "..", "test", "fake-bw.mjs");
const SECRET = "baseline-secret-value-do-not-print";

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
      username: "vault-user-do-not-print",
      password: SECRET,
      totp: null,
      uris: [],
      passwordHistory: [],
    },
    fields: [],
    ...extra,
  };
}

/**
 * Copy JSON sidecars an example config includes, keeping the example file names.
 * @param {string} clumpDir
 * @param {string} dest
 */
function copyExampleIncludes(clumpDir, dest) {
  for (const name of readdirSync(clumpDir)) {
    const from = join(clumpDir, name);
    if (name === "config.example.json" || name === "manifest.json" || name === "config.json") continue;
    if (name.endsWith(".json") || name === "zones" || name === "deployments" || name === "monitors" || name === "monitors-public" || name === "status_pages" || name === "domains" || name === "realms" || name === "entra" || name === "compute") {
      cpSync(from, join(dest, name), { recursive: true });
    }
  }
}

describe("secrets baseline and references check", () => {
  let root = "";
  let vaultFile = "";
  let argvLog = "";
  let privateRoot = "";

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "hdc-secrets-baseline-"));
    vaultFile = join(root, "bw-vault.json");
    argvLog = join(root, "argv.log");
    privateRoot = join(root, "hdc-private");
    writeFileSync(argvLog, "");
    mkdirSync(privateRoot, { recursive: true });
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
    clearBwSessionProcessCache();
  }

  /**
   * @param {Record<string, string>} [envExtra]
   */
  function makeDeps(envExtra = {}) {
    const capture = { logLines: [], errorLines: [], warnLines: [] };
    const vaultPath = join(root, "hdc-vault.enc");
    writeVault(vaultPath, "pw", {
      HDC_VAULTWARDEN_MASTER_PASSWORD: "master-pass",
    });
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
        HDC_PRIVATE_ROOT: privateRoot,
        HDC_CLUMPS_ROOT: join(root, "clumps"),
        FAKE_BW_VAULT: vaultFile,
        FAKE_BW_ARGV_LOG: argvLog,
        ...envExtra,
      },
    });
    return { deps, capture };
  }

  function outputOf(capture) {
    return [...capture.logLines, ...capture.errorLines, ...capture.warnLines].join("\n");
  }

  function assertNoSecrets(text) {
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("vault-user-do-not-print");
    expect(text).not.toContain("item-renamed");
    expect(text).not.toContain("item-swap");
    expect(text).not.toContain("plaintext-config-secret");
  }

  function unlockCount() {
    return readFileSync(argvLog, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((args) => args[0] === "unlock").length;
  }

  it("reads the default --check list from vault items, not from config needs", async () => {
    writeBwVault([
      loginItem({ id: "item-nod", name: "Nod (nod-a)" }),
      loginItem({
        id: "item-renamed",
        name: "HDC_BASELINE_KEY",
      }),
    ]);
    const { deps, capture } = makeDeps();
    expect(await runCli(["secrets", "list", "--check"], deps)).toBe(0);
    const out = outputOf(capture);
    expect(out).toContain("Nod (nod-a)");
    expect(out).toContain("HDC_BASELINE_KEY");
    expect(out).not.toContain(SECRET);
  });

  it("writes a baseline without values, ids, or usernames and refuses overwrite", async () => {
    writeBwVault([loginItem({ id: "item-renamed", name: "HDC_BASELINE_KEY" })]);
    const dir = join(root, "My Files");
    mkdirSync(dir);
    const baselinePath = join(dir, "secrets baseline.json");
    const { deps, capture } = makeDeps();
    expect(await runCli(["secrets", "list", "--write-baseline", baselinePath], deps)).toBe(0);
    const body = readFileSync(baselinePath, "utf8");
    const parsed = JSON.parse(body);
    expect(parsed.format).toBe("hdc-secrets-baseline");
    expect(parsed.version).toBe(1);
    expect(parsed.written_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(parsed.vault_host).toBe("vault.example.test");
    expect(parsed.salt).toMatch(/^[0-9a-f]+$/);
    expect(parsed.keys.some((row) => row.name === "HDC_BASELINE_KEY")).toBe(true);
    expect(parsed.keys.every((row) => /^[0-9a-f]{64}$/.test(row.item))).toBe(true);
    assertNoSecrets(body);
    assertNoSecrets(outputOf(capture));
    expect(body).not.toContain("item-renamed");

    capture.errorLines.length = 0;
    expect(await runCli(["secrets", "list", "--write-baseline", baselinePath], deps)).toBe(1);
    expect(capture.errorLines.join("\n")).toMatch(/already exists/);
    expect(await runCli(["secrets", "list", "--write-baseline", baselinePath, "--force"], deps)).toBe(0);
  });

  it("catches a rename that drops the old name and has no ENV_NAME field", async () => {
    writeBwVault([loginItem({ id: "item-renamed", name: "HDC_BASELINE_KEY" })]);
    const baselinePath = join(root, "baseline.json");
    const first = makeDeps();
    expect(await runCli(["secrets", "list", "--write-baseline", baselinePath], first.deps)).toBe(0);

    writeBwVault([loginItem({ id: "item-renamed", name: "Proxmox token" })]);
    const second = makeDeps();
    expect(await runCli(["secrets", "list", "--check", "--baseline", baselinePath], second.deps)).toBe(1);
    const out = outputOf(second.capture);
    expect(out).toMatch(/HDC_BASELINE_KEY\tmissing/);
    assertNoSecrets(out);
  });

  it("passes a rename when ENV_NAME still holds the key", async () => {
    writeBwVault([loginItem({ id: "item-renamed", name: "HDC_BASELINE_KEY" })]);
    const baselinePath = join(root, "baseline.json");
    const first = makeDeps();
    expect(await runCli(["secrets", "list", "--write-baseline", baselinePath], first.deps)).toBe(0);

    writeBwVault([
      loginItem({
        id: "item-renamed",
        name: "Proxmox token",
        fields: [{ name: "ENV_NAME", value: "HDC_BASELINE_KEY", type: 0 }],
      }),
    ]);
    writeFileSync(argvLog, "");
    const second = makeDeps();
    expect(await runCli(["secrets", "list", "--check", "--baseline", baselinePath], second.deps)).toBe(0);
    const out = outputOf(second.capture);
    expect(out).toMatch(/HDC_BASELINE_KEY\tok/);
    assertNoSecrets(out);
    expect(unlockCount()).toBe(1);
  });

  it("reports two items with the same ENV_NAME as ambiguous", async () => {
    writeBwVault([
      loginItem({
        id: "item-a",
        name: "Token A",
        fields: [{ name: "ENV_NAME", value: "HDC_BASELINE_KEY", type: 0 }],
      }),
      loginItem({
        id: "item-b",
        name: "Token B",
        fields: [{ name: "ENV_NAME", value: "HDC_BASELINE_KEY", type: 0 }],
      }),
    ]);
    const baselinePath = join(root, "baseline.json");
    writeFileSync(
      baselinePath,
      `${JSON.stringify(
        {
          format: "hdc-secrets-baseline",
          version: 1,
          written_at: "2026-12-29T00:00:00.000Z",
          vault_host: "vault.example.test",
          store: "vaultwarden",
          salt: "0123456789abcdef0123456789abcdef",
          keys: [{ name: "HDC_BASELINE_KEY", item: "a".repeat(64), store: "vaultwarden" }],
        },
        null,
        2,
      )}\n`,
    );
    const { deps, capture } = makeDeps();
    expect(await runCli(["secrets", "list", "--check", "--baseline", baselinePath], deps)).toBe(1);
    expect(outputOf(capture)).toMatch(/HDC_BASELINE_KEY\tambiguous/);
    assertNoSecrets(outputOf(capture));
  });

  it("catches an item swapped for another item with the same name", async () => {
    writeBwVault([loginItem({ id: "item-renamed", name: "HDC_BASELINE_KEY" })]);
    const baselinePath = join(root, "baseline.json");
    const first = makeDeps();
    expect(await runCli(["secrets", "list", "--write-baseline", baselinePath], first.deps)).toBe(0);

    writeBwVault([loginItem({ id: "item-swap", name: "HDC_BASELINE_KEY" })]);
    const second = makeDeps();
    expect(await runCli(["secrets", "list", "--check", "--baseline", baselinePath], second.deps)).toBe(1);
    expect(outputOf(second.capture)).toMatch(/HDC_BASELINE_KEY\tchanged/);
    assertNoSecrets(outputOf(second.capture));
    assertNoSecrets(readFileSync(baselinePath, "utf8"));
  });

  it("records an item that is already empty and does not fail the first check", async () => {
    writeBwVault([
      loginItem({
        id: "item-renamed",
        name: "HDC_BASELINE_KEY",
        login: { username: "vault-user-do-not-print", password: "", totp: null, uris: [] },
        notes: null,
      }),
    ]);
    const baselinePath = join(root, "baseline.json");
    const first = makeDeps();
    expect(await runCli(["secrets", "list", "--write-baseline", baselinePath], first.deps)).toBe(0);
    expect(outputOf(first.capture)).toContain("already empty at baseline");
    expect(outputOf(first.capture)).toContain("HDC_BASELINE_KEY");
    const written = JSON.parse(readFileSync(baselinePath, "utf8"));
    expect(written.keys.find((row) => row.name === "HDC_BASELINE_KEY").empty).toBe(true);
    expect(JSON.stringify(written)).not.toContain(SECRET);
    const second = makeDeps();
    expect(await runCli(["secrets", "list", "--check", "--baseline", baselinePath], second.deps)).toBe(0);
    expect(outputOf(second.capture)).toMatch(/HDC_BASELINE_KEY\tempty since baseline/);
    assertNoSecrets(outputOf(second.capture));
  });

  it("fails when a value that was present becomes empty", async () => {
    writeBwVault([loginItem({ id: "item-renamed", name: "HDC_BASELINE_KEY" })]);
    const baselinePath = join(root, "baseline.json");
    const first = makeDeps();
    expect(await runCli(["secrets", "list", "--write-baseline", baselinePath], first.deps)).toBe(0);
    writeBwVault([
      loginItem({
        id: "item-renamed",
        name: "HDC_BASELINE_KEY",
        login: { username: "vault-user-do-not-print", password: "", totp: null, uris: [] },
        notes: null,
      }),
    ]);
    const second = makeDeps();
    expect(await runCli(["secrets", "list", "--check", "--baseline", baselinePath], second.deps)).toBe(1);
    expect(outputOf(second.capture)).toMatch(/HDC_BASELINE_KEY\tempty/);
    expect(outputOf(second.capture)).not.toMatch(/empty since baseline/);
    assertNoSecrets(outputOf(second.capture));
  });

  it("refuses to write or check a baseline with zero keys", async () => {
    const baselinePath = join(root, "baseline.json");
    const first = makeDeps({ HDC_SECRET_BACKEND: "local" });
    writeVault(join(root, "hdc-vault.enc"), "pw", {});
    expect(await runCli(["secrets", "list", "--write-baseline", baselinePath], first.deps)).toBe(1);
    expect(outputOf(first.capture)).toMatch(/zero keys/);
    writeFileSync(
      baselinePath,
      `${JSON.stringify(
        {
          format: "hdc-secrets-baseline",
          version: 1,
          written_at: "2026-12-29T00:00:00.000Z",
          vault_host: "vault.example.test",
          store: "vaultwarden",
          salt: "0123456789abcdef0123456789abcdef",
          keys: [],
        },
        null,
        2,
      )}\n`,
    );
    const second = makeDeps();
    expect(await runCli(["secrets", "list", "--check", "--baseline", baselinePath], second.deps)).toBe(1);
    expect(outputOf(second.capture)).toMatch(/zero keys/);
  });

  it("stops when the vault host or store differs from the baseline", async () => {
    writeBwVault([loginItem({ id: "item-renamed", name: "HDC_BASELINE_KEY" })]);
    const baselinePath = join(root, "baseline.json");
    const first = makeDeps();
    expect(await runCli(["secrets", "list", "--write-baseline", baselinePath], first.deps)).toBe(0);
    const second = makeDeps({ HDC_VAULTWARDEN_URL: "https://other-vault.example.test" });
    expect(await runCli(["secrets", "list", "--check", "--baseline", baselinePath], second.deps)).toBe(1);
    const out = outputOf(second.capture);
    expect(out).toMatch(/does not match current vault host/);
    expect(out).not.toMatch(/HDC_BASELINE_KEY\tchanged/);
    assertNoSecrets(out);
  });

  it("names the local store when Vaultwarden was expected", async () => {
    writeBwVault([loginItem({ id: "item-renamed", name: "HDC_BASELINE_KEY" })]);
    const baselinePath = join(root, "baseline.json");
    const first = makeDeps();
    expect(await runCli(["secrets", "list", "--write-baseline", baselinePath], first.deps)).toBe(0);
    const second = makeDeps({
      HDC_SECRET_BACKEND: "auto",
      HDC_VAULTWARDEN_URL: "https://vault.example.test",
      HDC_VAULTWARDEN_EMAIL: "",
    });
    expect(await runCli(["secrets", "list", "--check", "--baseline", baselinePath], second.deps)).toBe(1);
    const out = outputOf(second.capture);
    expect(out.split("\n")[0]).toMatch(/store: local \(Vaultwarden was expected but the backend resolved to local\)/);
    expect(out).toMatch(/Vaultwarden was expected but the backend resolved to local/);
    expect(out).toMatch(/does not match current vault host/);
    assertNoSecrets(out);
  });

  it("reads a CRLF baseline and reports new names without failing", async () => {
    writeBwVault([
      loginItem({ id: "item-renamed", name: "HDC_BASELINE_KEY" }),
      loginItem({ id: "item-new", name: "HDC_NEW_KEY" }),
    ]);
    const baselinePath = join(root, "baseline.json");
    const first = makeDeps();
    expect(await runCli(["secrets", "list", "--write-baseline", baselinePath], first.deps)).toBe(0);
    const written = readSecretsBaseline(baselinePath);
    const crlf = `${JSON.stringify({ ...written, keys: written.keys.filter((k) => k.name === "HDC_BASELINE_KEY") }, null, 2)}\n`.replace(
      /\n/g,
      "\r\n",
    );
    writeFileSync(baselinePath, crlf);
    const second = makeDeps();
    expect(await runCli(["secrets", "list", "--check", "--baseline", baselinePath], second.deps)).toBe(0);
    const out = outputOf(second.capture);
    expect(out).toContain("HDC_NEW_KEY");
    expect(out).toMatch(/information only/);
    assertNoSecrets(out);
  });

  it("fails when Vaultwarden cannot be listed and does not use the local copy", async () => {
    writeBwVault([loginItem({ id: "item-renamed", name: "HDC_BASELINE_KEY" })]);
    const baselinePath = join(root, "baseline.json");
    const first = makeDeps();
    expect(await runCli(["secrets", "list", "--write-baseline", baselinePath], first.deps)).toBe(0);

    clearBwSessionProcessCache();
    const second = makeDeps({ FAKE_BW_LIST_FAIL: "1" });
    expect(await runCli(["secrets", "list", "--check", "--baseline", baselinePath], second.deps)).toBe(1);
    const out = outputOf(second.capture);
    expect(out).toMatch(/failed validation|bw list items failed|Failed to list items/);
    expect(out).not.toMatch(/HDC_BASELINE_KEY\tok/);
    expect(out).not.toMatch(/store=local/);
    assertNoSecrets(out);
  });

  /**
   * @param {string} configBody
   * @param {string} [literal]
   */
  function writeFixtureClump(configBody, literal = "HDC_CODE_LITERAL") {
    const clump = join(root, "clumps", "services", "demo");
    mkdirSync(join(clump, "lib"), { recursive: true });
    writeFileSync(
      join(clump, "manifest.json"),
      JSON.stringify({ id: "demo", title: "Demo", verbs: {} }),
    );
    writeFileSync(
      join(clump, "lib", "keys.mjs"),
      `export function demoPasswordVaultKey(cfg) {\n  return typeof cfg.password_vault_key === "string" ? cfg.password_vault_key : "${literal}";\n}\nexport const NOTE = "${literal}";\n`,
    );
    const cfgDir = join(privateRoot, "clumps", "services", "demo");
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(join(cfgDir, "config.json"), configBody);
  }

  it("reports a missing config-only key as undecided for an enabled deployment", async () => {
    writeBwVault([loginItem({ id: "item-renamed", name: "HDC_PRESENT_KEY" })]);
    writeFixtureClump(
      JSON.stringify(
        {
          deployments: [
            {
              enabled: true,
              system_id: "demo-a",
              password_vault_key: "HDC_CONFIG_ONLY_KEY",
              password: "plaintext-config-secret",
            },
          ],
        },
        null,
        2,
      ),
    );
    const { deps, capture } = makeDeps();
    expect(await runCli(["secrets", "list", "--check", "--references"], deps)).toBe(0);
    const out = outputOf(capture);
    expect(out).toContain("missing config vault keys named by an enabled deployment:");
    expect(out).toContain("HDC_CONFIG_ONLY_KEY");
    expect(out).toContain("password_vault_key");
    expect(out).toMatch(/config vault-key\(s\) are missing; a person should look at them/);
    expect(out).toContain("plaintext secret fields");
    expect(out).toContain("password");
    expect(out).toContain("references: missing required");
    expect(out.indexOf("missing but required:")).toBeLessThan(out.indexOf("found:"));
    expect(out).toMatch(/lxcRootPasswordVaultKey/);
    expect(out).toMatch(/defaultLxcRootPasswordVaultKey/);
    expect(out).not.toMatch(/there is no .*HDC_LXC_ROOT_PASSWORD/);
    expect(out).toMatch(/helpers not in the table/);
    expect(out).toContain("demo demoPasswordVaultKey");
    assertNoSecrets(out);
  });

  it("scans the real hdc-clumps tree with example configs when that tree is present", async () => {
    const clumpsRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "hdc-clumps");
    if (!existsSync(clumpsRoot)) return;
    const scratch = join(root, "example-private");
    mkdirSync(scratch, { recursive: true });
    for (const tier of ["clients", "infrastructure", "services"]) {
      const tierDir = join(clumpsRoot, tier);
      if (!existsSync(tierDir)) continue;
      for (const name of readdirSync(tierDir)) {
        const clumpDir = join(tierDir, name);
        const example = join(clumpDir, "config.example.json");
        if (!existsSync(example)) continue;
        const dest = join(scratch, "clumps", tier, name);
        mkdirSync(dest, { recursive: true });
        cpSync(example, join(dest, "config.json"));
        copyExampleIncludes(clumpDir, dest);
        // Public uptime-kuma example names include files that are not in hdc-clumps.
        if (name === "uptime-kuma") {
          mkdirSync(join(dest, "monitors-public"), { recursive: true });
          mkdirSync(join(dest, "status_pages"), { recursive: true });
          for (const rel of [
            "monitors-public/immich.json",
            "monitors-public/vaultwarden.json",
            "status_pages/public-edge.json",
          ]) {
            if (!existsSync(join(dest, rel))) writeFileSync(join(dest, rel), "{}\n");
          }
        }
      }
    }
    const collected = await collectSecretReferences({
      publicRoot: join(dirname(fileURLToPath(import.meta.url)), "..", "..", ".."),
      env: {
        ...process.env,
        HDC_CLUMPS_ROOT: clumpsRoot,
        HDC_PRIVATE_ROOT: scratch,
      },
    });
    expect(collected.errors).toEqual([]);
    for (const ref of collected.references) {
      expect(ref.key).not.toMatch(/OBJECT|UNDEFINED|NULL/);
    }
    const classified = classifySecretReferences(collected.references, []);
    expect(classified.missingRequired.length).toBeGreaterThan(0);
    for (const row of classified.missingRequired) {
      expect(row.reason.trim().length).toBeGreaterThan(0);
    }
    expect(classified.missingConfig.some((row) => row.key === "HDC_BIND_TSIG_KEY")).toBe(true);
    expect(collected.configGaps).toContain(
      "postfix-relay: config is missing proxmox.lxc.password_vault_key",
    );
    const hdcUser = collected.references.filter((ref) => ref.key.startsWith("HDC_USER_HDC_PASSWORD_"));
    expect(hdcUser.length).toBeGreaterThan(0);
    expect(hdcUser.every((ref) => ref.need !== "required" || ref.demotesRequired)).toBe(true);
    const lxc = collected.references.filter((ref) => ref.key.startsWith("HDC_LXC_ROOT_PASSWORD_"));
    expect(lxc.some((ref) => ref.key === "HDC_LXC_ROOT_PASSWORD_PI_HOLE_A" || ref.source === "helper")).toBe(true);
  });

  it("treats a broken config file as an error", async () => {
    writeBwVault([loginItem({ id: "item-renamed", name: "HDC_PRESENT_KEY" })]);
    writeFixtureClump("{ this is not json");
    const { deps, capture } = makeDeps();
    expect(await runCli(["secrets", "list", "--check", "--references"], deps)).toBe(1);
    const out = outputOf(capture);
    expect(out).toMatch(/config failed to load|failed to load/);
    assertNoSecrets(out);
  });

  it("follows $hdc.include and does not fail for a missing optional deployment key", async () => {
    writeBwVault([loginItem({ id: "item-renamed", name: "HDC_INCLUDED_KEY" })]);
    const cfgDir = join(privateRoot, "clumps", "services", "demo");
    writeFixtureClump(
      JSON.stringify(
        {
          deployments: [{ "$hdc.include": "deployments/a.json" }],
        },
        null,
        2,
      ),
    );
    mkdirSync(join(cfgDir, "deployments"), { recursive: true });
    writeFileSync(
      join(cfgDir, "deployments", "a.json"),
      JSON.stringify({
        enabled: false,
        password_vault_key: "HDC_OPTIONAL_MISSING",
      }),
    );
    const { deps, capture } = makeDeps();
    expect(await runCli(["secrets", "list", "--check", "--references", "--verbose"], deps)).toBe(0);
    const out = outputOf(capture);
    expect(out).toContain("missing and known optional");
    expect(out).toContain("HDC_OPTIONAL_MISSING");
    expect(out).toContain("deployments");
    assertNoSecrets(out);
  });

  it("marks a required helper required when the config has no deployments array", async () => {
    const clumpsRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "hdc-clumps");
    if (!existsSync(clumpsRoot)) return;
    const scratch = join(root, "yacy-private");
    const dest = join(scratch, "clumps", "services", "yacy");
    mkdirSync(dest, { recursive: true });
    writeFileSync(
      join(dest, "config.json"),
      JSON.stringify({
        defaults: { yacy: { admin_password_vault_key: "HDC_YACY_ADMIN_PASSWORD" } },
      }),
    );
    const collected = await collectSecretReferences({
      publicRoot: join(dirname(fileURLToPath(import.meta.url)), "..", "..", ".."),
      env: { ...process.env, HDC_CLUMPS_ROOT: clumpsRoot, HDC_PRIVATE_ROOT: scratch },
    });
    const refs = collected.references.filter(
      (ref) => ref.key === "HDC_YACY_ADMIN_PASSWORD" && ref.source === "helper",
    );
    expect(refs.length).toBeGreaterThan(0);
    expect(refs.every((ref) => ref.need === "required")).toBe(true);
    expect(refs.some((ref) => /deployment is disabled/.test(ref.reason))).toBe(false);
  });

  it("marks a required helper optional when every deployment is disabled", async () => {
    const clumpsRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "hdc-clumps");
    if (!existsSync(clumpsRoot)) return;
    const scratch = join(root, "yacy-private-disabled");
    const dest = join(scratch, "clumps", "services", "yacy");
    mkdirSync(dest, { recursive: true });
    writeFileSync(
      join(dest, "config.json"),
      JSON.stringify({
        deployments: [
          { enabled: false, system_id: "yacy-a", yacy: {} },
          { enabled: false, system_id: "yacy-b", yacy: {} },
        ],
      }),
    );
    const collected = await collectSecretReferences({
      publicRoot: join(dirname(fileURLToPath(import.meta.url)), "..", "..", ".."),
      env: { ...process.env, HDC_CLUMPS_ROOT: clumpsRoot, HDC_PRIVATE_ROOT: scratch },
    });
    const refs = collected.references.filter(
      (ref) => ref.key === "HDC_YACY_ADMIN_PASSWORD" && ref.source === "helper",
    );
    expect(refs.length).toBeGreaterThan(0);
    expect(refs.every((ref) => ref.need === "optional")).toBe(true);
  });
});
