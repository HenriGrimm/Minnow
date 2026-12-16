/**
 * A background command that dies after it started shows "Exited N" on its row.
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Window } from 'happy-dom';
import { renderToolCall } from '../../src/ui/tool-messages.ts';
import { backgroundExitLabel, markToolRowExited } from '../../src/ui/background-run-exit.ts';

function setupDom(): Window {
  const window = new Window();
  globalThis.document = window.document;
  globalThis.HTMLElement = window.HTMLElement;
  globalThis.Node = window.Node;
  (globalThis as { CSS?: unknown }).CSS = { escape: (value: string) => value.replace(/"/g, '\\"') };
  document.body.innerHTML = '<main id="chatArea"></main>';
  return window;
}

describe('background run exit', () => {
  test('labels the exit code', () => {
    assert.equal(backgroundExitLabel(1), 'Exited 1');
    assert.equal(backgroundExitLabel(null), 'Exited');
  });

  test('marks the row once, before the Stop button', () => {
    const window = setupDom();
    try {
      const wrap = renderToolCall('execute_command', { command: 'npm run dev', background: true });
      wrap.dataset.toolCallId = 'call-1';
      document.getElementById('chatArea')!.appendChild(wrap);
      assert.equal(markToolRowExited(document, 'call-1', 1), true);
      assert.equal(markToolRowExited(document, 'call-1', 1), true);
      const badges = wrap.querySelectorAll('.tool-call-exit');
      assert.equal(badges.length, 1);
      assert.equal(badges[0].textContent, 'Exited 1');
      assert.equal(wrap.dataset.shellExit, '1');
      assert.equal(markToolRowExited(document, 'missing', 1), false);
    } finally {
      window.close();
    }
  });
});
