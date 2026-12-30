/**
 * Explicit vault-key helpers the references scan may call.
 * Helpers whose names match /VaultKey/ and are absent here are listed in limits and are not called.
 *
 * need:
 * - required: deploy or maintain of an enabled deployment fails, or silently does the wrong thing, without the key
 * - optional: hdc generates and saves a missing value, or falls back (prompt, pubkey, plaintext, shared env)
 * - undecided: the caller was not classified
 *
 * args:
 * - block: service block from the deployment, defaults, or top-level config
 * - block-letter: service block plus the deployment instance letter
 * - config: the whole resolved clump config
 * - none: no arguments
 * - system-id: deployment system_id
 * - lxc: merged proxmox.lxc block, system id, and optional requireExplicitVaultKey
 * - windows: { windowsDesktop } built from the windows_desktop block
 * - asterisk-twilio: asterisk.twilio block
 * - discord-app / gcp-app: one applications[] entry
 * - homepage-token: proxmox config plus homepage proxmox_widget.service_account_id
 * - proxmox-host: clusters[].hosts[].id
 * - winrm: hosts[].auth
 * - guest-agent: provision.guest_agents block
 * - synology: deployment system_id
 */

/** @typedef {"required" | "optional" | "undecided"} HelperNeed */

/**
 * @typedef {object} HelperTableRow
 * @property {string} clump Manifest id, or "*" for platform helpers
 * @property {string} module Path relative to the clump directory, or an hdc module id
 * @property {string} exportName
 * @property {string} args
 * @property {string} [block]
 * @property {HelperNeed} need
 * @property {string} reason
 * @property {boolean} [demotesRequired] Optional helper that also demotes a config field naming the same key
 */

