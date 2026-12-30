import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { delimiter, join } from "node:path";
import {
  vaultwardenCollectionIdFromEnv,
  vaultwardenOrganizationIdFromEnv,
  vaultwardenOrganizationNameFromEnv,
} from "./secret-backend.mjs";

/** Process-wide Bitwarden session cache (one unlock per hdc command). */
/** @type {string | null} */
let processBwSession = null;

/** @type {string | null} */
let processBwOrganizationId = null;

/** @type {string | null} */
let processBwCollectionId = null;

/** @type {Array<{ id: string; name: string; organizationId?: string; envName: string | null }> | null} */
let processBwOrgItems = null;

/** Custom field that stores the hdc env key after an item is renamed. */
export const BW_ENV_NAME_FIELD = "ENV_NAME";

/** Bitwarden custom field type for a visible text field. Hidden fields are type 1. */
const BW_FIELD_TYPE_TEXT = 0;

/** Full cipher objects from the last `list items` call (passwords when vault is unlocked). */
/** @type {Array<Record<string, unknown>> | null} */
let processBwOrgFullItems = null;

/** @type {{ command: string; prefixArgs: string[]; shell?: boolean } | null} */
let cachedBwCommand = null;

/** @type {Promise<string> | null} */
let processBwUnlockPromise = null;

/** @internal Test helper */
export function clearBwSessionProcessCache() {
  processBwSession = null;
  processBwOrganizationId = null;
  processBwCollectionId = null;
  processBwOrgItems = null;
  processBwOrgFullItems = null;
  cachedBwCommand = null;
  processBwUnlockPromise = null;
}

/**
 * Bitwarden session for the current hdc process (after unlock). Used to pass BW_SESSION to child clump scripts.
 * @returns {string | null}
 */
export function getProcessBwSession() {
  return processBwSession;
}

/**
 * @typedef {object} VaultwardenCliDeps
 * @property {NodeJS.ProcessEnv} env
 * @property {(...args: unknown[]) => void} log
 * @property {(...args: unknown[]) => void} error
 * @property {(...args: unknown[]) => void} warn
 * @property {(q: string, opts?: { mask?: boolean }) => Promise<string>} readLineQuestion
 * @property {typeof spawnSync} [spawnSync]
 * @property {(path: string) => boolean} [existsSync] test hook (defaults to node:fs existsSync)
 * @property {NodeJS.Platform} [platform] test hook (defaults to process.platform)
 */

/**
 * When HDC_BW_EXECUTABLE points at an npm shim (.cmd/.ps1), run node + bw.js instead.
 * @param {string} override
 * @param {NodeJS.ProcessEnv} env
 * @param {(path: string) => boolean} exists
 * @returns {{ command: string; prefixArgs: string[] } | null}
 */
function resolveBwFromExecutableOverride(override, env, exists) {
  if (!/\.(cmd|bat|ps1)$/i.test(override)) return null;
  const npmDir = join(override, "..");
  const bwJs = join(npmDir, "node_modules/@bitwarden/cli/build/bw.js");
  if (!exists(bwJs)) return null;
  const node = typeof env.NODE === "string" && env.NODE.trim() ? env.NODE.trim() : process.execPath;
  return { command: node, prefixArgs: [bwJs] };
}

/**
 * Case-insensitive env lookup (a copied Windows env object may use `Path`, not `PATH`).
 * @param {NodeJS.ProcessEnv} env
 * @param {string} name
 */
function envValueCi(env, name) {
  const key = Object.keys(env).find((k) => k.toUpperCase() === name);
  return key ? String(env[key] ?? "") : "";
}

/**
 * Windows-only: native bw.exe locations, in preference order (PATH, winget, npm prefix).
 * @param {NodeJS.ProcessEnv} env
 * @returns {string[]}
 */
function windowsBwExeCandidates(env) {
  /** @type {string[]} */
  const out = [];
  for (const dir of envValueCi(env, "PATH").split(delimiter)) {
    const d = dir.trim().replace(/^"|"$/g, "");
    if (d) out.push(join(d, "bw.exe"));
  }
  const localAppData = envValueCi(env, "LOCALAPPDATA");
  if (localAppData) {
    out.push(join(localAppData, "Microsoft/WinGet/Links/bw.exe"));
    const pkgs = join(localAppData, "Microsoft/WinGet/Packages");
    try {
      for (const name of readdirSync(pkgs)) {
        if (/^Bitwarden\.CLI_/i.test(name)) out.push(join(pkgs, name, "bw.exe"));
      }
    } catch {
      /* no winget packages dir */
    }
  }
  const appData = envValueCi(env, "APPDATA");
  if (appData) out.push(join(appData, "npm/bw.exe"));
  return [...new Set(out)];
}

/**
 * Quote one argument for `cmd.exe /d /s /c` (used only when bw is a .cmd/.bat shim).
 * Secrets never reach here: passwords go via BW_PASSWORD / --passwordenv, API keys via env,
 * and encoded item JSON (which includes the secret) is passed on stdin.
 * @param {string} arg
 */
