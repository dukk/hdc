import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { clumpPath } from "hdc/package/clumps-root.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const schema = JSON.parse(
  fs.readFileSync(path.join(here, "..", "schema", "proxmox.config.schema.json"), "utf8"),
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
    clusters: [
      {
        id: "example-proxmox-cluster",
        hosts: [
          {
            id: "hypervisor-a",
            pve_node: "hypervisor-a",
            ip: "192.0.2.11",
            web_ui: "https://192.0.2.11:8006",
            ssh: "ssh://root@192.0.2.11",
          },
        ],
      },
    ],
  };
}

/** @returns {Record<string, unknown>} */
function validAccess() {
  return {
    roles: [
      {
        id: "HDCVMOperator",
        privileges: ["VM.Audit", "VM.Console", "VM.PowerMgmt"],
      },
    ],
    users: [
      {
        userid: "squeaky@pve",
        manage_user: false,
        comment: "VM operator",
      },
    ],
    acls: [
      {
        path: "/vms/100",
        userid: "squeaky@pve",
        role: "HDCVMOperator",
        propagate: true,
      },
    ],
  };
}

describe("proxmox provision.access schema", () => {
  it("accepts a role, a user with manage_user false, and an ACL on /vms/100", () => {
    const validate = compileConfig();
    const config = { ...baseConfig(), provision: { access: validAccess() } };
    expect(validate(config)).toBe(true);
  });

  it("rejects unknown keys, both or neither ACL subject, manage_user true, and empty privileges", () => {
    const validate = compileConfig();
    const withAccess = (access) => ({ ...baseConfig(), provision: { access } });

    expect(validate(withAccess({ ...validAccess(), password: "nope" }))).toBe(false);

    const both = validAccess();
    both.acls = [{ path: "/vms/100", userid: "squeaky@pve", groupid: "operators", role: "HDCVMOperator" }];
    expect(validate(withAccess(both))).toBe(false);

    const neither = validAccess();
    neither.acls = [{ path: "/vms/100", role: "HDCVMOperator" }];
    expect(validate(withAccess(neither))).toBe(false);

    const managed = validAccess();
    managed.users = [{ userid: "squeaky@pve", manage_user: true }];
    expect(validate(withAccess(managed))).toBe(false);

    const emptyPrivs = validAccess();
    emptyPrivs.roles = [{ id: "HDCVMOperator", privileges: [] }];
    expect(validate(withAccess(emptyPrivs))).toBe(false);
  });

  it("still validates the public example and a real-shaped config", () => {
    const validate = compileConfig();
    const examplePath = clumpPath("infrastructure/proxmox/config.example.json");
    expect(fs.existsSync(examplePath)).toBe(true);
    const example = JSON.parse(fs.readFileSync(examplePath, "utf8"));

    const exampleOk = validate(example);
    const exampleErrors = [...(validate.errors ?? [])];
    const withAccess = structuredClone(example);
    withAccess.provision = { ...(withAccess.provision ?? {}), access: validAccess() };
    validate(withAccess);
    const accessErrors = (validate.errors ?? []).filter(
      (err) => !String(err.instancePath).startsWith("/provision/access"),
    );
    expect(accessErrors).toEqual(exampleErrors);
    if (exampleOk) expect(validate(withAccess)).toBe(true);

    const shaped = structuredClone(example);
    if (shaped.provision?.backups) {
      delete shaped.provision.backups.exclude_vmids;
      delete shaped.provision.backups.exclude_names;
    }
    expect(validate(shaped), JSON.stringify(validate.errors)).toBe(true);
    shaped.provision.access = validAccess();
    expect(validate(shaped), JSON.stringify(validate.errors)).toBe(true);
  });
});
