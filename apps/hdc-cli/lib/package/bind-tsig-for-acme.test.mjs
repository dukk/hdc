import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { repoRoot } from "../../paths.mjs";
import { resolveBindTsigForAcme } from "./bind-tsig-for-acme.mjs";

const VAULT_SECRET = Buffer.alloc(32, 7).toString("base64");
const CONFIG_SECRET = Buffer.alloc(32, 9).toString("base64");
const VAULT_KEY = "HDC_BIND_TSIG_KEY";

/**
 * @param {string | undefined} secret
 */
function writeBindConfig(secret) {
  const dir = join(process.env.HDC_PRIVATE_ROOT, "clumps", "services", "bind");
  mkdirSync(dir, { recursive: true });
  const bind = secret === undefined ? {} : { tsig_secret: secret };
  writeFileSync(join(dir, "config.json"), `${JSON.stringify({ schema_version: 2, bind, zones: [], deployments: [] })}\n`);
}

/**
 * @param {{ value?: string; error?: Error }} opts
 */
function makeVault(opts) {
  return {
    getSecret: vi.fn(async (_key, options) => {
      if (opts.error) throw opts.error;
      if (!options?.optional) throw new Error("getSecret prompted");
      return opts.value ?? "";
    }),
  };
}

describe("resolveBindTsigForAcme", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("prefers the vault value over a different config value", async () => {
    writeBindConfig(CONFIG_SECRET);
    const vault = makeVault({ value: VAULT_SECRET });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await expect(resolveBindTsigForAcme(vault, VAULT_KEY, repoRoot())).resolves.toBe(VAULT_SECRET);
    expect(vault.getSecret).toHaveBeenCalledWith(VAULT_KEY, { optional: true });
    expect(stderr.mock.calls.flat().join("")).not.toContain(VAULT_SECRET);
    expect(stderr.mock.calls.flat().join("")).not.toContain(CONFIG_SECRET);
  });

  it("falls back to config with a stderr warning that omits the secret", async () => {
    writeBindConfig(CONFIG_SECRET);
    const vault = makeVault({ value: "" });
    const chunks = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      chunks.push(String(chunk));
      return true;
    });
    await expect(resolveBindTsigForAcme(vault, VAULT_KEY, repoRoot())).resolves.toBe(CONFIG_SECRET);
    const text = chunks.join("");
    expect(text).toMatch(/vault HDC_BIND_TSIG_KEY has no TSIG value/);
    expect(text).toMatch(/bind\.tsig_secret/);
    expect(text).not.toContain(CONFIG_SECRET);
  });

  it("throws when the vault value is present but invalid", async () => {
    writeBindConfig(CONFIG_SECRET);
    const vault = makeVault({ value: "too-short" });
    await expect(resolveBindTsigForAcme(vault, VAULT_KEY, repoRoot())).rejects.toSatisfy((err) => {
      expect(String(err)).toMatch(/vault HDC_BIND_TSIG_KEY has a TSIG value that failed validation/);
      expect(String(err)).not.toContain("too-short");
      expect(String(err)).not.toContain(CONFIG_SECRET);
      return true;
    });
  });

  it("throws when both the vault and config are empty", async () => {
    writeBindConfig("");
    const vault = makeVault({ value: "" });
    await expect(resolveBindTsigForAcme(vault, VAULT_KEY, repoRoot())).rejects.toThrow(
      /no BIND TSIG secret in vault HDC_BIND_TSIG_KEY or bind\.tsig_secret/,
    );
  });

  it("propagates a vault read error instead of treating it as missing", async () => {
    writeBindConfig(CONFIG_SECRET);
    const vault = makeVault({ error: new Error("Vaultwarden read failed") });
    await expect(resolveBindTsigForAcme(vault, VAULT_KEY, repoRoot())).rejects.toThrow(/Vaultwarden read failed/);
  });
});
