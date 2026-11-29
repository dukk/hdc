/**
 * Ensure a local operator SSH key exists, then install its public key on
 * home PCs and infrastructure SSH hosts.
 *
 * Usage (from hdc repo root):
 *   node --import ./apps/hdc-cli/lib/package/preload.mjs tools/scripts/ensure-operator-ssh-keys.mjs
 *   node --import ./apps/hdc-cli/lib/package/preload.mjs tools/scripts/ensure-operator-ssh-keys.mjs -- --dry-run
 *   node --import ./apps/hdc-cli/lib/package/preload.mjs tools/scripts/ensure-operator-ssh-keys.mjs -- --windows-only
 *   node --import ./apps/hdc-cli/lib/package/preload.mjs tools/scripts/ensure-operator-ssh-keys.mjs -- --guests-only
 *   node --import ./apps/hdc-cli/lib/package/preload.mjs tools/scripts/ensure-operator-ssh-keys.mjs -- --host-id lan-1
 *   node --import ./apps/hdc-cli/lib/package/preload.mjs tools/scripts/ensure-operator-ssh-keys.mjs -- --generate-only
 *
 * Targets (unless filtered):
 *   - Windows clients (WinRM → OpenSSH authorized_keys)
 *   - Raspberry Pi / Ubuntu clients (SSH)
 *   - Proxmox Linux guests (LXC via pct exec, QEMU via qm guest exec)
 *   - Proxmox hypervisors (SSH)
 *   - Synology NAS (SSH)
 *
 * Stderr: progress. Stdout: JSON summary (no private key material).
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { repoRoot } from "hdc/cli/paths.mjs";
import { bootstrapGlobalEnv } from "hdc/cli/lib/clump-env.mjs";
import { createNodeCliDeps } from "hdc/cli/lib/node-cli-deps.mjs";
import { createVaultAccess, vaultDepsFromCli } from "hdc/cli/lib/vault-access.mjs";
import { tryLoadClumpConfigFromClumpRoot } from "hdc/cli/lib/clump-config.mjs";
import {
  discoverLocalSshMaterial,
  remoteInstallAuthorizedKeysBash,
  sshBashLc,
  sshReachableWithPubkey,
} from "hdc/cli/lib/ssh-host-access.mjs";
import {
  hostsForPlatform,
  loadClientConfigFromPackageRoot,
  primaryNodeFromHost,
} from "hdc/package/clients/client-config.mjs";
import { buildWinRmInvokeScript, runLocalPowerShell } from "hdc/package/clients/client-winrm.mjs";
import { LINUX_USERNAME_RE, remoteInstallAuthorizedKeysForUserBash } from "hdc/package/linux-local-admin-user.mjs";
import { pctExec, qemuGuestExec, sshRemote } from "hdc/package/pve-pct-remote.mjs";
import { listProxmoxHypervisorSshTargets } from "hdc/clump/infrastructure/proxmox/lib/proxmox-host-os-maintain.mjs";
import { runProxmoxSshKeysMaintain } from "hdc/clump/infrastructure/proxmox/lib/proxmox-ssh-keys-maintain.mjs";
import { resolveSynologyDeployments } from "hdc/clump/infrastructure/synology-nas/lib/deployments.mjs";
import {
  bootstrapSynologySshKeys,
  sshTargetFromDeployment,
} from "hdc/clump/infrastructure/synology-nas/lib/synology-ssh.mjs";

const SKIP_GUEST_NAME_RE =
  /(windows|win11|win10|haos|^ha$|homeassistant|template|oem|chromeos)/i;

/**
 * @param {string} line
 */
function log(line) {
  process.stderr.write(`${line}\n`);
}

/**
 * @param {string} line
 */
function warn(line) {
  process.stderr.write(`WARN ${line}\n`);
}

/**
 * @param {string[]} argv
 */
function parseFlags(argv) {
  /** @type {Record<string, string | boolean>} */
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith("--")) {
      flags[key] = next;
      i += 1;
    } else {
      flags[key] = true;
    }
  }
  return flags;
}

/**
 * @param {string} clumpsRoot
 */
function resolveClumpsRoot(clumpsRootHint) {
  if (clumpsRootHint && existsSync(clumpsRootHint)) return clumpsRootHint;
  const fromEnv = process.env.HDC_CLUMPS_ROOT?.trim();
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  const sibling = join(repoRoot(), "..", "hdc-clumps");
  if (existsSync(sibling)) return sibling;
  return sibling;
}

