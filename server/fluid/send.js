/**
 * Admitting Fluid recordings on a send or steer.
 *
 * The renderer uploads a clip's images and writes its frozen storyboard first;
 * a message then names `{ clipId, storyboard }`. Admission checks that the clip
 * was recorded in this conversation and that the storyboard is on disk, freezes
 * its token cost onto the ref, and gives the row a `[recording: …]` line so
 * text-only paths, search and the transcript keep a trace of it.
 */

import fs from 'node:fs';

import { ChatContractError } from '../chats/contracts.js';
import { fluidPlaceholder } from '../../src/lib/fluid-render.mjs';
import { manifestPath } from './paths.js';
import { readStoryboardSync, storyboardTokens } from './projection.js';

/** @param {string} clipId */
function clipChatId(clipId) {
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath(clipId), 'utf8'));
    return typeof manifest?.chatId === 'string' ? manifest.chatId : null;
  } catch {
    return null;
  }
}

/**
 * @param {{ clipId: string, storyboard: string }[]} refs Already shape-checked.
 * @param {string} chatId
 * @returns {{ refs: { clipId: string, storyboard: string, tokens: number }[], placeholders: string[] }}
 */
export function admitFluidRefs(refs, chatId) {
  const admitted = [];
  const placeholders = [];
  for (const ref of refs) {
    const owner = clipChatId(ref.clipId);
    if (!owner) throw new ChatContractError('invalid_request', `Recording ${ref.clipId} no longer exists. Record it again.`);
    if (owner !== chatId) throw new ChatContractError('policy_denied', `Recording ${ref.clipId} belongs to another conversation`);
    const storyboard = readStoryboardSync(ref.clipId, ref.storyboard);
    if (!storyboard) throw new ChatContractError('invalid_request', `Recording ${ref.clipId} is not ready to send. Try again.`);
    admitted.push({ clipId: ref.clipId, storyboard: ref.storyboard, tokens: storyboardTokens(storyboard) });
    placeholders.push(fluidPlaceholder(storyboard.source, storyboard.durationMs));
  }
  return { refs: admitted, placeholders };
}

/** The row's text: what was typed, then one placeholder line per recording. */
export function messageWithFluid(message, placeholders) {
  const typed = String(message ?? '').trim();
  return [typed, ...placeholders].filter(Boolean).join('\n');
}

/** Mark admitted clips sent so retention keeps them with their chat. Never throws. */
export function noteFluidSent(refs) {
  if (!refs?.length) return;
  void import('./store.js')
    .then(store => Promise.all(refs.map(ref => store.markClipSent(ref.clipId))))
    .catch(error => console.warn('[fluid] could not mark a recording sent:', error instanceof Error ? error.message : error));
}