export function quoteCmdArg(arg) {
  const s = String(arg);
  if (/[\r\n%!"^]/.test(s)) {
    throw new Error(
      "bw argument contains characters that cannot be passed safely through a .cmd shim; install native bw.exe (winget install Bitwarden.CLI) or set HDC_BW_EXECUTABLE to bw.exe",
    );
  }
  return /^[A-Za-z0-9_\-.:/\\@=+,]+$/.test(s) ? s : `"${s}"`;
}

/**
 * Resolve how to invoke `bw`. On Windows prefer a native bw.exe, then npm `node bw.js`;
 * a bare .cmd/.bat shim is used only as a last resort, via shell:true with quoted args
 * (Node >= 18.20.2 / 20.12.2 refuses to spawn .cmd/.bat without a shell, CVE-2024-27980).
 * @param {VaultwardenCliDeps} deps
 * @returns {{ command: string; prefixArgs: string[]; shell?: boolean }}
 */
function resolveBwCommandUncached(deps) {
  const spawn = deps.spawnSync ?? spawnSync;
  const exists = deps.existsSync ?? existsSync;
  const isWin = (deps.platform ?? process.platform) === "win32";
  /** @param {string} cmd @param {string[]} prefix @param {boolean} [shell] */
  const works = (cmd, prefix, shell = false) => {
    const argv = [...prefix, "--version"];
    const r = spawn(shell ? quoteCmdArg(cmd) : cmd, shell ? argv.map(quoteCmdArg) : argv, {
      encoding: "utf8",
      env: deps.env,
      shell,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return r.status === 0;
  };

  const override = String(deps.env.HDC_BW_EXECUTABLE ?? "").trim();
  if (override) {
    if (!isWin) return { command: override, prefixArgs: [] };
    const shim = resolveBwFromExecutableOverride(override, deps.env, exists);
    if (shim) return shim;
    if (exists(override)) {
      if (/\.(cmd|bat)$/i.test(override)) return { command: override, prefixArgs: [], shell: true };
      return { command: override, prefixArgs: [] };
    }
    deps.warn(`[hdc] HDC_BW_EXECUTABLE not found (${override}); auto-detecting bw.`);
  }

  if (isWin) {
    for (const exe of windowsBwExeCandidates(deps.env)) {
      if (exists(exe) && works(exe, [])) return { command: exe, prefixArgs: [] };
    }
    const bwJs = join(envValueCi(deps.env, "APPDATA"), "npm/node_modules/@bitwarden/cli/build/bw.js");
    if (exists(bwJs) && works(process.execPath, [bwJs])) {
      return { command: process.execPath, prefixArgs: [bwJs] };
    }
    for (const dir of envValueCi(deps.env, "PATH").split(delimiter)) {
      const d = dir.trim().replace(/^"|"$/g, "");
      if (!d) continue;
      for (const shimName of ["bw.cmd", "bw.bat"]) {
        const shim = join(d, shimName);
        if (exists(shim) && works(shim, [], true)) return { command: shim, prefixArgs: [], shell: true };
      }
    }
  }

  for (const exe of ["bw", "bw.exe"]) {
    if (works(exe, [])) return { command: exe, prefixArgs: [] };
  }

  deps.error(
    "Bitwarden CLI (bw) not found on PATH. Install from https://bitwarden.com/help/cli/ and see docs/manually-deployed/bitwarden-cli.md",
  );
  throw new Error("bw not found");
}

/**
 * @param {VaultwardenCliDeps} deps
 * @returns {{ command: string; prefixArgs: string[]; shell?: boolean }}
 */
export function resolveBwCommand(deps) {
  if (cachedBwCommand) return cachedBwCommand;
  cachedBwCommand = resolveBwCommandUncached(deps);
  return cachedBwCommand;
}

/**
 * @param {VaultwardenCliDeps} deps
 * @returns {string}
 */
export function resolveBwExecutable(deps) {
  const { command, prefixArgs } = resolveBwCommand(deps);
  return prefixArgs[0] ?? command;
}

/**
 * @param {VaultwardenCliDeps} deps
 * @param {string[]} args
 * @param {{ capture?: boolean; session?: string; password?: string; apiKey?: { clientId: string; clientSecret: string }; allowMissing?: boolean; stdin?: string }} [opts]
 */
function spawnBw(deps, bwArgs, opts = {}) {
  const { command, prefixArgs, shell = false } = resolveBwCommand(deps);
  const spawn = deps.spawnSync ?? spawnSync;
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...deps.env };
  if (opts.password) {
    delete env.BW_SESSION;
    env.BW_PASSWORD = opts.password;
  }
  if (opts.apiKey) {
    env.BW_CLIENTID = opts.apiKey.clientId;
    env.BW_CLIENTSECRET = opts.apiKey.clientSecret;
  }
  if (opts.session) env.BW_SESSION = opts.session;
  const argv = [...prefixArgs, ...bwArgs];
  const r = spawn(shell ? quoteCmdArg(command) : command, shell ? argv.map(quoteCmdArg) : argv, {
    encoding: "utf8",
    env,
    shell,
    input: opts.stdin,
    stdio: opts.stdin
      ? ["pipe", opts.capture ? "pipe" : "inherit", opts.capture ? "pipe" : "inherit"]
      : opts.capture
        ? ["ignore", "pipe", "pipe"]
        : "inherit",
  });
  const stdout = typeof r.stdout === "string" ? r.stdout.trim() : "";
  const stderr = typeof r.stderr === "string" ? r.stderr.trim() : "";
  const errMsg = r.error && typeof r.error === "object" && "message" in r.error ? String(r.error.message) : "";
  const ok = r.status === 0;
  if (!ok && !opts.allowMissing && (stderr || errMsg) && !opts.capture) {
    deps.warn(`[hdc] bw ${bwArgs.join(" ")} failed: ${(stderr || errMsg).split("\n")[0]}`);
  }
  return { ok, status: r.status ?? 1, stdout, stderr: stderr || errMsg };
}

/**
 * @param {VaultwardenCliDeps} deps
 * @param {unknown} value
 * @returns {string}
 */
function bwEncodeJson(deps, value) {
  const r = spawnBw(deps, ["encode"], { capture: true, stdin: JSON.stringify(value) });
  if (!r.ok || !r.stdout) {
    throw new Error(`bw encode failed: ${r.stderr || r.stdout || "unknown error"}`);
  }
  return r.stdout;
}

/**
 * Drop the in-process item listing so the next read sees writes.
 */
export function clearBwItemCache() {
  processBwOrgItems = null;
  processBwOrgFullItems = null;
}

/**
 * @param {Record<string, unknown>} item
 * @returns {boolean}
 */
function itemIsTrashed(item) {
  return item.deletedDate != null && item.deletedDate !== "";
}

/**
 * Text `ENV_NAME` values on an item. Hidden or other field types with that name are ignored.
 * @param {Record<string, unknown>} item
 * @returns {string[]}
 */
export function textEnvNameValues(item) {
  const fields = Array.isArray(item.fields) ? item.fields : [];
  /** @type {string[]} */
  const out = [];
  for (const field of fields) {
    if (!field || typeof field !== "object" || Array.isArray(field)) continue;
    const row = /** @type {Record<string, unknown>} */ (field);
    if (row.name !== BW_ENV_NAME_FIELD) continue;
    if (row.type !== BW_FIELD_TYPE_TEXT) continue;
    if (typeof row.value === "string") out.push(row.value);
  }
  return out;
}

/**
 * @param {Record<string, unknown>} item
 * @returns {string | null}
 */
export function textEnvNameOf(item) {
  const values = textEnvNameValues(item);
  return values.length > 0 ? values[0] : null;
}

/**
 * @param {Record<string, unknown>} item
 * @returns {string}
 */
function describeBwItem(item) {
  const name = typeof item.name === "string" ? item.name : "";
  const id = typeof item.id === "string" ? item.id : "";
  return id ? `${JSON.stringify(name)} (${id})` : JSON.stringify(name);
}

/**
 * @param {unknown} e
 * @returns {boolean}
 */
export function isVaultwardenAmbiguityError(e) {
  const msg = e instanceof Error ? e.message : String(e);
  return msg.includes("is ambiguous");
}

/**
 * True when Vaultwarden itself could not be reached or unlocked.
 * A resolved item that `bw get item` cannot read is not an outage.
 * @param {unknown} e
 * @returns {boolean}
 */
export function isVaultwardenBackendOutage(e) {
  const msg = (e instanceof Error ? e.message : String(e)).toLowerCase();
  if (msg.includes("is ambiguous")) return false;
  if (msg.includes("bw get item") && msg.includes("not found")) return false;
  return (
    msg.includes("bw not found") ||
    msg.includes("bitwarden cli") ||
    msg.includes("list items failed") ||
    msg.includes("unlock failed") ||
    msg.includes("login failed") ||
    msg.includes("login --apikey failed") ||
    msg.includes("vault is locked") ||
    msg.includes("not logged in") ||
    msg.includes("config server failed") ||
    msg.includes("list organizations") ||
    msg.includes("session that failed validation")
  );
}

/**
 * @param {string} key
 * @param {Array<Record<string, unknown>>} matches
 * @param {"field" | "name"} kind
 * @returns {string}
 */
function ambiguityMessage(key, matches, kind) {
  const named = matches.map(describeBwItem).join(", ");
  if (kind === "field") {
    return `Vaultwarden lookup for ${key} is ambiguous: ${matches.length} items have ENV_NAME ${key}: ${named}`;
  }
  return `Vaultwarden lookup for ${key} is ambiguous: ${matches.length} items are named ${key}: ${named}`;
}

/**
 * Resolve one key against live items. Does not warn or throw.
 * A text `ENV_NAME` match wins over a different item whose name is the key.
 *
 * @param {Array<Record<string, unknown>>} items Already scoped, trash removed.
 * @param {string} key
 * @returns {{
 *   status: "field" | "name" | "missing" | "ambiguous";
 *   item: Record<string, unknown> | null;
 *   matches: Array<Record<string, unknown>>;
 *   ignoredNameMatches: Array<Record<string, unknown>>;
 *   kind: "field" | "name" | null;
 * }}
 */
export function resolveBwKeyLookup(items, key) {
  const live = items.filter((it) => it && typeof it === "object" && !itemIsTrashed(it));
  const fieldMatches = live.filter((it) => textEnvNameValues(it).includes(key));
  if (fieldMatches.length > 1) {
    return {
      status: "ambiguous",
      item: null,
      matches: fieldMatches,
      ignoredNameMatches: [],
      kind: "field",
    };
  }
  if (fieldMatches.length === 1) {
    const winner = fieldMatches[0];
    const ignoredNameMatches = live.filter((it) => it !== winner && it.name === key);
    return {
      status: "field",
      item: winner,
      matches: [winner],
      ignoredNameMatches,
      kind: "field",
    };
  }

  const nameMatches = live.filter((it) => {
    if (it.name !== key) return false;
    const envNames = textEnvNameValues(it);
    if (envNames.length === 0) return true;
    return envNames.includes(key);
  });
  if (nameMatches.length > 1) {
    return {
      status: "ambiguous",
      item: null,
      matches: nameMatches,
      ignoredNameMatches: [],
      kind: "name",
    };
  }
  if (nameMatches.length === 1) {
    return {
      status: "name",
      item: nameMatches[0],
      matches: nameMatches,
      ignoredNameMatches: [],
      kind: "name",
    };
  }
  return {
    status: "missing",
    item: null,
    matches: [],
    ignoredNameMatches: [],
    kind: null,
  };
}

/**
 * One index for finder, bulk read, listing, and check.
 * @param {Array<Record<string, unknown>>} items
 * @returns {{
 *   live: Array<Record<string, unknown>>;
 *   byKey: Map<string, ReturnType<typeof resolveBwKeyLookup>>;
 * }}
 */
export function buildBwSecretIndex(items) {
  const live = items.filter((it) => it && typeof it === "object" && !itemIsTrashed(it));
  /** @type {Set<string>} */
  const keys = new Set();
  for (const item of live) {
    for (const value of textEnvNameValues(item)) {
      if (value) keys.add(value);
    }
    if (typeof item.name === "string" && item.name) keys.add(item.name);
  }
  /** @type {Map<string, ReturnType<typeof resolveBwKeyLookup>>} */
  const byKey = new Map();
  for (const key of keys) byKey.set(key, resolveBwKeyLookup(live, key));
  return { live, byKey };
}

/**
 * Warn about ENV_NAME fields that lookup ignores or that are easy to mistype.
 * Does not print secret values.
 * @param {VaultwardenCliDeps} deps
 * @param {Array<Record<string, unknown>>} items
 */
export function warnBwEnvNameFieldIssues(deps, items) {
  for (const item of items) {
    if (!item || typeof item !== "object" || itemIsTrashed(item)) continue;
    const fields = Array.isArray(item.fields) ? item.fields : [];
    /** @type {Array<Record<string, unknown>>} */
    const envFields = [];
    for (const field of fields) {
      if (!field || typeof field !== "object" || Array.isArray(field)) continue;
      const row = /** @type {Record<string, unknown>} */ (field);
      if (row.name === BW_ENV_NAME_FIELD) envFields.push(row);
    }
    if (envFields.length > 1) {
      deps.warn(
        `[hdc] vaultwarden: ${describeBwItem(item)} has ${envFields.length} ENV_NAME fields`,
      );
    }
    for (const row of envFields) {
      if (row.type !== BW_FIELD_TYPE_TEXT) {
        deps.warn(
          `[hdc] vaultwarden: ${describeBwItem(item)} has a hidden ENV_NAME field; lookup ignores it`,
        );
      }
      if (typeof row.value === "string" && row.value !== row.value.trim()) {
        deps.warn(
          `[hdc] vaultwarden: ${describeBwItem(item)} ENV_NAME value has leading or trailing spaces`,
        );
      }
    }
  }
}

/**
 * Shared item lookup. A text custom field `ENV_NAME` whose value equals `key` wins.
 * Name fallback applies only when the item has no text `ENV_NAME`, or that field equals `key`.
 * An item whose name equals `key` but whose `ENV_NAME` is a different key does not match.
 *
 * @param {VaultwardenCliDeps} deps
 * @param {Array<Record<string, unknown>>} items Already scoped, trash removed.
 * @param {string} key
 * @returns {{ item: Record<string, unknown> | null; via: "field" | "name" | null }}
 */
export function findBwItemByKey(deps, items, key) {
  const resolved = resolveBwKeyLookup(items, key);
  if (resolved.status === "ambiguous") {
    throw new Error(ambiguityMessage(key, resolved.matches, resolved.kind === "name" ? "name" : "field"));
  }
  if (resolved.status === "field" && resolved.item && resolved.ignoredNameMatches.length > 0) {
    deps.warn(
      `[hdc] vaultwarden: ${key} matches ENV_NAME on ${describeBwItem(resolved.item)}; ignoring name match ${resolved.ignoredNameMatches.map(describeBwItem).join(", ")}`,
    );
  }
  if (resolved.status === "field" || resolved.status === "name") {
    return { item: resolved.item, via: resolved.status };
  }
  return { item: null, via: null };
}

/**
 * @param {VaultwardenCliDeps} deps
 * @param {string} session
 * @param {string} itemId
 * @returns {Record<string, unknown>}
 */
function bwGetItem(deps, session, itemId) {
  const r = spawnBw(deps, ["get", "item", itemId], { capture: true, session });
  if (!r.ok || !r.stdout) {
    const detail = (r.stderr || r.stdout || "unknown error").trim();
    // A by-id miss is not a backend outage. Name the id so callers do not
    // treat "Not found." as a reason to read the local vault.
    if (/not found/i.test(detail)) {
      throw new Error(`bw get item ${itemId} failed: Not found.`);
    }
    throw new Error(`bw get item ${itemId} failed: ${detail}`);
  }
  try {
    const parsed = JSON.parse(r.stdout);
    if (!parsed || typeof parsed !== "object") {
      throw new Error("invalid item JSON");
    }
    return /** @type {Record<string, unknown>} */ (parsed);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.startsWith("bw get item ")) throw e;
    throw new Error(`bw get item ${itemId} returned invalid JSON: ${msg}`);
  }
}

/**
 * @param {string[]} urls
 * @returns {Array<{ uri: string; match: null }>}
 */
export function normalizeLoginUris(urls) {
  /** @type {string[]} */
  const seen = [];
  for (const raw of urls) {
    const uri = String(raw ?? "").trim();
    if (!uri || seen.includes(uri)) continue;
    seen.push(uri);
  }
  return seen.map((uri) => ({ uri, match: null }));
}

/**
 * @param {Record<string, unknown>} item
 * @returns {string[]}
 */
export function loginUrisFromBwItem(item) {
  const login = item.login && typeof item.login === "object" ? item.login : null;
  const uris = login && Array.isArray(login.uris) ? login.uris : [];
  /** @type {string[]} */
  const out = [];
  for (const row of uris) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const uri = typeof row.uri === "string" ? row.uri.trim() : "";
    if (uri) out.push(uri);
  }
  return out;
}

