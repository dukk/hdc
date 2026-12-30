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
import { registerPackageHooks } from "./package/register-package-hooks.mjs";
import { guestAgentVaultKey } from "./package/guest-agents-config.mjs";
import { resolveWinrmPasswordVaultKey } from "./package/clients/client-config.mjs";
import { hdcPrivateRoot, resolveRepoFile } from "./private-repo.mjs";
import { vaultKeyForProxmoxSshPassword } from "./ssh-host-access.mjs";
import { vaultKeyForHdcLocalPassword } from "./users-bootstrap-hdc.mjs";
import { helperRowsForClump, tableHelperIds } from "./secrets-helper-table.mjs";

const ENV_KEY_RE = /^HDC_[A-Z0-9_]+$/;
const LITERAL_RE = /(["'`])(HDC_[A-Z0-9_]+)\1/g;
const PLAINTEXT_SECRET_FIELD_RE =
  /^(password|passwd|secret|token|api_key|passphrase|private_key|tsig_secret|webpassword)$/i;
const HELPER_EXPORT_RE =
  /export\s+(?:async\s+)?function\s+((?:\w*VaultKey\w*)|(?:vaultKey\w*))\s*\(/g;

export const SECRETS_REFERENCE_LIMITS = [
  "Names built at runtime from CLI flags, prompts, or process environment are not visible.",
  "Template strings and string concatenation are not expanded.",
  "Only helpers listed in the references helper table are called. A helper that is not in the table is named in the limits and is not invoked.",
  "LXC create uses lxcRootPasswordVaultKey: an explicit proxmox.lxc.password_vault_key, otherwise defaultLxcRootPasswordVaultKey (HDC_LXC_ROOT_PASSWORD_<SYSTEM_ID>). postfix-relay requires the explicit key. A missing vault value falls back to plaintext proxmox.lxc.password, HDC_PROXMOX_LXC_ROOT_PASSWORD, or a prompt, so those keys are optional.",
  "Inventory sidecar ids that never appear in a scanned clump config are not turned into per-system vault keys.",
  "A helper that throws is skipped and listed under limits for that run. A clump module that fails to import is non-fatal, and its keys are unchecked.",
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
 * @property {string} reason
 * @property {boolean} [demotesRequired]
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
      reason: "string literal in package code; the caller was not classified",
    });
  }
}

/**
 * @param {unknown} node
 * @param {string} file
 * @param {string} fieldPath
 * @param {"required" | "optional" | "undecided"} need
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
  for (const [key, value] of Object.entries(obj)) {
    if (key === HDC_INCLUDE_KEY) continue;
    const path = fieldPath ? `${fieldPath}.${key}` : key;
    const vaultKeyField = key === "vault_key" || key.endsWith("_vault_key");
    const vaultKeyList = key === "vault_keys" || key.endsWith("_vault_keys");
    const reason =
      need === "optional"
        ? "config names this vault key on a disabled deployment"
        : "config names this vault key; missing-secret behavior was not classified";
    if (vaultKeyField && typeof value === "string" && value.trim()) {
      const name = value.trim();
      if (ENV_KEY_RE.test(name)) {
        addRef(out, { key: name, file, field: path, need, source: "config", reason });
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
            need,
            source: "config",
            reason,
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
        const depNeed = deploymentEnabled(dep) ? "undecided" : "optional";
        walkConfigNode(dep, file, `deployments[${i}]`, depNeed, out, plaintext);
      });
      continue;
    }
    walkConfigNode(value, file, path, need, out, plaintext);
  }
}

/**
 * Follow $hdc.include from a config file and scan each source file.
 * @param {string} publicRoot
 * @param {string} startRel
 * @param {NodeJS.ProcessEnv} env
 * @param {"required" | "optional" | "undecided"} packageNeed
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
 * @param {"required" | "optional" | "undecided"} packageNeed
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
  if (!isObject(data)) return /** @type {const} */ ("undecided");
  const deployments = /** @type {Record<string, unknown>} */ (data).deployments;
  if (!Array.isArray(deployments) || deployments.length === 0) return /** @type {const} */ ("undecided");
  return deployments.some((dep) => deploymentEnabled(dep))
    ? /** @type {const} */ ("undecided")
    : /** @type {const} */ ("optional");
}

/**
 * Whether the package has at least one enabled deployment.
 * A config with no deployments array is enabled. This is separate from need.
 * @param {unknown} data
 */
