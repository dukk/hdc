#!/usr/bin/env node
/**
 * Fake Bitwarden CLI for hdc tests. Reads and writes a JSON vault file.
 * Behaves like `bw` for the commands hdc uses: list, get, encode, create, edit, delete.
 * Encoded create/edit payloads may arrive as an argument or on stdin.
 */
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const vaultPath = process.env.FAKE_BW_VAULT;
const argvLog = process.env.FAKE_BW_ARGV_LOG;

if (argvLog) {
  appendFileSync(argvLog, `${JSON.stringify(args)}\n`);
}

/**
 * @param {string} msg
 * @param {number} [code]
 */
function fail(msg, code = 1) {
  process.stderr.write(`${msg}\n`);
  process.exit(code);
}

function readStdin() {
  try {
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function loadVault() {
  if (!vaultPath) fail("FAKE_BW_VAULT is not set");
  return JSON.parse(readFileSync(vaultPath, "utf8"));
}

/** @param {unknown} vault */
function saveVault(vault) {
  writeFileSync(vaultPath, `${JSON.stringify(vault, null, 2)}\n`);
}

function locked() {
  return process.env.FAKE_BW_LOCKED === "1";
}

function requireUnlocked() {
  if (locked()) fail("Vault is locked.");
}

/**
 * @param {Record<string, unknown>} item
 * @param {boolean} includeTrash
 */
function visible(item, includeTrash) {
  if (includeTrash) return true;
  return item.deletedDate == null || item.deletedDate === "";
}

/**
 * @param {string} encoded
 */
function decodeItem(encoded) {
  const raw = Buffer.from(String(encoded).trim(), "base64").toString("utf8");
  return JSON.parse(raw);
}

if (args[0] === "--version") {
  process.stdout.write("2024.12.0\n");
  process.exit(0);
}

if (args[0] === "config" && args[1] === "server") {
  process.exit(0);
}

if (args[0] === "login" && args[1] === "--check") {
  process.exit(0);
}

if (args[0] === "unlock") {
  if (locked()) fail("Vault is locked.");
  process.stdout.write("fake-session\n");
  process.exit(0);
}

if (args[0] === "sync") {
  requireUnlocked();
  process.exit(0);
}

if (args[0] === "encode") {
  const input = readStdin();
  process.stdout.write(`${Buffer.from(input, "utf8").toString("base64")}\n`);
  process.exit(0);
}

if (args[0] === "list" && args[1] === "organizations") {
  requireUnlocked();
  const vault = loadVault();
  process.stdout.write(`${JSON.stringify(vault.organizations ?? [])}\n`);
  process.exit(0);
}

if (args[0] === "list" && args[1] === "org-collections") {
  requireUnlocked();
  const vault = loadVault();
  const orgFlag = args.indexOf("--organizationid");
  const orgId = orgFlag >= 0 ? args[orgFlag + 1] : "";
  const cols = (vault.collections ?? []).filter((c) => !orgId || c.organizationId === orgId);
  process.stdout.write(`${JSON.stringify(cols)}\n`);
  process.exit(0);
}

if (args[0] === "list" && args[1] === "items") {
  requireUnlocked();
  if (process.env.FAKE_BW_LIST_FAIL === "1") fail("Failed to list items.");
  const vault = loadVault();
  const includeTrash = args.includes("--trash");
  let items = (vault.items ?? []).filter((it) => visible(it, includeTrash));
  const collFlag = args.indexOf("--collectionid");
  if (collFlag >= 0) {
    const collId = args[collFlag + 1];
    items = items.filter((it) => Array.isArray(it.collectionIds) && it.collectionIds.includes(collId));
  }
  const searchFlag = args.indexOf("--search");
  if (searchFlag >= 0) {
    const q = String(args[searchFlag + 1] ?? "").toLowerCase();
    items = items.filter((it) => {
      const name = String(it.name ?? "").toLowerCase();
      const user = String(it.login?.username ?? "").toLowerCase();
      return name.includes(q) || user.includes(q);
    });
  }
  if (process.env.FAKE_BW_STRIP_LIST_SECRETS === "1") {
    items = items.map((it) => {
      const copy = { ...it };
      if (copy.login && typeof copy.login === "object") {
        copy.login = { ...copy.login, password: null };
      }
      copy.notes = null;
      return copy;
    });
  }
  process.stdout.write(`${JSON.stringify(items)}\n`);
  process.exit(0);
}

/**
 * @param {string} idOrName
 * @param {Array<Record<string, unknown>>} items
 */
function resolveOne(idOrName, items) {
  const byId = items.filter((it) => it.id === idOrName);
  if (byId.length === 1) return byId[0];
  const byName = items.filter((it) => it.name === idOrName);
  if (byName.length > 1) fail("More than one result was found.");
  if (byName.length === 1) return byName[0];
  fail("Not found.");
}

if (args[0] === "get" && args[1] === "item") {
  requireUnlocked();
  const vault = loadVault();
  const items = (vault.items ?? []).filter((it) => visible(it, false));
  const item = resolveOne(args[2], items);
  process.stdout.write(`${JSON.stringify(item)}\n`);
  process.exit(0);
}

if (args[0] === "get" && args[1] === "password") {
  requireUnlocked();
  const vault = loadVault();
  const items = (vault.items ?? []).filter((it) => visible(it, false));
  const item = resolveOne(args[2], items);
  // Real bw get password filters to Login items with a non-empty password.
  // Secure notes and empty logins fail that filter, and the CLI prints "Not found."
  const password = item?.login && typeof item.login === "object" ? item.login.password : null;
  if (item?.type !== 1 || typeof password !== "string" || password.length === 0) {
    fail("Not found.");
  }
  process.stdout.write(`${password}\n`);
  process.exit(0);
}

if (args[0] === "create" && args[1] === "item") {
  requireUnlocked();
  if (process.env.FAKE_BW_CREATE_FAIL === "1") fail("Failed to create item.");
  const encoded = args[2] || readStdin();
  if (!encoded.trim()) fail("No item data.");
  const item = decodeItem(encoded);
  const vault = loadVault();
  vault.items = vault.items ?? [];
  vault.nextId = (vault.nextId ?? 1) + 0;
  const id = item.id || `item-${vault.nextId}`;
  vault.nextId = (vault.nextId ?? 1) + 1;
  const stored = { ...item, id, object: "item", deletedDate: null };
  if (process.env.FAKE_BW_CREATE_WRONG_VALUE === "1" && stored.login && typeof stored.login === "object") {
    stored.login = { ...stored.login, password: "stored-different-value" };
  }
  vault.items.push(stored);
  saveVault(vault);
  process.stdout.write(`${JSON.stringify({ ...stored, login: item.login })}\n`);
  process.exit(0);
}

if (args[0] === "edit" && args[1] === "item") {
  requireUnlocked();
  if (process.env.FAKE_BW_EDIT_FAIL === "1") fail("Failed to edit item.");
  const id = args[2];
  const encoded = args[3] || readStdin();
  if (!encoded.trim()) fail("No item data.");
  const incoming = decodeItem(encoded);
  const vault = loadVault();
  const idx = (vault.items ?? []).findIndex((it) => it.id === id);
  if (idx < 0) fail("Not found.");
  vault.items[idx] = { ...incoming, id };
  saveVault(vault);
  process.stdout.write(`${JSON.stringify(vault.items[idx])}\n`);
  process.exit(0);
}

if (args[0] === "edit" && args[1] === "item-collections") {
  requireUnlocked();
  const id = args[2];
  const encoded = args[3] || readStdin();
  const collectionIds = decodeItem(encoded);
  const vault = loadVault();
  const item = (vault.items ?? []).find((it) => it.id === id);
  if (!item) fail("Not found.");
  item.collectionIds = collectionIds;
  saveVault(vault);
  process.stdout.write(`${JSON.stringify(item)}\n`);
  process.exit(0);
}

if (args[0] === "move") {
  requireUnlocked();
  const id = args[1];
  const orgId = args[2];
  const encoded = args[3] || readStdin();
  const collectionIds = decodeItem(encoded);
  const vault = loadVault();
  const item = (vault.items ?? []).find((it) => it.id === id);
  if (!item) fail("Not found.");
  item.organizationId = orgId;
  item.collectionIds = collectionIds;
  saveVault(vault);
  process.stdout.write(`${JSON.stringify(item)}\n`);
  process.exit(0);
}

if (args[0] === "delete" && args[1] === "item") {
  requireUnlocked();
  const vault = loadVault();
  const item = (vault.items ?? []).find((it) => it.id === args[2]);
  if (!item) fail("Not found.");
  item.deletedDate = new Date().toISOString();
  saveVault(vault);
  process.exit(0);
}

fail(`unexpected bw args: ${args.join(" ")}`);