/** @type {HelperTableRow[]} */
export const SECRET_HELPER_TABLE = [
  // Platform fallbacks. Missing values are generated, prompted, or skipped in favor of pubkey.
  {
    clump: "*",
    module: "hdc:users-bootstrap-hdc",
    exportName: "vaultKeyForHdcLocalPassword",
    args: "system-id",
    need: "optional",
    reason: "maintain generates and saves a missing hdc user password",
    demotesRequired: true,
  },
  {
    clump: "proxmox",
    module: "hdc:ssh-host-access",
    exportName: "vaultKeyForProxmoxSshPassword",
    args: "proxmox-host",
    need: "optional",
    reason: "Proxmox SSH tries a public key, then this vault key, then prompts and stores the password",
    demotesRequired: true,
  },
  {
    clump: "synology-nas",
    module: "lib/synology-ssh.mjs",
    exportName: "vaultKeysForSynologySshPassword",
    args: "synology",
    need: "optional",
    reason: "Synology SSH tries a public key, then this vault key or the legacy NAS_1/NAS_2 key, then prompts",
    demotesRequired: true,
  },
  {
    clump: "proxmox",
    module: "lib/lxc-root-password.mjs",
    exportName: "lxcRootPasswordVaultKey",
    args: "lxc",
    need: "optional",
    reason: "LXC create falls back to plaintext proxmox.lxc.password, HDC_PROXMOX_LXC_ROOT_PASSWORD, or a prompt",
    demotesRequired: true,
  },
  {
    clump: "proxmox",
    module: "lib/lxc-root-password.mjs",
    exportName: "defaultLxcRootPasswordVaultKey",
    args: "system-id",
    need: "optional",
    reason: "default per-guest LXC root password key; create falls back when the vault value is missing",
    demotesRequired: true,
  },
  {
    clump: "windows",
    module: "hdc:client-config",
    exportName: "resolveWinrmPasswordVaultKey",
    args: "winrm",
    need: "undecided",
    reason: "WinRM password key; missing-secret behavior was not classified",
  },
  {
    clump: "proxmox",
    module: "hdc:guest-agents-config",
    exportName: "guestAgentVaultKey",
    args: "guest-agent",
    need: "optional",
    reason: "guest agent enroll reads the key as optional and continues when it is missing",
    demotesRequired: true,
  },

  // Verified required: deploy or maintain fails without the key.
  row("yacy", "lib/yacy-render.mjs", "adminPasswordVaultKey", "block", "yacy", "required", "YaCy deploy and maintain exit when the admin password is missing"),
  row("yacy", "lib/deployments.mjs", "adminPasswordVaultKey", "block", "yacy", "required", "YaCy deploy and maintain exit when the admin password is missing"),
  row("vaultwarden", "lib/vaultwarden-render.mjs", "adminTokenVaultKey", "block", "vaultwarden", "required", "Vaultwarden deploy and maintain exit when the admin token is missing"),
  row("vaultwarden", "lib/deployments.mjs", "adminTokenVaultKeyFromConfig", "block", "vaultwarden", "required", "Vaultwarden deploy and maintain exit when the admin token is missing"),
  row("globalping", "lib/globalping-render.mjs", "adoptionTokenVaultKey", "block", "globalping", "required", "Globalping deploy requires the adoption token"),
  row("listmonk", "lib/listmonk-render.mjs", "adminPasswordVaultKey", "block", "listmonk", "required", "Listmonk requires the admin password before start"),
  row("listmonk", "lib/deployments.mjs", "adminPasswordVaultKeyFromConfig", "block", "listmonk", "required", "Listmonk requires the admin password before start"),
  row("unleash", "lib/unleash-render.mjs", "adminPasswordVaultKey", "block", "unleash", "required", "Unleash requires the admin password"),
  row("unleash", "lib/deployments.mjs", "adminPasswordVaultKeyFromConfig", "block", "unleash", "required", "Unleash requires the admin password"),
  row("postgresql", "lib/inventory.mjs", "superuserPasswordVaultKey", "block-letter", "postgresql", "required", "PostgreSQL deploy fails when the superuser password is missing"),
  row("hermes", "lib/deployments.mjs", "openrouterVaultKey", "block", "hermes", "undecided", "Hermes uses this key or the shared OpenRouter fallback; neither key alone is required"),
  row("hermes", "lib/deployments.mjs", "openrouterFallbackVaultKey", "none", "", "optional", "shared OpenRouter fallback used only when the Hermes-specific key is missing"),
  row("affine", "lib/affine-render.mjs", "copilotApiKeyVaultKey", "block", "affine", "undecided", "required only when Affine copilot is enabled"),

  // Generated and saved when missing.
  opt("n8n", "lib/n8n-render.mjs", "encryptionKeyVaultKey", "n8n", "n8n generates and saves a missing encryption key"),
  opt("n8n", "lib/deployments.mjs", "encryptionKeyVaultKeyFromConfig", "n8n", "n8n generates and saves a missing encryption key"),
  opt("listmonk", "lib/listmonk-render.mjs", "dbPasswordVaultKey", "listmonk", "Listmonk generates and saves a missing database password"),
  opt("listmonk", "lib/deployments.mjs", "dbPasswordVaultKeyFromConfig", "listmonk", "Listmonk generates and saves a missing database password"),
  opt("unleash", "lib/unleash-render.mjs", "dbPasswordVaultKey", "unleash", "Unleash generates and saves a missing database password"),
  opt("unleash", "lib/deployments.mjs", "dbPasswordVaultKeyFromConfig", "unleash", "Unleash generates and saves a missing database password"),
  opt("paperclip", "lib/paperclip-render.mjs", "betterAuthSecretVaultKey", "paperclip", "Paperclip generates and saves a missing auth secret"),
  opt("paperclip", "lib/deployments.mjs", "betterAuthSecretVaultKeyFromConfig", "paperclip", "Paperclip generates and saves a missing auth secret"),
  opt("paperclip", "lib/paperclip-render.mjs", "dbPasswordVaultKey", "paperclip", "Paperclip generates and saves a missing database password"),
  opt("paperclip", "lib/deployments.mjs", "dbPasswordVaultKeyFromConfig", "paperclip", "Paperclip generates and saves a missing database password"),
  opt("paperclip", "lib/paperclip-render.mjs", "cursorApiKeyVaultKey", "paperclip", "Paperclip treats a missing Cursor API key as optional"),
  opt("paperclip", "lib/paperclip-render.mjs", "anthropicApiKeyVaultKey", "paperclip", "Paperclip treats a missing Anthropic API key as optional"),
  opt("paperclip", "lib/paperclip-render.mjs", "openaiApiKeyVaultKey", "paperclip", "Paperclip treats a missing OpenAI API key as optional"),
  opt("paperclip", "lib/paperclip-render.mjs", "googleGeminiApiKeyVaultKey", "paperclip", "Paperclip treats a missing Gemini API key as optional"),
  opt("hermes", "lib/deployments.mjs", "dashboardPasswordVaultKey", "hermes", "Hermes generates and saves a missing dashboard password"),
  opt("hermes", "lib/deployments.mjs", "dashboardAuthSecretVaultKey", "hermes", "Hermes generates and saves a missing dashboard auth secret"),
  opt("mailcow", "lib/mailcow-render.mjs", "dbpassVaultKey", "mailcow", "Mailcow generates and saves a missing database password"),
  opt("mailcow", "lib/mailcow-render.mjs", "dbrootVaultKey", "mailcow", "Mailcow generates and saves a missing database root password"),
  opt("mailcow", "lib/mailcow-render.mjs", "redispassVaultKey", "mailcow", "Mailcow generates and saves a missing Redis password"),
  opt("mailcow", "lib/deployments.mjs", "dbSecretsVaultKeysFromConfig", "mailcow", "Mailcow generates and saves missing database secrets"),
  opt("mailcow", "lib/mailcow-render.mjs", "apiKeyVaultKey", "mailcow", "Mailcow skips API reconciliation when the API key is missing unless the caller marks it required"),
  opt("mailcow", "lib/deployments.mjs", "apiKeyVaultKeyFromConfig", "mailcow", "Mailcow skips API reconciliation when the API key is missing unless the caller marks it required"),
  opt("paperless-ngx", "lib/paperless-ngx-render.mjs", "secretKeyVaultKey", "paperless_ngx", "Paperless generates and saves a missing secret key"),
  opt("paperless-ngx", "lib/deployments.mjs", "secretKeyVaultKeyFromConfig", "paperless_ngx", "Paperless generates and saves a missing secret key"),
  opt("paperless-ngx", "lib/paperless-ngx-render.mjs", "dbPasswordVaultKey", "paperless_ngx", "Paperless generates and saves a missing database password"),
  opt("paperless-ngx", "lib/deployments.mjs", "dbPasswordVaultKeyFromConfig", "paperless_ngx", "Paperless generates and saves a missing database password"),
  opt("paperless-ngx", "lib/paperless-ngx-render.mjs", "adminPasswordVaultKey", "paperless_ngx", "Paperless generates the admin password when bootstrap is enabled"),
  opt("affine", "lib/affine-render.mjs", "dbPasswordVaultKey", "affine", "Affine generates and saves a missing database password"),
  opt("affine", "lib/deployments.mjs", "dbPasswordVaultKeyFromConfig", "affine", "Affine generates and saves a missing database password"),
  opt("wallabag", "lib/wallabag-render.mjs", "dbPasswordVaultKey", "wallabag", "Wallabag generates and saves a missing database password"),
  opt("wallabag", "lib/wallabag-render.mjs", "secretVaultKey", "wallabag", "Wallabag generates and saves a missing app secret"),
  opt("vikunja", "lib/vikunja-render.mjs", "jwtSecretVaultKey", "vikunja", "Vikunja generates and saves a missing JWT secret"),
  opt("vikunja", "lib/deployments.mjs", "jwtSecretVaultKeyFromConfig", "vikunja", "Vikunja generates and saves a missing JWT secret"),
  opt("vikunja", "lib/vikunja-render.mjs", "dbPasswordVaultKey", "vikunja", "Vikunja generates and saves a missing database password"),
  opt("vikunja", "lib/deployments.mjs", "dbPasswordVaultKeyFromConfig", "vikunja", "Vikunja generates and saves a missing database password"),
  opt("postiz", "lib/postiz-render.mjs", "dbPasswordVaultKey", "postiz", "Postiz generates and saves a missing database password"),
  opt("postiz", "lib/postiz-render.mjs", "jwtSecretVaultKey", "postiz", "Postiz generates and saves a missing JWT secret"),
  opt("postiz", "lib/deployments.mjs", "secretVaultKeysFromConfig", "postiz", "Postiz generates and saves missing secrets"),
  opt("searxng", "lib/deployments.mjs", "secretKeyVaultKey", "searxng", "SearXNG generates and saves a missing secret"),
  opt("shlink", "lib/shlink-render.mjs", "dbPasswordVaultKey", "shlink", "Shlink generates and saves a missing database password"),
  opt("shlink", "lib/deployments.mjs", "dbPasswordVaultKeyFromConfig", "shlink", "Shlink generates and saves a missing database password"),
  opt("shlink", "lib/shlink-render.mjs", "initialApiKeyVaultKey", "shlink", "Shlink generates and saves a missing initial API key"),
  opt("shlink", "lib/deployments.mjs", "initialApiKeyVaultKeyFromConfig", "shlink", "Shlink generates and saves a missing initial API key"),
  opt("shlink", "lib/shlink-render.mjs", "geoliteLicenseKeyVaultKey", "shlink", "Shlink continues without a GeoLite license"),
  opt("twenty", "lib/twenty-render.mjs", "encryptionKeyVaultKey", "twenty", "Twenty generates and saves a missing encryption key"),
  opt("twenty", "lib/twenty-render.mjs", "fallbackEncryptionKeyVaultKey", "twenty", "Twenty generates and saves a missing fallback encryption key"),
  opt("twenty", "lib/twenty-render.mjs", "dbPasswordVaultKey", "twenty", "Twenty generates and saves a missing database password"),
  opt("docuseal", "lib/docuseal-render.mjs", "secretKeyBaseVaultKey", "docuseal", "DocuSeal generates and saves a missing secret"),
  opt("docuseal", "lib/deployments.mjs", "secretKeyBaseVaultKeyFromConfig", "docuseal", "DocuSeal generates and saves a missing secret"),
  opt("docuseal", "lib/docuseal-render.mjs", "dbPasswordVaultKey", "docuseal", "DocuSeal generates and saves a missing database password"),
  opt("docuseal", "lib/deployments.mjs", "dbPasswordVaultKeyFromConfig", "docuseal", "DocuSeal generates and saves a missing database password"),
  opt("dawarich", "lib/dawarich-render.mjs", "secretKeyBaseVaultKey", "dawarich", "Dawarich generates and saves a missing secret"),
  opt("dawarich", "lib/dawarich-render.mjs", "dbPasswordVaultKey", "dawarich", "Dawarich generates and saves a missing database password"),
  opt("cloudbeaver", "lib/cloudbeaver-render.mjs", "adminPasswordVaultKey", "cloudbeaver", "CloudBeaver generates the admin password when admin login is enabled"),
  opt("meshcentral", "lib/meshcentral-render.mjs", "mongoPasswordVaultKey", "meshcentral", "MeshCentral generates and saves a missing Mongo password"),
  opt("litellm", "lib/litellm-render.mjs", "masterKeyVaultKey", "litellm", "LiteLLM generates and saves a missing master key"),
  opt("litellm", "lib/litellm-render.mjs", "saltKeyVaultKey", "litellm", "LiteLLM generates and saves a missing salt key"),
  opt("litellm", "lib/litellm-render.mjs", "dbPasswordVaultKey", "litellm", "LiteLLM generates and saves a missing database password"),
  opt("litellm", "lib/litellm-render.mjs", "openrouterApiKeyVaultKey", "litellm", "LiteLLM warns and continues when the OpenRouter key is missing"),
  opt("safeline", "lib/safeline-render.mjs", "postgresVaultKey", "safeline", "SafeLine generates and saves a missing Postgres password"),
  opt("safeline", "lib/safeline-render.mjs", "apiTokenVaultKey", "safeline", "SafeLine continues when the API token is missing"),
  opt("openclaw", "lib/openclaw-render.mjs", "gatewayTokenVaultKey", "openclaw", "OpenClaw generates and saves a missing gateway token"),
  opt("crowdsec", "lib/vault-secrets.mjs", "enrollKeyVaultKey", "crowdsec", "CrowdSec generates and saves a missing enroll token"),
  opt("crowdsec", "lib/deployments.mjs", "crowdsecEnrollKeyVaultKey", "crowdsec", "CrowdSec generates and saves a missing enroll token"),
  opt("vllm", "lib/vllm-render.mjs", "hfTokenVaultKey", "vllm", "vLLM warns and continues when the Hugging Face token is missing"),

  // Present, arguments known, requiredness not verified.
  undecided("greenbone", "lib/greenbone-render.mjs", "adminPasswordVaultKey", "greenbone"),
  undecided("scanopy", "lib/deployments.mjs", "postgresPasswordVaultKey", "scanopy"),
  undecided("windows-desktop", "lib/deployments.mjs", "adminVaultKey", "windows_desktop", "windows"),
  undecided("zabbix", "lib/deployments.mjs", "zabbixDbPasswordVaultKey", "zabbix"),
  undecided("zabbix", "lib/deployments.mjs", "zabbixDbRootPasswordVaultKey", "zabbix"),
  undecided("meshcentral", "lib/meshcentral-api.mjs", "apiUsernameVaultKey", "meshcentral"),
  undecided("meshcentral", "lib/meshcentral-api.mjs", "apiPasswordVaultKey", "meshcentral"),
  undecided("meshcentral", "lib/meshcentral-api.mjs", "apiUserVaultKey", "meshcentral"),
  undecided("immich", "lib/deployments.mjs", "dbPasswordVaultKey", "immich"),
  undecided("immich", "lib/immich-vault-deps.mjs", "apiKeyVaultKey", "immich"),
  undecided("step-ca", "lib/inventory.mjs", "caPasswordVaultKey", "step_ca", "block-letter"),
  undecided("asterisk", "lib/asterisk-render.mjs", "twilioCredentialUsernameVaultKey", "asterisk.twilio", "asterisk-twilio"),
  undecided("asterisk", "lib/asterisk-render.mjs", "twilioCredentialPasswordVaultKey", "asterisk.twilio", "asterisk-twilio"),
  undecided("postgresql", "lib/inventory.mjs", "replicationPasswordVaultKey", "postgresql"),
  undecided("wireguard", "lib/wireguard-render.mjs", "privateKeyVaultKey", "wireguard"),
  undecided("open-webui", "lib/open-webui-render.mjs", "secretKeyVaultKey", "open_webui"),
  undecided("open-webui", "lib/deployments.mjs", "secretKeyVaultKeyFromConfig", "open_webui"),
  undecided("open-webui", "lib/open-webui-render.mjs", "openaiApiKeyVaultKeys", "open_webui"),
  undecided("splunk", "lib/inventory.mjs", "adminPasswordVaultKey", "splunk", "block-letter"),
  undecided("stirling-pdf", "lib/stirling-pdf-render.mjs", "adminPasswordVaultKey", "stirling_pdf"),
  undecided("solidtime", "lib/deployments.mjs", "dbPasswordVaultKey", "solidtime"),
  undecided("wazuh", "lib/deployments.mjs", "wazuhApiPasswordVaultKey", "wazuh"),
  undecided("wazuh", "lib/deployments.mjs", "wazuhAgentPasswordVaultKey", "wazuh"),
  undecided("keycloak", "lib/deployments.mjs", "databasePasswordVaultKey", "keycloak"),
  undecided("keycloak", "lib/keycloak-render.mjs", "adminPasswordVaultKey", "keycloak"),
  undecided("pi-hole", "lib/inventory.mjs", "apiTokenVaultKey", "pihole", "block-letter"),
  undecided("pi-hole", "lib/inventory.mjs", "webPasswordVaultKey", "pihole"),
  undecided("safeline", "lib/safeline-render.mjs", "adminPasswordVaultKey", "safeline"),
  undecided("waddle-view-controller", "lib/waddle-view-controller-render.mjs", "sessionSecretVaultKey", "waddle_view_controller"),
  undecided("homeassistant", "lib/ha-api-auth.mjs", "resolveHaTokenVaultKey", "", "config"),
  undecided("homeassistant", "lib/ha-api-auth.mjs", "haTokenVaultKeyCandidates", "", "config"),
  {
    clump: "discord",
    module: "lib/discord-config.mjs",
    exportName: "defaultBotTokenVaultKey",
    args: "discord-app",
    need: "undecided",
    reason: "Discord bot token key; a config bot_token_vault_key overrides the default",
  },
  {
    clump: "gcp-oauth",
    module: "lib/gcp-oauth-config.mjs",
    exportName: "defaultVaultKeysForApp",
    args: "gcp-app",
    need: "undecided",
    reason: "GCP OAuth client id and secret keys; config vault fields override the defaults",
  },
  {
    clump: "homepage",
    module: "lib/homepage-proxmox-widget.mjs",
    exportName: "tokenVaultKeyForServiceAccount",
    args: "homepage-token",
    need: "undecided",
    reason: "Homepage Proxmox widget token comes from the proxmox service account vault key",
  },
  {
    clump: "homepage",
    module: "lib/homepage-widget-utils.mjs",
    exportName: "vaultKeyFromWidget",
    args: "not-invoked",
    need: "undecided",
    reason: "vaultKeyFromWidget needs a widget, a field name, and a call-site fallback, so the scan does not call it",
  },
  {
    clump: "synology-nas",
    module: "lib/synology-ssh.mjs",
    exportName: "vaultKeyForSynologySshPassword",
    args: "synology",
    need: "optional",
    reason: "primary Synology SSH password key; pubkey and prompt are fallbacks",
    demotesRequired: true,
  },
];

