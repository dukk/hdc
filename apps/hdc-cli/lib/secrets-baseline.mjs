import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

export const SECRETS_BASELINE_FORMAT = "hdc-secrets-baseline";
export const SECRETS_BASELINE_VERSION = 1;

/**
 * @param {string} text
 */
function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * Salted hash of a vault item id. The raw id is never stored.
 * @param {string} salt
 * @param {string} itemId
 */
export function hashBaselineItemId(salt, itemId) {
  return createHash("sha256").update(`${salt}\0${itemId}`, "utf8").digest("hex");
}

/**
 * @param {string} path
 * @returns {boolean}
 */
export function baselineFileExists(path) {
  return existsSync(path);
}

/**
 * @typedef {object} BaselineKeyRow
 * @property {string} name
 * @property {string} item
 * @property {"local" | "vaultwarden"} store
 * @property {true} [empty] Set only when the item was already empty at write time. Never stores the value.
 */

/**
 * @typedef {object} SecretsBaseline
 * @property {string} format
 * @property {number} version
 * @property {string} written_at
 * @property {string} vault_host
 * @property {string} store
 * @property {string} salt
 * @property {BaselineKeyRow[]} keys
 */

/**
 * @param {unknown} raw
 * @returns {SecretsBaseline}
 */
export function parseSecretsBaseline(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("baseline file is not a JSON object");
  }
  const obj = /** @type {Record<string, unknown>} */ (raw);
  if (obj.format !== SECRETS_BASELINE_FORMAT) {
    throw new Error(`baseline format must be ${SECRETS_BASELINE_FORMAT}`);
  }
  if (obj.version !== SECRETS_BASELINE_VERSION) {
    throw new Error(`unsupported baseline version: ${String(obj.version)}`);
  }
  if (typeof obj.written_at !== "string" || !obj.written_at) {
    throw new Error("baseline written_at is missing");
  }
  if (typeof obj.vault_host !== "string" || !obj.vault_host) {
    throw new Error("baseline vault_host is missing");
  }
  if (typeof obj.salt !== "string" || obj.salt.length < 16) {
    throw new Error("baseline salt is missing");
  }
  if (!Array.isArray(obj.keys)) {
    throw new Error("baseline keys must be an array");
  }
  /** @type {BaselineKeyRow[]} */
  const keys = [];
  for (const row of obj.keys) {
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      throw new Error("baseline key row is invalid");
    }
    const rec = /** @type {Record<string, unknown>} */ (row);
    if (typeof rec.name !== "string" || !rec.name) {
      throw new Error("baseline key name is missing");
    }
    if (typeof rec.item !== "string" || !/^[0-9a-f]{64}$/.test(rec.item)) {
      throw new Error(`baseline item hash is invalid for ${rec.name}`);
    }
    const store = rec.store === "local" ? "local" : "vaultwarden";
    /** @type {BaselineKeyRow} */
    const parsed = { name: rec.name, item: rec.item, store };
    if (rec.empty === true) parsed.empty = true;
    keys.push(parsed);
  }
  if (keys.length === 0) {
    throw new Error("baseline has zero keys");
  }
  return {
    format: SECRETS_BASELINE_FORMAT,
    version: SECRETS_BASELINE_VERSION,
    written_at: obj.written_at,
    vault_host: obj.vault_host,
    store: typeof obj.store === "string" ? obj.store : "vaultwarden",
    salt: obj.salt,
    keys,
  };
}

/**
 * Read a baseline file. Accepts UTF-8 BOM and CRLF.
 * @param {string} path
 * @returns {SecretsBaseline}
 */
export function readSecretsBaseline(path) {
  if (!existsSync(path)) {
    throw new Error(`baseline file not found: ${path}`);
  }
  const text = stripBom(readFileSync(path, "utf8"));
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error(`baseline file is not valid JSON: ${/** @type {Error} */ (e).message}`);
  }
  return parseSecretsBaseline(raw);
}

/**
 * @param {Array<{
 *   key: string;
 *   status: string;
 *   store: "local" | "vaultwarden";
 *   itemId: string | null;
 *   empty: boolean;
 * }>} results
 * @param {{ vaultHost: string; store: string; now?: Date; salt?: string }} opts
 * @returns {SecretsBaseline}
 */