/**
 * Create ~/.ssh/id_ed25519 (+ .pub) when missing.
 * @returns {{ created: boolean; privateKey: string; publicKey: string; publicKeyLine: string }}
 */
function ensureLocalEd25519Key() {
  const sshDir = join(homedir(), ".ssh");
  const privateKey = join(sshDir, "id_ed25519");
  const publicKey = `${privateKey}.pub`;

  if (!existsSync(sshDir)) {
    mkdirSync(sshDir, { recursive: true, mode: 0o700 });
  }

  if (existsSync(privateKey) && existsSync(publicKey)) {
    const publicKeyLine = readFileSync(publicKey, "utf8").trim().split(/\r?\n/)[0]?.trim() ?? "";
    if (!publicKeyLine) {
      throw new Error(`${publicKey} is empty`);
    }
    return { created: false, privateKey, publicKey, publicKeyLine };
  }

  const comment = `${process.env.USERNAME || process.env.USER || "operator"}@${
    process.env.COMPUTERNAME || process.env.HOSTNAME || "hdc"
  }`;
  log(`generating ${privateKey} (ed25519, no passphrase) …`);
  const r = spawnSync(
    "ssh-keygen",
    ["-t", "ed25519", "-f", privateKey, "-N", "", "-C", comment],
    { encoding: "utf8", windowsHide: true },
  );
  if ((r.status ?? 1) !== 0) {
    throw new Error(`ssh-keygen failed: ${(r.stderr || r.stdout || "").trim()}`);
  }
  const publicKeyLine = readFileSync(publicKey, "utf8").trim().split(/\r?\n/)[0]?.trim() ?? "";
  if (!publicKeyLine) {
    throw new Error("ssh-keygen produced an empty public key");
  }
  return { created: true, privateKey, publicKey, publicKeyLine };
}

/**
 * Remote PowerShell: ensure OpenSSH Server + append pubkey to user and admin authorized_keys.
 * @param {string} publicKeyLine
 */
function windowsInstallKeysRemoteScript(publicKeyLine) {
  const b64 = Buffer.from(publicKeyLine, "utf8").toString("base64");
  return `
$ErrorActionPreference = 'Stop'
$key = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}'))
$key = ($key -split '\\r?\\n')[0].Trim()
if (-not $key) { throw 'empty public key' }

$cap = Get-WindowsCapability -Online | Where-Object { $_.Name -like 'OpenSSH.Server*' } | Select-Object -First 1
if ($cap -and $cap.State -ne 'Installed') {
  Add-WindowsCapability -Online -Name $cap.Name | Out-Null
}
$sshd = Get-Service -Name sshd -ErrorAction SilentlyContinue
if (-not $sshd) { throw 'OpenSSH Server (sshd) not available after capability install' }
if ($sshd.StartType -ne 'Automatic') { Set-Service -Name sshd -StartupType Automatic }
if ($sshd.Status -ne 'Running') { Start-Service sshd }

function Ensure-AuthorizedKeysFile([string]$path, [string]$ownerHint) {
  $dir = Split-Path -Parent $path
  if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
  if (-not (Test-Path $path)) { New-Item -ItemType File -Force -Path $path | Out-Null }
  $existing = Get-Content -LiteralPath $path -ErrorAction SilentlyContinue
  if ($existing -notcontains $key) {
    Add-Content -LiteralPath $path -Value $key -Encoding ascii
  }
  if ($path -like '*ProgramData*ssh*administrators_authorized_keys') {
    icacls $path /inheritance:r | Out-Null
    icacls $path /grant 'SYSTEM:(F)' | Out-Null
    icacls $path /grant 'Administrators:(F)' | Out-Null
  } else {
    icacls $path /inheritance:r | Out-Null
    icacls $path /grant 'SYSTEM:(F)' | Out-Null
    $acct = if ($env:USERDOMAIN) { "$env:USERDOMAIN\\$env:USERNAME" } else { $env:USERNAME }
    icacls $path /grant ($acct + ':(F)') | Out-Null
  }
  Write-Output ("OK:" + $ownerHint)
}

$userAk = Join-Path $env:USERPROFILE '.ssh\\authorized_keys'
Ensure-AuthorizedKeysFile $userAk 'user'
$adminAk = 'C:\\ProgramData\\ssh\\administrators_authorized_keys'
Ensure-AuthorizedKeysFile $adminAk 'administrators'
Write-Output 'DONE'
`.trim();
}

/**
 * @param {object} conn
 * @param {string} publicKeyLine
 * @param {boolean} dryRun
 */
