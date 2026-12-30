import { readVault, writeVault } from "../vault.mjs";
import { CliExit } from "./cli-exit.mjs";
import { isLocalOnlyVaultKey, isAutoSecretBackend, resolveSecretBackendMode } from "./secret-backend.mjs";
import {
  bwDeleteItem,
  bwGetLoginCredentials,
  bwGetPassword,
  bwItemExistsInOrg,
  bwCheckSecretKey,
  bwInspectSecretKey,
  bwListOrgItemEntries,
  bwReadOrgSecretsDetailed,
  bwSetPassword,
  clearBwItemCache,
  isVaultwardenAmbiguityError,
  isVaultwardenBackendOutage,
  ensureBwUnlocked,
  getProcessBwSession,
  vaultwardenCliDepsFromCli,
} from "./vaultwarden-cli.mjs";
import { resolveUrisForSecretKey } from "./vaultwarden-sync-uris.mjs";

/** Process-wide vault passphrase cache (one prompt per hdc command). */
/** @type {Map<string, string>} */
const processPassphraseByVaultPath = new Map();

/** @internal Test helper */
export function clearVaultPassphraseProcessCache() {
  processPassphraseByVaultPath.clear();
}

/**
 * @typedef {object} VaultAccessDeps
 * @property {NodeJS.ProcessEnv} env
 * @property {(...args: unknown[]) => void} log
 * @property {(...args: unknown[]) => void} error
 * @property {(...args: unknown[]) => void} warn
 * @property {() => string} defaultVaultPath
 * @property {typeof import("node:fs").existsSync} existsSync
 * @property {(q: string, opts?: { mask?: boolean }) => Promise<string>} readLineQuestion
 * @property {typeof import("node:child_process").spawnSync} [spawnSync]
 */

/**
 * @typedef {object} UnlockOptions
 * @property {boolean} [createIfMissing] When the vault file is missing, create it after passphrase (default true).
 */

/**
 * @typedef {object} GetSecretOptions
 * @property {string} [promptLabel]
 * @property {boolean} [allowEmpty]
 * @property {boolean} [optional] When true, return "" if the secret is missing instead of prompting.
 * @property {(value: string) => boolean | Promise<boolean>} [verify] If provided, must return true before saving.
 */

/**
 * @typedef {object} GetSecretLoginOptions
 * @property {boolean} [optional] When true, return null if credentials are missing instead of throwing.
 * @property {string} [fallbackUsername] Used when the vault stores only a password (local backend).
 */

/**
 * @param {VaultAccessDeps} deps
 */
