import { describe, expect, it } from "vitest";

import {
  finishHalfConfiguredCrowdsecCommand,
  wazuhAgentInstalledCheckCommand,
  wazuhAgentInstallCommand,
} from "./package/wazuh-agent-ensure.mjs";
import {
  crowdsecAgentInstalledCheckCommand,
  crowdsecAgentEnrollCommand,
} from "./package/crowdsec-agent-ensure.mjs";

describe("wazuh/crowdsec package state checks", () => {
  it("treats only install ok installed as present, not dpkg -s ic/rc", () => {
    const cmd = wazuhAgentInstalledCheckCommand();
    expect(cmd).toContain("install ok installed");
    expect(cmd).not.toMatch(/dpkg -s wazuh-agent/);
    expect(wazuhAgentInstallCommand("10.0.0.202", "x", "4.10.3")).toContain(cmd);
  });

  it("finishes a half-configured crowdsec package without starting services", () => {
    const cmd = finishHalfConfiguredCrowdsecCommand();
    expect(cmd).toContain("half-configured");
    expect(cmd).toContain("policy-rc.d");
    expect(cmd).toContain("exit 101");
    expect(cmd).toContain("dpkg --configure crowdsec");
    expect(wazuhAgentInstallCommand("10.0.0.202", "x")).toContain("dpkg --configure crowdsec");
  });

  it("does not mask crowdsec during the repair (1.8.x postinst runs systemctl enable)", () => {
    const cmd = finishHalfConfiguredCrowdsecCommand();
    expect(cmd).not.toMatch(/systemctl mask/);
    // A mask left by older hdc runs is cleared before dpkg --configure.
    const configure = cmd.indexOf("dpkg --configure crowdsec");
    expect(cmd.indexOf("systemctl unmask --runtime crowdsec.service")).toBeGreaterThan(-1);
    expect(cmd.indexOf("systemctl unmask --runtime crowdsec.service")).toBeLessThan(configure);
    expect(cmd.indexOf("systemctl unmask crowdsec.service")).toBeLessThan(configure);
    // Start stays suppressed via policy-rc.d, installed before configure and removed after.
    expect(cmd.indexOf("exit 101")).toBeLessThan(configure);
    expect(cmd.indexOf('rm -f "$POLICY"')).toBeGreaterThan(configure);
    // The configure exit code is kept even under set -e callers.
    expect(cmd).toContain("dpkg --configure crowdsec || cfg_rc=$?");
    expect(crowdsecAgentEnrollCommand("http://10.0.0.201:8080", "x".repeat(32))).not.toMatch(/systemctl mask/);
    expect(wazuhAgentInstallCommand("10.0.0.202", "x")).not.toMatch(/systemctl mask/);
  });

  it("repairs crowdsec iF before enroll and does not treat iF as installed", () => {
    expect(crowdsecAgentInstalledCheckCommand()).toContain("install ok installed");
    expect(crowdsecAgentInstalledCheckCommand()).not.toMatch(/command -v crowdsec/);
    const enroll = crowdsecAgentEnrollCommand("http://10.0.0.201:8080", "x".repeat(32));
    expect(enroll).toContain("dpkg --configure crowdsec");
    expect(enroll).toContain("policy-rc.d");
  });
});