function installOnWindowsHost(conn, publicKeyLine, dryRun) {
  if (dryRun) {
    return { ok: true, dry_run: true, message: `would install key on ${conn.computerName}` };
  }
  const remoteScript = windowsInstallKeysRemoteScript(publicKeyLine);
  const script = buildWinRmInvokeScript({ ...conn, remoteScript });
  const r = runLocalPowerShell({ scriptBody: script, timeoutMs: 300_000 });
  if (r.status !== 0) {
    return {
      ok: false,
      message: (r.stderr || r.stdout || "WinRM OpenSSH key install failed").slice(0, 400),
    };
  }
  const out = r.stdout;
  return {
    ok: out.includes("DONE") || out.includes("OK:user"),
    message: out.slice(0, 300),
  };
}

/**
 * @param {{ user: string; host: string; id: string }} target
 * @param {string[]} publicKeyLines
 * @param {{ privateKey: string; certificateFile?: string }[]} identities
 * @param {boolean} dryRun
 */
function installOnLinuxSshHost(target, publicKeyLines, identities, dryRun) {
  if (dryRun) {
    return { ok: true, dry_run: true, message: `would install key on ${target.user}@${target.host}` };
  }
  if (!sshReachableWithPubkey(target, spawnSync, process.env, identities)) {
    return { ok: false, message: `no pubkey auth to ${target.user}@${target.host}` };
  }
  const keyLinesB64 = publicKeyLines.map((line) => Buffer.from(line, "utf8").toString("base64"));
  const remote = remoteInstallAuthorizedKeysBash(keyLinesB64);
  const install = sshBashLc(target, remote, {
    spawnSync,
    env: process.env,
    mode: "pubkey",
    identities,
    timeoutMs: 60_000,
  });
  if (install.status !== 0) {
    return {
      ok: false,
      message: `${install.stderr ?? ""}${install.stdout ?? ""}`.trim().slice(0, 300) || `exit ${install.status}`,
    };
  }
  return { ok: true, message: "authorized_keys updated" };
}

/**
 * @param {string[]} accountUsers
 * @param {string[]} keyLinesB64
 */
function guestInstallScript(accountUsers, keyLinesB64) {
  const users = [...accountUsers.filter((user) => LINUX_USERNAME_RE.test(user))];
  if (!users.includes("root")) users.push("root");
  return users
    .map((user) => {
      const inner = remoteInstallAuthorizedKeysForUserBash(user, keyLinesB64);
      return `if id ${user} >/dev/null 2>&1; then (${inner}) && echo OK:${user}; else echo MISS:${user}; fi`;
    })
    .join("; ");
}

/**
 * Parse `qm list` / `pct list` table rows for running guests.
 * qm:  VMID NAME STATUS …
 * pct: VMID STATUS LOCK NAME
 * @param {string} raw
 * @param {"qemu" | "lxc"} type
 */
function parseProxmoxGuestList(raw, type) {
  /** @type {{ type: "qemu" | "lxc"; vmid: number; name: string; status: string }[]} */
  const out = [];
  for (const line of String(raw ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^VMID\b/i.test(trimmed) || /^---/.test(trimmed)) continue;
    const parts = trimmed.split(/\s+/);
    const vmid = Number(parts[0]);
    if (!Number.isFinite(vmid) || vmid <= 0) continue;
    let name = "";
    let status = "";
    if (type === "lxc") {
      // VMID STATUS [LOCK] NAME
      status = (parts[1] ?? "").toLowerCase();
      name = parts.length >= 4 ? parts.slice(3).join(" ") : parts[2] ?? "";
      if (/^(running|stopped|paused)$/i.test(parts[2] ?? "")) {
        // unexpected; fall through
      } else if (parts.length === 3 && !/^(running|stopped|paused)$/i.test(parts[1] ?? "")) {
        name = parts[1] ?? "";
        status = (parts[2] ?? "").toLowerCase();
      }
    } else {
      name = parts[1] ?? "";
      status = (parts[2] ?? "").toLowerCase();
    }
    out.push({ type, vmid, name, status });
  }
  return out;
}

/**
 * Install operator keys on running Linux Proxmox guests via pct/qm guest exec.
 * @param {object} opts
 */