export function buildSecretsBaseline(results, opts) {
  const ambiguous = results.filter((r) => r.status === "ambiguous");
  if (ambiguous.length > 0) {
    throw new Error(
      `cannot write baseline: ${ambiguous.length} key(s) are ambiguous (${ambiguous.map((r) => r.key).join(", ")})`,
    );
  }
  const salt = opts.salt ?? randomBytes(16).toString("hex");
  /** @type {BaselineKeyRow[]} */
  const keys = [];
  for (const row of results) {
    if (row.status !== "field" && row.status !== "name" && row.status !== "local") continue;
    if (!row.itemId) {
      throw new Error(`cannot write baseline: ${row.key} resolved without an item identity`);
    }
    /** @type {BaselineKeyRow} */
    const entry = {
      name: row.key,
      item: hashBaselineItemId(salt, row.itemId),
      store: row.store,
    };
    if (row.empty) entry.empty = true;
    keys.push(entry);
  }
  keys.sort((a, b) => a.name.localeCompare(b.name));
  if (keys.length === 0) {
    throw new Error("cannot write baseline: zero keys");
  }
  return {
    format: SECRETS_BASELINE_FORMAT,
    version: SECRETS_BASELINE_VERSION,
    written_at: (opts.now ?? new Date()).toISOString(),
    vault_host: opts.vaultHost,
    store: opts.store,
    salt,
    keys,
  };
}

/**
 * Write a baseline. Refuses to overwrite unless force is set.
 * Writes names and salted hashes only.
 * @param {string} path
 * @param {SecretsBaseline} baseline
 * @param {{ force?: boolean }} [opts]
 */
export function writeSecretsBaseline(path, baseline, opts = {}) {
  const body = `${JSON.stringify(baseline, null, 2)}\n`;
  if (!opts.force && existsSync(path)) {
    throw new Error(`baseline file already exists: ${path} (pass --force to overwrite)`);
  }
  writeFileSync(path, body, { encoding: "utf8", flag: opts.force ? "w" : "wx" });
}

/**
 * @typedef {object} BaselineCheckRow
 * @property {string} key
 * @property {"ok" | "missing" | "ambiguous" | "empty" | "empty since baseline" | "changed"} status
 * @property {string} store
 * @property {string | null} via
 * @property {string[]} items
 */

/**
 * Compare current resolution to a baseline. New names are informational.
 * @param {SecretsBaseline} baseline
 * @param {Array<{
 *   key: string;
 *   status: string;
 *   store: "local" | "vaultwarden";
 *   itemId: string | null;
 *   empty: boolean;
 *   items: string[];
 * }>} current
 * @param {string[]} currentNames Names resolvable now, for the new-name report.
 */
export function compareSecretsBaseline(baseline, current, currentNames) {
  if (!baseline.keys || baseline.keys.length === 0) {
    throw new Error("baseline has zero keys");
  }
  const byKey = new Map(current.map((row) => [row.key, row]));
  /** @type {BaselineCheckRow[]} */
  const results = [];
  for (const entry of baseline.keys) {
    const row = byKey.get(entry.name);
    if (!row || row.status === "missing") {
      results.push({
        key: entry.name,
        status: "missing",
        store: row?.store ?? entry.store,
        via: null,
        items: [],
      });
      continue;
    }
    if (row.status === "ambiguous") {
      results.push({
        key: entry.name,
        status: "ambiguous",
        store: row.store,
        via: null,
        items: row.items,
      });
      continue;
    }
    if (row.empty) {
      results.push({
        key: entry.name,
        status: entry.empty ? "empty since baseline" : "empty",
        store: row.store,
        via: row.status,
        items: row.items,
      });
      continue;
    }
    const hash = row.itemId ? hashBaselineItemId(baseline.salt, row.itemId) : "";
    if (!hash || hash !== entry.item) {
      results.push({
        key: entry.name,
        status: "changed",
        store: row.store,
        via: row.status,
        items: row.items,
      });
      continue;
    }
    results.push({
      key: entry.name,
      status: "ok",
      store: row.store,
      via: row.status,
      items: row.items,
    });
  }
  const baselineNames = new Set(baseline.keys.map((k) => k.name));
  const added = [...new Set(currentNames)].filter((name) => !baselineNames.has(name)).sort();
  const failed = results.filter((r) => r.status !== "ok" && r.status !== "empty since baseline");
  return { results, added, failed };
}

/**
 * Stop a baseline check when the vault host or store is not the one that was written.
 * @param {{ vault_host: string; store: string }} baseline
 * @param {{ vaultHost: string; store: string }} current
 */
export function baselineIdentityMismatch(baseline, current) {
  if (baseline.vault_host !== current.vaultHost || baseline.store !== current.store) {
    return `baseline vault host ${baseline.vault_host} store ${baseline.store} does not match current vault host ${current.vaultHost} store ${current.store}`;
  }
  return "";
}

/**
 * Names recorded as already empty when the baseline was written.
 * @param {{ keys: Array<{ name: string; empty?: boolean }> }} baseline
 */
export function baselineEmptyNames(baseline) {
  return baseline.keys.filter((row) => row.empty === true).map((row) => row.name);
}
