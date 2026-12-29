import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  generateBindTsigSecret,
  resolveBindTsigSecret,
  writeBindTsigSecretToConfig,
} from "hdc/clump/services/bind/lib/bind-tsig.mjs";

describe("bind-tsig", () => {
  it("generateBindTsigSecret returns base64 of 32 bytes", () => {
    const s = generateBindTsigSecret();
    expect(s.length).toBeGreaterThan(40);
    expect(Buffer.from(s, "base64").length).toBe(32);
  });

  it("writeBindTsigSecretToConfig refuses to write the secret", () => {
    const dir = mkdtempSync(join(tmpdir(), "bind-tsig-"));
    const path = join(dir, "config.json");
    const cfg = { schema_version: 2, bind: { primary_ip: "192.0.2.2" }, zones: [], deployments: [] };
    writeFileSync(path, JSON.stringify(cfg));
    expect(() => writeBindTsigSecretToConfig(path, "abc123==")).toThrow(/refusing to write the TSIG secret/);
    const written = JSON.parse(readFileSync(path, "utf8"));
    expect(written.bind.tsig_secret).toBeUndefined();
    rmSync(dir, { recursive: true, force: true });
  });

  it("writeBindTsigSecretToConfig leaves $hdc.include zones unchanged", () => {
    const dir = mkdtempSync(join(tmpdir(), "bind-tsig-split-"));
    const path = join(dir, "config.json");
    writeFileSync(
      path,
      `${JSON.stringify({
        schema_version: 2,
        zones: [{ "$hdc.include": "zones/example.test.json" }],
        bind: {},
        deployments: [{ system_id: "vm-bind-a", role: "primary" }],
      })}\n`,
    );
    expect(() => writeBindTsigSecretToConfig(path, "split-layout-secret==")).toThrow(
      /refusing to write the TSIG secret/,
    );
    const written = JSON.parse(readFileSync(path, "utf8"));
    expect(written.bind.tsig_secret).toBeUndefined();
    expect(written.zones).toEqual([{ "$hdc.include": "zones/example.test.json" }]);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("resolveBindTsigSecret", () => {
  /** @type {string} */
  let dir;
  /** @type {string} */
  let cfgPath;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bind-tsig-resolve-"));
    cfgPath = join(dir, "config.json");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /**
   * @param {Record<string, string>} [secrets]
   */
  function makeVault(secrets = {}) {
    const store = { ...secrets };
    return {
      unlock: vi.fn(async () => "pass"),
      getSecret: vi.fn(async (key) => store[key] ?? ""),
      setSecret: vi.fn(async (key, value) => {
        store[key] = value;
      }),
      setSecretConfirmed: vi.fn(async (key, value) => {
        store[key] = value;
      }),
    };
  }

  const global = { tsigVaultKey: "HDC_BIND_TSIG_KEY" };

  it("vault wins over a stale config value", async () => {
    const cfg = {
      schema_version: 2,
      bind: { tsig_secret: "from-config==" },
      zones: [],
      deployments: [],
    };
    writeFileSync(cfgPath, JSON.stringify(cfg));
    const vault = makeVault({ HDC_BIND_TSIG_KEY: "from-vault==" });
    const log = vi.fn();
    const secret = await resolveBindTsigSecret({
      cfgPath,
      cfg,
      global,
      vault,
      log,
    });
    expect(secret).toBe("from-vault==");
    expect(vault.setSecret).not.toHaveBeenCalled();
    expect(vault.setSecretConfirmed).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(cfgPath, "utf8")).bind.tsig_secret).toBe("from-config==");
    expect(log.mock.calls.flat().join("\n")).not.toContain("from-vault==");
    expect(log.mock.calls.flat().join("\n")).not.toContain("from-config==");
  });

  it("generates and saves to the vault only with setSecretConfirmed", async () => {
    const cfg = { schema_version: 2, bind: {}, zones: [], deployments: [] };
    writeFileSync(cfgPath, JSON.stringify(cfg));
    const vault = makeVault();
    const log = vi.fn();
    const secret = await resolveBindTsigSecret({ cfgPath, cfg, global, vault, log });
    expect(Buffer.from(secret, "base64").length).toBe(32);
    const written = JSON.parse(readFileSync(cfgPath, "utf8"));
    expect(written.bind.tsig_secret).toBeUndefined();
    expect(vault.setSecretConfirmed).toHaveBeenCalledWith("HDC_BIND_TSIG_KEY", secret);
    expect(vault.setSecret).not.toHaveBeenCalled();
    expect(log.mock.calls.flat().join("\n")).not.toContain(secret);
  });

  it("refuses --regenerate-tsig", async () => {
    const cfg = {
      schema_version: 2,
      bind: { tsig_secret: "old-secret==" },
      zones: [],
      deployments: [],
    };
    writeFileSync(cfgPath, JSON.stringify(cfg));
    const vault = makeVault({ HDC_BIND_TSIG_KEY: "old-secret==" });
    await expect(
      resolveBindTsigSecret({
        cfgPath,
        cfg,
        global,
        vault,
        regenerate: true,
        log: () => {},
      }),
    ).rejects.toThrow(/--regenerate-tsig is refused/);
    expect(JSON.parse(readFileSync(cfgPath, "utf8")).bind.tsig_secret).toBe("old-secret==");
    expect(vault.setSecretConfirmed).not.toHaveBeenCalled();
  });
});
