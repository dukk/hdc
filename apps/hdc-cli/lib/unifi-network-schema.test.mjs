import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

const here = path.dirname(fileURLToPath(import.meta.url));
const schema = JSON.parse(
  fs.readFileSync(path.join(here, "..", "schema", "unifi-network.config.schema.json"), "utf8"),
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
    controller_base_url: "https://192.0.2.1",
  };
}

const switchPortExample = {
  protected_clients: ["02:00:00:00:00:20"],
  switch_ports: [
    {
      device: "02:00:00:00:00:10",
      port: 2,
      native_network: "aaaaaaaaaaaaaaaaaaaaaaaa",
      name: "example-access",
    },
  ],
};

describe("unifi-network switch port schema", () => {
  it("accepts the protected client and switch port example", () => {
    const validate = compileConfig();
    expect(validate({ ...baseConfig(), ...switchPortExample })).toBe(true);
  });

  it("accepts a legacy network id and the optional port flags", () => {
    const validate = compileConfig();
    expect(
      validate({
        ...baseConfig(),
        switch_ports: [
          {
            ...switchPortExample.switch_ports[0],
            native_network: "lan-example",
            allow_convert_trunk: true,
            allow_empty_port: false,
          },
        ],
      }),
    ).toBe(true);
  });

  it("rejects port 0, a bad MAC, a missing native network, and an unknown key", () => {
    const validate = compileConfig();
    const withPort = (port) => ({
      ...baseConfig(),
      switch_ports: [{ ...switchPortExample.switch_ports[0], ...port }],
    });

    expect(validate(withPort({ port: 0 }))).toBe(false);
    expect(validate(withPort({ device: "not-a-mac" }))).toBe(false);
    expect(
      validate({
        ...baseConfig(),
        protected_clients: ["not-a-mac"],
      }),
    ).toBe(false);
    const missingNative = withPort({});
    delete missingNative.switch_ports[0].native_network;
    expect(validate(missingNative)).toBe(false);
    expect(validate(withPort({ native_network: "" }))).toBe(false);
    expect(validate(withPort({ allow_convert_trunk: "yes" }))).toBe(false);
    expect(validate(withPort({ allow_empty_port: 1 }))).toBe(false);
    expect(validate(withPort({ uplink: true }))).toBe(false);
  });
});