/**
 * @param {string} clump
 * @param {string} module
 * @param {string} exportName
 * @param {string} block
 * @param {HelperNeed} need
 * @param {string} reason
 * @param {string} [args]
 * @returns {HelperTableRow}
 */
function row(clump, module, exportName, args, block, need, reason) {
  return { clump, module, exportName, args, block, need, reason };
}

/**
 * @param {string} clump
 * @param {string} module
 * @param {string} exportName
 * @param {string} block
 * @param {string} reason
 * @returns {HelperTableRow}
 */
function opt(clump, module, exportName, block, reason) {
  return {
    clump,
    module,
    exportName,
    args: "block",
    block,
    need: "optional",
    reason,
    demotesRequired: true,
  };
}

/**
 * @param {string} clump
 * @param {string} module
 * @param {string} exportName
 * @param {string} block
 * @param {string} [args]
 * @returns {HelperTableRow}
 */
function undecided(clump, module, exportName, block, args = "block") {
  return {
    clump,
    module,
    exportName,
    args,
    block,
    need: "undecided",
    reason: `${exportName} key; missing-secret behavior was not classified`,
  };
}

/**
 * @param {string} clumpId
 * @returns {HelperTableRow[]}
 */
export function helperRowsForClump(clumpId) {
  return SECRET_HELPER_TABLE.filter((row) => row.clump === clumpId || row.clump === "*");
}

/**
 * @returns {Set<string>}
 */
export function tableHelperIds() {
  return new Set(SECRET_HELPER_TABLE.map((row) => `${row.clump}:${row.exportName}`));
}