export function createVaultAccess(deps) {
  /** @type {string | null} */
  let cachedPassphrase = null;

  /** @type {Map<string, string>} Per-process vaultwarden secret cache (key → value). */
  const vaultwardenSecretCache = new Map();

  const vwCli = vaultwardenCliDepsFromCli(deps, deps.spawnSync);

  function vaultPath() {
    return deps.defaultVaultPath();
  }

  /**
   * @returns {"local" | "vaultwarden"}
   */
  function backendMode() {
    return resolveSecretBackendMode(deps.env);
  }

  /**
   * @param {string} pass
   */
  function canDecrypt(pass) {
    try {
      readVault(vaultPath(), pass);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * @param {UnlockOptions} [opts]
   * @returns {Promise<string | null>} `null` only if the vault file is missing and `createIfMissing` is false.
   */
  async function unlockLocal(opts = {}) {
    const createIfMissing = opts.createIfMissing !== false;
    if (cachedPassphrase !== null) return cachedPassphrase;

    const file = vaultPath();
    const envPass = String(deps.env.HDC_VAULT_PASSPHRASE ?? "").trim();
    const processCached = processPassphraseByVaultPath.get(file);
    if (processCached !== undefined && canDecrypt(processCached) && !envPass) {
      cachedPassphrase = processCached;
      return cachedPassphrase;
    }

    if (deps.existsSync(file)) {
      if (envPass && canDecrypt(envPass)) {
        cachedPassphrase = envPass;
        processPassphraseByVaultPath.set(file, cachedPassphrase);
        return cachedPassphrase;
      }
      if (envPass) {
        deps.warn(
          "HDC_VAULT_PASSPHRASE is set but does not decrypt the vault; enter the vault passphrase interactively.",
        );
      }
      for (;;) {
        const p = await deps.readLineQuestion("Vault passphrase: ", { mask: true });
        if (!p) {
          deps.error("Aborted (empty vault passphrase).");
          throw new CliExit(1);
        }
        if (canDecrypt(p)) {
          cachedPassphrase = p;
          processPassphraseByVaultPath.set(file, cachedPassphrase);
          return cachedPassphrase;
        }
        deps.warn("Could not decrypt the vault; try again.");
      }
    }

    if (!createIfMissing) {
      return null;
    }

    if (envPass) {
      writeVault(file, envPass, {});
      cachedPassphrase = envPass;
      processPassphraseByVaultPath.set(file, cachedPassphrase);
      deps.log(`created vault at ${file} (passphrase from HDC_VAULT_PASSPHRASE)`);
      return cachedPassphrase;
    }

    const p1 = await deps.readLineQuestion("Vault file does not exist yet. Choose a vault passphrase: ", {
      mask: true,
    });
    if (!p1) {
      deps.error("Aborted (empty passphrase).");
      throw new CliExit(1);
    }
    const p2 = await deps.readLineQuestion("Confirm vault passphrase: ", { mask: true });
    if (p1 !== p2) {
      deps.error("Passphrases do not match.");
      throw new CliExit(1);
    }
    writeVault(file, p1, {});
    cachedPassphrase = p1;
    processPassphraseByVaultPath.set(file, cachedPassphrase);
    deps.log(`created vault at ${file}`);
    return cachedPassphrase;
  }

  /**
   * Unlock secrets for the active backend (Vaultwarden session or local vault).
   *
   * @param {UnlockOptions} [opts]
   * @returns {Promise<string | null>}
   */
  async function unlock(opts = {}) {
    if (backendMode() === "vaultwarden") {
      await unlockVaultwarden();
      return null;
    }
    return unlockLocal(opts);
  }

  /**
   * @param {UnlockOptions} [unlockOpts]
   * @returns {Promise<Record<string, string> | null>} `null` if the vault is missing and was not created (`createIfMissing: false`).
   */
  async function readLocalSecrets(unlockOpts = {}) {
    const pass = await unlockLocal(unlockOpts);
    if (pass === null) return null;
    const f = vaultPath();
    if (!deps.existsSync(f)) return {};
    return readVault(f, pass);
  }

  /**
   * @param {Record<string, string>} secrets
   */
  function seedVaultwardenCache(secrets) {
    for (const [key, value] of Object.entries(secrets)) {
      if (typeof value === "string" && value.length > 0) {
        vaultwardenSecretCache.set(key, value);
      }
    }
  }

  /**
   * @param {UnlockOptions} [unlockOpts]
   * @returns {Promise<Record<string, string> | null>}
   */
  async function readSecrets(unlockOpts = {}) {
    const mode = backendMode();
    if (mode === "vaultwarden") {
      try {
        const session = await ensureBwUnlocked(
          vwCli,
          async (key) => {
            const data = await readLocalSecrets({ createIfMissing: false });
            if (data === null) return null;
            const v = data[key];
            return typeof v === "string" && v.length > 0 ? v : null;
          },
          async (key, value) => {
            await setLocalSecret(key, value);
          },
        );
        const { secrets: out, ambiguousKeys } = bwReadOrgSecretsDetailed(vwCli, session);
        const ambiguous = new Set(ambiguousKeys);
        seedVaultwardenCache(out);
        const local = await readLocalSecrets(unlockOpts);
        if (local) {
          for (const [k, v] of Object.entries(local)) {
            if (typeof v !== "string" || !v) continue;
            // Always apply local-only bootstrap keys; also fill gaps for secrets
            // that exist only in ~/.hdc/vault.enc (not yet pushed to Vaultwarden).
            // An ambiguous Vaultwarden key is not a gap: filling it from the local
            // vault would hide the duplicate and a later set could create another item.
            if (ambiguous.has(k) && !isLocalOnlyVaultKey(k)) continue;
            if (isLocalOnlyVaultKey(k) || !out[k]) out[k] = v;
          }
        }
        return out;
      } catch (e) {
        if (isVaultwardenAmbiguityError(e)) throw e;
        if (isAutoSecretBackend(deps.env) && isVaultwardenBackendOutage(e)) {
          deps.warn(`Vaultwarden backend unavailable (${/** @type {Error} */ (e).message}); using local vault.`);
          return readLocalSecrets(unlockOpts);
        }
        throw e;
      }
    }
    return readLocalSecrets(unlockOpts);
  }

  /**
   * @param {Record<string, string>} secrets
   */
  async function writeSecrets(secrets) {
    const mode = backendMode();
    if (mode === "vaultwarden") {
      const session = await ensureBwUnlocked(
        vwCli,
        async (key) => {
          const data = await readLocalSecrets({ createIfMissing: false });
          if (data === null) return null;
          const v = data[key];
          return typeof v === "string" && v.length > 0 ? v : null;
        },
        async (key, value) => {
          await setLocalSecret(key, value);
        },
      );
      for (const [key, value] of Object.entries(secrets)) {
        if (isLocalOnlyVaultKey(key)) {
          await setLocalSecret(key, value);
        } else {
          const uris = await resolveUrisForSecretKey(key, deps.env);
          bwSetPassword(vwCli, session, key, value, uris ? { uris } : {});
        }
      }
      return;
    }
    const pass = await unlockLocal();
    writeVault(vaultPath(), pass, secrets);
  }

  /**
   * @param {string} key
   * @param {string} value
   */
  async function setLocalSecret(key, value) {
    let data = await readLocalSecrets({});
    if (data === null) data = {};
    data[key] = value;
    const pass = await unlockLocal();
    writeVault(vaultPath(), pass, data);
  }

  /**
   * Return stored secret or prompt, optionally verify, then persist.
   * @param {string} key
   * @param {GetSecretOptions} [options]
   * @returns {Promise<string>}
   */
  /**
   * @param {string} key
   */
  function secretFromEnv(key) {
    const v = deps.env[key];
    return typeof v === "string" ? v.trim() : "";
  }

  async function getSecretLocal(key, options = {}) {
    const { promptLabel, verify, allowEmpty = false, optional = false } = options;
    const fromEnv = secretFromEnv(key);
    if (fromEnv) return fromEnv;

    let data = await readLocalSecrets({});
    if (data === null) data = {};
    const cur = data[key];
    if (typeof cur === "string" && cur.length > 0) return cur;

    if (optional) return "";

    const label = promptLabel ?? `Secret value for ${key}`;
    for (;;) {
      const value = await deps.readLineQuestion(`${label}: `, { mask: true });
      if (!value && !allowEmpty) {
        deps.error("Empty value; try again or Ctrl+C to abort.");
        continue;
      }
      if (verify) {
        const ok = await verify(value);
        if (!ok) {
          deps.warn("Verification failed; try again.");
          continue;
        }
      }
      data = await readLocalSecrets({});
      if (data === null) data = {};
      data[key] = value;
      const pass = await unlockLocal();
      writeVault(vaultPath(), pass, data);
      return value;
    }
  }

  /**
   * @param {string} key
   * @param {GetSecretOptions} [options]
   * @returns {Promise<string>}
   */
  async function getSecret(key, options = {}) {
    const { promptLabel, verify, allowEmpty = false, optional = false } = options;
    const fromEnv = secretFromEnv(key);
    if (fromEnv) return fromEnv;

    const useLocalOnly = isLocalOnlyVaultKey(key) || backendMode() === "local";

    if (useLocalOnly) {
      return getSecretLocal(key, options);
    }

    const cached = vaultwardenSecretCache.get(key);
    if (typeof cached === "string" && cached.length > 0) return cached;

    try {
      const session = await ensureBwUnlocked(
        vwCli,
        async (k) => {
          const data = await readLocalSecrets({ createIfMissing: false });
          if (data === null) return null;
          const v = data[k];
          return typeof v === "string" && v.length > 0 ? v : null;
        },
        async (k, value) => {
          await setLocalSecret(k, value);
        },
      );
      const cur = bwGetPassword(vwCli, session, key);
      if (typeof cur === "string" && cur.length > 0) {
        vaultwardenSecretCache.set(key, cur);
        return cur;
      }

      if (isAutoSecretBackend(deps.env)) {
        const localVal = await getSecretLocal(key, { ...options, optional: true });
        if (localVal) {
          if (bwItemExistsInOrg(vwCli, session, key)) {
            deps.warn(
              `Vaultwarden item ${key} has no password or notes; using local vault copy.`,
            );
          }
          return localVal;
        }
      }

      if (optional) return "";

      const label = promptLabel ?? `Secret value for ${key}`;
      for (;;) {
        const value = await deps.readLineQuestion(`${label}: `, { mask: true });
        if (!value && !allowEmpty) {
          deps.error("Empty value; try again or Ctrl+C to abort.");
          continue;
        }
        if (verify) {
          const ok = await verify(value);
          if (!ok) {
            deps.warn("Verification failed; try again.");
            continue;
          }
        }
        if (value) {
          const uris = await resolveUrisForSecretKey(key, deps.env);
          bwSetPassword(vwCli, session, key, value, uris ? { uris } : {});
          vaultwardenSecretCache.set(key, value);
        }
        return value;
      }
    } catch (e) {
      if (isVaultwardenAmbiguityError(e)) throw e;
      if (isAutoSecretBackend(deps.env) && isVaultwardenBackendOutage(e)) {
        deps.warn(`Vaultwarden backend unavailable (${/** @type {Error} */ (e).message}); using local vault for ${key}.`);
        return getSecretLocal(key, options);
      }
      throw e;
    }
  }

  /**
   * Read a Bitwarden login item's username + password (e.g. HDC_MESHCENTRAL_USER).
   * Local vault stores password only; supply fallbackUsername when needed.
   *
   * @param {string} key
   * @param {GetSecretLoginOptions} [options]
   * @returns {Promise<{ username: string; password: string } | null>}
   */
  async function getSecretLogin(key, options = {}) {
    const { optional = false, fallbackUsername } = options;
    const useLocalOnly = isLocalOnlyVaultKey(key) || backendMode() === "local";
    const fallbackUser =
      typeof fallbackUsername === "string" ? fallbackUsername.trim() : "";

    /** @returns {Promise<{ username: string; password: string } | null>} */
    async function fromLocalPassword() {
      const password = await getSecretLocal(key, { optional: true });
      if (password && fallbackUser) return { username: fallbackUser, password };
      return null;
    }

    if (!useLocalOnly) {
      try {
        const session = await ensureBwUnlocked(
          vwCli,
          async (k) => {
            const data = await readLocalSecrets({ createIfMissing: false });
            if (data === null) return null;
            const v = data[k];
            return typeof v === "string" && v.length > 0 ? v : null;
          },
          async (k, value) => {
            await setLocalSecret(k, value);
          },
        );
        const creds = bwGetLoginCredentials(vwCli, session, key);
        if (creds) return creds;
        if (isAutoSecretBackend(deps.env)) {
          const localCreds = await fromLocalPassword();
          if (localCreds) return localCreds;
        }
        if (optional) return null;
        throw new Error(
          `Vaultwarden login item ${key} must have both username and password set`,
        );
      } catch (e) {
        const msg = String(/** @type {Error} */ (e).message || e);
        if (msg.includes("must have both")) {
          if (optional) return null;
          throw e;
        }
        if (isVaultwardenAmbiguityError(e)) throw e;
        if (isAutoSecretBackend(deps.env) && isVaultwardenBackendOutage(e)) {
          deps.warn(
            `Vaultwarden backend unavailable (${msg}); using local vault for ${key} login.`,
          );
        } else {
          throw e;
        }
      }
    }

    const localCreds = await fromLocalPassword();
    if (localCreds) return localCreds;
    if (optional) return null;
    throw new Error(
      `Login credentials for ${key} require a Vaultwarden login item with username+password` +
        (fallbackUser ? " (or local password plus fallbackUsername)" : ""),
    );
  }

  /**
   * @param {string} key
   * @param {string} value
   */
  async function setSecret(key, value) {
    if (isLocalOnlyVaultKey(key) || backendMode() === "local") {
      await setLocalSecret(key, value);
      return;
    }
    try {
      const session = await ensureBwUnlocked(
        vwCli,
        async (k) => {
          const data = await readLocalSecrets({ createIfMissing: false });
          if (data === null) return null;
          const v = data[k];
          return typeof v === "string" && v.length > 0 ? v : null;
        },
        async (k, val) => {
          await setLocalSecret(k, val);
        },
      );
          const uris = await resolveUrisForSecretKey(key, deps.env);
          bwSetPassword(vwCli, session, key, value, uris ? { uris } : {});
          vaultwardenSecretCache.set(key, value);
      await setLocalSecret(key, value);
    } catch (e) {
      if (isVaultwardenAmbiguityError(e)) throw e;
      if (isAutoSecretBackend(deps.env) && isVaultwardenBackendOutage(e)) {
        deps.warn(`Vaultwarden backend unavailable (${/** @type {Error} */ (e).message}); saving ${key} to local vault.`);
        await setLocalSecret(key, value);
      } else {
        throw e;
      }
    }
  }

  /**
   * @param {string} text
   * @param {string} value
   * @returns {string}
   */
  function redactSecretValue(text, value) {
    if (!value) return text;
    return text.split(value).join("[redacted]");
  }

  /**
   * Write a secret and confirm the stored value by reading it back.
   * Vaultwarden backends (auto or vaultwarden) write the organization item and
   * never fall back to the local vault. The item cache is cleared and the item
   * is re-read from bw before the local copy is updated.
   *
   * @param {string} key
   * @param {string} value
   * @returns {Promise<void>}
   */
  async function setSecretConfirmed(key, value) {
    if (typeof value !== "string" || value.length === 0) {
      throw new Error(`setSecretConfirmed: empty value for ${key}`);
    }

    const confirmLocal = async () => {
      await setLocalSecret(key, value);
      const data = await readLocalSecrets({ createIfMissing: false });
      const stored = data && typeof data[key] === "string" ? data[key] : "";
      if (stored !== value) {
        throw new Error(`setSecretConfirmed: local readback for ${key} did not match`);
      }
    };

    if (isLocalOnlyVaultKey(key) || backendMode() === "local") {
      await confirmLocal();
      return;
    }

    try {
      const session = await ensureBwUnlocked(
        vwCli,
        async (k) => {
          const data = await readLocalSecrets({ createIfMissing: false });
          if (data === null) return null;
          const v = data[k];
          return typeof v === "string" && v.length > 0 ? v : null;
        },
        async (k, val) => {
          await setLocalSecret(k, val);
        },
      );
      const uris = await resolveUrisForSecretKey(key, deps.env);
      bwSetPassword(vwCli, session, key, value, uris ? { uris } : {});
      clearBwItemCache();
      vaultwardenSecretCache.delete(key);
      const stored = bwGetPassword(vwCli, session, key);
      if (stored !== value) {
        throw new Error(`setSecretConfirmed: Vaultwarden readback for ${key} did not match`);
      }
      vaultwardenSecretCache.set(key, value);
      await setLocalSecret(key, value);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg.startsWith("setSecretConfirmed:")) throw e;
      throw new Error(`setSecretConfirmed: ${key}: ${redactSecretValue(msg, value)}`);
    }
  }

  /**
   * @param {string} key
   * @returns {Promise<boolean>}
   */
  async function deleteLocalSecret(key) {
    let data = await readLocalSecrets({ createIfMissing: false });
    if (data === null) return false;
    if (!(key in data)) return false;
    delete data[key];
    const pass = await unlockLocal();
    writeVault(vaultPath(), pass, data);
    return true;
  }

  /**
   * @param {string} key
   * @param {{ includeLocal?: boolean }} [options]
   * @returns {Promise<boolean | { vaultwarden: boolean; local: boolean }>}
   */
  async function deleteSecret(key, options = {}) {
    const includeLocal = options.includeLocal === true;
    if (isLocalOnlyVaultKey(key) || backendMode() === "local") {
      const local = await deleteLocalSecret(key);
      if (includeLocal) return { vaultwarden: false, local };
      return local;
    }
    if (includeLocal) {
      const session = await ensureBwUnlocked(
        vwCli,
        async (k) => {
          const data = await readLocalSecrets({ createIfMissing: false });
          if (data === null) return null;
          const v = data[k];
          return typeof v === "string" && v.length > 0 ? v : null;
        },
        async (k, val) => {
          await setLocalSecret(k, val);
        },
      );
      const vaultwarden = bwDeleteItem(vwCli, session, key);
      if (vaultwarden) vaultwardenSecretCache.delete(key);
      const local = await deleteLocalSecret(key);
      return { vaultwarden, local };
    }
    try {
      const session = await ensureBwUnlocked(
        vwCli,
        async (k) => {
          const data = await readLocalSecrets({ createIfMissing: false });
          if (data === null) return null;
          const v = data[k];
          return typeof v === "string" && v.length > 0 ? v : null;
        },
        async (k, val) => {
          await setLocalSecret(k, val);
        },
      );
      const deleted = bwDeleteItem(vwCli, session, key);
      if (deleted) vaultwardenSecretCache.delete(key);
      return deleted;
    } catch (e) {
      if (isVaultwardenAmbiguityError(e)) throw e;
      if (isAutoSecretBackend(deps.env) && isVaultwardenBackendOutage(e)) {
        let data = await readLocalSecrets({ createIfMissing: false });
        if (data === null || !(key in data)) return false;
        delete data[key];
        const pass = await unlockLocal();
        writeVault(vaultPath(), pass, data);
        return true;
      }
      throw e;
    }
  }

  /**
   * Pre-unlock Vaultwarden when the secret backend is active.
   */
  async function unlockVaultwarden() {
    if (backendMode() === "local") {
      deps.warn("HDC_SECRET_BACKEND is local; Vaultwarden unlock skipped.");
      return;
    }
    const hadSession = getProcessBwSession() !== null;
    await ensureBwUnlocked(
      vwCli,
      async (k) => {
        const data = await readLocalSecrets({ createIfMissing: false });
        if (data === null) return null;
        const v = data[k];
        return typeof v === "string" && v.length > 0 ? v : null;
      },
      async (k, value) => {
        await setLocalSecret(k, value);
      },
    );
    if (!hadSession) {
      deps.log("[hdc] vaultwarden: vault unlocked.");
    }
  }

  /**
   * @returns {Promise<{
   *   local: string[];
   *   vaultwarden: string[];
   *   entries: Array<{ id: string; name: string; envName: string | null; key: string; duplicate: boolean }>;
   *   mode: "local" | "vaultwarden";
   * }>}
   */
  async function listSecretKeys() {
    const localData = await readLocalSecrets({ createIfMissing: false });
    const local = localData ? Object.keys(localData).sort() : [];
    const mode = backendMode();
    if (mode === "local") {
      return { local, vaultwarden: [], entries: [], mode };
    }
    const session = await ensureBwUnlocked(
      vwCli,
      async (k) => {
        const data = await readLocalSecrets({ createIfMissing: false });
        if (data === null) return null;
        const v = data[k];
        return typeof v === "string" && v.length > 0 ? v : null;
      },
      async (k, value) => {
        await setLocalSecret(k, value);
      },
    );
    const entries = bwListOrgItemEntries(vwCli, session);
    const vaultwarden = [...new Set(entries.map((e) => e.key).filter((k) => k.length > 0))].sort();
    return { local, vaultwarden, entries, mode };
  }

  /**
   * Read-only lookup report. Never returns secret values.
   * @param {string[]} [keys] When omitted, checks local non-bootstrap keys plus Vaultwarden keys.
   * @returns {Promise<{
   *   mode: "local" | "vaultwarden";
   *   results: Array<{ key: string; status: string; name: string | null; envName: string | null; items: string[] }>;
   * }>}
   */
  async function checkSecretKeys(keys) {
    const listed = await listSecretKeys();
    const requested =
      Array.isArray(keys) && keys.length > 0
        ? [...new Set(keys)]
        : [
            ...new Set([
              ...listed.vaultwarden,
              ...listed.local.filter((k) => !isLocalOnlyVaultKey(k)),
            ]),
          ].sort();
    if (listed.mode === "local") {
      const localSet = new Set(listed.local);
      return {
        mode: "local",
        results: requested.map((key) => ({
          key,
          status: localSet.has(key) ? "local" : "missing",
          name: null,
          envName: null,
          items: [],
        })),
      };
    }
    const session = await ensureBwUnlocked(
      vwCli,
      async (k) => {
        const data = await readLocalSecrets({ createIfMissing: false });
        if (data === null) return null;
        const v = data[k];
        return typeof v === "string" && v.length > 0 ? v : null;
      },
      async (k, value) => {
        await setLocalSecret(k, value);
      },
    );
    // listSecretKeys already warned about field issues while building entries.
    return {
      mode: "vaultwarden",
      results: requested.map((key) => bwCheckSecretKey(vwCli, session, key)),
    };
  }

  /**
   * Read-only resolution for baseline and references checks.
   * Uses the same Vaultwarden finder as getSecret (ENV_NAME, then item name).
   * Does not consult process env and does not fall back to the local vault.
   * Never returns secret values. `itemId` is for hashing only and must not be printed or written.
   *
   * @param {string[]} [keys] When omitted, inspects currently listed Vaultwarden keys plus local bootstrap keys.
   * @returns {Promise<{
   *   mode: "local" | "vaultwarden";
   *   store: "local" | "vaultwarden";
   *   vaultHost: string;
   *   results: Array<{
   *     key: string;
   *     status: string;
   *     store: "local" | "vaultwarden";
   *     name: string | null;
   *     envName: string | null;
   *     items: string[];
   *     itemId: string | null;
   *     empty: boolean;
   *   }>;
   * }>}
   */
  async function inspectSecretKeys(keys) {
    const mode = backendMode();
    const vaultHost = vaultHostFromEnv(deps.env, mode);
    const localData = await readLocalSecrets({ createIfMissing: false });

    /**
     * @param {string} key
     */
    function inspectLocal(key) {
      const present = Boolean(localData && Object.prototype.hasOwnProperty.call(localData, key));
      const value = present && localData ? localData[key] : "";
      const empty = present && !(typeof value === "string" && value.length > 0);
      return {
        key,
        status: present ? "local" : "missing",
        store: /** @type {"local"} */ ("local"),
        name: null,
        envName: null,
        items: [],
        itemId: present ? `local:${key}` : null,
        empty,
      };
    }

    if (mode === "local") {
      const requested =
        Array.isArray(keys) && keys.length > 0
          ? [...new Set(keys)].sort()
          : localData
            ? Object.keys(localData).sort()
            : [];
      return {
        mode,
        store: "local",
        vaultHost,
        results: requested.map((key) => inspectLocal(key)),
      };
    }

    const session = await ensureBwUnlocked(
      vwCli,
      async (k) => {
        const data = await readLocalSecrets({ createIfMissing: false });
        if (data === null) return null;
        const v = data[k];
        return typeof v === "string" && v.length > 0 ? v : null;
      },
      async (k, value) => {
        await setLocalSecret(k, value);
      },
    );

    /** @type {string[]} */
    let requested;
    if (Array.isArray(keys) && keys.length > 0) {
      requested = [...new Set(keys)].sort();
    } else {
      const entries = bwListOrgItemEntries(vwCli, session);
      const listed = entries.map((e) => e.key).filter((k) => k.length > 0);
      const bootstrap = localData
        ? Object.keys(localData).filter((k) => isLocalOnlyVaultKey(k))
        : [];
      requested = [...new Set([...listed, ...bootstrap])].sort();
    }

    const results = requested.map((key) => {
      if (isLocalOnlyVaultKey(key)) return inspectLocal(key);
      const row = bwInspectSecretKey(vwCli, session, key);
      return {
        key: row.key,
        status: row.status,
        store: /** @type {"vaultwarden"} */ ("vaultwarden"),
        name: row.name,
        envName: row.envName,
        items: row.items,
        itemId: row.itemId,
        empty: row.empty,
      };
    });

    return { mode, store: "vaultwarden", vaultHost, results };
  }

  return {
    unlock,
    readLocalSecrets,
    readSecrets,
    writeSecrets,
    getSecret,
    getSecretLogin,
    setSecret,
    setSecretConfirmed,
    deleteSecret,
    unlockVaultwarden,
    listSecretKeys,
    checkSecretKeys,
    inspectSecretKeys,
    canDecrypt,
    vaultPath,
  };
}

/**
 * Host of the Vaultwarden URL, or `local` when the backend is the local vault.
 * @param {NodeJS.ProcessEnv} env
 * @param {"local" | "vaultwarden"} mode
 */
export function vaultHostFromEnv(env, mode) {
  if (mode === "local") return "local";
  const raw = String(env.HDC_VAULTWARDEN_URL ?? "").trim();
  if (!raw) return "unknown";
  try {
    return new URL(raw).host || "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * Pick fields needed by {@link createVaultAccess} from a CLI-like deps object.
 * @param {Pick<VaultAccessDeps, "env" | "log" | "error" | "warn" | "defaultVaultPath" | "existsSync" | "readLineQuestion" | "spawnSync">} cliLike
 */
export function vaultDepsFromCli(cliLike) {
  return {
    env: cliLike.env,
    log: cliLike.log,
    error: cliLike.error,
    warn: cliLike.warn,
    defaultVaultPath: cliLike.defaultVaultPath,
    existsSync: cliLike.existsSync,
    readLineQuestion: cliLike.readLineQuestion,
    spawnSync: cliLike.spawnSync,
  };
}