function installOnProxmoxLinuxGuests(opts) {
  const {
    clumpsRoot,
    accountUsers,
    keyLinesB64,
    dryRun,
    nameFilter,
  } = opts;

  const loaded = tryLoadClumpConfigFromClumpRoot(join(clumpsRoot, "infrastructure", "proxmox"), {
    log: () => {},
  });
  if (!loaded.ok || !loaded.data) {
    return [{ id: "proxmox-guests", kind: "guest", ok: false, message: "proxmox config missing" }];
  }

  const hypervisors = listProxmoxHypervisorSshTargets(loaded.data, process.env);
  /** @type {{ id: string; kind: string; ok: boolean; message?: string }[]} */
  const results = [];
  const script = guestInstallScript(accountUsers, keyLinesB64);

  for (const hv of hypervisors) {
    log(`guests on ${hv.id} (${hv.user}@${hv.host}) …`);
    if (dryRun) {
      results.push({ id: hv.id, kind: "guest-scan", ok: true, message: "dry-run" });
      continue;
    }

    const qm = sshRemote(hv.user, hv.host, "qm list 2>/dev/null || true", { capture: true });
    const pct = sshRemote(hv.user, hv.host, "pct list 2>/dev/null || true", { capture: true });
    if (qm.status !== 0 && pct.status !== 0) {
      results.push({
        id: hv.id,
        kind: "guest-scan",
        ok: false,
        message: `cannot list guests: ${(qm.stderr || pct.stderr || "").trim().slice(0, 160)}`,
      });
      continue;
    }

    const guests = [
      ...parseProxmoxGuestList(qm.stdout, "qemu"),
      ...parseProxmoxGuestList(pct.stdout, "lxc"),
    ].filter((g) => g.status === "running");

    for (const guest of guests) {
      const label = guest.name || `vmid-${guest.vmid}`;
      if (SKIP_GUEST_NAME_RE.test(label)) {
        log(`skip ${label} (${guest.type}/${guest.vmid}) — non-linux/template`);
        continue;
      }
      if (nameFilter) {
        const needle = String(nameFilter).toLowerCase();
        if (
          label.toLowerCase() !== needle &&
          !label.toLowerCase().includes(needle) &&
          String(guest.vmid) !== needle
        ) {
          continue;
        }
      }

      const id = `${label}`;
      const r =
        guest.type === "lxc"
          ? pctExec(hv.user, hv.host, guest.vmid, script, { capture: true, timeoutMs: 60_000 })
          : qemuGuestExec(hv.user, hv.host, guest.vmid, script, {
              capture: true,
              timeoutMs: 60_000,
            });

      const out = `${r.stdout ?? ""}\n${r.stderr ?? ""}`;
      const okLines = out
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => /^OK:/.test(line));
      const missOnly =
        okLines.length === 0 &&
        out
          .split(/\r?\n/)
          .map((line) => line.trim())
          .some((line) => /^MISS:/.test(line));
      const agentMissing =
        guest.type === "qemu" &&
        /guest agent|not running|No QEMU guest agent|Connection timed out/i.test(out);

      let ok = r.status === 0 && okLines.length > 0;
      let message = okLines.join(" ") || out.replace(/\s+/g, " ").trim().slice(0, 200);
      if (!ok && agentMissing) {
        message = "qemu guest agent unavailable";
      } else if (!ok && missOnly) {
        message = "no hdc/admin user on guest yet";
      }

      results.push({
        id,
        kind: guest.type,
        ok,
        message: `${hv.id}/${guest.vmid} ${message}`.trim(),
      });
      log(`${ok ? "ok" : "FAIL"} ${guest.type} ${id} vmid=${guest.vmid} — ${message}`);
    }
  }

  return results;
}

