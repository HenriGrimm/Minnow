/**
 * Lazy-tool facades (call_deferred_tool, call_mcp_tool) display as the tool they ran.
 */

import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import { Window } from 'happy-dom';
import { unwrapFacadeToolCall } from '../../src/lib/facade-tool-call.ts';
import { formatTurnSummary, summarizeTurn } from '../../src/chat/turn-summary.ts';
import type { Message } from '../../src/types.ts';

const { renderToolCall, renderToolResult, humanizeToolName } = await import('../../src/ui/tool-messages.ts');

describe('unwrapFacadeToolCall', () => {
  test('returns the inner name and arguments', () => {
    assert.deepEqual(
      unwrapFacadeToolCall('call_deferred_tool', { name: 'browser_eval', arguments: { code: '1' } }),
      { name: 'browser_eval', args: { code: '1' } },
    );
    assert.deepEqual(
      unwrapFacadeToolCall('call_mcp_tool', JSON.stringify({ name: 'mcp__x__y', arguments: { a: 1 } })),
      { name: 'mcp__x__y', args: { a: 1 } },
    );
  });

  test('passes through other tools and malformed facade calls', () => {
    const args = { command: 'ls' };
    assert.deepEqual(unwrapFacadeToolCall('execute_command', args), { name: 'execute_command', args });
    assert.deepEqual(unwrapFacadeToolCall('call_deferred_tool', { arguments: {} }), {
      name: 'call_deferred_tool',
      args: { arguments: {} },
    });
  });
});

describe('facade tool rows', () => {
  let window: Window | undefined;
  afterEach(() => {
    window?.close();
    window = undefined;
  });

  function setupDom(): void {
    window = new Window();
    Object.assign(globalThis, {
      window,
      document: window.document,
      HTMLElement: window.HTMLElement,
      Node: window.Node,
    });
    document.body.innerHTML = '<main id="chatArea"></main>';
  }

  const summaryText = (wrap: HTMLElement) => ({
    action: wrap.querySelector('.tool-call-action')?.textContent,
    target: wrap.querySelector('.tool-call-target')?.textContent,
  });

  test('a wrapped call paints like the direct call, before and after its result', () => {
    setupDom();
    const inner = { path: 'src/a.ts' };
    const wrapped = { name: 'read_file', arguments: inner };
    const direct = renderToolCall('read_file', inner);
    const facade = renderToolCall('call_deferred_tool', wrapped);

    assert.equal(facade.dataset.toolName, 'read_file');
    assert.deepEqual(summaryText(facade), summaryText(direct));

    renderToolResult(direct, 'contents', undefined, inner);
    renderToolResult(facade, 'contents', undefined, wrapped);
    assert.deepEqual(summaryText(facade), summaryText(direct));
    assert.doesNotMatch(facade.textContent ?? '', /call deferred tool/);
  });

  test('live "Calling" labels never spell out the facade', () => {
    assert.equal(humanizeToolName('call_deferred_tool'), 'tool');
  });
});

describe('turn summary', () => {
  test('counts a facade call as the tool it ran', () => {
    const history: Message[] = [
      { role: 'user', content: 'Go' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: 'c1',
          type: 'function',
          function: { name: 'call_deferred_tool', arguments: JSON.stringify({ name: 'browser_eval', arguments: { code: '1' } }) },
        }],
      },
      { role: 'tool', tool_call_id: 'c1', content: '1' } as Message,
      { role: 'assistant', content: 'Done.' },
    ];
    assert.equal(formatTurnSummary(summarizeTurn(history, 0, history.length - 1)), '1 browser action');
  });
});