/**
 * @param {VaultwardenCliDeps} deps
 * @param {string} session
 * @param {string} itemId
 * @param {{ password?: string; uris?: string[] }} patch
 */
function bwUpdateLoginItem(deps, session, itemId, patch) {
  const item = bwGetItem(deps, session, itemId);
  const login =
    item.login && typeof item.login === "object"
      ? /** @type {Record<string, unknown>} */ ({ ...item.login })
      : {};
  if (typeof patch.password === "string") login.password = patch.password;
  if (Array.isArray(patch.uris)) login.uris = normalizeLoginUris(patch.uris);
  item.login = login;
  const encoded = bwEncodeJson(deps, item);
  // Encoded JSON includes the secret. Pass it on stdin, never on argv (also safe for Windows .cmd shims).
  const r = spawnBw(deps, ["edit", "item", itemId], { capture: true, session, stdin: encoded });
  if (!r.ok) {
    throw new Error(`bw edit item failed: ${r.stderr || r.stdout || "unknown error"}`);
  }
  clearBwItemCache();
}

/**
 * @param {VaultwardenCliDeps} deps
 * @param {string} session
 * @param {string} itemId
 * @param {string} password
 */
function bwUpdateLoginPassword(deps, session, itemId, password) {
  bwUpdateLoginItem(deps, session, itemId, { password });
}

