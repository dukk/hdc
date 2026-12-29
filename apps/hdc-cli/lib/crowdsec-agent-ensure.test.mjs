import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

const LAPI_URL = "http://10.0.0.201:8080";
const ENROLL_PLACEHOLDER = "x".repeat(32);

/** @param {string} p */
function shellSingleQuote(p) {
  return `'${p.replace(/'/g, `'\\''`)}'`;
}

/**
 * Run the real generated enroll script with stub host tools and a temp credentials file.
 * @param {{ credsBody?: string | null; cscliFail?: boolean }} [opts]
 */
function runGeneratedEnroll(opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), "hdc-cs-enroll-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const stubLog = join(dir, "stub.log");
  const credsPath = join(dir, "local_api_credentials.yaml");
  writeFileSync(stubLog, "");

  const writeStub = (name, body) => {
    const path = join(bin, name);
    writeFileSync(path, body);
    chmodSync(path, 0o755);
  };

  writeStub(
    "crowdsec",
    "#!/bin/sh\nexit 0\n",
  );
  writeStub(
    "mkdir",
    "#!/bin/sh\nexit 0\n",
  );
  writeStub(
    "python3",
    "#!/bin/sh\nexit 0\n",
  );
  writeStub(
    "systemctl",
    "#!/bin/sh\nprintf 'systemctl %s\\n' \"$*\" >> \"$STUB_LOG\"\nexit 0\n",
  );
  writeStub(
    "cscli",
    [
      "#!/bin/sh",
      "out=",
      "url=",
      "prev=",
      'for a in "$@"; do',
      '  if [ "$prev" = "-f" ]; then out=$a; fi',
      '  if [ "$prev" = "-u" ]; then url=$a; fi',
      "  prev=$a",
      "done",
      'if [ "${CSCLI_FAIL:-}" = "1" ]; then',
      '  echo "stub cscli register failed" >&2',
      "  exit 1",
      "fi",
      'printf "register\\n" >> "$STUB_LOG"',
      'printf "url: %s\\nlogin: stub-machine\\npassword: stub-pass\\n" "$url" > "$out"',
      "exit 0",
      "",
    ].join("\n"),
  );

  if (opts.credsBody != null) {
    writeFileSync(credsPath, opts.credsBody);
  }

  const generated = crowdsecAgentEnrollCommand(LAPI_URL, ENROLL_PLACEHOLDER);
  const cmd = generated.replace(
    "CREDS=/etc/crowdsec/local_api_credentials.yaml",
    `CREDS=${shellSingleQuote(credsPath)}`,
  );
  const r = spawnSync("bash", ["-c", cmd], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      STUB_LOG: stubLog,
      CSCLI_FAIL: opts.cscliFail ? "1" : "",
    },
  });

  const log = existsSync(stubLog) ? readFileSync(stubLog, "utf8") : "";
  const creds = existsSync(credsPath) ? readFileSync(credsPath, "utf8") : null;
  const registered = log.split("\n").includes("register");
  return { dir, r, creds, registered, log };
}

describe("crowdsec enroll registration decision", () => {
  /** @type {string[]} */
  const dirs = [];

  afterEach(() => {
    while (dirs.length) {
      const dir = dirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  /** @param {{ credsBody?: string | null; cscliFail?: boolean }} [opts] */
  function run(opts) {
    const result = runGeneratedEnroll(opts);
    dirs.push(result.dir);
    return result;
  }

  it("registers when credentials are missing", () => {
    const { r, registered, creds } = run({ credsBody: null });
    expect(r.status).toBe(0);
    expect(registered).toBe(true);
    expect(creds).toContain("login: stub-machine");
    expect(`${r.stdout}${r.stderr}`).not.toContain(ENROLL_PLACEHOLDER);
  });

  it("registers when login is pending", () => {
    const pending = `url: ${LAPI_URL}\nlogin: pending\npassword: pending\n`;
    const { r, registered, creds } = run({ credsBody: pending });
    expect(r.status).toBe(0);
    expect(registered).toBe(true);
    expect(creds).toContain("login: stub-machine");
    expect(creds).not.toContain("login: pending");
  });

  it("registers when login is quoted pending", () => {
    const pending = `url: ${LAPI_URL}\nlogin: "pending"\npassword: pending\n`;
    const { r, registered, creds } = run({ credsBody: pending });
    expect(r.status).toBe(0);
    expect(registered).toBe(true);
    expect(creds).toContain("login: stub-machine");
  });

  it("registers when login is single-quoted pending with surrounding whitespace", () => {
    const pending = `url: ${LAPI_URL}\nlogin: ' pending '\npassword: pending\n`;
    const { r, registered, creds } = run({ credsBody: pending });
    expect(r.status).toBe(0);
    expect(registered).toBe(true);
    expect(creds).toContain("login: stub-machine");
  });

  it("registers when login is empty", () => {
    const empty = `url: ${LAPI_URL}\nlogin:\npassword: pending\n`;
    const { r, registered, creds } = run({ credsBody: empty });
    expect(r.status).toBe(0);
    expect(registered).toBe(true);
    expect(creds).toContain("login: stub-machine");
  });

  it("does not register a real login on the same LAPI URL and leaves the file unchanged", () => {
    const body = `url: ${LAPI_URL}\nlogin: pending-host1\npassword: keep-me\n`;
    const { r, registered, creds, log } = run({ credsBody: body });
    expect(r.status).toBe(0);
    expect(registered).toBe(false);
    expect(creds).toBe(body);
    expect(log).toContain("systemctl restart crowdsec");
  });

  it("does not register a normal login on the same LAPI URL and leaves the file unchanged", () => {
    const body = `url: ${LAPI_URL}\nlogin: waf-host\npassword: keep-me\n`;
    const { r, registered, creds } = run({ credsBody: body });
    expect(r.status).toBe(0);
    expect(registered).toBe(false);
    expect(creds).toBe(body);
  });

  it("registers when the LAPI URL changed even if login is real", () => {
    const body = "url: http://10.0.0.199:8080\nlogin: waf-host\npassword: keep-me\n";
    const { r, registered, creds } = run({ credsBody: body });
    expect(r.status).toBe(0);
    expect(registered).toBe(true);
    expect(creds).toContain(`url: ${LAPI_URL}`);
    expect(creds).toContain("login: stub-machine");
  });

  it("reports failure when registration fails again", () => {
    const pending = `url: ${LAPI_URL}\nlogin: pending\npassword: pending\n`;
    const { r, registered } = run({ credsBody: pending, cscliFail: true });
    expect(r.status).not.toBe(0);
    expect(registered).toBe(false);
    expect(r.stderr).toContain("CrowdSec LAPI registration failed");
    expect(`${r.stdout}${r.stderr}`).not.toContain(ENROLL_PLACEHOLDER);
  });
});