async function main() {
  const flags = parseFlags(process.argv.slice(2));
  const dryRun = flags["dry-run"] === true;
  const generateOnly = flags["generate-only"] === true;
  const windowsOnly = flags["windows-only"] === true;
  const guestsOnly = flags["guests-only"] === true;
  const skipWindows = guestsOnly || flags["skip-windows"] === true;
  const skipLinuxClients = guestsOnly || flags["skip-linux-clients"] === true;
  const skipHypervisors = guestsOnly || flags["skip-hypervisors"] === true;
  const skipNas = guestsOnly || flags["skip-nas"] === true;
  const skipGuests = windowsOnly || flags["skip-guests"] === true;
  const hostIdFilter =
    typeof flags["host-id"] === "string"
      ? flags["host-id"]
      : typeof flags.only === "string"
        ? flags.only
        : undefined;

  const deps = createNodeCliDeps();
  const root = repoRoot();
  bootstrapGlobalEnv(deps, root);
  const clumpsRoot = resolveClumpsRoot("");
  const admin = String(process.env.HDC_ADMIN_USER ?? "").trim();
  /** @type {string[]} */
  const accountUsers = ["hdc"];
  if (admin && LINUX_USERNAME_RE.test(admin) && !accountUsers.includes(admin)) {
    accountUsers.push(admin);
  }

  const generated = ensureLocalEd25519Key();
  log(
    generated.created
      ? `created local key ${generated.privateKey}`
      : `using existing local key ${generated.privateKey}`,
  );

  const material = discoverLocalSshMaterial();
  if (!material.publicKeyLines.length) {
    throw new Error("no public keys found in ~/.ssh after ensure");
  }
  const keyLinesB64 = material.publicKeyLines.map((line) =>
    Buffer.from(line, "utf8").toString("base64"),
  );
  log(
    `${material.publicKeyLines.length} public key line(s); guest accounts: ${accountUsers.join(", ")}`,
  );

  if (generateOnly) {
    const payload = {
      ok: true,
      generated: generated.created,
      public_key_path: generated.publicKey,
      public_key_fingerprint: spawnSync("ssh-keygen", ["-lf", generated.publicKey], {
        encoding: "utf8",
      }).stdout.trim(),
      installed: [],
    };
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return;
  }

  /** @type {{ id: string; kind: string; ok: boolean; message?: string }[]} */
  const results = [];
  const willTouchWindows = !skipWindows;
  const willTouchHypervisors = !windowsOnly && !skipHypervisors && !hostIdFilter;
  const willTouchNas = !windowsOnly && !skipNas && !hostIdFilter;
  const needsVault = !dryRun && (willTouchWindows || willTouchHypervisors || willTouchNas);

  /** @type {ReturnType<typeof createVaultAccess> | null} */
  let vault = null;
  if (needsVault) {
    vault = createVaultAccess(vaultDepsFromCli(deps));
    await vault.unlock({});
  }

  // --- Windows PCs ---
  if (!skipWindows) {
    const winRoot = join(clumpsRoot, "clients", "windows");
    try {
      const cfg = loadClientConfigFromPackageRoot(winRoot);
      const hosts = hostsForPlatform(cfg, "windows", hostIdFilter);
      log(`windows: ${hosts.length} enabled host(s)`);
      for (const host of hosts) {
        const id = String(host.id ?? "");
        const node = primaryNodeFromHost(host, process.env);
        if (!node?.winrmUser) {
          results.push({ id, kind: "windows", ok: false, message: "WinRM user not configured" });
          warn(`${id}: WinRM user not configured`);
          continue;
        }
        let password = "";
        if (!dryRun) {
          if (!vault) throw new Error("vault required for WinRM");
          password = String(await vault.getSecret(node.winrmVaultKey, { optional: true })).trim();
          if (!password) {
            results.push({
              id,
              kind: "windows",
              ok: false,
              message: `missing vault secret ${node.winrmVaultKey}`,
            });
            warn(`${id}: missing ${node.winrmVaultKey}`);
            continue;
          }
        }
        const conn = {
          computerName: node.ip,
          port: node.winrm.port,
          useSsl: node.winrm.useSsl,
          skipCaCheck: node.winrm.skipCaCheck,
          username: node.winrmUser,
          password: password || "dry-run",
        };
        log(`windows ${id}: ${node.winrmUser}@${node.ip}:${node.winrm.port} …`);
        const r = installOnWindowsHost(conn, generated.publicKeyLine, dryRun);
        results.push({ id, kind: "windows", ok: r.ok, message: r.message });
        log(`${r.ok ? "ok" : "FAIL"} windows ${id}${r.message ? ` — ${r.message}` : ""}`);
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      warn(`windows clients: ${msg}`);
      results.push({ id: "windows", kind: "windows", ok: false, message: msg });
    }
  }

  if (windowsOnly) {
    const ok = results.length > 0 && results.every((r) => r.ok);
    process.stdout.write(
      `${JSON.stringify({ ok, generated: generated.created, results }, null, 2)}\n`,
    );
    process.exitCode = ok ? 0 : 1;
    return;
  }

  // --- Linux home clients (Pi / Ubuntu) ---
  if (!skipLinuxClients) {
    for (const platform of ["raspberrypi", "ubuntu"]) {
      const pkgRoot = join(clumpsRoot, "clients", platform);
      let cfg;
      try {
        cfg = loadClientConfigFromPackageRoot(pkgRoot);
      } catch {
        continue;
      }
      const hosts = hostsForPlatform(cfg, platform, hostIdFilter);
      for (const host of hosts) {
        const id = String(host.id ?? "");
        const node = primaryNodeFromHost(host, process.env);
        if (!node?.sshUser) {
          results.push({ id, kind: platform, ok: false, message: "SSH user not configured" });
          continue;
        }
        log(`${platform} ${id}: ${node.sshUser}@${node.ip} …`);
        const r = installOnLinuxSshHost(
          { id, user: node.sshUser, host: node.ip },
          material.publicKeyLines,
          material.identities,
          dryRun,
        );
        results.push({ id, kind: platform, ok: r.ok, message: r.message });
        log(`${r.ok ? "ok" : "FAIL"} ${platform} ${id}${r.message ? ` — ${r.message}` : ""}`);
      }
    }
  }

  // --- Proxmox Linux guests (bind, nginx-waf, LXCs, …) ---
  if (!skipGuests) {
    log("proxmox linux guests: installing via pct/qm guest exec …");
    const guestResults = installOnProxmoxLinuxGuests({
      clumpsRoot,
      accountUsers,
      keyLinesB64,
      dryRun,
      nameFilter: hostIdFilter,
    });
    results.push(...guestResults);
  }

  // --- Proxmox hypervisors ---
  if (!skipHypervisors && !hostIdFilter) {
    log("proxmox hypervisors: installing local public keys …");
    if (!vault && !dryRun) {
      vault = createVaultAccess(vaultDepsFromCli(deps));
      await vault.unlock({});
    }
    const pxRoot = join(clumpsRoot, "infrastructure", "proxmox");
    const sshResult = await runProxmoxSshKeysMaintain({
      clumpRoot: pxRoot,
      log: (line) => log(`[proxmox] ${line}`),
      warn: (line) => warn(`[proxmox] ${line}`),
      vault: vault ?? createVaultAccess(vaultDepsFromCli(deps)),
      env: process.env,
      spawnSync,
      readLineQuestion: deps.readLineQuestion,
      dryRun,
    });
    results.push({
      id: "proxmox-hypervisors",
      kind: "proxmox",
      ok: sshResult.ok !== false,
      message: sshResult.ok === false ? "one or more hypervisors failed" : "ok",
    });
  }

  // --- Synology NAS ---
  if (!skipNas && !hostIdFilter) {
    log("synology-nas: installing local public keys …");
    if (!vault && !dryRun) {
      vault = createVaultAccess(vaultDepsFromCli(deps));
      await vault.unlock({});
    }
    const nasRoot = join(clumpsRoot, "infrastructure", "synology-nas");
    const loaded = tryLoadClumpConfigFromClumpRoot(nasRoot, { log: () => {} });
    if (loaded.ok && loaded.data) {
      let deployments = [];
      try {
        deployments = resolveSynologyDeployments(loaded.data, {});
      } catch (e) {
        warn(`synology: ${e instanceof Error ? e.message : String(e)}`);
      }
      for (const deployment of deployments) {
        const sshTarget = sshTargetFromDeployment(deployment, process.env);
        const target = {
          id: deployment.systemId,
          user: sshTarget.user,
          host: sshTarget.host,
        };
        log(`nas ${target.id}: ${target.user}@${target.host} …`);
        if (!vault) {
          results.push({ id: target.id, kind: "synology", ok: false, message: "vault required" });
          continue;
        }
        const boot = await bootstrapSynologySshKeys({
          target,
          vault,
          spawnSync,
          env: process.env,
          identities: material.identities,
          publicKeyLines: material.publicKeyLines,
          readLineQuestion: deps.readLineQuestion,
          log: (line) => log(`[synology] ${line}`),
          warn: (line) => warn(`[synology] ${line}`),
          dryRun,
        });
        results.push({
          id: target.id,
          kind: "synology",
          ok: boot.ok,
          message: boot.ok ? "ok" : "SSH key bootstrap failed",
        });
      }
    } else {
      warn("synology-nas config not found — skip");
    }
  }

  const ok = results.length > 0 && results.every((r) => r.ok);
  const payload = {
    ok,
    generated: generated.created,
    public_key_path: generated.publicKey,
    hosts: results.length,
    trusted: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok),
    results,
  };
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  process.exitCode = ok ? 0 : 1;
}

main().catch((e) => {
  const msg = e instanceof Error ? e.message : String(e);
  warn(`fatal: ${msg}`);
  process.stdout.write(`${JSON.stringify({ ok: false, reason: msg }, null, 2)}\n`);
  process.exitCode = 1;
});