/**
 * @param {VaultwardenCliDeps} deps
 * @param {string} session
 * @param {{ name: string; password: string; organizationId: string; collectionId: string; uris?: string[] }} opts
 * @returns {string | null} created item id when returned by bw
 */
function bwCreateOrgLoginItem(deps, session, opts) {
  const item = {
    organizationId: opts.organizationId,
    collectionIds: [opts.collectionId],
    type: 1,
    name: opts.name,
    fields: [{ name: BW_ENV_NAME_FIELD, value: opts.name, type: BW_FIELD_TYPE_TEXT }],
    login: {
      uris: normalizeLoginUris(opts.uris ?? []),
      username: opts.name,
      password: opts.password,
      totp: null,
    },
  };

  const encoded = bwEncodeJson(deps, item);
  const r = spawnBw(deps, ["create", "item"], { capture: true, session, stdin: encoded });
  if (!r.ok) {
    throw new Error(`bw create item failed for ${opts.name}: ${r.stderr || r.stdout || "unknown error"}`);
  }
  clearBwItemCache();

  try {
    const created = JSON.parse(r.stdout);
    if (created && typeof created === "object" && typeof created.id === "string") {
      return created.id;
    }
  } catch {
    // fall through
  }
  return null;
}

/**
 * @param {VaultwardenCliDeps} deps
 * @param {string} url
 */
export function ensureBwConfigured(deps, url) {
  const r = spawnBw(deps, ["config", "server", url], { capture: true, allowMissing: true });
  if (r.ok) {
    deps.log(`[hdc] vaultwarden: configuring bw server ${url}`);
    return;
  }
  const msg = (r.stderr || r.stdout || "").toLowerCase();
  if (msg.includes("logout required") && bwLoginCheck(deps).ok) {
    deps.log(`[hdc] vaultwarden: bw already logged in (server config unchanged)`);
    return;
  }
  throw new Error(`bw config server failed: ${r.stderr || r.stdout || "unknown error"}`);
}

/**
 * @param {VaultwardenCliDeps} deps
 */
function bwLoginCheck(deps) {
  return spawnBw(deps, ["login", "--check"], { capture: true, allowMissing: true });
}

/**
 * @param {VaultwardenCliDeps} deps
 * @param {string} email
 * @param {string} masterPassword
 */
function bwLogin(deps, email, masterPassword) {
  deps.log(`[hdc] vaultwarden: logging in as ${email}`);
  const r = spawnBw(deps, ["login", email, "--passwordenv", "BW_PASSWORD", "--raw"], {
    capture: true,
    password: masterPassword,
  });
  if (!r.ok) {
    throw new Error(`bw login failed: ${r.stderr || r.stdout || "invalid credentials"}`);
  }
}

/**
 * @param {VaultwardenCliDeps} deps
 * @param {string} clientId
 * @param {string} clientSecret
 */
function bwLoginApiKey(deps, clientId, clientSecret) {
  deps.log("[hdc] vaultwarden: logging in with API key");
  const r = spawnBw(deps, ["login", "--apikey"], {
    capture: true,
    apiKey: { clientId, clientSecret },
  });
  if (!r.ok) {
    throw new Error(`bw login --apikey failed: ${r.stderr || r.stdout || "invalid API key"}`);
  }
}

/**
 * @param {VaultwardenCliDeps} deps
 * @param {(key: string) => Promise<string | null>} readLocalSecret
 * @returns {Promise<{ clientId: string; clientSecret: string } | null>}
 */
async function resolveVaultwardenApiKeyCredentials(deps, readLocalSecret) {
  let clientId = String(deps.env.HDC_VAULTWARDEN_KEY_CLIENT_ID ?? "").trim();
  let clientSecret = String(deps.env.HDC_VAULTWARDEN_KEY_CLIENT_SECRET ?? "").trim();
  const email = String(deps.env.HDC_VAULTWARDEN_EMAIL ?? "").trim();
  if (!clientId && !clientSecret && email) {
    return null;
  }
  if (!clientId) {
    const stored = await readLocalSecret("HDC_VAULTWARDEN_KEY_CLIENT_ID");
    if (typeof stored === "string" && stored.length > 0) clientId = stored;
  }
  if (!clientSecret) {
    const stored = await readLocalSecret("HDC_VAULTWARDEN_KEY_CLIENT_SECRET");
    if (typeof stored === "string" && stored.length > 0) clientSecret = stored;
  }
  if (clientId && clientSecret) return { clientId, clientSecret };
  return null;
}

/**
 * @param {VaultwardenCliDeps} deps
 * @param {string} masterPassword
 * @returns {string}
 */
function bwUnlockRaw(deps, masterPassword) {
  const r = spawnBw(deps, ["unlock", "--passwordenv", "BW_PASSWORD", "--raw"], {
    capture: true,
    password: masterPassword,
  });
  if (!r.ok || !r.stdout) {
    throw new Error(`bw unlock failed: ${r.stderr || r.stdout || "invalid master password"}`);
  }
  return r.stdout.trim();
}

/**
 * @param {string} msg
 * @returns {string}
 */
function formatBwErrorMessage(msg) {
  const raw = String(msg || "unknown error");
  const firstLine = raw.split("\n")[0].trim();
  if (/master password/i.test(firstLine)) {
    return "session invalid (master password required)";
  }
  if (firstLine.includes("ERR_USE_AFTER_CLOSE")) {
    return "session invalid (bw interactive prompt failed)";
  }
  return firstLine.length > 240 ? `${firstLine.slice(0, 237)}...` : firstLine;
}

/**
 * @param {VaultwardenCliDeps} deps
 * @param {string} session
 */
function bwSessionIsValid(deps, session) {
  const collectionId = vaultwardenCollectionIdFromEnv(deps.env);
  if (collectionId) {
    const r = spawnBw(deps, ["list", "items", "--collectionid", collectionId], {
      capture: true,
      session,
      allowMissing: true,
    });
    return r.ok;
  }
  const r = spawnBw(deps, ["list", "organizations"], { capture: true, session, allowMissing: true });
  return r.ok;
}

/**
 * @param {VaultwardenCliDeps} deps
 * @param {string} session
 * @returns {Array<{ id: string; name: string }>}
 */
function bwListOrganizations(deps, session) {
  const r = spawnBw(deps, ["list", "organizations"], { capture: true, session });
  if (!r.ok || !r.stdout) {
    throw new Error(
      `bw list organizations failed: ${formatBwErrorMessage(r.stderr || r.stdout)}; set HDC_VAULTWARDEN_ORGANIZATION_ID in .env`,
    );
  }
  let orgs;
  try {
    orgs = JSON.parse(r.stdout);
  } catch {
    throw new Error("bw list organizations returned invalid JSON");
  }
  if (!Array.isArray(orgs)) {
    throw new Error("bw list organizations returned unexpected data");
  }
  return orgs
    .map((o) =>
      o && typeof o === "object" && typeof o.id === "string" && typeof o.name === "string"
        ? { id: o.id, name: o.name }
        : null,
    )
    .filter((o) => o !== null);
}