function packageIsEnabled(data) {
  if (!isObject(data)) return true;
  const deployments = /** @type {Record<string, unknown>} */ (data).deployments;
  if (!Array.isArray(deployments) || deployments.length === 0) return true;
  return deployments.some((dep) => deploymentEnabled(dep));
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
  if (isObject(value)) {
    return Object.values(/** @type {Record<string, unknown>} */ (value)).flatMap((item) =>
      keysFromHelperResult(item),
    );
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
 * @param {unknown} data
 * @returns {Record<string, unknown>[]}
 */
function deploymentsOf(data) {
  if (!isObject(data)) return [];
  const deployments = /** @type {Record<string, unknown>} */ (data).deployments;
  if (!Array.isArray(deployments)) return [];
  return deployments.filter((dep) => isObject(dep)).map((dep) => /** @type {Record<string, unknown>} */ (dep));
}

/**
 * Deployments to scan. A config with no deployments array is one enabled target.
 * @param {Record<string, unknown>} data
 * @returns {Array<Record<string, unknown> | null>}
 */
function helperTargets(data) {
  const deployments = deploymentsOf(data);
  if (deployments.length > 0) return deployments;
  if (!isObject(data)) return [null];
  const deploy = isObject(data.deploy) ? data.deploy : null;
  const systemId =
    (typeof data.system_id === "string" && data.system_id.trim()) ||
    (deploy && typeof deploy.system_id === "string" && deploy.system_id.trim()) ||
    "";
  if (!systemId && !isObject(data.proxmox)) return [null];
  return [
    {
      ...data,
      system_id: systemId || data.system_id,
      enabled: data.enabled,
    },
  ];
}

/**
 * @param {Record<string, unknown>} data
 * @param {Record<string, unknown> | null} dep
 * @param {string} blockKey
 */
function serviceBlock(data, dep, blockKey) {
  if (!blockKey) return {};
  const parts = blockKey.split(".");
  /** @type {unknown} */
  let fromDep = dep;
  /** @type {unknown} */
  let fromDefaults = isObject(data.defaults) ? data.defaults : null;
  /** @type {unknown} */
  let fromRoot = data;
  for (const part of parts) {
    fromDep = isObject(fromDep) ? /** @type {Record<string, unknown>} */ (fromDep)[part] : undefined;
    fromDefaults = isObject(fromDefaults)
      ? /** @type {Record<string, unknown>} */ (fromDefaults)[part]
      : undefined;
    fromRoot = isObject(fromRoot) ? /** @type {Record<string, unknown>} */ (fromRoot)[part] : undefined;
  }
  const base = isObject(fromDefaults) ? fromDefaults : isObject(fromRoot) ? fromRoot : {};
  if (!isObject(fromDep)) return /** @type {Record<string, unknown>} */ (base);
  return { .../** @type {Record<string, unknown>} */ (base), .../** @type {Record<string, unknown>} */ (fromDep) };
}

/**
 * @param {Record<string, unknown>} data
 * @param {Record<string, unknown>} dep
 */
function mergedLxc(data, dep) {
  const defaults = isObject(data.defaults) ? data.defaults : {};
  const defaultProxmox = isObject(defaults.proxmox) ? defaults.proxmox : {};
  const depProxmox = isObject(dep.proxmox) ? dep.proxmox : {};
  const defaultLxc = isObject(defaultProxmox.lxc) ? defaultProxmox.lxc : {};
  const depLxc = isObject(depProxmox.lxc) ? depProxmox.lxc : {};
  return { ...defaultLxc, ...depLxc };
}

/**
 * @param {Record<string, unknown>} data
 * @param {Record<string, unknown>} dep
 */
function deploymentMode(data, dep) {
  if (typeof dep.mode === "string" && dep.mode.trim()) return dep.mode.trim();
  const defaults = isObject(data.defaults) ? data.defaults : {};
  if (typeof defaults.mode === "string" && defaults.mode.trim()) return defaults.mode.trim();
  return "";
}

/**
 * @param {"required" | "optional" | "undecided"} tableNeed
 * @param {boolean} enabled
 * @returns {"required" | "optional" | "undecided"}
 */
function needForDeployment(tableNeed, enabled) {
  if (!enabled) return "optional";
  return tableNeed;
}

/**
 * @param {string} clumpDir
 * @param {string} clumpId
 * @returns {string[]}
 */
function unlistedHelpers(clumpDir, clumpId) {
  const listed = tableHelperIds();
  /** @type {string[]} */
  const names = [];
  walkFiles(clumpDir, (path) => {
    if (!path.endsWith(".mjs") && !path.endsWith(".js")) return;
    if (path.endsWith(".test.mjs") || path.endsWith(".test.js")) return;
    let text = "";
    try {
      text = readFileSync(path, "utf8");
    } catch {
      return;
    }
    HELPER_EXPORT_RE.lastIndex = 0;
    let match;
    while ((match = HELPER_EXPORT_RE.exec(text))) {
      const exportName = match[1];
      if (listed.has(`${clumpId}:${exportName}`) || listed.has(`*:${exportName}`)) continue;
      names.push(`${clumpId} ${exportName}`);
    }
  });
  return [...new Set(names)].sort();
}

/**
 * @param {string} moduleId
 * @param {string} clumpDir
 */
function modulePathFor(moduleId, clumpDir) {
  if (moduleId.startsWith("hdc:")) return moduleId;
  return join(clumpDir, moduleId);
}

/**
 * @param {Map<string, Record<string, Function>>} cache
 * @param {string} modulePath
 * @param {string[]} unimported
 * @param {string[]} limits
 */
async function loadHelperModule(cache, modulePath, unimported, limits) {
  if (cache.has(modulePath)) return cache.get(modulePath) ?? null;
  if (modulePath === "hdc:users-bootstrap-hdc") {
    const mod = { vaultKeyForHdcLocalPassword };
    cache.set(modulePath, mod);
    return mod;
  }
  if (modulePath === "hdc:ssh-host-access") {
    const mod = { vaultKeyForProxmoxSshPassword };
    cache.set(modulePath, mod);
    return mod;
  }
  if (modulePath === "hdc:client-config") {
    const mod = { resolveWinrmPasswordVaultKey };
    cache.set(modulePath, mod);
    return mod;
  }
  if (modulePath === "hdc:guest-agents-config") {
    const mod = { guestAgentVaultKey };
    cache.set(modulePath, mod);
    return mod;
  }
  try {
    const mod = await import(pathToFileURL(modulePath).href);
    cache.set(modulePath, mod);
    return mod;
  } catch (e) {
    const message = `${modulePath}: ${/** @type {Error} */ (e).message}`;
    if (!unimported.includes(message)) unimported.push(message);
    limits.push(`unimported module (keys unchecked): ${message}`);
    cache.set(modulePath, /** @type {any} */ (null));
    return null;
  }
}

/**
 * @param {object} ctx
 * @param {import("./secrets-helper-table.mjs").HelperTableRow} row
 * @param {Record<string, unknown>} data
 * @param {string} configFile
 * @param {string} clumpDir
 * @param {string} publicRoot
 * @param {NodeJS.ProcessEnv} env
 * @param {SecretReference[]} out
 * @param {string[]} limits
 * @param {string[]} unimported
 * @param {Map<string, Record<string, Function>>} cache
 * @param {string[]} configGaps
 */
async function applyHelperRow(ctx, row, data, configFile, clumpDir, publicRoot, env, out, limits, unimported, cache, configGaps) {
  if (row.args === "not-invoked") {
    limits.push(`${row.clump} ${row.exportName}: ${row.reason}`);
    return;
  }
  const modulePath = modulePathFor(row.module, clumpDir);
  const mod = await loadHelperModule(cache, modulePath, unimported, limits);
  if (!mod) return;
  const exported = mod[row.exportName];
  if (typeof exported !== "function") {
    limits.push(`${row.clump} ${row.exportName} is in the helper table but was not exported by ${row.module}`);
    return;
  }

  const packageEnabled = packageIsEnabled(data);

  /**
   * @param {unknown[]} args
   * @param {boolean} enabled
   * @param {string} field
   */
  const call = (args, enabled, field) => {
    let result;
    try {
      result = exported(...args);
    } catch (e) {
      const message = /** @type {Error} */ (e).message;
      if (
        ctx.clumpId === "postfix-relay" &&
        row.exportName === "lxcRootPasswordVaultKey" &&
        /password_vault_key/.test(message)
      ) {
        const gap = "postfix-relay: config is missing proxmox.lxc.password_vault_key";
        if (!configGaps.includes(gap)) configGaps.push(gap);
        return;
      }
      limits.push(`${row.clump} ${row.exportName} threw: ${message}`);
      return;
    }
    if (result && typeof result.then === "function") {
      limits.push(`${row.clump} ${row.exportName} returned a promise and was skipped`);
      return;
    }
    const need = needForDeployment(row.need, enabled);
    for (const key of keysFromHelperResult(result)) {
      addRef(out, {
        key,
        file: modulePath.startsWith("hdc:") ? configFile : modulePath,
        field,
        need,
        source: "helper",
        reason: enabled ? row.reason : `${row.reason}; deployment is disabled`,
        demotesRequired: Boolean(row.demotesRequired) && enabled,
      });
    }
  };

  if (row.args === "none") {
    call([], packageEnabled, row.exportName);
    return;
  }
  if (row.args === "config") {
    call([data], packageEnabled, row.exportName);
    return;
  }
  if (row.args === "proxmox-host") {
    const clusters = Array.isArray(data.clusters) ? data.clusters : [];
    for (const cluster of clusters) {
      if (!isObject(cluster)) continue;
      const hosts = Array.isArray(cluster.hosts) ? cluster.hosts : [];
      for (const host of hosts) {
        if (!isObject(host) || typeof host.id !== "string" || !host.id.trim()) continue;
        call([host.id.trim()], true, "clusters[].hosts[].id → vaultKeyForProxmoxSshPassword");
      }
    }
    return;
  }
  if (row.args === "winrm") {
    const hosts = Array.isArray(data.hosts) ? data.hosts : [];
    for (const host of hosts) {
      if (!isObject(host) || !isObject(host.auth)) continue;
      call([host.auth], true, "hosts[].auth → resolveWinrmPasswordVaultKey");
    }
    return;
  }
  if (row.args === "guest-agent") {
    const provision = isObject(data.provision) ? data.provision : null;
    const agents = provision && isObject(provision.guest_agents) ? provision.guest_agents : null;
    if (!agents) return;
    if (isObject(agents.crowdsec)) {
      call(
        [agents.crowdsec, "enroll_key_vault_key", "HDC_CROWDSEC_ENROLL_KEY"],
        true,
        "provision.guest_agents.crowdsec → guestAgentVaultKey",
      );
    }
    if (isObject(agents.wazuh)) {
      call(
        [agents.wazuh, "registration_password_vault_key", "HDC_WAZUH_AGENT_PASSWORD"],
        true,
        "provision.guest_agents.wazuh → guestAgentVaultKey",
      );
    }
    return;
  }
  if (row.args === "discord-app") {
    const apps = Array.isArray(data.applications) ? data.applications : [];
    for (const app of apps) {
      if (!isObject(app) || typeof app.id !== "string" || !app.id.trim()) continue;
      const explicit =
        typeof app.bot_token_vault_key === "string" && app.bot_token_vault_key.trim()
          ? app.bot_token_vault_key.trim()
          : "";
      if (explicit && ENV_KEY_RE.test(explicit)) {
        addRef(out, {
          key: explicit,
          file: configFile,
          field: "applications[].bot_token_vault_key",
          need: "undecided",
          source: "config",
          reason: "config overrides the Discord bot token vault key",
        });
        continue;
      }
      call([app.id.trim()], true, "applications[].id → defaultBotTokenVaultKey");
    }
    return;
  }
  if (row.args === "gcp-app") {
    const apps = Array.isArray(data.applications) ? data.applications : [];
    const defaults = isObject(data.defaults) ? data.defaults : {};
    const suffix = defaults.vault_id_suffix_from_app_id !== false;
    for (const app of apps) {
      if (!isObject(app) || typeof app.id !== "string" || !app.id.trim()) continue;
      const vault = isObject(app.vault) ? app.vault : {};
      const idKey = typeof vault.client_id_key === "string" ? vault.client_id_key.trim() : "";
      const secretKey = typeof vault.client_secret_key === "string" ? vault.client_secret_key.trim() : "";
      if (idKey || secretKey) {
        for (const key of [idKey, secretKey]) {
          if (!ENV_KEY_RE.test(key)) continue;
          addRef(out, {
            key,
            file: configFile,
            field: "applications[].vault",
            need: "undecided",
            source: "config",
            reason: "config overrides the GCP OAuth vault key",
          });
        }
        continue;
      }
      call([app.id.trim(), suffix], true, "applications[].id → defaultVaultKeysForApp");
    }
    return;
  }
  if (row.args === "homepage-token") {
    const homepage = serviceBlock(data, null, "homepage");
    const widget = isObject(homepage.proxmox_widget) ? homepage.proxmox_widget : null;
    const accountId =
      widget && typeof widget.service_account_id === "string" ? widget.service_account_id.trim() : "";
    if (!accountId) return;
    const proxmox = loadSiblingConfig(publicRoot, env, "infrastructure", "proxmox");
    if (!proxmox) {
      limits.push("homepage tokenVaultKeyForServiceAccount skipped: proxmox config was not loaded");
      return;
    }
    call([proxmox, accountId], packageEnabled, "homepage.proxmox_widget.service_account_id → tokenVaultKeyForServiceAccount");
    return;
  }

  const targets = helperTargets(data);
  for (const dep of targets) {
    const enabled = dep && deploymentsOf(data).length > 0 ? deploymentEnabled(dep) : packageEnabled;
    const sid = dep && typeof dep.system_id === "string" ? dep.system_id.trim() : "";
    const letter =
      dep && typeof dep.instance === "string" && dep.instance.trim()
        ? dep.instance.trim()
        : instanceLetterFromSystemId(sid);
    if (row.args === "system-id" || row.args === "synology") {
      if (!sid) continue;
      if (row.args === "system-id" && row.exportName === "defaultLxcRootPasswordVaultKey") {
        if (!dep || !isLxcDeployment(data, dep)) continue;
        const lxc = mergedLxc(data, dep);
        if (typeof lxc.password_vault_key === "string" && lxc.password_vault_key.trim()) continue;
      }
      if (row.exportName === "vaultKeyForHdcLocalPassword" && !sid) continue;
      call([sid], enabled, `deployments[].system_id → ${row.exportName}`);
      continue;
    }
    if (row.args === "lxc") {
      if (!dep || !isLxcDeployment(data, dep) || !sid) continue;
      const lxc = mergedLxc(data, dep);
      const requireExplicit = ctx.clumpId === "postfix-relay";
      call(
        [lxc, sid, { requireExplicitVaultKey: requireExplicit }],
        enabled,
        "deployments[].proxmox.lxc → lxcRootPasswordVaultKey",
      );
      continue;
    }
    if (row.args === "windows") {
      const block = serviceBlock(data, dep, row.block || "windows_desktop");
      if (!isObject(block) || Object.keys(block).length === 0) continue;
      call([{ windowsDesktop: block }], enabled, `${row.exportName}(windows_desktop)`);
      continue;
    }
    if (row.args === "block-letter") {
      const block = serviceBlock(data, dep, row.block || "");
      call([block, letter], enabled, `${row.exportName}(${row.block}, letter)`);
      continue;
    }
    if (row.args === "block" || row.args === "asterisk-twilio") {
      const block = serviceBlock(data, dep, row.block || "");
      call([block], enabled, `${row.exportName}(${row.block || "config"})`);
    }
  }
}

/**
 * @param {Record<string, unknown>} data
 * @param {Record<string, unknown>} dep
 */
function isLxcDeployment(data, dep) {
  const mode = deploymentMode(data, dep);
  if (mode === "proxmox-lxc") return true;
  if (mode && mode !== "proxmox-lxc") return false;
  const lxc = mergedLxc(data, dep);
  return Object.keys(lxc).length > 0;
}

/**
 * @param {string} publicRoot
 * @param {NodeJS.ProcessEnv} env
 * @param {string} tier
 * @param {string} id
 */
function loadSiblingConfig(publicRoot, env, tier, id) {
  const manifests = discoverAllClumpManifests(publicRoot, env);
  const match = manifests.find((m) => m.dir.replace(/\\/g, "/").endsWith(`/${tier}/${id}`));
  if (!match) return null;
  const loaded = tryLoadClumpConfigFromClumpRoot(match.dir, {
    publicRoot,
    env,
    bootstrapFromExample: false,
  });
  if (!loaded.ok || !isObject(loaded.data)) return null;
  return /** @type {Record<string, unknown>} */ (loaded.data);
}

/**
 * Collect vault key references from hdc-clumps code and resolved configs.
 * A config that exists and fails to load is an error. A missing config is reported, not skipped silently.
 *
 * @param {{ publicRoot: string; env?: NodeJS.ProcessEnv }} opts
 */
export async function collectSecretReferences(opts) {
  registerPackageHooks(import.meta.url);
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
  /** @type {string[]} */
  const unimportedModules = [];
  /** @type {string[]} */
  const packagesWithoutConfig = [];
  /** @type {string[]} */
  const unlisted = [];
  /** @type {string[]} */
  const configGaps = [];
  const moduleCache = new Map();

  const manifests = discoverAllClumpManifests(publicRoot, env);
  if (manifests.length === 0) {
    limits.push("No clump manifests were discovered, so code and config references may be incomplete.");
  }

  for (const manifest of manifests) {
    const clumpId = manifestIdOf(manifest);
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

    unlisted.push(...unlistedHelpers(manifest.dir, clumpId));

    const loaded = tryLoadClumpConfigFromClumpRoot(manifest.dir, {
      publicRoot,
      env,
      bootstrapFromExample: false,
    });
    if (loaded.missing) {
      packagesWithoutConfig.push(clumpId);
      continue;
    }
    if (!loaded.ok) {
      errors.push(`config failed to load: ${loaded.path}: ${loaded.error ?? "unknown error"}`);
      continue;
    }

    const packageNeed = packageNeedFromConfig(loaded.data);
    try {
      scanConfigSources(publicRoot, loaded.rel, env, packageNeed, references, plaintext, new Set());
    } catch (e) {
      errors.push(`config failed to load: ${loaded.path}: ${/** @type {Error} */ (e).message}`);
      continue;
    }

    if (!isObject(loaded.data)) continue;
    const data = /** @type {Record<string, unknown>} */ (loaded.data);
    const rows = [
      ...helperRowsForClump(clumpId),
      ...helperRowsForClump("proxmox").filter(
        (row) => row.args === "lxc" || row.exportName === "defaultLxcRootPasswordVaultKey",
      ),
    ];
    const seenRows = new Set();
    for (const row of rows) {
      const rowId = `${row.clump}:${row.module}:${row.exportName}`;
      if (seenRows.has(rowId)) continue;
      seenRows.add(rowId);
      if (row.exportName === "vaultKeyForHdcLocalPassword") {
        // Applies to every package deployment.
      } else if (row.clump === "*") {
        if (clumpId !== rowOwner(row)) continue;
      } else if (row.clump === "proxmox" && (row.args === "lxc" || row.exportName === "defaultLxcRootPasswordVaultKey")) {
        // LXC helpers apply to every LXC deployment.
      } else if (row.clump !== clumpId) {
        continue;
      }
      const proxmoxDir = proxmoxClumpDir(manifests);
      const moduleDir =
        row.clump === "proxmox" && !row.module.startsWith("hdc:")
          ? proxmoxDir || manifest.dir
          : manifest.dir;
      if (row.clump === "proxmox" && !row.module.startsWith("hdc:") && !proxmoxDir) {
        limits.push(`${row.exportName} skipped: proxmox clump was not discovered`);
        continue;
      }
      await applyHelperRow(
        { clumpId },
        row,
        data,
        loaded.path,
        moduleDir,
        publicRoot,
        env,
        references,
        limits,
        unimportedModules,
        moduleCache,
        configGaps,
      );
    }
  }

  if (unlisted.length > 0) {
    limits.push(`helpers not in the table (not called): ${[...new Set(unlisted)].sort().join(", ")}`);
  }
  if (packagesWithoutConfig.length > 0) {
    limits.push(
      `packages with no config (${packagesWithoutConfig.length}): ${packagesWithoutConfig.join(", ")}`,
    );
  }
  if (unimportedModules.length > 0) {
    limits.push(`unimported modules (${unimportedModules.length}): keys from those modules are unchecked`);
  }

  const privateRoot = hdcPrivateRoot(publicRoot, env);
  if (!privateRoot) {
    limits.push("hdc-private was not found, so private clump configs were not scanned.");
  }

  return {
    references,
    plaintext,
    errors,
    limits,
    unimportedModules,
    packagesWithoutConfig,
    configGaps,
  };
}

/**
 * @param {{ dir: string; raw?: Record<string, unknown> }} manifest
 */
function manifestIdOf(manifest) {
  const raw = manifest.raw;
  if (raw && typeof raw.id === "string" && raw.id.trim()) return raw.id.trim();
  const parts = manifest.dir.replace(/\\/g, "/").split("/");
  return parts[parts.length - 1] || manifest.dir;
}

/**
 * @param {Array<{ dir: string }>} manifests
 */
function proxmoxClumpDir(manifests) {
  const match = manifests.find((m) => m.dir.replace(/\\/g, "/").endsWith("/infrastructure/proxmox"));
  return match ? match.dir : "";
}

/**
 * Platform rows are owned by one clump except the hdc password helper.
 * @param {import("./secrets-helper-table.mjs").HelperTableRow} row
 */
function rowOwner(row) {
  if (row.exportName === "vaultKeyForHdcLocalPassword") return "";
  if (row.exportName === "vaultKeyForProxmoxSshPassword") return "proxmox";
  if (row.exportName === "resolveWinrmPasswordVaultKey") return "windows";
  if (row.exportName === "guestAgentVaultKey") return "proxmox";
  return row.clump;
}

/**
 * Classify inspected keys into the three report groups.
 * A key is required if any reference is required, unless an enabled helper marks the same key optional because hdc generates it or falls back.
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

  /** @type {Array<{ key: string; refs: SecretReference[]; store: string; reason: string }>} */
  const found = [];
  /** @type {Array<{ key: string; refs: SecretReference[]; reason: string }>} */
  const missingRequired = [];
  /** @type {Array<{ key: string; refs: SecretReference[]; reason: string }>} */
  const missingConfig = [];
  /** @type {Array<{ key: string; refs: SecretReference[]; reason: string }>} */
  const missingOptional = [];
  /** @type {Array<{ key: string; refs: SecretReference[]; reason: string }>} */
  const missingUnclassified = [];

  for (const [key, refs] of [...grouped.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const row = byKey.get(key);
    const demoted = refs.some((r) => r.demotesRequired);
    const requiredRefs = refs.filter((r) => r.need === "required");
    const required = requiredRefs.length > 0 && !demoted;
    const configRefs = refs.filter((r) => r.source === "config" && r.need !== "optional");
    const optionalRefs = refs.filter((r) => r.need === "optional" || r.demotesRequired);
    const group = required ? "required" : configRefs.length > 0 ? "config" : optionalRefs.length > 0 ? "optional" : "unclassified";
    const reason = required
      ? requiredRefs.map((r) => r.reason).filter(Boolean)[0] || "required reference"
      : group === "config"
        ? configRefs.map((r) => r.reason).filter(Boolean)[0] || "config names this vault key"
        : group === "optional"
          ? optionalRefs.map((r) => r.reason).filter(Boolean)[0] || "known optional"
          : refs.map((r) => r.reason).filter(Boolean)[0] || "literal or unclassified helper";
    const ok =
      row &&
      (row.status === "field" || row.status === "name" || row.status === "local") &&
      !row.empty;
    if (ok && row) {
      found.push({ key, refs, store: row.store, reason });
      continue;
    }
    let statusReason = "missing";
    if (row?.status === "ambiguous") statusReason = "ambiguous";
    else if (row?.empty) statusReason = "empty";
    const entry = { key, refs, reason: `${statusReason}; ${reason}` };
    if (group === "required") missingRequired.push(entry);
    else if (group === "config") missingConfig.push(entry);
    else if (group === "optional") missingOptional.push(entry);
    else missingUnclassified.push(entry);
  }

  return {
    found,
    missingRequired,
    missingConfig,
    missingOptional,
    missingUnclassified,
    missingOther: [...missingConfig, ...missingOptional, ...missingUnclassified],
  };
}

/**
 * @param {{
 *   found: unknown[];
 *   missingRequired: unknown[];
 *   missingConfig: unknown[];
 *   missingOptional: unknown[];
 *   missingUnclassified: unknown[];
 *   unimportedModules: string[];
 *   packagesWithoutConfig: string[];
 * }} counts
 */
export function formatReferencesSummary(counts) {
  return (
    `references: missing required ${counts.missingRequired.length}, ` +
    `missing config vault keys ${counts.missingConfig.length}, ` +
    `missing optional ${counts.missingOptional.length}, ` +
    `missing literal or unclassified ${counts.missingUnclassified.length}, ` +
    `found ${counts.found.length}, ` +
    `unimported modules ${counts.unimportedModules.length}, ` +
    `packages without config ${counts.packagesWithoutConfig.length}`
  );
}

/**
 * @param {number} count
 */
export function formatConfigVaultKeyNotice(count) {
  return `${count} config vault-key(s) are missing; a person should look at them.`;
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
