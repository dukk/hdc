import { beforeEach, describe, expect, it, vi } from "vitest";

const sidecars = {
  "crowdsec-a": { id: "crowdsec-a", services: [{ id: "crowdsec", nodes: ["a"] }] },
  "vm-nginx-waf-a": { id: "vm-nginx-waf-a", services: [{ id: "nginx-waf", nodes: ["a"] }] },
};

vi.mock("./package/guest-agents-config.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    loadGuestAgentsConfig: () => ({
      crowdsec: {
        enabled: true,
        lapi_url: "http://10.0.0.201:8080",
        enroll_key_vault_key: "HDC_CROWDSEC_ENROLL_KEY",
        collections: ["crowdsecurity/linux"],
      },
      wazuh: null,
    }),
  };
});

vi.mock("./package/inventory-sidecar.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    loadManualSystemSidecar: (_root, systemId) => sidecars[systemId] ?? null,
  };
});

const {
  CROWDSEC_LAPI_SERVICE_ID,
  crowdsecAgentEnrollCommand,
  crowdsecIsLapiServerHost,
  ensureCrowdsecAgent,
} = await import("./package/crowdsec-agent-ensure.mjs");

/** @param {string} systemId */
function fakeRun(systemId) {
  const commands = [];
  const exec = {
    label: systemId,
    run: (cmd) => {
      commands.push(cmd);
      return { status: 0, stdout: "", stderr: "" };
    },
  };
  return {
    commands,
    opts: {
      exec,
      log: { info: () => {}, warn: () => {} },
      flags: {},
      vaultAccess: { getSecret: async () => "x".repeat(32) },
      proxmoxPackageRoot: "/unused",
      repoRoot: "/unused",
      systemId,
    },
  };
}

describe("crowdsec guest agent on the LAPI server host", () => {
  beforeEach(() => vi.clearAllMocks());

  it("identifies the LAPI host by the crowdsec inventory service", () => {
    expect(CROWDSEC_LAPI_SERVICE_ID).toBe("crowdsec");
    expect(crowdsecIsLapiServerHost(["crowdsec"])).toBe(true);
    expect(crowdsecIsLapiServerHost(["nginx-waf"])).toBe(false);
    expect(crowdsecIsLapiServerHost([])).toBe(false);
  });

  it("skips the agent step on the server host and never disables api.server", async () => {
    const { commands, opts } = fakeRun("crowdsec-a");
    const res = await ensureCrowdsecAgent(opts);
    expect(res.ok).toBe(true);
    expect(res.skipped).toBe(true);
    expect(res.message).toMatch(/LAPI server host/);
    expect(commands.join("\n")).not.toContain("server['enable'] = False");
    expect(commands.join("\n")).not.toContain("cscli lapi register");
    expect(commands.join("\n")).not.toContain("systemctl restart crowdsec");
  });

  it("still disables the local api.server and enrolls on an agent host", async () => {
    const { commands, opts } = fakeRun("vm-nginx-waf-a");
    const res = await ensureCrowdsecAgent(opts);
    expect(res.ok).toBe(true);
    expect(res.skipped).toBe(false);
    const enroll = commands.find((c) => c.includes("cscli lapi register"));
    expect(enroll).toBeDefined();
    expect(enroll).toContain("server['enable'] = False");
    expect(enroll).toContain("systemctl restart crowdsec");
  });

  it("enroll script bails out before the server disable when lapi_url is this host", () => {
    const cmd = crowdsecAgentEnrollCommand("http://10.0.0.201:8080", "x".repeat(32));
    const guard = cmd.indexOf('if [ "$IS_LAPI_HOST" = "1" ]; then');
    const disable = cmd.indexOf("server['enable'] = False");
    const register = cmd.indexOf("cscli lapi register");
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(disable);
    expect(guard).toBeLessThan(register);
    expect(cmd).toContain("hostname -I");
    expect(cmd).toContain("127.*|localhost|::1");
    expect(cmd.indexOf("LAPI_URL='http://10.0.0.201:8080'")).toBeLessThan(guard);
  });
});
