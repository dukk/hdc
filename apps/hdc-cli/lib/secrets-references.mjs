import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";

import { discoverAllClumpManifests } from "../manifests.mjs";
import { tryLoadClumpConfigFromClumpRoot } from "./clump-config.mjs";
import {
  HDC_INCLUDE_KEY,
  parseJsonc,
  resolveIncludeRelPath,
} from "./json-config-preprocess.mjs";
import { guestAgentVaultKey } from "./package/guest-agents-config.mjs";
import { resolveWinrmPasswordVaultKey } from "./package/clients/client-config.mjs";
import { hdcPrivateRoot, resolveRepoFile } from "./private-repo.mjs";
import { vaultKeyForProxmoxSshPassword } from "./ssh-host-access.mjs";
import { vaultKeyForHdcLocalPassword } from "./users-bootstrap-hdc.mjs";

const ENV_KEY_RE = /^HDC_[A-Z0-9_]+$/;
const LITERAL_RE = /(["'`])(HDC_[A-Z0-9_]+)\1/g;
const PLAINTEXT_SECRET_FIELD_RE =
  /^(password|passwd|secret|token|api_key|passphrase|private_key|tsig_secret|webpassword)$/i;

export const SECRETS_REFERENCE_LIMITS = [
  "Names built at runtime from CLI flags, prompts, or process environment are not visible.",
  "Template strings and string concatenation are not expanded unless a *VaultKey helper is exported and the config supplies the parts that helper reads.",
  "There is no per-system HDC_LXC_ROOT_PASSWORD_<SYSTEM_ID> helper. LXC create uses shared HDC_PROXMOX_LXC_ROOT_PASSWORD, a plaintext proxmox.lxc.password field, or a prompt.",
  "Inventory sidecar ids that never appear in a scanned clump config are not turned into per-system vault keys.",
  "A helper that throws, or a clump module that fails to import, is skipped and listed under limits for that run.",
];

/**
 * @param {unknown} v
 */
function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * @param {unknown} dep
 */
function deploymentEnabled(dep) {
  if (!isObject(dep)) return true;
  const enabled = /** @type {Record<string, unknown>} */ (dep).enabled;
  return enabled !== false && enabled !== 0;
}

/**
 * @param {string} dir
 * @param {(path: string) => void} visit
 */
function walkFiles(dir, visit) {
  if (!existsSync(dir)) return;
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (name === "node_modules" || name === ".git" || name === "reports") continue;
    const path = join(dir, name);
    let st;
    try {
      st = statSync(path);
    } catch {
      continue;
    }
    if (st.isDirectory()) walkFiles(path, visit);
    else visit(path);
  }
}

/**
 * @typedef {object} SecretReference
 * @property {string} key
 * @property {string} file
 * @property {string} field
 * @property {"required" | "optional" | "undecided"} need
 * @property {string} source
 */

/**
 * @param {SecretReference[]} out
 * @param {SecretReference} ref
 */
function addRef(out, ref) {
  if (!ENV_KEY_RE.test(ref.key)) return;
  out.push(ref);
}

/**
 * @param {string} file
 * @param {string} text
 * @param {SecretReference[]} out
 */
function collectLiterals(file, text, out) {
  LITERAL_RE.lastIndex = 0;
  let match;
  const seen = new Set();
  while ((match = LITERAL_RE.exec(text))) {
    const key = match[2];
    if (seen.has(key)) continue;
    seen.add(key);
    addRef(out, {
      key,
      file,
      field: "string literal",
      need: "undecided",
      source: "literal",
    });
  }
}

/**
 * @param {unknown} node
 * @param {string} file
 * @param {string} fieldPath
 * @param {"required" | "optional"} need
 * @param {SecretReference[]} out
 * @param {Array<{ file: string; field: string }>} plaintext
 */
function walkConfigNode(node, file, fieldPath, need, out, plaintext) {
  if (Array.isArray(node)) {
    node.forEach((item, i) => {
      walkConfigNode(item, file, `${fieldPath}[${i}]`, need, out, plaintext);
    });
    return;
  }
  if (!isObject(node)) return;
  const obj = /** @type {Record<string, unknown>} */ (node);
  const localNeed =
    fieldPath === "deployments" || fieldPath.startsWith("deployments[")
      ? need
      : need;
  for (const [key, value] of Object.entries(obj)) {
    if (key === HDC_INCLUDE_KEY) continue;
    const path = fieldPath ? `${fieldPath}.${key}` : key;
    const vaultKeyField = key === "vault_key" || key.endsWith("_vault_key");
    const vaultKeyList = key === "vault_keys" || key.endsWith("_vault_keys");
    if (vaultKeyField && typeof value === "string" && value.trim()) {
      const name = value.trim();
      if (ENV_KEY_RE.test(name)) {
        addRef(out, { key: name, file, field: path, need: localNeed, source: "config" });
      }
      continue;
    }
    if (vaultKeyList && Array.isArray(value)) {
      value.forEach((item, i) => {
        if (typeof item === "string" && ENV_KEY_RE.test(item.trim())) {
          addRef(out, {
            key: item.trim(),
            file,
            field: `${path}[${i}]`,
            need: localNeed,
            source: "config",
          });
        }
      });
      continue;
    }
    if (
      PLAINTEXT_SECRET_FIELD_RE.test(key) &&
      typeof value === "string" &&
      value.trim() &&
      !ENV_KEY_RE.test(value.trim())
    ) {
      plaintext.push({ file, field: path });
      continue;
    }
    if (key === "deployments" && Array.isArray(value)) {
      value.forEach((dep, i) => {
        const depNeed = deploymentEnabled(dep) ? "required" : "optional";
        walkConfigNode(dep, file, `deployments[${i}]`, depNeed, out, plaintext);
      });
      continue;
    }
    walkConfigNode(value, file, path, localNeed, out, plaintext);
  }
}

/**
 * Follow $hdc.include from a config file and scan each source file.
 * Load failures are thrown by the caller via the real config loader.
 * @param {string} publicRoot
 * @param {string} startRel
 * @param {NodeJS.ProcessEnv} env
 * @param {"required" | "optional"} packageNeed
 * @param {SecretReference[]} out
 * @param {Array<{ file: string; field: string }>} plaintext
 * @param {Set<string>} visited
 */
function scanConfigSources(publicRoot, startRel, env, packageNeed, out, plaintext, visited) {
  const resolved = resolveRepoFile(publicRoot, startRel, env);
  if (!resolved.found) {
    throw new Error(`config include not found: ${startRel}`);
  }
  if (visited.has(resolved.path)) return;
  visited.add(resolved.path);
  const text = readFileSync(resolved.path, "utf8");
  const data = parseJsonc(text, resolved.rel);
  walkConfigNode(data, resolved.path, "", packageNeed, out, plaintext);
  collectIncludes(data, resolved.rel, publicRoot, env, packageNeed, out, plaintext, visited);
}

/**
 * @param {unknown} node
 * @param {string} baseRel
 * @param {string} publicRoot
 * @param {NodeJS.ProcessEnv} env
 * @param {"required" | "optional"} packageNeed
 * @param {SecretReference[]} out
 * @param {Array<{ file: string; field: string }>} plaintext
 * @param {Set<string>} visited
 */
function collectIncludes(node, baseRel, publicRoot, env, packageNeed, out, plaintext, visited) {
  if (Array.isArray(node)) {
    for (const item of node) {
      collectIncludes(item, baseRel, publicRoot, env, packageNeed, out, plaintext, visited);
    }
    return;
  }
  if (!isObject(node)) return;
  const obj = /** @type {Record<string, unknown>} */ (node);
  if (Object.prototype.hasOwnProperty.call(obj, HDC_INCLUDE_KEY)) {
    const directive = obj[HDC_INCLUDE_KEY];
    const file =
      typeof directive === "string"
        ? directive
        : isObject(directive) && typeof (/** @type {Record<string, unknown>} */ (directive).file) === "string"
          ? String(/** @type {Record<string, unknown>} */ (directive).file)
          : "";
    if (!file) throw new Error(`$hdc.include requires a non-empty file path (from ${baseRel})`);
    const includeRel = resolveIncludeRelPath(baseRel, file);
    scanConfigSources(publicRoot, includeRel, env, packageNeed, out, plaintext, visited);
    return;
  }
  for (const value of Object.values(obj)) {
    collectIncludes(value, baseRel, publicRoot, env, packageNeed, out, plaintext, visited);
  }
}

/**
 * @param {unknown} data
 */
function packageNeedFromConfig(data) {
  if (!isObject(data)) return /** @type {const} */ ("required");
  const deployments = /** @type {Record<string, unknown>} */ (data).deployments;
  if (!Array.isArray(deployments) || deployments.length === 0) return /** @type {const} */ ("required");
  return deployments.some((dep) => deploymentEnabled(dep))
    ? /** @type {const} */ ("required")
    : /** @type {const} */ ("optional");
}

/**
 * @param {unknown} value
 * @returns {string[]}
 */
function keysFromHelperResult(value) {
  if (typeof value === "string" && ENV_KEY_RE.test(value.trim())) return [value.trim()];
  if (Array.isArray(value)) {
    return value.flatMap((item) => keysFromHelperResult(item));
  }
  return [];
}

/**
 * @param {string} systemId
 */
function instanceLetterFromSystemId(systemId) {
  const m = /-([a-z]+)$/i.exec(systemId.trim());
  return m ? m[1].toLowerCase() : "";
}

/**
 * Call exported *VaultKey helpers with config parts. Does not copy each helper's naming rule.
 * @param {string} clumpDir
 * @param {unknown} data
 * @param {string} configFile
 * @param {"required" | "optional"} packageNeed
 * @param {SecretReference[]} out
 * @param {string[]} limits
 */
async function collectHelperKeys(clumpDir, data, configFile, packageNeed, out, limits) {
  /** @type {string[]} */
  const modules = [];
  walkFiles(clumpDir, (path) => {
    if (!path.endsWith(".mjs") || path.endsWith(".test.mjs")) return;
    let text = "";
    try {
      text = readFileSync(path, "utf8");
    } catch {
      return;
    }
    if (/export\s+(async\s+)?function\s+\w*VaultKey\w*\s*\(/.test(text) || /export\s+function\s+vaultKey\w*\s*\(/.test(text)) {
      modules.push(path);
    }
  });

  const blocks = [];
  if (isObject(data)) {
    blocks.push(data);
    const obj = /** @type {Record<string, unknown>} */ (data);
    if (isObject(obj.defaults)) blocks.push(obj.defaults);
    for (const value of Object.values(obj)) {
      if (isObject(value)) blocks.push(value);
    }
  }
  const deployments =
    isObject(data) && Array.isArray(/** @type {Record<string, unknown>} */ (data).deployments)
      ? /** @type {unknown[]} */ (/** @type {Record<string, unknown>} */ (data).deployments)
      : [];

  for (const modPath of modules) {
    let mod;
    try {
      mod = await import(pathToFileURL(modPath).href);
    } catch (e) {
      limits.push(`could not import ${modPath}: ${/** @type {Error} */ (e).message}`);
      continue;
    }
    for (const [name, exported] of Object.entries(mod)) {
      if (typeof exported !== "function") continue;
      if (!/VaultKey/i.test(name)) continue;
      /** @type {unknown[][]} */
      const attempts = [[]];
      for (const block of blocks) attempts.push([block]);
      for (const dep of deployments) {
        if (!isObject(dep)) continue;
        const rec = /** @type {Record<string, unknown>} */ (dep);
        const sid = typeof rec.system_id === "string" ? rec.system_id : "";
        const letter =
          typeof rec.instance === "string" && rec.instance.trim()
            ? rec.instance.trim()
            : instanceLetterFromSystemId(sid);
        attempts.push([dep]);
        if (sid) attempts.push([sid]);
        for (const block of blocks) {
          if (letter) attempts.push([block, letter]);
        }
      }
      for (const args of attempts) {
        let result;
        try {
          result = exported(...args);
        } catch {
          continue;
        }
        if (result && typeof result.then === "function") continue;
        for (const key of keysFromHelperResult(result)) {
          addRef(out, {
            key,
            file: modPath,
            field: name,
            need: packageNeed,
            source: "helper",
          });
        }
      }
    }
  }

  if (!isObject(data)) return;
  const cfg = /** @type {Record<string, unknown>} */ (data);
  for (const dep of deployments) {
    if (!isObject(dep)) continue;
    const rec = /** @type {Record<string, unknown>} */ (dep);
    const sid = typeof rec.system_id === "string" ? rec.system_id.trim() : "";
    if (!sid) continue;
    const need = deploymentEnabled(dep) ? "required" : "optional";
    addRef(out, {
      key: vaultKeyForHdcLocalPassword(sid),
      file: configFile,
      field: "deployments[].system_id → vaultKeyForHdcLocalPassword",
      need,
      source: "helper",
    });
  }

  const clusters = Array.isArray(cfg.clusters) ? cfg.clusters : [];
  for (const cluster of clusters) {
    if (!isObject(cluster)) continue;
    const hosts = Array.isArray(/** @type {Record<string, unknown>} */ (cluster).hosts)
      ? /** @type {unknown[]} */ (/** @type {Record<string, unknown>} */ (cluster).hosts)
      : [];
    for (const host of hosts) {
      if (!isObject(host)) continue;
      const id = /** @type {Record<string, unknown>} */ (host).id;
      if (typeof id !== "string" || !id.trim()) continue;
      addRef(out, {
        key: vaultKeyForProxmoxSshPassword(id),
        file: configFile,
        field: "clusters[].hosts[].id → vaultKeyForProxmoxSshPassword",
        need: packageNeed,
        source: "helper",
      });
    }
  }

  const hosts = Array.isArray(cfg.hosts) ? cfg.hosts : [];
  for (const host of hosts) {
    if (!isObject(host)) continue;
    const auth = /** @type {Record<string, unknown>} */ (host).auth;
    if (!isObject(auth)) continue;
    addRef(out, {
      key: resolveWinrmPasswordVaultKey(/** @type {Record<string, unknown>} */ (auth)),
      file: configFile,
      field: "hosts[].auth → resolveWinrmPasswordVaultKey",
      need: packageNeed,
      source: "helper",
    });
  }

  const provision = isObject(cfg.provision) ? /** @type {Record<string, unknown>} */ (cfg.provision) : null;
  const agents = provision && isObject(provision.guest_agents) ? provision.guest_agents : null;
  if (isObject(agents)) {
    const ga = /** @type {Record<string, unknown>} */ (agents);
    if (isObject(ga.crowdsec)) {
      addRef(out, {
        key: guestAgentVaultKey(ga.crowdsec, "enroll_key_vault_key", "HDC_CROWDSEC_ENROLL_KEY"),
        file: configFile,
        field: "provision.guest_agents.crowdsec → guestAgentVaultKey",
        need: packageNeed,
        source: "helper",
      });
    }
    if (isObject(ga.wazuh)) {
      addRef(out, {
        key: guestAgentVaultKey(
          ga.wazuh,
          "registration_password_vault_key",
          "HDC_WAZUH_AGENT_PASSWORD",
        ),
        file: configFile,
        field: "provision.guest_agents.wazuh → guestAgentVaultKey",
        need: packageNeed,
        source: "helper",
      });
    }
  }
}

/**
 * Collect vault key references from hdc-clumps code and resolved configs.
 * A config that exists and fails to load is an error.
 *
 * @param {{ publicRoot: string; env?: NodeJS.ProcessEnv }} opts
 * @returns {Promise<{
 *   references: SecretReference[];
 *   plaintext: Array<{ file: string; field: string }>;
 *   errors: string[];
 *   limits: string[];
 * }>}
 */
export async function collectSecretReferences(opts) {
  const publicRoot = opts.publicRoot;
  const env = opts.env ?? process.env;
  /** @type {SecretReference[]} */
  const references = [];
  /** @type {Array<{ file: string; field: string }>} */
  const plaintext = [];
  /** @type {string[]} */
  const errors = [];
  /** @type {string[]} */
  const limits = [...SECRETS_REFERENCE_LIMITS];

  const manifests = discoverAllClumpManifests(publicRoot, env);
  if (manifests.length === 0) {
    limits.push("No clump manifests were discovered, so code and config references may be incomplete.");
  }

  for (const manifest of manifests) {
    walkFiles(manifest.dir, (path) => {
      if (!path.endsWith(".mjs") && !path.endsWith(".js")) return;
      if (path.endsWith(".test.mjs") || path.endsWith(".test.js")) return;
      let text = "";
      try {
        text = readFileSync(path, "utf8");
      } catch (e) {
        errors.push(`cannot read ${path}: ${/** @type {Error} */ (e).message}`);
        return;
      }
      collectLiterals(path, text, references);
    });

    const loaded = tryLoadClumpConfigFromClumpRoot(manifest.dir, {
      publicRoot,
      env,
      bootstrapFromExample: false,
    });
    if (loaded.missing) continue;
    if (!loaded.ok) {
      errors.push(`config failed to load: ${loaded.path}: ${loaded.error ?? "unknown error"}`);
      continue;
    }

    const packageNeed = packageNeedFromConfig(loaded.data);
    try {
      scanConfigSources(
        publicRoot,
        loaded.rel,
        env,
        packageNeed,
        references,
        plaintext,
        new Set(),
      );
    } catch (e) {
      errors.push(`config failed to load: ${loaded.path}: ${/** @type {Error} */ (e).message}`);
      continue;
    }

    await collectHelperKeys(
      manifest.dir,
      loaded.data,
      loaded.path,
      packageNeed,
      references,
      limits,
    );
  }

  const privateRoot = hdcPrivateRoot(publicRoot, env);
  if (!privateRoot) {
    limits.push("hdc-private was not found, so private clump configs were not scanned.");
  }

  return { references, plaintext, errors, limits };
}

/**
 * Classify inspected keys into the three report groups.
 * A key is required if any reference for it is required.
 *
 * @param {SecretReference[]} references
 * @param {Array<{ key: string; status: string; empty: boolean; store: string }>} inspected
 */
export function classifySecretReferences(references, inspected) {
  const byKey = new Map(inspected.map((row) => [row.key, row]));
  /** @type {Map<string, SecretReference[]>} */
  const grouped = new Map();
  for (const ref of references) {
    const list = grouped.get(ref.key) ?? [];
    list.push(ref);
    grouped.set(ref.key, list);
  }

  /** @type {Array<{ key: string; refs: SecretReference[]; store: string }>} */
  const found = [];
  /** @type {Array<{ key: string; refs: SecretReference[]; reason: string }>} */
  const missingRequired = [];
  /** @type {Array<{ key: string; refs: SecretReference[]; reason: string }>} */
  const missingOther = [];

  for (const [key, refs] of [...grouped.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const row = byKey.get(key);
    const required = refs.some((r) => r.need === "required");
    const ok =
      row &&
      (row.status === "field" || row.status === "name" || row.status === "local") &&
      !row.empty;
    if (ok && row) {
      found.push({ key, refs, store: row.store });
      continue;
    }
    let reason = "missing";
    if (row?.status === "ambiguous") reason = "ambiguous";
    else if (row?.empty) reason = "empty";
    const entry = { key, refs, reason };
    if (required) missingRequired.push(entry);
    else missingOther.push(entry);
  }

  return { found, missingRequired, missingOther };
}

/**
 * @param {string} publicRoot
 * @param {string} absPath
 */
export function displayReferencePath(publicRoot, absPath) {
  const rel = relative(publicRoot, absPath);
  if (!rel || rel.startsWith("..")) return absPath;
  return rel.replace(/\\/g, "/");
}
