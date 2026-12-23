/**
 * The other computers this Minnow can open: who they are, where they answer,
 * and the credential each one issued. Credentials are encrypted at rest and
 * never leave this process; pages reach a computer through the proxy instead.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { decryptSecretPayload, encryptSecretPayload } from '../security/secret-box.js';
import { writeFileAtomic } from '../runtime/atomic-file.js';
import { COMPUTER_ID_RE, computersDir } from './identity.js';

/**
 * @typedef {{ kind: 'anywhere' | 'lan', url: string }} ComputerAddress
 * @typedef {{
 *   id: string, name: string, hostName: string, version: string, platform: string,
 *   addresses: ComputerAddress[], token: string, addedAt: number, allowLan: boolean,
 * }} ComputerLink
 */

const file = () => path.join(computersDir(), 'links.json');
/** @type {{ file: string, links: Map<string, ComputerLink> } | null} */
let loaded = null;
let pending = Promise.resolve();

/** Keep only plain http(s) origins; anywhere is always encrypted. */
export function normalizeAddress(value) {
  let url;
  try { url = new URL(String(value?.url ?? '')); } catch { return null; }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
  return { kind: url.protocol === 'https:' ? 'anywhere' : 'lan', url: `${url.origin}/` };
}

/** Best first and without repeats: Anywhere works at home and away, and is encrypted. */
export function sortAddresses(addresses) {
  const seen = new Map();
  for (const entry of addresses ?? []) {
    const address = normalizeAddress(entry);
    if (address) seen.set(address.url, address);
  }
  const rank = { anywhere: 0, lan: 1 };
  return [...seen.values()].sort((a, b) => rank[a.kind] - rank[b.kind]).slice(0, 8);
}

async function load() {
  const target = file();
  if (loaded?.file === target) return loaded.links;
  let parsed = null;
  try { parsed = JSON.parse(await fs.readFile(target, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const links = new Map();
  for (const row of Array.isArray(parsed?.computers) ? parsed.computers : []) {
    if (!COMPUTER_ID_RE.test(row?.id)) continue;
    try { links.set(row.id, { ...row, addresses: sortAddresses(row.addresses), token: await decryptSecretPayload(row.token) }); }
    catch (error) { console.warn(`[computers] Could not unlock the sign-in for ${row.name}; add it again.`, error.message); }
  }
  loaded = { file: target, links };
  return links;
}

async function save(links) {
  await fs.mkdir(computersDir(), { recursive: true, mode: 0o700 });
  const computers = await Promise.all([...links.values()].map(async link => ({ ...link, token: await encryptSecretPayload(link.token) })));
  await writeFileAtomic(file(), `${JSON.stringify({ schemaVersion: 1, computers }, null, 2)}\n`, { mode: 0o600 });
}

/** @returns {Promise<ComputerLink[]>} */
export async function listLinks() {
  return [...(await load()).values()].sort((a, b) => a.addedAt - b.addedAt);
}

/** @returns {Promise<ComputerLink | null>} */
export async function getLink(id) {
  return (await load()).get(id) ?? null;
}

/** Serialized read-modify-write; `change` returns the next link, or null to forget it. */
export function updateLink(id, change) {
  const result = pending.then(async () => {
    const links = await load();
    const next = change(links.get(id) ?? null);
    const copy = new Map(links);
    if (next) copy.set(id, next);
    else copy.delete(id);
    await save(copy);
    loaded = { file: file(), links: copy };
    return next;
  });
  pending = result.catch(() => {});
  return result;
}

/** What a page may see: everything except the credential. */
export function publicLink({ token: _token, ...link }) {
  return link;
}
