import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

const here = path.dirname(fileURLToPath(import.meta.url));
const schema = JSON.parse(
  fs.readFileSync(path.join(here, "..", "schema", "octopi.config.schema.json"), "utf8"),
);

function compileConfig() {
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  return ajv.compile(schema);
}

function exampleConfig() {
  return {
    schema_version: 1,
    deployments: [
      {
        system_id: "octopi-mk3",
        hostname: "octopi-mk3",
        host: "192.0.2.80",
        dns_name: "octopi-mk3.example.invalid",
        ssh: { user: "octopi", key_path: "%USERPROFILE%\\.ssh\\id_ed25519.pub" },
        interfaces: [
          {
            name: "wlan0",
            type: "wifi",
            wifi: {
              ssid: "example-iot",
              psk_vault_key: "HDC_UNIFI_SSID_EXAMPLE_A",
              country: "US",
            },
          },
        ],
        timezone: "America/New_York",
        image: {
          url: "https://example.invalid/octopi.zip",
          sha256: "440e94a55a71902591305400b8bcfb39a27adbd6b0e3b470e969c0c861e84191",
          img_sha256: "a8146b8f8afe537ff15e8c285bed30e708a7ebd53edbd9fc4eb747aec61101c1",
        },
        flash: {
          expected_model: "NORELSYS 1081CS0",
          expected_size_bytes: 31200000000,
          size_tolerance_bytes: 1000000000,
        },
        octoprint: {
          admin_user: "admin",
          admin_password_vault_key: "HDC_OCTOPI_MK3_ADMIN_PASSWORD",
          api_key_env_name: "HDC_OCTOPI_MK3_API_KEY",
          printer_profile: {
            id: "prusa_mk3",
            name: "Prusa MK3",
            model: "Prusa MK3",
            volume: {
              formFactor: "rectangular",
              origin: "lowerleft",
              width: 250,
              depth: 210,
              height: 210,
            },
            heatedBed: true,
            extruder: { count: 1, nozzleDiameter: 0.4 },
          },
          serial: { port: "AUTO", baudrate: 115200, autoconnect: false },
          webcam: false,
          tracking: false,
          online_check: true,
        },
      },
    ],
  };
}

describe("octopi config schema", () => {
  it("accepts the documentation example", () => {
    const validate = compileConfig();
    expect(validate(exampleConfig())).toBe(true);

    const vaultSsid = exampleConfig();
    vaultSsid.deployments[0].interfaces[0].wifi = {
      ssid_vault_key: "HDC_UNIFI_SSID_EXAMPLE_A",
      psk_vault_key: "HDC_UNIFI_SSID_EXAMPLE_A",
      country: "US",
    };
    expect(validate(vaultSsid)).toBe(true);

    const withEthernet = exampleConfig();
    withEthernet.deployments[0].interfaces.push({ name: "eth0", type: "ethernet" });
    withEthernet.deployments[0].flash.pi_password_vault_key = "HDC_OCTOPI_MK3_PI_PASSWORD";
    withEthernet.deployments[0].flash.expected_serial = "";
    expect(validate(withEthernet)).toBe(true);

    const withoutDns = exampleConfig();
    delete withoutDns.deployments[0].dns_name;
    expect(validate(withoutDns)).toBe(true);
  });

  it("rejects both Wi-Fi identity fields, a bad vault key, a bad country, and an unknown key", () => {
    const validate = compileConfig();

    const both = exampleConfig();
    both.deployments[0].interfaces[0].wifi.ssid_vault_key = "HDC_UNIFI_SSID_EXAMPLE_A";
    expect(validate(both)).toBe(false);

    const neither = exampleConfig();
    delete neither.deployments[0].interfaces[0].wifi.ssid;
    expect(validate(neither)).toBe(false);

    const badKey = exampleConfig();
    badKey.deployments[0].octoprint.admin_password_vault_key = "octopi-password";
    expect(validate(badKey)).toBe(false);

    const badCountry = exampleConfig();
    badCountry.deployments[0].interfaces[0].wifi.country = "USA";
    expect(validate(badCountry)).toBe(false);

    const unknown = exampleConfig();
    unknown.deployments[0].octoprint.nickname = "printer";
    expect(validate(unknown)).toBe(false);
  });

  it("rejects a non-FQDN dns_name, the wrong interface name, a bad SSH user or key, and a missing flash identity", () => {
    const validate = compileConfig();

    const badDns = exampleConfig();
    badDns.deployments[0].dns_name = "octopi-mk3";
    expect(validate(badDns)).toBe(false);

    const badWifiName = exampleConfig();
    badWifiName.deployments[0].interfaces[0].name = "wlan1";
    expect(validate(badWifiName)).toBe(false);

    const badEthernet = exampleConfig();
    badEthernet.deployments[0].interfaces.push({ name: "eth1", type: "ethernet" });
    expect(validate(badEthernet)).toBe(false);

    const badUser = exampleConfig();
    badUser.deployments[0].ssh.user = "Octopi";
    expect(validate(badUser)).toBe(false);

    const badKeyPath = exampleConfig();
    badKeyPath.deployments[0].ssh.key_path = "%USERPROFILE%\\.ssh\\id_ed25519";
    expect(validate(badKeyPath)).toBe(false);

    const missingFlash = exampleConfig();
    delete missingFlash.deployments[0].flash;
    expect(validate(missingFlash)).toBe(false);

    const missingModel = exampleConfig();
    delete missingModel.deployments[0].flash.expected_model;
    expect(validate(missingModel)).toBe(false);

    const missingSize = exampleConfig();
    delete missingSize.deployments[0].flash.expected_size_bytes;
    expect(validate(missingSize)).toBe(false);

    const badPiKey = exampleConfig();
    badPiKey.deployments[0].flash.pi_password_vault_key = "octopi-pi-password";
    expect(validate(badPiKey)).toBe(false);
  });
});
