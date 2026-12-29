import { join } from "node:path";

import { loadClumpConfigFromClumpRoot } from "./clump-run-config.mjs";

/**
 * @param {string} secret
 */
export function bindTsigSecretLooksValid(secret) {
  const s = String(secret || "").trim();
  if (s.length < 40) return false;
  try {
    return Buffer.from(s, "base64").length >= 16;
  } catch {
    return false;
  }
}

/**
 * Authoritative BIND TSIG from bind clump config (hdc-private when present).
 * @param {string} repoRoot
 */
export function loadBindTsigSecretFromConfig(repoRoot) {
  const bindRoot = join(repoRoot, "packages", "services", "bind");
  const { data } = loadClumpConfigFromClumpRoot(bindRoot, {
    exampleRel: "clumps/services/bind/config.example.json",
  });
  const bind = data && typeof data === "object" ? /** @type {Record<string, unknown>} */ (data).bind : null;
  const raw =
    bind && typeof bind === "object" && !Array.isArray(bind)
      ? /** @type {Record<string, unknown>} */ (bind).tsig_secret
      : "";
  return typeof raw === "string" ? raw.trim() : "";
}

/**
 * TSIG for certbot dns-01. The vault value wins when present.
 * Config `bind.tsig_secret` is used only when the vault has no value.
 * A present vault value that fails {@link bindTsigSecretLooksValid} is an error:
 * after a rotation the config value is the old secret.
 *
 * `getSecret` is called with `optional: true` so a missing key returns "" instead
 * of prompting. A Vaultwarden read failure still throws and is not treated as missing.
 *
 * @param {Awaited<ReturnType<typeof import("./package-vault-access.mjs").createPackageVaultAccess>>} vault
 * @param {string} vaultKey
 * @param {string} repoRoot
 * @returns {Promise<string>}
 */
export async function resolveBindTsigForAcme(vault, vaultKey, repoRoot) {
  const fromVault = String((await vault.getSecret(vaultKey, { optional: true })) || "").trim();
  if (fromVault) {
    if (!bindTsigSecretLooksValid(fromVault)) {
      throw new Error(
        `vault ${vaultKey} has a TSIG value that failed validation; refusing to fall back to bind.tsig_secret`,
      );
    }
    return fromVault;
  }

  const fromConfig = loadBindTsigSecretFromConfig(repoRoot);
  if (fromConfig) {
    process.stderr.write(
      `warning: vault ${vaultKey} has no TSIG value; using bind.tsig_secret from config. The value is not printed.\n`,
    );
    return fromConfig;
  }

  throw new Error(`no BIND TSIG secret in vault ${vaultKey} or bind.tsig_secret`);
}