/**
 * @param {Array<{ id: string; name: string }>} orgs
 */
function formatOrganizationChoices(orgs) {
  if (orgs.length === 0) return "none";
  return orgs.map((o) => `${o.name} (${o.id})`).join(", ");
}

/**
 * @param {VaultwardenCliDeps} deps
 * @param {string} session
 * @returns {string}
 */
export function resolveBwOrganizationId(deps, session) {
  if (processBwOrganizationId) return processBwOrganizationId;

  const fromEnv = vaultwardenOrganizationIdFromEnv(deps.env);
  if (fromEnv) {
    processBwOrganizationId = fromEnv;
    return fromEnv;
  }

  const orgs = bwListOrganizations(deps, session);
  const name = vaultwardenOrganizationNameFromEnv(deps.env);
  const byName = orgs.find((o) => o.name === name);
  if (byName) {
    processBwOrganizationId = byName.id;
    return byName.id;
  }

  const email = String(deps.env.HDC_VAULTWARDEN_EMAIL ?? "").trim() || "your account";
  if (fromEnv && orgs.length === 0) {
    throw new Error(
      `HDC_VAULTWARDEN_ORGANIZATION_ID is set but ${email} has no Vaultwarden organizations (bw list organizations returned none). ` +
        "Create or join organization " +
        JSON.stringify(name) +
        " in the Vaultwarden web UI, accept any invitation, run bw sync, then set HDC_VAULTWARDEN_ORGANIZATION_ID to the id from bw list organizations. " +
        "Remove the current value if it was copied from the Vaultwarden admin panel.",
    );
  }
  if (fromEnv) {
    throw new Error(
      `HDC_VAULTWARDEN_ORGANIZATION_ID ${JSON.stringify(fromEnv)} is not accessible to ${email}. ` +
        `Available organizations: ${formatOrganizationChoices(orgs)}. ` +
        "Update .env with an id from bw list organizations.",
    );
  }
  throw new Error(
    `Vaultwarden organization ${JSON.stringify(name)} not found for ${email} (available: ${formatOrganizationChoices(orgs)}). ` +
      "Create the organization in the Vaultwarden web UI or set HDC_VAULTWARDEN_ORGANIZATION_ID in .env.",
  );
}

/**
 * @param {VaultwardenCliDeps} deps
 * @param {string} session
 * @param {string} orgId
 * @returns {string}
 */
export function resolveBwCollectionId(deps, session, orgId) {
  if (processBwCollectionId) return processBwCollectionId;

  const fromEnv = vaultwardenCollectionIdFromEnv(deps.env);
  if (!fromEnv) {
    throw new Error(
      "HDC_VAULTWARDEN_COLLECTION_ID must be set in .env for the vaultwarden secret backend (bw list org-collections --organizationid <orgId>)",
    );
  }

  processBwCollectionId = fromEnv;
  return fromEnv;
}

/**
 * @param {VaultwardenCliDeps} deps
 * @param {string} session
 * @returns {{ organizationId: string; collectionId: string }}
 */
export function resolveBwOrgContext(deps, session) {
  const organizationId = resolveBwOrganizationId(deps, session);
  const collectionId = resolveBwCollectionId(deps, session, organizationId);
  return { organizationId, collectionId };
}

/**
 * @param {VaultwardenCliDeps} deps
 * @param {() => Promise<string | null>} readLocalSecret Read bootstrap key from local hdc vault.
 * @param {(key: string, value: string) => Promise<void>} writeLocalSecret
 * @returns {Promise<string>} BW session key
 */
export async function ensureBwUnlocked(deps, readLocalSecret, writeLocalSecret) {
  if (processBwSession) return processBwSession;
  if (!processBwUnlockPromise) {
    processBwUnlockPromise = ensureBwUnlockedInner(deps, readLocalSecret, writeLocalSecret).finally(() => {
      processBwUnlockPromise = null;
    });
  }
  return processBwUnlockPromise;
}

/**
 * @param {VaultwardenCliDeps} deps
 * @param {() => Promise<string | null>} readLocalSecret
 * @param {(key: string, value: string) => Promise<void>} writeLocalSecret
 * @returns {Promise<string>}
 */
async function ensureBwUnlockedInner(deps, readLocalSecret, writeLocalSecret) {
  if (processBwSession) return processBwSession;

  const url = String(deps.env.HDC_VAULTWARDEN_URL ?? "").trim();
  if (!url) {
    throw new Error("HDC_VAULTWARDEN_URL must be set for the vaultwarden secret backend");
  }

  ensureBwConfigured(deps, url);

  const inheritedSession = String(deps.env.BW_SESSION ?? "").trim();
  if (inheritedSession && bwSessionIsValid(deps, inheritedSession)) {
    processBwSession = inheritedSession;
    deps.log("[hdc] vaultwarden: reusing BW_SESSION from environment.");
    return processBwSession;
  }

  const apiKeyCreds = await resolveVaultwardenApiKeyCredentials(deps, readLocalSecret);
  const email = String(deps.env.HDC_VAULTWARDEN_EMAIL ?? "").trim();
  const useApiKey = apiKeyCreds !== null;

  if (!useApiKey && !email) {
    throw new Error(
      "Vaultwarden auth required: set HDC_VAULTWARDEN_KEY_CLIENT_ID and HDC_VAULTWARDEN_KEY_CLIENT_SECRET, or HDC_VAULTWARDEN_EMAIL",
    );
  }

  /** @type {string | null} */
  let masterPassword = null;
  /** @type {boolean} */
  let passwordFromPrompt = false;

  const stored = await readLocalSecret("HDC_VAULTWARDEN_MASTER_PASSWORD");
  if (typeof stored === "string" && stored.length > 0) {
    masterPassword = stored;
  }
  if (!masterPassword) {
    const fromEnv = String(deps.env.HDC_VAULTWARDEN_MASTER_PASSWORD ?? "").trim();
    if (fromEnv) masterPassword = fromEnv;
  }

  if (!masterPassword) {
    masterPassword = await deps.readLineQuestion("Vaultwarden master password: ", { mask: true });
    passwordFromPrompt = true;
    if (!masterPassword) {
      deps.error("Aborted (empty Vaultwarden master password).");
      throw new Error("empty Vaultwarden master password");
    }
  }

  /**
   * @param {string} pass
   */
  function ensureLoggedIn(pass) {
    if (bwLoginCheck(deps).ok) return;
    if (useApiKey && apiKeyCreds) {
      bwLoginApiKey(deps, apiKeyCreds.clientId, apiKeyCreds.clientSecret);
      return;
    }
    bwLogin(deps, email, pass);
  }

  ensureLoggedIn(masterPassword);

  let session;
  try {
    session = bwUnlockRaw(deps, masterPassword);
  } catch (e) {
    if (!passwordFromPrompt) {
      deps.warn("Stored Vaultwarden master password did not unlock; enter it interactively.");
      masterPassword = await deps.readLineQuestion("Vaultwarden master password: ", { mask: true });
      passwordFromPrompt = true;
      ensureLoggedIn(masterPassword);
      session = bwUnlockRaw(deps, masterPassword);
    } else {
      throw e;
    }
  }

  if (!bwSessionIsValid(deps, session)) {
    throw new Error("bw unlock returned a session that failed validation");
  }

  processBwSession = session;
  deps.log("[hdc] vaultwarden: vault unlocked (session cached for this command).");

  if (passwordFromPrompt) {
    const storedAfter = await readLocalSecret("HDC_VAULTWARDEN_MASTER_PASSWORD");
    if (!storedAfter) {
      const save = await deps.readLineQuestion("Store Vaultwarden master password in hdc vault? [y/N]: ", {
        mask: false,
      });
      if (/^y(es)?$/i.test(save.trim())) {
        await writeLocalSecret("HDC_VAULTWARDEN_MASTER_PASSWORD", masterPassword);
        deps.log("[hdc] vaultwarden: saved HDC_VAULTWARDEN_MASTER_PASSWORD to local hdc vault.");
      }
    }
  }

  return session;
}

