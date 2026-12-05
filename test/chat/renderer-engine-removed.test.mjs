/**
 * Every chat runs on the server engine. The renderer turn loop, its promotion
 * step, boot resume and local undo/rewind are gone and must not come back.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test } from 'node:test';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

describe('renderer chat engine removed', () => {
  for (const file of [
    'src/chat/run-turn-chat.ts', 'src/chat/run-turn-chat-flag.ts', 'src/tools/loop.ts',
    'src/chat/ordinary-routing.ts', 'server/chats/ordinary-routing.js',
    'src/chat/generation-resume.ts', 'src/chat/incomplete-tool-resume.ts', 'src/boot/resume-gate-boot.ts',
    'src/chat/failed-turn-recovery.ts', 'src/chat/undo-turn.ts', 'src/ui/composer-undo.ts', 'src/ui/branch-picker.ts',
    'src/chat/history-truncate.ts', 'src/state/runs-store.ts',
  ]) {
    test(`${file} does not exist`, () => {
      assert.equal(fs.existsSync(path.join(ROOT, file)), false);
    });
  }

  test('the renderer has no plain streaming send loop', () => {
    const chat = fs.readFileSync(path.join(ROOT, 'src', 'api', 'chat.ts'), 'utf8');
    assert.equal(/export async function sendMessage/.test(chat), false);
    const messaging = fs.readFileSync(path.join(ROOT, 'src', 'chat', 'messaging.ts'), 'utf8');
    assert.equal(messaging.includes('sendMessagePlain'), false);
  });

  test('the server has no JSON session store or ordinary-execution kill switch', () => {
    const repo = fs.readFileSync(path.join(ROOT, 'server', 'config', 'sessions-repo.js'), 'utf8');
    assert.equal(repo.includes('useJsonSessionsStore'), false);
    const feature = fs.readFileSync(path.join(ROOT, 'server', 'chats', 'feature.js'), 'utf8');
    const start = feature.indexOf('export function getOrdinaryChatExecutionFeature');
    const body = feature.slice(start, feature.indexOf('\n}', start));
    assert.ok(body.includes('admissionEnabled: true'));
    assert.equal(/\benv\b/.test(body), false);
  });
});
