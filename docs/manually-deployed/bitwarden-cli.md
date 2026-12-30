# Bitwarden CLI for hdc secrets

hdc can store automation secrets in **Vaultwarden** (Bitwarden-compatible) instead of only the local encrypted file at `~/.hdc/vault.enc`. The integration uses the official **[Bitwarden CLI](https://bitwarden.com/help/cli/)** (`bw`), which handles Vaultwarden login, unlock, and client-side decryption.

## Install (Windows)

1. Download the CLI from [bitwarden.com/help/cli](https://bitwarden.com/help/cli/) or install via package manager if you use one.
2. Confirm it is on `PATH`:

   ```powershell
   bw --version
   ```

3. If `bw` is not on `PATH`, set in repo `.env` only when you have a real binary (not an npm `.cmd` shim on Windows — hdc auto-detects `@bitwarden/cli`):

   ```env
   HDC_BW_EXECUTABLE=C:/path/to/bw.exe
   ```

## Configure hdc

In repo `.env` (see [`.env.example`](../../.env.example)):

```env
HDC_SECRET_BACKEND=auto
HDC_VAULTWARDEN_URL=https://vault.example.invalid
HDC_VAULTWARDEN_EMAIL=you@example.com
HDC_VAULTWARDEN_ORGANIZATION_ID=<uuid>   # optional when org name resolves (default: HDC)
HDC_VAULTWARDEN_COLLECTION_ID=<uuid>     # required
```

**Alternative (API key login):** omit `HDC_VAULTWARDEN_EMAIL` and set a personal API key instead (Account Settings → Security → Keys in the Vaultwarden web UI):

```env
HDC_VAULTWARDEN_URL=https://vault.example.invalid
HDC_VAULTWARDEN_KEY_CLIENT_ID=user.xxxxx-xxxx-xxxx
HDC_VAULTWARDEN_KEY_CLIENT_SECRET=xxxxxxxxxxxxxx
HDC_VAULTWARDEN_COLLECTION_ID=<uuid>
```

Store the key values in the local hdc vault (recommended) or `.env`:

```powershell
hdc secrets set HDC_VAULTWARDEN_KEY_CLIENT_ID
hdc secrets set HDC_VAULTWARDEN_KEY_CLIENT_SECRET
```

API key login replaces email+password for `bw login` only. **`HDC_VAULTWARDEN_MASTER_PASSWORD` is still required** for `bw unlock` (vault decryption).

Resolve IDs after `secrets unlock`:

```powershell
bw list organizations
bw list org-collections --organizationid <orgId>
```

Set `HDC_VAULTWARDEN_ORGANIZATION_NAME=HDC` (default) to auto-resolve the organization when `HDC_VAULTWARDEN_ORGANIZATION_ID` is unset.

Both `https://vault.example.invalid` and `https://vault.home.example.invalid` reach the same Vaultwarden instance; prefer `vault.example.invalid` for new setups.

| Mode | Behavior |
| --- | --- |
| `auto` (default) | Use Vaultwarden when URL + (email or API key pair) are set; fall back to local vault if `bw` or server is unavailable |
| `vaultwarden` | Require Vaultwarden; fail if unlock fails |
| `local` | Only `~/.hdc/vault.enc` (legacy behavior) |

## First-time Vaultwarden setup

After [Vaultwarden is deployed](../../clumps/services/vaultwarden/README.md):

1. Open `https://vault.example.invalid/admin` and create your account (or use an invitation).
2. Point `bw` at your server:

   ```powershell
   bw config server https://vault.example.invalid
   ```

3. Run any hdc command that needs secrets, or:

   ```powershell
   hdc secrets unlock
   ```

4. Enter your **Vaultwarden master password** when prompted. hdc offers to save it as `HDC_VAULTWARDEN_MASTER_PASSWORD` in the **local** hdc vault (bootstrap only).

## How secrets map to Vaultwarden

- Each hdc secret is a **Login** item in the **HDC organization** (collection from `HDC_VAULTWARDEN_COLLECTION_ID`).
- hdc finds an item by a **text** custom field named exactly `ENV_NAME` whose value is the env key (for example `HDC_PROXMOX_API_TOKEN`). A hidden field with that name is ignored. Field name and value are case-sensitive.
- If no text `ENV_NAME` matches, hdc falls back to an exact **item name**. An item whose name equals the key but whose `ENV_NAME` is a different key does not match.
- When one item has the field and another item still uses the key as its name, the field wins and hdc warns with both item names (never values). Bulk read, `secrets list`, and `secrets list --check` use that same rule, so the leftover name is not reported as a duplicate.
- Two items with the same `ENV_NAME`, or two items with the same name when no field matches, are ambiguous. A bulk read leaves that key out and warns once with the item names. Requesting the key (`secrets get`, `getSecret`, or `secrets set`) stops with an error that names the items. The key is not treated as missing, and hdc does not fill it from the local vault or create another item.
- `secrets list` and `secrets list --check` warn, and name the item, when `ENV_NAME` is a hidden field, when the field value has leading or trailing spaces, or when one item has two `ENV_NAME` fields. Lookup still ignores a hidden field. A spaced value does not match the env key.
- New items created by `secrets set` or `secrets push` get the item name and a text `ENV_NAME` field. Existing items are not given the field automatically. After you rename an item, keep `ENV_NAME` set to the env key.
- The **password** field holds the secret value (username is set to the same key name for consistency on create). Updating a found item changes only the secret value and keeps the name, URLs, notes, username, TOTP, other custom fields, folder, collections, favourite flag, and password history.
- Search stays inside the configured organization collection. Trash is ignored. A locked vault or a failed `bw` read is an error, not a missing item.
- **Website URLs** (`login.uris[]`) point at HDC service UIs when applicable (public hostnames, nginx-waf aliases, and LAN `http://10.x:port` routes). Infra-only API keys (Cloudflare, AWS, SSH passwords, webhooks, …) intentionally have no website. Sync from clump configs:

```powershell
hdc secrets sync-uris -- --dry-run
hdc secrets sync-uris --
```

`secrets set` and `secrets push` attach URIs when creating an item and hdc can derive a URL for the key. Updating an existing item changes only the secret value. Re-run `secrets sync-uris` after nginx-waf or service URL changes.

`secrets sync-uris` finds items by `ENV_NAME`, then by exact name, so a renamed item with `ENV_NAME` still matches its env key. If that renamed item already has website URLs, sync leaves them in place unless you pass `--force`. An empty URL list is still filled. A rename without `ENV_NAME` is looked up by the new name, so the env key is not found and sync skips it.

Migrate existing local vault secrets in one step:

```powershell
hdc secrets push -- --dry-run
hdc secrets push -- --force
```

`--force` overwrites organization items; default `--skip-existing` is safe for re-runs. Bootstrap keys are never pushed.

Store a secret:

```powershell
hdc secrets set HDC_PROXMOX_API_TOKEN
```

Library callers that must not rotate a guest until Vaultwarden holds the new value use `setSecretConfirmed(key, value)`. In `auto` or `vaultwarden` mode it writes the organization item, clears the item cache, re-reads the item from `bw`, and throws if the readback does not match. It does not fall back to the local vault. On success it also updates the local copy. `setSecret` keeps its existing auto-mode fallback. `deleteSecret(key)` still removes only the Vaultwarden item. `deleteSecret(key, { includeLocal: true })` removes the Vaultwarden item and the local copy and returns `{ vaultwarden, local }`.

List keys (Vaultwarden rows show the resolved key, item name, and `ENV_NAME`; duplicates are flagged; values are never printed):

```powershell
hdc secrets list
hdc secrets list --json
```

Before and after renaming items, run the read-only check. It reports whether each key resolves by field, by name, not at all, or ambiguously:

```powershell
hdc secrets list --check
hdc secrets list --check HDC_PROXMOX_API_TOKEN
hdc secrets list --check --json
```

`--check` with no key arguments builds its list from the vault itself: each live organization item is listed under its text `ENV_NAME` when that field resolves to the item, otherwise under the item name, plus local non-bootstrap keys. That list cannot notice a key that code or config needs and the vault no longer has. A renamed item whose new name is not an env key still counts as found. `--check` exits 1 if any listed key is missing or ambiguous.

Use a baseline when renaming. The file stores resolvable key names, a format version, a timestamp, the vault URL host, and a salted hash of each resolved item id. It never stores values, raw item ids, or usernames. Quote paths that contain spaces.

Rename sequence:

On Unix, invoke the repo CLI as `./hdc`. On Windows, use `hdc.cmd`. Quote a baseline path that contains spaces.

Unix:

```bash
./hdc secrets list --write-baseline "$HOME/.hdc/secrets baseline.json"
# Add a text custom field ENV_NAME on the item. The value is the env key, for example HDC_PROXMOX_API_TOKEN.
./hdc secrets list --check --baseline "$HOME/.hdc/secrets baseline.json"
# Rename the item.
./hdc secrets list --check --baseline "$HOME/.hdc/secrets baseline.json"
```

PowerShell:

```powershell
hdc.cmd secrets list --write-baseline "$env:USERPROFILE\.hdc\secrets baseline.json"
# Add a text custom field ENV_NAME on the item. The value is the env key, for example HDC_PROXMOX_API_TOKEN.
hdc.cmd secrets list --check --baseline "$env:USERPROFILE\.hdc\secrets baseline.json"
# Rename the item.
hdc.cmd secrets list --check --baseline "$env:USERPROFILE\.hdc\secrets baseline.json"
```

`--write-baseline` refuses to overwrite an existing file unless you pass `--force`. It refuses a vault with zero resolvable keys. An item that is already empty is stored with `empty: true` only, and the write names those items. `--check --baseline` resolves every baseline name through the same lookup `getSecret` uses: text `ENV_NAME` first, then the item name. It stops if the current vault host or store differs from the baseline. It exits 1 if a name is missing, ambiguous, resolves to a different item than the baseline hash, or becomes empty after the baseline. An item that was empty at write time is reported as `empty since baseline` and does not fail the check. A baseline with zero keys fails the check. Names that appeared after the baseline are listed as information only. If Vaultwarden was expected but the backend resolved to the local vault, the first output line says so, and a baseline failure repeats that store.

`--check --references` collects key names from hdc-clumps string literals, `vault_key` and `*_vault_key` fields in resolved configs (following `$hdc.include`), and the helpers listed in the references helper table. Each table row names the helper, the config arguments, and whether the key is required, optional, or undecided. A config override of a helper default is kept. Helpers that are not in the table are listed by name and are not called. It prints a one-line summary with a count for each group, then missing groups before found. Missing keys are split into required; vault-key fields named by an enabled config; known optional keys with a fallback; and keys seen only as a literal or an unclassified helper. A key that fits more than one group uses the first. Required and config vault-key groups print file, field, and reason. Optional and unclassified groups print counts and names; `--verbose` or `--json` adds the full detail. A plaintext secret in a config is reported by field name only. Only a missing, ambiguous, or empty required key for an enabled deployment exits 1. A missing config vault-key does not change the exit code; the last line says how many there are and that a person should look at them. postfix-relay without `proxmox.lxc.password_vault_key` is reported as `config is missing proxmox.lxc.password_vault_key`. Required means deploy or maintain of that enabled deployment fails, or silently does the wrong thing, without the key. A key that hdc generates and saves, or that falls back to a prompt, public key, or shared env value, is optional. That includes `HDC_USER_HDC_PASSWORD_<SYSTEM_ID>`, `HDC_PROXMOX_SSH_PASSWORD_*`, Synology SSH password keys, and LXC root password keys. When the scan cannot tell, the key is undecided. A config that fails to load is an error. Packages with no config are counted and named. A module that cannot be imported is non-fatal, and the summary says its keys are unchecked. LXC create uses `lxcRootPasswordVaultKey`: an explicit `proxmox.lxc.password_vault_key`, otherwise `defaultLxcRootPasswordVaultKey`, which builds `HDC_LXC_ROOT_PASSWORD_<SYSTEM_ID>`.

```powershell
hdc.cmd secrets list --check --references
hdc.cmd secrets list --check --baseline "$env:USERPROFILE\.hdc\secrets baseline.json" --references
```

These checks are read-only and unlock Vaultwarden once. They do not fall back to the local vault when Vaultwarden cannot be read. Local bootstrap keys are labeled `store=local`.

Export values to files (requires unlock; plaintext on disk — use a directory outside the repo):

```powershell
hdc secrets get HDC_PROXMOX_API_TOKEN --out $env:USERPROFILE\.hdc\export\HDC_PROXMOX_API_TOKEN
hdc secrets dump --out-dir $env:USERPROFILE\.hdc\export
hdc secrets dump --out-dir $env:USERPROFILE\.hdc\export --format env
```

`dump` omits local bootstrap keys unless you pass `--include-bootstrap`. See `hdc help secrets dump`.

## Bootstrap keys (local hdc vault only)

These never sync to Vaultwarden:

| Key | Purpose |
| --- | --- |
| `HDC_VAULTWARDEN_MASTER_PASSWORD` | Optional stored master password for non-interactive unlock |
| `HDC_VAULTWARDEN_KEY_CLIENT_ID` | Personal API key client id for `bw login --apikey` (bootstrap; local vault only) |
| `HDC_VAULTWARDEN_KEY_CLIENT_SECRET` | Personal API key client secret for `bw login --apikey` (bootstrap; local vault only) |
| `HDC_VAULTWARDEN_ADMIN_TOKEN` | Plain Vaultwarden **admin panel** password (hdc hashes to Argon2 for `ADMIN_TOKEN` on deploy/maintain) |

The local vault passphrase (`HDC_VAULT_PASSPHRASE` / `secrets init`) still protects `~/.hdc/vault.enc` when reading bootstrap keys.

## Performance

hdc minimizes Bitwarden CLI overhead:

- **Bulk reads** — `readSecrets` / `secrets dump` load the HDC collection with one `bw list items` call and parse decrypted passwords from the response (no per-item `get password` when the list payload includes them).
- **Session reuse** — After unlock, the `BW_SESSION` is cached for the hdc process and passed to spawned clump scripts (`hdc run`, `maintain daily`) so child processes skip login/unlock when the session is still valid.
- **In-process cache** — One `bw list items --collectionid` listing is reused for the hdc process and refreshed after create, edit, move, or delete. Repeated `getSecret` calls for the same key in one command reuse the cached value.

Operator tips for faster runs:

- Store **`HDC_VAULTWARDEN_MASTER_PASSWORD`** in the local hdc vault (via `secrets unlock`) so unlock is non-interactive.
- Prefer the **native `bw.exe`** over npm `@bitwarden/cli` when possible (`HDC_BW_EXECUTABLE` if needed).
- Put frequently used secrets in **clump `.env`** (hdc-private) when acceptable — hdc reads env vars before calling `bw`.
- Use **`HDC_SECRET_BACKEND=local`** on dev machines that do not need Vaultwarden.

## hdc-agents scheduled host

The [`hdc-agents`](../../clumps/services/hdc-agents/) service guest installs `bw` as needed and receives Vaultwarden secrets under `/opt/hdc-agents-meta/.env` during `maintain` (sourced from the operator local vault). Cron / schedule jobs run as the `hdc` user with `HDC_SECRET_BACKEND=vaultwarden`. See [`clumps/services/hdc-agents/`](../../clumps/services/hdc-agents/) and [`apps/hdc-web-server/`](../../apps/hdc-web-server/).

## Troubleshooting

- **`bw not found`** — Install CLI or set `HDC_BW_EXECUTABLE`. On Windows, npm installs `@bitwarden/cli` as a PowerShell/cmd shim; hdc invokes `node …/bw.js` directly so `shell: false` spawn works.
- **Unlock fails** — Verify URL, email, and master password; run `bw config server …` and `bw login` manually once.
- **`bw login` returns `{"statusCode":404}`** — Bitwarden CLI 2026.x calls `POST /identity/accounts/prelogin/password`, which requires **Vaultwarden ≥ 1.36.0**. Upgrade with `hdc run service vaultwarden maintain --` (bump `vaultwarden.image_tag` in config first if pinned below 1.36.0).
- **Item not found** — Create with `secrets set <ENV_NAME>`. Lookup uses text `ENV_NAME`, then the exact item name. Run `hdc secrets list --check` to see field, name, missing, or ambiguous.
- **Ambiguous lookup** — Two items share the same `ENV_NAME`, or two items share the same name and no field matches. The error names the items and does not print values.
- **Locked vault** — Unlock with `hdc secrets unlock`. A locked vault is not treated as a missing item.