/**
 * @param {VaultwardenCliDeps} deps
 * @param {string} session
 * @param {string} stdout
 * @returns {Array<Record<string, unknown>>}
 */
function parseBwItemList(stdout) {
  if (!stdout) return [];
  let items;
  try {
    items = JSON.parse(stdout);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(`bw list items returned invalid JSON: ${msg}`);
  }
  if (!Array.isArray(items)) {
    throw new Error("bw list items returned unexpected data");
  }
  return items;
}

/**
 * Key this item is listed under. A leftover name that lost to an ENV_NAME match
 * still shows the name, but it is not treated as a duplicate of the winning key.
 * @param {Record<string, unknown>} item
 * @param {ReturnType<typeof buildBwSecretIndex>} index
 * @returns {string}
 */
function listingKeyForItem(item, index) {
  for (const value of textEnvNameValues(item)) {
    const resolved = index.byKey.get(value);
    if (!resolved) continue;
    if (resolved.item === item) return value;
    if (resolved.status === "ambiguous" && resolved.matches.includes(item)) return value;
  }
  const name = typeof item.name === "string" ? item.name : "";
  if (!name) return textEnvNameOf(item) ?? "";
  const byName = index.byKey.get(name);
  if (byName && (byName.item === item || (byName.status === "ambiguous" && byName.matches.includes(item)))) {
    return name;
  }
  return name;
}

/**
 * @param {Record<string, unknown>} item
 * @param {string} key
 * @param {ReturnType<typeof buildBwSecretIndex>} index
 * @returns {boolean}
 */
function listingItemIsDuplicate(item, key, index) {
  if (!key) return false;
  const resolved = index.byKey.get(key);
  return Boolean(resolved && resolved.status === "ambiguous" && resolved.matches.includes(item));
}

/**
 * Keep the collection listing already requested with `--collectionid`.
 * Drop trash and items that name a different organization or collection.
 * @param {Record<string, unknown>} item
 * @param {string} organizationId
 * @param {string} collectionId
 */
function itemInOrgCollection(item, organizationId, collectionId) {
  if (!item || typeof item !== "object") return false;
  if (typeof item.name !== "string" || typeof item.id !== "string") return false;
  if (itemIsTrashed(item)) return false;
  if (item.organizationId !== organizationId) return false;
  if (Array.isArray(item.collectionIds) && !item.collectionIds.includes(collectionId)) return false;
  return true;
}

/**
 * @param {VaultwardenCliDeps} deps
 * @param {string} session
 * @param {string} organizationId
 * @param {string} collectionId
 * @returns {Array<{ id: string; name: string; organizationId?: string }>}
 */
function bwFetchOrgFullItems(deps, session, organizationId, collectionId) {
  if (processBwOrgFullItems) return processBwOrgFullItems;
  const r = spawnBw(deps, ["list", "items", "--collectionid", collectionId], { capture: true, session });
  if (!r.ok) {
    throw new Error(`bw list items failed: ${r.stderr || r.stdout || "unknown error"}`);
  }
  const items = parseBwItemList(r.stdout);
  processBwOrgFullItems = items.filter((it) => itemInOrgCollection(it, organizationId, collectionId));
  processBwOrgItems = processBwOrgFullItems.map((it) => ({
    id: /** @type {string} */ (it.id),
    name: /** @type {string} */ (it.name),
    organizationId: typeof it.organizationId === "string" ? it.organizationId : undefined,
    envName: textEnvNameOf(it),
  }));
  return processBwOrgFullItems;
}

/**
 * @param {VaultwardenCliDeps} deps
 * @param {string} session
 * @param {string} organizationId
 * @param {string} collectionId
 * @returns {Array<{ id: string; name: string; organizationId?: string }>}
 */
function bwListOrgItems(deps, session, organizationId, collectionId) {
  bwFetchOrgFullItems(deps, session, organizationId, collectionId);
  return processBwOrgItems ?? [];
}

/**
 * @param {VaultwardenCliDeps} deps
 * @param {string} session
 * @param {string} itemName
 * @param {string} organizationId
 * @returns {Record<string, unknown> | null}
 */
function bwFindOrgFullItem(deps, session, itemName, organizationId) {
  const { collectionId } = resolveBwOrgContext(deps, session);
  const items = bwFetchOrgFullItems(deps, session, organizationId, collectionId);
  return findBwItemByKey(deps, items, itemName).item;
}

/**
 * @param {VaultwardenCliDeps} deps
 * @param {string} session
 * @param {string} itemName
 * @param {string | null} organizationId null = personal vault only
 */
function bwFindItemId(deps, session, itemName, organizationId) {
  if (organizationId) {
    const item = bwFindOrgFullItem(deps, session, itemName, organizationId);
    return item && typeof item.id === "string" ? item.id : null;
  }
  // Personal vault: list every item, then use the same ENV_NAME / name resolver.
  // `list items --search <key>` only matches name and username, so a renamed
  // item whose descriptive name does not contain the old key would be missed.
  const r = spawnBw(deps, ["list", "items"], { capture: true, session });
  if (!r.ok) {
    throw new Error(`bw list items failed: ${r.stderr || r.stdout || "unknown error"}`);
  }
  const items = parseBwItemList(r.stdout).filter((it) => {
    if (!it || typeof it !== "object" || typeof it.id !== "string") return false;
    if (itemIsTrashed(it)) return false;
    return !it.organizationId;
  });
  const found = findBwItemByKey(deps, items, itemName).item;
  return found && typeof found.id === "string" ? found.id : null;
}

/**
 * Read the hdc secret from an already-resolved item. Prefer the list payload;
 * if password and notes are absent, re-read with `bw get item <id>`.
 * Never calls `bw get password`: that command returns "Not found." for secure
 * notes and for logins with an empty password.
 *
 * @param {VaultwardenCliDeps} deps
 * @param {string} session
 * @param {Record<string, unknown>} item
 * @returns {string | null}
 */
function bwSecretFromResolvedItem(deps, session, item) {
  const fromList = extractSecretFromBwItem(item);
  if (typeof fromList === "string" && fromList.length > 0) return fromList;
  if (typeof item.id !== "string" || !item.id) return null;
  return extractSecretFromBwItem(bwGetItem(deps, session, item.id));
}

/**
 * @param {VaultwardenCliDeps} deps
 * @param {string} session
 * @param {string} itemId
 * @param {string} organizationId
 * @param {string} collectionId
 */
function bwAssignItemToCollection(deps, session, itemId, organizationId, collectionId) {
  const encoded = bwEncodeJson(deps, [collectionId]);
  const r = spawnBw(
    deps,
    ["edit", "item-collections", itemId, encoded, "--organizationid", organizationId],
    { capture: true, session },
  );
  if (!r.ok) {
    throw new Error(`bw edit item-collections failed: ${r.stderr || r.stdout || "unknown error"}`);
  }
  clearBwItemCache();
}

