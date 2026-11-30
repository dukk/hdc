import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import Ajv2020 from "ajv/dist/2020.js";

const wazuhBlock = {
  enabled: true,
  manager_host: "10.0.0.202",
  registration_password_vault_key: "HDC_WAZUH_AGENT_PASSWORD",
  exclude_system_ids: ["vm-nginx-waf-a", "vm-nginx-waf-b"],
};

vi.mock("./package/guest-agents-config.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, loadGuestAgentsConfig: () => ({ crowdsec: null, wazuh: wazuhBlock }) };
});
vi.mock("./package/wazuh-release.mjs", () => ({ resolveWazuhManagerRelease: () => "4.10.3" }));

const { ensureWazuhAgent, wazuhAgentInstalledCheckCommand, wazuhAgentVersionQueryCommand } = await import(
  "./package/wazuh-agent-ensure.mjs"
);
const { guestAgentExcludedSystemIds, guestAgentExcludesSystem } = await import(
  "./package/guest-agents-config.mjs"
);
const { deploymentSystemId } = await import("./package/guest-linux-baseline.mjs");

/**
 * @param {string} systemId
 * @param {{ installed?: boolean; version?: string }} [state]
 */
function fakeRun(systemId, state = {}) {
  const commands = [];
  const exec = {
    label: systemId,
    run: (cmd) => {
      commands.push(cmd);
      if (cmd === wazuhAgentInstalledCheckCommand()) {
        return { status: state.installed ? 0 : 1, stdout: "", stderr: "" };
      }
      if (cmd === wazuhAgentVersionQueryCommand()) {
        return { status: 0, stdout: state.version ?? "", stderr: "" };
      }
      return { status: 0, stdout: "", stderr: "" };
    },
  };
  return {
    commands,
    opts: {
      exec,
      log: { info: () => {}, warn: () => {} },
      flags: {},
      vaultAccess: { getSecret: async () => "reg-pass-placeholder" },
      proxmoxPackageRoot: "/unused",
      repoRoot: "/unused",
      systemId,
    },
  };
}

describe("guest_agents.wazuh.exclude_system_ids", () => {
  it("parses and matches excluded system ids", () => {
    expect(guestAgentExcludedSystemIds(wazuhBlock)).toEqual(["vm-nginx-waf-a", "vm-nginx-waf-b"]);
    expect(guestAgentExcludesSystem(wazuhBlock, "vm-nginx-waf-a")).toBe(true);
    expect(guestAgentExcludesSystem(wazuhBlock, " vm-nginx-waf-b ")).toBe(true);
    expect(guestAgentExcludesSystem(wazuhBlock, "vm-nginx-waf-c")).toBe(false);
    expect(guestAgentExcludesSystem(wazuhBlock, "")).toBe(false);
    expect(guestAgentExcludesSystem({ enabled: true }, "vm-nginx-waf-a")).toBe(false);
  });

  it("does not install wazuh-agent on an excluded WAF", async () => {
    const { commands, opts } = fakeRun("vm-nginx-waf-a");
    const res = await ensureWazuhAgent(opts);
    expect(res).toMatchObject({ ok: true, skipped: true });
    expect(res.message).toMatch(/exclude_system_ids/);
    expect(commands).toEqual([]);
  });

  it("never removes or reinstalls an existing agent on an excluded WAF", async () => {
    // Version mismatch would normally purge + reinstall; excluded hosts are left alone.
    const { commands, opts } = fakeRun("vm-nginx-waf-b", { installed: true, version: "4.14.6-1" });
    const res = await ensureWazuhAgent(opts);
    expect(res).toMatchObject({ ok: true, skipped: true });
    const all = commands.join("\n");
    expect(all).not.toMatch(/apt-get (purge|remove|install)/);
    expect(all).not.toMatch(/rm -rf \/var\/ossec/);
    expect(all).not.toMatch(/systemctl (stop|disable|restart) wazuh-agent/);
  });

  it("still installs wazuh-agent on hosts that are not excluded", async () => {
    const { commands, opts } = fakeRun("vm-immich-a");
    const res = await ensureWazuhAgent(opts);
    expect(res).toMatchObject({ ok: true, skipped: false, message: "agent installed" });
    expect(commands.some((c) => c.includes("apt-get install -y -qq wazuh-agent=4.10.3-*"))).toBe(true);
  });
});

describe("guest baseline system id", () => {
  it("reads system_id and nginx-waf's normalised systemId", () => {
    expect(deploymentSystemId({ system_id: "crowdsec-a" })).toBe("crowdsec-a");
    expect(deploymentSystemId({ systemId: "vm-nginx-waf-a" })).toBe("vm-nginx-waf-a");
    expect(deploymentSystemId({ system_id: " ", systemId: "vm-nginx-waf-b" })).toBe("vm-nginx-waf-b");
    expect(deploymentSystemId(undefined)).toBe("");
    expect(deploymentSystemId([])).toBe("");
  });
});

describe("proxmox config schema", () => {
  it("accepts guest_agents.wazuh.exclude_system_ids", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const schema = JSON.parse(
      fs.readFileSync(path.join(here, "..", "schema", "proxmox.config.schema.json"), "utf8"),
    );
    /** @param {unknown} node @returns {Record<string, unknown> | null} */
    const findWazuh = (node) => {
      if (!node || typeof node !== "object") return null;
      const props = /** @type {any} */ (node).properties;
      if (props && props.registration_password_vault_key && props.manager_host) return node;
      for (const v of Object.values(node)) {
        const hit = findWazuh(v);
        if (hit) return hit;
      }
      return null;
    };
    const wazuhSchema = findWazuh(schema);
    expect(wazuhSchema).not.toBeNull();
    const validate = new Ajv2020({ strict: false }).compile(wazuhSchema);
    expect(validate(wazuhBlock)).toBe(true);
    expect(validate({ ...wazuhBlock, exclude_system_ids: [""] })).toBe(false);
    expect(validate({ ...wazuhBlock, exclude_system_ids: ["vm-nginx-waf-a", "vm-nginx-waf-a"] })).toBe(false);
  });
});
