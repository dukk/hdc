import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

const here = path.dirname(fileURLToPath(import.meta.url));
const schema = JSON.parse(
  fs.readFileSync(path.join(here, "..", "schema", "synology-nas.config.schema.json"), "utf8"),
);

function compileConfig() {
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  return ajv.compile(schema);
}

/** @returns {Record<string, unknown>} */
function baseConfig() {
  return {
    schema_version: 1,
    deployments: [
      {
        system_id: "nas-a",
        ssh: { host: "192.0.2.9" },
      },
    ],
  };
}

const usersSharesExample = {
  users: [
    {
      name: "dylan",
      email: "dylan@dukk.org",
      groups: ["users"],
      home: true,
      password_vault_key: "HDC_SYNOLOGY_USER_DYLAN_PASSWORD",
      shares: [{ share: "Media", access: "rw" }],
    },
  ],
  shares: [{ name: "rips", nfs: [{ client: "192.0.2.70", access: "rw" }] }],
};

describe("synology-nas users and shares schema", () => {
  it("accepts the users and shares example on a deployment and in defaults", () => {
    const validate = compileConfig();
    const onDeployment = baseConfig();
    onDeployment.deployments[0] = { ...onDeployment.deployments[0], ...usersSharesExample };
    expect(validate(onDeployment)).toBe(true);

    const inDefaults = { ...baseConfig(), defaults: usersSharesExample };
    expect(validate(inDefaults)).toBe(true);
  });

  it("rejects admin, access none, administrators, a folder outside /volume, and unknown user keys", () => {
    const validate = compileConfig();
    const withUser = (user) => {
      const config = baseConfig();
      config.deployments[0] = {
        ...config.deployments[0],
        users: [
          {
            name: "dylan",
            password_vault_key: "HDC_SYNOLOGY_USER_DYLAN_PASSWORD",
            ...user,
          },
        ],
      };
      return config;
    };

    expect(validate(withUser({ name: "admin" }))).toBe(false);
    expect(validate(withUser({ name: "Admin" }))).toBe(false);
    expect(validate(withUser({ shares: [{ share: "Media", access: "none" }] }))).toBe(false);
    expect(validate(withUser({ groups: ["administrators"] }))).toBe(false);
    expect(validate(withUser({ folders: [{ path: "/etc/passwd", access: "ro" }] }))).toBe(false);
    expect(validate(withUser({ nickname: "d" }))).toBe(false);
  });
});