/**
 * @param {VaultwardenCliDeps} deps
 * @param {string} session
 * @param {string} itemId
 * @param {string} organizationId
 * @param {string} collectionId
 */
function bwMoveItemToOrg(deps, session, itemId, organizationId, collectionId) {
  const encoded = bwEncodeJson(deps, [collectionId]);
  const r = spawnBw(deps, ["move", itemId, organizationId, encoded], { capture: true, session });
  if (!r.ok) {
    throw new Error(`bw move failed: ${r.stderr || r.stdout || "unknown error"}`);
  }
  clearBwItemCache();
}

/**
 * Read hdc secret value from a Bitwarden item (login password or secure-note body).
 * @param {Record<string, unknown>} item
 * @returns {string | null}
 */
function extractSecretFromBwItem(item) {
  const login = item.login && typeof item.login === "object" ? item.login : null;
  if (login && typeof login.password === "string" && login.password.length > 0) {
    return login.password;
  }
  if (typeof item.notes === "string" && item.notes.length > 0) {
    return item.notes;
  }
  return null;
}

/**
 * Whether a login item has a non-empty password or notes. Does not return the value.
 * @param {Record<string, unknown>} item
 * @returns {boolean}
 */
export function bwItemHasSecretValue(item) {
  return extractSecretFromBwItem(item) !== null;
}

/**
 * Extract username + password from a Bitwarden login item (or null if incomplete).
 * @param {Record<string, unknown>} item
 * @returns {{ username: string; password: string } | null}
 */
export function extractLoginCredentialsFromBwItem(item) {
  const login = item.login && typeof item.login === "object" ? /** @type {Record<string, unknown>} */ (item.login) : null;
  if (!login) return null;
  const username = typeof login.username === "string" ? login.username.trim() : "";
  const password = typeof login.password === "string" ? login.password : "";
  if (!username || !password) return null;
  return { username, password };
}

/**
 * @param {VaultwardenCliDeps} deps
 * @param {string} session
 * @param {string} itemName
 * @returns {string | null}
 */
export function bwGetPassword(deps, session, itemName) {
  const { organizationId } = resolveBwOrgContext(deps, session);
  const cachedItem = bwFindOrgFullItem(deps, session, itemName, organizationId);
  if (!cachedItem) return null;
  return bwSecretFromResolvedItem(deps, session, cachedItem);
}

/**
 * Read login username + password from an org login item (e.g. HDC_MESHCENTRAL_USER).
 * @param {VaultwardenCliDeps} deps
 * @param {string} session
 * @param {string} itemName
 * @returns {{ username: string; password: string } | null}
 */
export function bwGetLoginCredentials(deps, session, itemName) {
  const { organizationId } = resolveBwOrgContext(deps, session);
  const cachedItem = bwFindOrgFullItem(deps, session, itemName, organizationId);
  if (cachedItem) {
    const fromList = extractLoginCredentialsFromBwItem(cachedItem);
    if (fromList) return fromList;
    if (cachedItem.login && typeof cachedItem.login === "object") return null;
  }
  const itemId =
    cachedItem && typeof cachedItem.id === "string"
      ? cachedItem.id
      : bwFindItemId(deps, session, itemName, organizationId);
  if (!itemId) return null;
  return extractLoginCredentialsFromBwItem(bwGetItem(deps, session, itemId));
}

/**
 * @param {VaultwardenCliDeps} deps
 * @param {string} session
 * @param {string} itemName
 * @returns {boolean}
 */
export function bwItemExistsInOrg(deps, session, itemName) {
  const { organizationId } = resolveBwOrgContext(deps, session);
  return Boolean(bwFindItemId(deps, session, itemName, organizationId));
}

/**
 * @param {VaultwardenCliDeps} deps
 * @param {string} session
 * @param {string} itemName
 * @returns {boolean}
 */
export function bwItemHasSecret(deps, session, itemName) {
  const value = bwGetPassword(deps, session, itemName);
  return typeof value === "string" && value.length > 0;
}

/**
 * @param {VaultwardenCliDeps} deps
 * @param {string} session
 * @param {string} itemName
 * @param {string} value
 * @param {{ uris?: string[] }} [opts]
 */
export function bwSetPassword(deps, session, itemName, value, opts = {}) {
  const { organizationId, collectionId } = resolveBwOrgContext(deps, session);
  const uris = Array.isArray(opts.uris) ? opts.uris : undefined;

  clearBwItemCache();

  const orgItemId = bwFindItemId(deps, session, itemName, organizationId);
  if (orgItemId) {
    try {
      // Update the secret only. Name, URLs, notes, username, TOTP, fields, folder,
      // collections, favourite, and password history stay on the full item JSON.
      bwUpdateLoginItem(deps, session, orgItemId, { password: value });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new Error(`bw edit item failed for ${itemName}: ${msg}`);
    }
    return;
  }

  const personalItemId = bwFindItemId(deps, session, itemName, null);
  if (personalItemId) {
    bwMoveItemToOrg(deps, session, personalItemId, organizationId, collectionId);
    try {
      bwUpdateLoginItem(deps, session, personalItemId, { password: value });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new Error(`bw edit item failed for ${itemName}: ${msg}`);
    }
    return;
  }

  const createdId = bwCreateOrgLoginItem(deps, session, {
    name: itemName,
    password: value,
    organizationId,
    collectionId,
    uris,
  });
  if (!createdId) {
    const foundId = bwFindItemId(deps, session, itemName, organizationId);
    if (foundId) {
      bwAssignItemToCollection(deps, session, foundId, organizationId, collectionId);
    }
  }
}

/**
 * @param {VaultwardenCliDeps} deps
 * @param {string} session
 * @param {string} itemName
 * @returns {string[]}
 */
export function bwGetLoginUris(deps, session, itemName) {
  const { organizationId } = resolveBwOrgContext(deps, session);
  const cachedItem = bwFindOrgFullItem(deps, session, itemName, organizationId);
  if (cachedItem) return loginUrisFromBwItem(cachedItem);
  const itemId = cachedItem && typeof cachedItem.id === "string" ? cachedItem.id : bwFindItemId(deps, session, itemName, organizationId);
  if (!itemId) return [];
  return loginUrisFromBwItem(bwGetItem(deps, session, itemId));
}

/**
 * @param {VaultwardenCliDeps} deps
 * @param {string} session
 * @param {string} itemName
 * @param {string[]} uris
 */
export function bwUpdateLoginUris(deps, session, itemName, uris) {
  const { organizationId } = resolveBwOrgContext(deps, session);
  const cachedItem = bwFindOrgFullItem(deps, session, itemName, organizationId);
  let itemId =
    cachedItem && typeof cachedItem.id === "string"
      ? cachedItem.id
      : bwFindItemId(deps, session, itemName, organizationId);
  if (!itemId) {
    throw new Error(`bw update uris failed for ${itemName}: item not found in organization`);
  }
  bwUpdateLoginItem(deps, session, itemId, { uris });
  processBwOrgFullItems = null;
  processBwOrgItems = null;
}

/**
 * @param {VaultwardenCliDeps} deps
 * @param {string} session
 * @returns {string[]}
 */
export function bwListItemNames(deps, session) {
  const { organizationId, collectionId } = resolveBwOrgContext(deps, session);
  const items = bwFetchOrgFullItems(deps, session, organizationId, collectionId);
  const index = buildBwSecretIndex(items);
  /** @type {string[]} */
  const keys = [];
  for (const [key, resolved] of index.byKey) {
    if (resolved.status === "field" || resolved.status === "name") keys.push(key);
  }
  return keys.sort();
}

