import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

const here = path.dirname(fileURLToPath(import.meta.url));
const schema = JSON.parse(
  fs.readFileSync(path.join(here, "..", "schema", "proxmox.config.schema.json"), "utf8"),
);

function compileProvisionHa() {
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  ajv.addSchema(schema);
  return ajv.compile({ $ref: `${schema.$id}#/$defs/provision_ha` });
}

describe("proxmox provision.ha schema", () => {
  it("accepts prune_rules of unique non-empty ids and rejects a non-string item or a duplicate", () => {
    const validate = compileProvisionHa();
    expect(validate({ prune_rules: ["prefer-pve-c", "hdc-dns"] })).toBe(true);
    expect(validate({ prune_rules: ["prefer-pve-c", 1] })).toBe(false);
    expect(validate({ prune_rules: ["hdc-dns", "hdc-dns"] })).toBe(false);
    expect(validate({ prune_rules: [""] })).toBe(false);
  });
});
