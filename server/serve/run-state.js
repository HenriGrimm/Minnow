/** Where the running `minnow serve` answers, for the commands that talk to it. */

import fs from 'node:fs';
import path from 'node:path';
import { getMinnowHome } from '../config/home.js';
import { writeFileAtomicSync } from '../runtime/atomic-file.js';
import { readLiveHost } from '../runtime/host-lock.js';
import { resolveMinnowPort } from '../constants/minnow-port.js';

const statePath = () => path.join(getMinnowHome(), 'run', 'serve.json');

export function writeServeState(url) {
  fs.mkdirSync(path.dirname(statePath()), { recursive: true });
  writeFileAtomicSync(statePath(), `${JSON.stringify({ pid: process.pid, url })}\n`);
}

export function clearServeState() {
  try { if (JSON.parse(fs.readFileSync(statePath(), 'utf8')).pid === process.pid) fs.unlinkSync(statePath()); } catch { /* not ours, or gone */ }
}

/** The Minnow using this data folder, with or without a window, or null. */
export function findRunningMinnow() {
  const host = readLiveHost();
  if (!host) return null;
  try {
    const state = JSON.parse(fs.readFileSync(statePath(), 'utf8'));
    if (state.pid === host.pid && typeof state.url === 'string') return { pid: host.pid, url: state.url, served: true };
  } catch { /* the desktop app is running */ }
  return { pid: host.pid, url: `http://127.0.0.1:${resolveMinnowPort()}/`, served: false };
}

/** @returns {Promise<any>} */
export async function askRunningMinnow(url, pathname, { method = 'GET', body } = {}) {
  const token = fs.readFileSync(path.join(getMinnowHome(), 'session-token'), 'utf8').trim();
  const response = await fetch(new URL(pathname, url), {
    method, redirect: 'error', signal: AbortSignal.timeout(20_000),
    headers: { 'X-Minnow-Token': token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(payload.error || `Minnow answered ${response.status}`), { code: payload.code });
  return payload;
}