/**
 * Organization collection items with the resolved hdc key. Never includes secret values.
 * @param {VaultwardenCliDeps} deps
 * @param {string} session
 * @returns {Array<{ id: string; name: string; envName: string | null; key: string; duplicate: boolean }>}
 */
export function bwListOrgItemEntries(deps, session) {
  const { organizationId, collectionId } = resolveBwOrgContext(deps, session);
  const items = bwFetchOrgFullItems(deps, session, organizationId, collectionId);
  const index = buildBwSecretIndex(items);
  warnBwEnvNameFieldIssues(deps, index.live);
  for (const [key, resolved] of index.byKey) {
    if (resolved.status === "field" && resolved.item && resolved.ignoredNameMatches.length > 0) {
      deps.warn(
        `[hdc] vaultwarden: ${key} matches ENV_NAME on ${describeBwItem(resolved.item)}; ignoring name match ${resolved.ignoredNameMatches.map(describeBwItem).join(", ")}`,
      );
    }
  }
  const rows = items.map((it) => {
    const key = listingKeyForItem(it, index);
    return {
      id: /** @type {string} */ (it.id),
      name: typeof it.name === "string" ? it.name : "",
      envName: textEnvNameOf(it),
      key,
      duplicate: listingItemIsDuplicate(it, key, index),
    };
  });
  return rows.sort((a, b) => a.key.localeCompare(b.key) || a.name.localeCompare(b.name));
}

/**
 * Read-only resolution of one key. Does not return secret values.
 * @param {VaultwardenCliDeps} deps
 * @param {string} session
 * @param {string} key
 * @returns {{ key: string; status: "field" | "name" | "missing" | "ambiguous"; name: string | null; envName: string | null; items: string[] }}
 */
export function bwCheckSecretKey(deps, session, key) {
  const { organizationId, collectionId } = resolveBwOrgContext(deps, session);
  const items = bwFetchOrgFullItems(deps, session, organizationId, collectionId);
  const resolved = resolveBwKeyLookup(items, key);
  if (resolved.status === "ambiguous") {
    return {
      key,
      status: "ambiguous",
      name: null,
      envName: null,
      items: resolved.matches.map(describeBwItem),
    };
  }
  if (!resolved.item || (resolved.status !== "field" && resolved.status !== "name")) {
    return { key, status: "missing", name: null, envName: null, items: [] };
  }
  return {
    key,
    status: resolved.status,
    name: typeof resolved.item.name === "string" ? resolved.item.name : null,
    envName: textEnvNameOf(resolved.item),
    items: [describeBwItem(resolved.item)],
  };
}

/**
 * Same finder as getSecret / bwGetPassword (ENV_NAME field, then item name).
 * Returns the item id for hashing and whether the value is empty. Never returns the value.
 * @param {VaultwardenCliDeps} deps
 * @param {string} session
 * @param {string} key
 * @returns {{
 *   key: string;
 *   status: "field" | "name" | "missing" | "ambiguous";
 *   name: string | null;
 *   envName: string | null;
 *   items: string[];
 *   itemId: string | null;
 *   empty: boolean;
 * }}
 */
export function bwInspectSecretKey(deps, session, key) {
  const { organizationId, collectionId } = resolveBwOrgContext(deps, session);
  const items = bwFetchOrgFullItems(deps, session, organizationId, collectionId);
  const resolved = resolveBwKeyLookup(items, key);
  const namesOnly = (matches) =>
    matches.map((it) => JSON.stringify(typeof it.name === "string" ? it.name : ""));
  if (resolved.status === "ambiguous") {
    return {
      key,
      status: "ambiguous",
      name: null,
      envName: null,
      items: namesOnly(resolved.matches),
      itemId: null,
      empty: false,
    };
  }
  if (!resolved.item || (resolved.status !== "field" && resolved.status !== "name")) {
    return {
      key,
      status: "missing",
      name: null,
      envName: null,
      items: [],
      itemId: null,
      empty: false,
    };
  }
  const item = resolved.item;
  return {
    key,
    status: resolved.status,
    name: typeof item.name === "string" ? item.name : null,
    envName: textEnvNameOf(item),
    items: namesOnly([item]),
    itemId: typeof item.id === "string" && item.id ? item.id : null,
    empty: !bwItemHasSecretValue(item),
  };
}

/**
 * @param {VaultwardenCliDeps} deps
 * @param {string} session
 * @param {string} itemName
 */
export function bwDeleteItem(deps, session, itemName) {
  const { organizationId } = resolveBwOrgContext(deps, session);
  const id = bwFindItemId(deps, session, itemName, organizationId);
  if (!id) return false;
  const r = spawnBw(deps, ["delete", "item", id], { capture: true, session });
  if (!r.ok) {
    throw new Error(`bw delete item failed for ${itemName}: ${r.stderr || r.stdout || "unknown error"}`);
  }
  clearBwItemCache();
  return true;
}

/**
 * Read all hdc secrets from the HDC organization collection in one `list items` call when possible.
 * Falls back to `bw get item <id>` when the list payload lacks password and notes.
 *
 * @param {VaultwardenCliDeps} deps
 * @param {string} session
 * @returns {Record<string, string>}
 */
export function bwReadOrgSecrets(deps, session) {
  return bwReadOrgSecretsDetailed(deps, session).secrets;
}

/**
 * Bulk read that leaves ambiguous keys out and names them once.
 * Requesting an omitted key still throws through the shared finder.
 *
 * @param {VaultwardenCliDeps} deps
 * @param {string} session
 * @returns {{ secrets: Record<string, string>; ambiguousKeys: string[] }}
 */
export function bwReadOrgSecretsDetailed(deps, session) {
  const { organizationId, collectionId } = resolveBwOrgContext(deps, session);
  const items = bwFetchOrgFullItems(deps, session, organizationId, collectionId);
  const index = buildBwSecretIndex(items);
  /** @type {Record<string, string>} */
  const secrets = {};
  /** @type {string[]} */
  const ambiguousKeys = [];
  for (const [key, resolved] of index.byKey) {
    if (resolved.status === "field" && resolved.item && resolved.ignoredNameMatches.length > 0) {
      deps.warn(
        `[hdc] vaultwarden: ${key} matches ENV_NAME on ${describeBwItem(resolved.item)}; ignoring name match ${resolved.ignoredNameMatches.map(describeBwItem).join(", ")}`,
      );
    }
    if (resolved.status === "ambiguous") {
      ambiguousKeys.push(key);
      deps.warn(
        `[hdc] vaultwarden: ${ambiguityMessage(key, resolved.matches, resolved.kind === "name" ? "name" : "field")}; leaving ${key} out of the bulk read`,
      );
      continue;
    }
    if (!resolved.item || (resolved.status !== "field" && resolved.status !== "name")) continue;
    let val = extractSecretFromBwItem(resolved.item);
    if (val === null && typeof resolved.item.id === "string") {
      val = bwSecretFromResolvedItem(deps, session, resolved.item);
    }
    if (typeof val === "string" && val.length > 0) secrets[key] = val;
  }
  ambiguousKeys.sort();
  return { secrets, ambiguousKeys };
}

/**
 * @param {Pick<VaultwardenCliDeps, "env" | "log" | "error" | "warn" | "readLineQuestion">} cliLike
 * @param {typeof spawnSync} [spawnSyncImpl]
 */
export function vaultwardenCliDepsFromCli(cliLike, spawnSyncImpl) {
  return {
    env: cliLike.env,
    log: cliLike.log,
    error: cliLike.error,
    warn: cliLike.warn,
    readLineQuestion: cliLike.readLineQuestion,
    spawnSync: spawnSyncImpl,
  };
}
