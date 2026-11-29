# tools/scripts

Operator and agent helper scripts that are **not** hdc clump verbs.

## Policy

1. **Prefer** `hdc run <tier> <clump> <verb>` and extending packages under `clumps/`.
2. **Never** put scratch or one-off scripts at the hdc / hdc-private **repo root** (`tmp-*` or similar).
3. **Ephemeral diagnostics** (gitignored): `tools/scripts/tmp-<short-purpose>.mjs` (or `.py`). Delete when the gap is closed or folded into a clump.
4. **Durable utilities** (tracked): `tools/scripts/<descriptive-name>.mjs` — no `tmp-` prefix (e.g. `rename-ct-inventory.mjs`).

## ensure-operator-ssh-keys.mjs

Generate `~/.ssh/id_ed25519` if missing, then install the public key on Windows PCs (WinRM/OpenSSH), Raspberry Pi / Ubuntu clients, Proxmox Linux guests (`pct` / `qm guest exec`), Proxmox hypervisors, and Synology NAS.

```bash
node --import ./apps/hdc-cli/lib/package/preload.mjs tools/scripts/ensure-operator-ssh-keys.mjs
node --import ./apps/hdc-cli/lib/package/preload.mjs tools/scripts/ensure-operator-ssh-keys.mjs -- --dry-run
node --import ./apps/hdc-cli/lib/package/preload.mjs tools/scripts/ensure-operator-ssh-keys.mjs -- --windows-only
node --import ./apps/hdc-cli/lib/package/preload.mjs tools/scripts/ensure-operator-ssh-keys.mjs -- --guests-only
node --import ./apps/hdc-cli/lib/package/preload.mjs tools/scripts/ensure-operator-ssh-keys.mjs -- --host-id lan-1
node --import ./apps/hdc-cli/lib/package/preload.mjs tools/scripts/ensure-operator-ssh-keys.mjs -- --generate-only
```

Requires vault unlock for WinRM / hypervisor / NAS passwords. Guest installs use hypervisor SSH (no guest password). Skips Windows/HAOS/template guest names.

See `.cursor/rules/hdc-automation.mdc`.
