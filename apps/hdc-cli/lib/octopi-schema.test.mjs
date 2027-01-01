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
});
