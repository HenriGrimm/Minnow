import { setSharedChatHost } from '../../src/ui/shared-chat-host-state.ts';
/**
 * P6-A / P7-B onEvent → existing chat DOM helpers, coalesced onto one paint tick.
 */

import '../tools/install-dom-before-imports.mts';

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  coerceToolCallArgs,
  createChatTurnEventPainter,
  finalizeAndAnchorThinkingRound,
  parsePaintToolArguments,
  thinkingDeltaFromSnapshot,
} from '../../src/chat/run-turn-chat-paint.ts';
import { TOOL_ARGUMENTS_INVALID_JSON } from '../../src/tools/parse-tool-arguments.ts';
import { ThoughtBubbleController } from '../../src/ui/thought-bubbles.ts';
import { renderToolCall } from '../../src/ui/tool-messages.ts';
import { resetShellRunRegistryForTests } from '../../src/ui/shell-run-registry.ts';

function hostStub(overrides: {
  schedulePaintTick?: (cb: () => void) => void;
  scrollTranscript?: () => void;
  scheduleMarkdown?: (
    bubble: HTMLElement,
    markdown: string,
    streamCursor: HTMLElement,
    opts?: { immediate?: boolean; onPaint?: () => void },
  ) => void;
  chatId?: string;
  isDomVisible?: () => boolean;
  onTiming?: (event: import('../../server/runner/timing').RunnerTimingEvent) => void;
  timingClock?: () => number;
} = {}) {
  const mount = document.createElement('div');
  document.body.appendChild(mount);
  const wrap = document.createElement('div');
  wrap.className = 'msg assistant msg--awaiting-prose';
  const bubble = document.createElement('div');
  bubble.className = 'msg-bubble';
  const cursor = document.createElement('div');
  wrap.appendChild(bubble);
  bubble.appendChild(cursor);
  mount.appendChild(wrap);
  const thinking: string[] = [];
  let revealed = false;
  const activity: string[] = [];
  return {
    mount,
    wrap,
    bubble,
    cursor,
    thinking,
    get revealed() {
      return revealed;
    },
    activity,
    host: {
      wrap,
      bubble,
      cursor,
      thoughtController: {
        appendReasoningDelta: (delta: string) => {
          thinking.push(delta);
        },
      },
      mount,
      revealProse: () => {
        revealed = true;
      },
      onActivity: () => {
        activity.push('tick');
      },
      ...overrides,
    },
  };
}

describe('P6-A chat turn event painter (MIN-723)', () => {
  test('first prose latency ends at the actual DOM callback, not the paint scheduling tick', () => {
    let now = 0;
    const timings: import('../../server/runner/timing').RunnerTimingEvent[] = [];
    const ticks: Array<() => void> = [];
    const paints: Array<() => void> = [];
    const stub = hostStub({ timingClock: () => now, onTiming: event => timings.push(event),
      schedulePaintTick: cb => ticks.push(cb),
      scheduleMarkdown: (_bubble, _text, _cursor, opts) => { if (opts?.onPaint) paints.push(opts.onPaint); } });
    const painter = createChatTurnEventPainter(stub.host);
    now = 10;
    painter.onEvent({ type: 'delta', text: 'Hello' });
    now = 20;
    ticks.shift()?.();
    assert.equal(timings.length, 0);
    now = 55;
    paints.shift()?.();
    assert.equal(timings.length, 1);
    assert.equal(timings[0].stage, 'first_prose_dom');
    assert.equal(timings[0].durationMs, 45);
    painter.onEvent({ type: 'delta', text: 'Hello again' });
    painter.flush();
    assert.equal(timings.length, 1, 'one payload-free measurement per round');
    assert.equal(JSON.stringify(timings).includes('Hello'), false);
    painter.dispose(); stub.mount.remove();
  });

  test('hidden and disposed prose callbacks do not claim a visible DOM timing', () => {
    let visible = false;
    const timings: unknown[] = [], paints: Array<() => void> = [];
    const stub = hostStub({ isDomVisible: () => visible, onTiming: event => timings.push(event),
      scheduleMarkdown: (_bubble, _text, _cursor, opts) => { if (opts?.onPaint) paints.push(opts.onPaint); } });
    const painter = createChatTurnEventPainter(stub.host);
    painter.onEvent({ type: 'delta', text: 'Background' }); painter.flush();
    assert.equal(paints.length, 0);
    visible = true;
    painter.onEvent({ type: 'delta', text: 'Visible' }); painter.flush();
    assert.equal(paints.length, 1);
    painter.dispose(); paints.shift()?.();
    assert.equal(timings.length, 0);
    stub.mount.remove();
  });

  test('a failed-response paint callback cannot claim latency for the replacement response', () => {
    let now = 0;
    const timings: unknown[] = [], paints: Array<() => void> = [];
    const stub = hostStub({ timingClock: () => now, onTiming: event => timings.push(event),
      scheduleMarkdown: (_bubble, _text, _cursor, opts) => { if (opts?.onPaint) paints.push(opts.onPaint); } });
    const painter = createChatTurnEventPainter(stub.host);
    now = 10;
    painter.onEvent({ type: 'delta', text: 'Abandoned' }); painter.flush();
    painter.onEvent({ type: 'response_restart', warning: 'Retrying' });
    now = 20;
    painter.onEvent({ type: 'delta', text: 'Replacement' }); painter.flush();
    now = 40;
    paints.shift()?.();
    assert.equal(timings.length, 0);
    paints.shift()?.();
    assert.equal(timings.length, 1);
    assert.equal((timings[0] as { durationMs: number }).durationMs, 20);
    painter.dispose(); stub.mount.remove();
  });

  test('thinkingDeltaFromSnapshot diffs a cumulative snapshot', () => {
    assert.equal(thinkingDeltaFromSnapshot('', 'abc'), 'abc');
    assert.equal(thinkingDeltaFromSnapshot('ab', 'abcd'), 'cd');
    assert.equal(thinkingDeltaFromSnapshot('xy', 'ab'), 'ab');
  });

  test('coerceToolCallArgs parses a JSON string from the wire', () => {
    assert.deepEqual(coerceToolCallArgs('{"expression":"1+1"}'), { expression: '1+1' });
    assert.deepEqual(coerceToolCallArgs({ expression: '1+1' }), { expression: '1+1' });
    // Malformed JSON must not become `{ raw }` — that used to paint as args.
    assert.deepEqual(coerceToolCallArgs('{not json'), {});
    const parsed = parsePaintToolArguments('{not json');
    assert.ok(parsed.parseError?.startsWith(TOOL_ARGUMENTS_INVALID_JSON));
    assert.deepEqual(parsed.args, {});
  });

  test('maps delta, thinking, tool_call, and tool_result onto existing helpers', () => {
    const stub = hostStub();
    const painter = createChatTurnEventPainter(stub.host);

    painter.onEvent({ type: 'thinking', text: 'Let me look.' });
    painter.onEvent({ type: 'thinking', text: 'Let me look. Then call.' });
    painter.onEvent({ type: 'delta', text: 'The time is ' });
    painter.onEvent({ type: 'delta', text: 'The time is noon.' });
    painter.onEvent({
      type: 'tool_call',
      name: 'get_datetime',
      id: 'call_dt',
      arguments: '{}',
    });
    painter.onEvent({
      type: 'tool_result',
      name: 'get_datetime',
      id: 'call_dt',
      content: '2026-08-31T12:00:00.000Z',
    });

    const snap = painter.snapshot();
    assert.equal(snap.lastDelta, 'The time is noon.');
    assert.equal(snap.lastThinking, 'Let me look. Then call.');
    assert.equal(snap.toolCallCount, 1);
    assert.equal(stub.revealed, true);
    // tool_call flushes pending snapshots; latest thinking wins as one append.
    assert.deepEqual(stub.thinking, ['Let me look. Then call.']);
    const toolRow = stub.mount.querySelector('.tool-call-msg');
    assert.ok(toolRow, 'tool_call must append a .tool-call-msg row');
    // `renderToolResult` removes aria-busy rather than setting it to "false".
    assert.equal(toolRow?.hasAttribute('aria-busy'), false);
    assert.ok(
      stub.mount.textContent?.includes('2026-08-31T12:00:00.000Z') ||
        toolRow?.textContent?.includes('2026-08-31'),
      'tool_result must fill the existing tool row',
    );
    assert.ok(stub.activity.length >= 4);
  });

  test('a corrected cumulative prose snapshot preserves reasoning and completed tool rows', () => {
    const rendered: string[] = [];
    const stub = hostStub({ scheduleMarkdown: (_bubble, text) => rendered.push(text) });
    const painter = createChatTurnEventPainter(stub.host);
    painter.onEvent({ type: 'thinking', text: 'Checked the file.' });
    painter.onEvent({ type: 'delta', text: 'Wrong.' });
    painter.onEvent({ type: 'tool_call', name: 'read_file', id: 'read', arguments: '{}' });
    painter.onEvent({ type: 'tool_result', name: 'read_file', id: 'read', content: 'Actual contents.' });
    painter.onEvent({ type: 'delta', text: 'Correct.' });
    painter.flush();
    assert.equal(painter.snapshot().lastDelta, 'Correct.');
    assert.equal(painter.snapshot().lastThinking, 'Checked the file.');
    assert.equal(painter.snapshot().toolCallCount, 1);
    assert.equal(rendered.at(-1), 'Correct.');
    assert.equal(stub.mount.querySelectorAll('.tool-call-msg').length, 1);
    assert.deepEqual(stub.thinking, ['Checked the file.']);
    painter.dispose();
    stub.mount.remove();
  });

  test('tool_streaming shows Calling… and retarget keeps it across remount', () => {
    const stub = hostStub();
    const streamStatus = {
      setPhase() {},
      setThinkingElapsed() {},
      setRuntimeDetail() {},
      dispose() {},
    };
    const painter = createChatTurnEventPainter({
      ...stub.host,
      streamStatus,
    });

    painter.onEvent({ type: 'tool_streaming', name: 'get_datetime' });
    const firstLabel = stub.wrap.querySelector('.tool-start-indicator__label')?.textContent;
    assert.ok(firstLabel?.startsWith('Calling '), `got ${firstLabel}`);

    const wrap2 = document.createElement('div');
    wrap2.className = 'msg assistant';
    const bubble2 = document.createElement('div');
    bubble2.className = 'msg-bubble';
    const cursor2 = document.createElement('div');
    wrap2.appendChild(bubble2);
    bubble2.appendChild(cursor2);
    stub.mount.appendChild(wrap2);

    painter.retarget({ wrap: wrap2, bubble: bubble2, cursor: cursor2, streamStatus });
    const remountLabel = wrap2.querySelector('.tool-start-indicator__label')?.textContent;
    assert.equal(remountLabel, firstLabel);

    painter.onEvent({
      type: 'tool_call',
      name: 'get_datetime',
      id: 'call_dt',
      arguments: '{}',
    });
    assert.equal(wrap2.querySelector('.tool-start-indicator'), null);
  });
});

describe('P7-B coalesced chat paint (MIN-729)', () => {
  test('a burst of thinking/delta events is one scroll and one markdown schedule per tick', () => {
    const ticks: Array<() => void> = [];
    let scrolls = 0;
    let markdowns = 0;
    let coalescedPaints = 0;
    const stub = hostStub({
      schedulePaintTick: (cb) => {
        ticks.push(cb);
      },
      scrollTranscript: () => {
        scrolls += 1;
      },
      scheduleMarkdown: () => {
        markdowns += 1;
      },
    });
    const painter = createChatTurnEventPainter({
      ...stub.host,
      onCoalescedPaint: () => {
        coalescedPaints += 1;
      },
    });

    const burst = 20;
    for (let i = 1; i <= burst; i += 1) {
      painter.onEvent({ type: 'thinking', text: 'x'.repeat(i) });
      painter.onEvent({ type: 'delta', text: 'y'.repeat(i) });
    }

    assert.equal(ticks.length, 1, 'one rAF scheduled for the burst');
    assert.equal(scrolls, 0, 'no scroll before the paint tick');
    assert.equal(markdowns, 0, 'no markdown schedule before the paint tick');
    assert.deepEqual(stub.thinking, []);
    assert.equal(stub.revealed, false);

    ticks[0]();

    assert.equal(scrolls, 1);
    assert.equal(markdowns, 1);
    assert.equal(coalescedPaints, 1, 'live stats / context overlay hook fires once per paint tick');
    assert.deepEqual(stub.thinking, ['x'.repeat(burst)]);
    assert.equal(stub.revealed, true);
    assert.equal(painter.snapshot().lastDelta, 'y'.repeat(burst));
    assert.equal(painter.snapshot().lastThinking, 'x'.repeat(burst));
  });

  test('thinking prefix-diffs against the last painted snapshot across ticks', () => {
    const ticks: Array<() => void> = [];
    const stub = hostStub({
      schedulePaintTick: (cb) => {
        ticks.push(cb);
      },
      scrollTranscript: () => {},
      scheduleMarkdown: () => {},
    });
    const painter = createChatTurnEventPainter(stub.host);

    painter.onEvent({ type: 'thinking', text: 'Let me' });
    ticks[0]();
    assert.deepEqual(stub.thinking, ['Let me']);

    painter.onEvent({ type: 'thinking', text: 'Let me look.' });
    painter.onEvent({ type: 'thinking', text: 'Let me look. Then call.' });
    assert.equal(ticks.length, 2);
    ticks[1]();
    assert.deepEqual(stub.thinking, ['Let me', ' look. Then call.']);
  });

  test('tool_call still paints immediately without waiting for a paint tick', () => {
    const ticks: Array<() => void> = [];
    const stub = hostStub({
      schedulePaintTick: (cb) => {
        ticks.push(cb);
      },
      scrollTranscript: () => {},
      scheduleMarkdown: () => {},
    });
    const painter = createChatTurnEventPainter(stub.host);

    painter.onEvent({
      type: 'tool_call',
      name: 'get_datetime',
      id: 'call_now',
      arguments: '{}',
    });

    assert.equal(ticks.length, 0, 'tools do not schedule a transcript paint');
    assert.ok(stub.mount.querySelector('.tool-call-msg'), 'tool row appears immediately');
  });

  test('tool_streaming flushes the latest delta immediately, not the first token', () => {
    // Do not leave "Paths" on screen while the 100ms markdown debounce waits.
    const ticks: Array<() => void> = [];
    const markdownCalls: Array<{ text: string; immediate?: boolean }> = [];
    const stub = hostStub({
      schedulePaintTick: (cb) => {
        ticks.push(cb);
      },
      scrollTranscript: () => {},
      scheduleMarkdown: (_bubble, markdown, _cursor, opts) => {
        markdownCalls.push({ text: markdown, immediate: opts?.immediate });
      },
    });
    const painter = createChatTurnEventPainter(stub.host);

    painter.onEvent({ type: 'delta', text: 'Paths' });
    painter.onEvent({ type: 'delta', text: 'Paths verified. Writing the plan file now.' });
    assert.equal(markdownCalls.length, 0, 'rAF not flushed yet');

    painter.onEvent({ type: 'tool_streaming', name: 'save_file' });

    assert.equal(markdownCalls.length, 1);
    assert.equal(markdownCalls[0]?.text, 'Paths verified. Writing the plan file now.');
    assert.equal(markdownCalls[0]?.immediate, true);
  });
});

function roundEnd(
  index: number,
  text: string,
  reasoning: string,
  toolCallCount: number,
): Extract<import('../../server/runner/run-turn').TurnEvent, { type: 'round_end' }> {
  return {
    type: 'round_end',
    index,
    text,
    reasoning,
    toolCallCount,
    t0: 0,
    tFirst: 1,
    tEnd: 2,
  };
}

function appendAssistantShell(mount: HTMLElement) {
  const wrap = document.createElement('div');
  wrap.className = 'msg assistant msg--awaiting-prose';
  const bubble = document.createElement('div');
  bubble.className = 'msg-bubble';
  const cursor = document.createElement('div');
  wrap.appendChild(bubble);
  bubble.appendChild(cursor);
  mount.appendChild(wrap);
  return { wrap, bubble, cursor };
}

describe('P10-F per-round transcript rows (MIN-771)', () => {
  test('reasoning_end flushes pending thinking then ends the reasoning phase', () => {
    const ticks: Array<() => void> = [];
    let ended = 0;
    const stub = hostStub({
      schedulePaintTick: (cb) => {
        ticks.push(cb);
      },
      scrollTranscript: () => {},
      scheduleMarkdown: () => {},
    });
    const painter = createChatTurnEventPainter({
      ...stub.host,
      thoughtController: {
        appendReasoningDelta: (delta: string) => {
          stub.thinking.push(delta);
        },
        endReasoningPhase: () => {
          ended += 1;
        },
      },
    });

    painter.onEvent({ type: 'thinking', text: 'Let me look.' });
    assert.equal(ticks.length, 1);
    assert.deepEqual(stub.thinking, []);
    assert.equal(ended, 0);

    painter.onEvent({ type: 'reasoning_end' });
    assert.deepEqual(stub.thinking, ['Let me look.']);
    assert.equal(ended, 1);
  });

  test('thoughts stay on the assistant row while a tool call is still streaming', () => {
    const stub = hostStub({
      schedulePaintTick: (cb) => {
        cb();
      },
      scrollTranscript: () => {},
      scheduleMarkdown: () => {},
    });
    const thoughts = new ThoughtBubbleController(stub.wrap);
    const streamStatus = {
      setPhase() {},
      setThinkingElapsed() {},
      setRuntimeDetail() {},
      dispose() {},
    };
    const painter = createChatTurnEventPainter({
      ...stub.host,
      streamStatus,
      thoughtController: thoughts,
    });

    painter.onEvent({ type: 'thinking', text: 'Need the clock before I answer.' });
    painter.onEvent({ type: 'reasoning_end' });
    painter.onEvent({ type: 'tool_streaming', name: 'get_datetime' });

    const panel = stub.wrap.querySelector('.thoughts-panel-wrap');
    assert.ok(panel, 'reasoning_end must settle thoughts before Calling…');
    assert.equal(panel?.classList.contains('thoughts-panel-wrap--live'), false);
    assert.equal(stub.wrap.querySelector('.thought-stage'), null);
    stub.wrap.querySelector<HTMLButtonElement>('.thoughts-toggle')?.click();
    assert.equal(
      stub.wrap.querySelector('.thoughts-content')?.textContent?.trim(),
      'Need the clock before I answer.',
    );
    assert.ok(stub.wrap.querySelector('.tool-start-indicator'), 'Calling… still mounts');
  });

  test('tool_streaming settles thinking that arrived after reasoning_end', () => {
    const ticks: Array<() => void> = [];
    const stub = hostStub({
      schedulePaintTick: (cb) => { ticks.push(cb); },
      scrollTranscript: () => {},
      scheduleMarkdown: () => {},
    });
    const phases: string[] = [];
    const thoughts = new ThoughtBubbleController(stub.wrap, {
      onThinkingStart: () => phases.push('start'),
      onReasoningEnded: () => phases.push('end'),
    });
    const streamStatus = { setPhase() {}, setThinkingElapsed() {}, setRuntimeDetail() {}, dispose() {} };
    const painter = createChatTurnEventPainter({ ...stub.host, streamStatus, thoughtController: thoughts });

    painter.onEvent({ type: 'thinking', text: 'Need to write the file.' });
    painter.onEvent({ type: 'reasoning_end' });
    // The last reasoning token lands after its end marker, then arguments stream.
    painter.onEvent({ type: 'thinking', text: 'Need to write the file. Writing it now.' });
    painter.onEvent({ type: 'tool_streaming', name: 'save_file' });
    for (const tick of ticks.splice(0)) tick();

    const panel = stub.wrap.querySelector('.thoughts-panel-wrap');
    assert.ok(panel);
    assert.equal(panel?.classList.contains('thoughts-panel-wrap--live'), false, 'Thinking… must not stay live');
    assert.equal(stub.wrap.querySelector('.thought-stage'), null);
    assert.equal(phases.at(-1), 'end');
    stub.wrap.querySelector<HTMLButtonElement>('.thoughts-toggle')?.click();
    assert.match(stub.wrap.querySelector('.thoughts-content')?.textContent ?? '', /Writing it now\./);
    assert.ok(stub.wrap.querySelector('.tool-start-indicator'), 'Calling… mounts');
  });

  test('round_end with tools finalizes one thought group per round and keeps tool rows under the caller', () => {
    const ticks: Array<() => void> = [];
    const durations: number[] = [1100, 2300];
    let durationIdx = 0;
    const stub = hostStub({
      schedulePaintTick: (cb) => {
        ticks.push(cb);
      },
      scrollTranscript: () => {},
      scheduleMarkdown: (_bubble, markdown) => {
        _bubble.textContent = markdown;
      },
    });

    const makeThoughts = () => {
      let buffer = '';
      return {
        appendReasoningDelta: (delta: string) => {
          buffer += delta;
        },
        consumePersistedSegments: () => {
          const segs = buffer.trim() ? [buffer.trim()] : [];
          buffer = '';
          return segs;
        },
        endReasoningPhase: () => {},
      };
    };

    let thoughts = makeThoughts();
    const painter = createChatTurnEventPainter({
      ...stub.host,
      thoughtController: thoughts,
      finalizeThinkingRound: () => durations[durationIdx++] ?? 0,
      beginNextStreamingRow: () => {
        const next = appendAssistantShell(stub.mount);
        thoughts = makeThoughts();
        return {
          wrap: next.wrap,
          bubble: next.bubble,
          cursor: next.cursor,
          thoughtController: thoughts,
        };
      },
    });

    painter.onEvent({ type: 'round_start', index: 0 });
    painter.onEvent({ type: 'thinking', text: 'need the clock' });
    painter.onEvent({ type: 'reasoning_end' });
    painter.onEvent({ type: 'delta', text: 'Let me check.' });
    ticks.forEach((tick) => tick());
    ticks.length = 0;
    painter.onEvent({
      type: 'tool_call',
      name: 'get_datetime',
      id: 'call_dt',
      arguments: '{}',
    });
    painter.onEvent({
      type: 'tool_result',
      name: 'get_datetime',
      id: 'call_dt',
      content: 'noon',
    });
    painter.onEvent(roundEnd(0, 'Let me check.', 'need the clock', 1));

    painter.onEvent({ type: 'round_start', index: 1 });
    painter.onEvent({ type: 'thinking', text: 'got it' });
    painter.onEvent({ type: 'reasoning_end' });
    painter.onEvent({ type: 'delta', text: 'It is noon.' });
    ticks.forEach((tick) => tick());
    // Last round has no tools — turn-end closes it (same helper the caller uses).
    painter.flush();
    const lastWrap = stub.mount.querySelectorAll('.msg.assistant')[1] as HTMLElement;
    finalizeAndAnchorThinkingRound({
      thoughtController: thoughts,
      wrap: lastWrap,
      hasProse: true,
      durationMs: durations[durationIdx++] ?? 0,
    });

    const assistants = [...stub.mount.querySelectorAll('.msg.assistant')];
    assert.equal(assistants.length, 2, 'two assistant rows, one per model round');
    const children = [...stub.mount.children];
    assert.equal(children[0], assistants[0]);
    assert.ok(children[1]?.classList.contains('tool-call-msg'), 'tool row sits under round-1 assistant');
    assert.equal(children[2], assistants[1]);

    const toggles = assistants.map((row) => row.querySelectorAll('.thoughts-toggle').length);
    assert.deepEqual(toggles, [1, 1], 'one Thoughts toggle per round');
    assert.equal(
      assistants[0]?.querySelector('.thoughts-toggle__label')?.textContent,
      'Thought for 1.1s',
    );
    assert.equal(
      assistants[1]?.querySelector('.thoughts-toggle__label')?.textContent,
      'Thought for 2.3s',
    );
    assert.equal(assistants[0]?.querySelector('.msg-bubble')?.textContent?.trim(), 'Let me check.');
    assert.equal(assistants[1]?.querySelector('.msg-bubble')?.textContent?.trim(), 'It is noon.');
  });

  test('round_end with no tools does not open a second streaming row', () => {
    const stub = hostStub({
      schedulePaintTick: (cb) => {
        cb();
      },
      scrollTranscript: () => {},
      scheduleMarkdown: () => {},
    });
    let opened = 0;
    const painter = createChatTurnEventPainter({
      ...stub.host,
      beginNextStreamingRow: () => {
        opened += 1;
      },
    });
    painter.onEvent({ type: 'delta', text: 'Hello.' });
    painter.onEvent(roundEnd(0, 'Hello.', '', 0));
    assert.equal(opened, 0);
    assert.equal(stub.mount.querySelectorAll('.msg.assistant').length, 1);
  });
});

describe('P10-H tool-row chrome (MIN-773)', () => {
  test('a reasoning summary titles even one live tool and survives completion and later calls', () => {
    const stub = hostStub({ schedulePaintTick: cb => cb(), scrollTranscript: () => {} });
    const thoughts = new ThoughtBubbleController(stub.wrap);
    const painter = createChatTurnEventPainter({ ...stub.host, thoughtController: thoughts });
    try {
      painter.onEvent({ type: 'thinking', text: '**Reading batch names**', reasoningFormat: 'summary' });
      painter.onEvent({ type: 'reasoning_end' });
      painter.onEvent({ type: 'tool_call', name: 'read_file', id: 'read', arguments: '{"path":"a.ts"}' });
      const batch = stub.mount.querySelector<HTMLDetailsElement>('.tool-call-batch')!;
      const row = batch.querySelector('.tool-call-msg');
      assert.equal(batch.querySelector('.tool-call-batch__label')?.textContent, 'Reading batch names');
      assert.ok(batch.querySelector('.tool-call-batch__label.activity-shimmer'));
      assert.equal(stub.mount.querySelector('.thoughts-toggle'), null);
      assert.equal(stub.mount.querySelector('.reasoning-summary-activity'), null);
      batch.open = true;
      painter.onEvent({ type: 'tool_call', name: 'grep', id: 'search', arguments: '{"pattern":"batch"}' });
      assert.equal(stub.mount.querySelectorAll('.tool-call-batch').length, 1);
      assert.equal(batch.querySelectorAll('.tool-call-msg').length, 2);
      assert.equal(batch.querySelector('.tool-call-msg'), row);
      assert.equal(batch.open, true);
      painter.onEvent({ type: 'tool_result', name: 'read_file', id: 'read', content: 'source' });
      painter.onEvent({ type: 'tool_result', name: 'grep', id: 'search', content: 'Error: failed', isError: true });
      painter.onEvent({ ...roundEnd(0, '', '**Reading batch names**', 2), reasoningFormat: 'summary' });
      assert.equal(batch.querySelector('.tool-call-batch__label')?.textContent, 'Reading batch names');
      assert.equal(batch.querySelector('.activity-shimmer'), null, 'settled summaries stop animating');
      assert.equal(batch.querySelector('summary')?.getAttribute('aria-label'), 'Reading batch names. Read 1. Hide tool calls');
      assert.equal(stub.mount.querySelector('.thoughts-toggle'), null, 'settlement must not recreate the separate summary');
      assert.equal(stub.wrap.isConnected, false, 'a summary-only assistant leaves no empty row');
    } finally { painter.dispose(); thoughts.abort(); stub.mount.remove(); }
  });

  test('a summary received only at round end promotes a single tool without hiding commentary', () => {
    const stub = hostStub({ schedulePaintTick: cb => cb(), scrollTranscript: () => {},
      scheduleMarkdown: (bubble, text) => { bubble.textContent = text; } });
    const thoughts = new ThoughtBubbleController(stub.wrap);
    const painter = createChatTurnEventPainter({ ...stub.host, thoughtController: thoughts });
    try {
      painter.onEvent({ type: 'delta', text: 'I’ll inspect the source.' });
      painter.onEvent({ type: 'tool_call', name: 'read_file', id: 'read', arguments: '{"path":"a.ts"}' });
      painter.onEvent({ ...roundEnd(0, 'I’ll inspect the source.', '**Checking files**', 1), reasoningFormat: 'summary' });
      assert.equal(stub.mount.querySelector('.tool-call-batch__label')?.textContent, 'Checking files');
      assert.equal(stub.bubble.textContent?.trim(), 'I’ll inspect the source.');
      assert.equal(stub.wrap.querySelector('.thoughts-toggle'), null);
    } finally { painter.dispose(); thoughts.abort(); stub.mount.remove(); }
  });

  test('multiple calls in one round collapse into a live per-type batch', () => {
    const stub = hostStub();
    const painter = createChatTurnEventPainter(stub.host);

    painter.onEvent({ type: 'tool_call', name: 'read_file', id: 'read-a', arguments: '{"path":"a.ts"}' });
    painter.onEvent({ type: 'tool_call', name: 'read_file', id: 'read-b', arguments: '{"path":"b.ts"}' });
    painter.onEvent({ type: 'tool_call', name: 'grep', id: 'grep', arguments: '{"pattern":"batch"}' });

    const batch = stub.mount.querySelector<HTMLDetailsElement>('.tool-call-batch');
    assert.ok(batch);
    assert.equal(batch.open, false);
    assert.equal(stub.mount.querySelectorAll(':scope > .tool-call-msg').length, 0);
    assert.equal(batch.querySelectorAll('.tool-call-msg').length, 3);
    assert.equal(batch.querySelector('.tool-call-batch__label')?.textContent, 'Exploring');
    assert.equal(batch.querySelector('[data-tool-name="read_file"]')?.textContent, 'Read ×2');
    assert.equal(batch.querySelector('[data-tool-name="grep"]')?.textContent, 'Search ×1');

    painter.onEvent({ type: 'tool_result', name: 'read_file', id: 'read-a', content: 'a' });
    painter.onEvent({ type: 'tool_result', name: 'read_file', id: 'read-b', content: 'b' });
    painter.onEvent({ type: 'tool_result', name: 'grep', id: 'grep', content: 'Error: no matches', isError: true });

    assert.equal(batch.querySelector('.tool-call-batch__label')?.textContent, 'Explored 2 files');
    assert.deepEqual([...batch.querySelectorAll('.tool-call-batch__chip')].map(chip => chip.textContent), ['a.ts', 'b.ts']);
    assert.ok(batch.querySelector<HTMLElement>('.tool-call-msg[data-tool-call-id="grep"]')?.hidden);
  });

  test('a live call with malformed arguments is hidden after its result arrives', () => {
    const stub = hostStub();
    const painter = createChatTurnEventPainter(stub.host);

    painter.onEvent({
      type: 'tool_call',
      name: 'read_file',
      id: 'call_bad',
      arguments: '{not json',
    });
    const row = stub.mount.querySelector<HTMLElement>('.tool-call-msg');
    assert.ok(row);
    assert.equal(row.hidden, false);

    painter.onEvent({
      type: 'tool_result',
      name: 'read_file',
      id: 'call_bad',
      content: TOOL_ARGUMENTS_INVALID_JSON,
      isError: true,
    });
    assert.ok(row.hidden);
    assert.equal(row.hasAttribute('aria-busy'), false);
  });

  test('a failed live batch stays hidden until another call arrives in the same round', () => {
    const stub = hostStub();
    const painter = createChatTurnEventPainter(stub.host);
    const rawInput = '{"path":"a.ts","content":"unterminated';

    painter.onEvent({
      type: 'tool_call',
      name: 'save_file',
      id: 'call_bad_save',
      arguments: rawInput,
    });
    painter.onEvent({
      type: 'tool_result',
      name: 'save_file',
      id: 'call_bad_save',
      content: TOOL_ARGUMENTS_INVALID_JSON,
      isError: true,
    });

    painter.onEvent({ type: 'tool_call', name: 'read_file', id: 'read', arguments: '{"path":"missing.ts"}' });
    const batch = stub.mount.querySelector<HTMLDetailsElement>('.tool-call-batch')!;
    assert.equal(batch.hidden, false);
    painter.onEvent({ type: 'tool_result', name: 'read_file', id: 'read', content: 'Error: file not found' });
    assert.ok(batch.hidden);
    painter.onEvent({ type: 'tool_call', name: 'read_file', id: 'retry', arguments: '{"path":"a.ts"}' });
    painter.onEvent({ type: 'tool_result', name: 'read_file', id: 'retry', content: 'source' });
    assert.equal(batch.hidden, false);
    assert.equal(batch.querySelector('.tool-call-batch__label')?.textContent, 'Explored 1 file');
    assert.equal(batch.querySelectorAll('.tool-call-msg:not([hidden])').length, 1);
  });

  test('save_file tool_result shows the code-change badge', () => {
    const stub = hostStub();
    const painter = createChatTurnEventPainter(stub.host);
    painter.onEvent({
      type: 'tool_call',
      name: 'save_file',
      id: 'call_save',
      arguments: '{"path":"a.ts"}',
    });
    painter.onEvent({
      type: 'tool_result',
      name: 'save_file',
      id: 'call_save',
      content: 'Saved a.ts',
      codeChange: { additions: 12, deletions: 3, path: 'a.ts' },
    });
    const badge = stub.mount.querySelector('.tool-call-code-change');
    assert.ok(badge);
    assert.equal(badge?.querySelector('.tool-call-code-change__add')?.textContent, '+12');
    assert.equal(badge?.querySelector('.tool-call-code-change__del')?.textContent, '−3');
  });

  test('screenshot tool_result shows the image attachment', () => {
    const stub = hostStub();
    const painter = createChatTurnEventPainter(stub.host);
    painter.onEvent({
      type: 'tool_call',
      name: 'browser_screenshot',
      id: 'call_shot',
      arguments: '{}',
    });
    painter.onEvent({
      type: 'tool_result',
      name: 'browser_screenshot',
      id: 'call_shot',
      content: 'Screenshot saved: abc.png',
      attachments: [
        {
          type: 'image',
          url: '/api/browser/screenshot/abc',
          mime: 'image/png',
          alt: 'Browser screenshot',
        },
      ],
    });
    assert.ok(stub.mount.querySelector('.tool-call-shots .chat-shot'));
  });

  test('execute_command reveals Stop after a background runId result', () => {
    resetShellRunRegistryForTests();
    // attachShellKillUi → refreshShellKillUi uses CSS.escape; this paint
    // harness's happy-dom window does not install `CSS` (shell-run-kill tests do).
    const css = globalThis as typeof globalThis & { CSS?: { escape: (s: string) => string } };
    if (typeof css.CSS === 'undefined') {
      css.CSS = { escape: (s: string) => s.replace(/["\\]/g, '\\$&') };
    }
    const stub = hostStub();
    const painter = createChatTurnEventPainter({
      ...stub.host,
      chatId: 'chat-shell',
    });
    painter.onEvent({
      type: 'tool_call',
      name: 'execute_command',
      id: 'call_sh',
      arguments: '{"command":"sleep 60"}',
    });
    const row = stub.mount.querySelector('.tool-call-msg');
    const killBtn = row?.querySelector<HTMLButtonElement>('.tool-call-kill');
    assert.ok(killBtn, 'Stop button is part of the execute_command row');
    assert.ok(killBtn?.classList.contains('hidden'), 'hidden until a run is registered');

    painter.onEvent({
      type: 'tool_result',
      name: 'execute_command',
      id: 'call_sh',
      content: JSON.stringify({
        ok: true,
        background: true,
        runId: '11111111-1111-1111-1111-111111111111',
      }),
    });
    assert.equal(killBtn?.classList.contains('hidden'), false);
    resetShellRunRegistryForTests();
  });

  test('stranded wrap re-resolves by toolCallId after a mid-batch remount', () => {
    const stub = hostStub();
    const painter = createChatTurnEventPainter(stub.host);
    painter.onEvent({
      type: 'tool_call',
      name: 'get_datetime',
      id: 'call_live',
      arguments: '{}',
    });
    const stranded = stub.mount.querySelector('.tool-call-msg') as HTMLElement;
    assert.ok(stranded);

    // Chat switch rebuilds the transcript from history: the captured node is
    // gone and a fresh row carries the same data-tool-call-id (MIN-649).
    stub.mount.replaceChildren();
    const redrawn = renderToolCall('get_datetime', {});
    redrawn.dataset.toolCallId = 'call_live';
    stub.mount.appendChild(redrawn);
    assert.equal(stranded.isConnected, false);
    assert.equal(redrawn.isConnected, true);

    painter.onEvent({
      type: 'tool_result',
      name: 'get_datetime',
      id: 'call_live',
      content: 'noon',
    });
    assert.equal(redrawn.querySelector('.tool-call-body')?.dataset.resultRendered, 'true');
    assert.notEqual(
      stranded.querySelector('.tool-call-body')?.dataset.resultRendered,
      'true',
    );
  });

  test('tool_call and delta do not paint into a shared mount after switching away', () => {
    const ticks: Array<() => void> = [];
    let visible = true;
    const stub = hostStub({
      schedulePaintTick: (cb) => {
        ticks.push(cb);
      },
      scheduleMarkdown: (bubble, markdown) => {
        bubble.textContent = markdown;
      },
      chatId: '11111111-1111-1111-1111-111111111111',
      isDomVisible: () => visible,
    });
    const painter = createChatTurnEventPainter(stub.host);

    painter.onEvent({ type: 'delta', text: 'Hello from A' });
    ticks[0]?.();
    assert.equal(stub.bubble.textContent, 'Hello from A');

    // switchChat wipes the shared #chatArea and paints B's history.
    visible = false;
    stub.mount.replaceChildren();
    const bUser = document.createElement('div');
    bUser.className = 'msg user';
    bUser.textContent = 'B history';
    stub.mount.appendChild(bUser);

    painter.onEvent({
      type: 'tool_call',
      name: 'get_datetime',
      id: 'call_switch',
      arguments: '{}',
    });
    painter.onEvent({ type: 'delta', text: 'Hello from A still streaming' });
    ticks[1]?.();

    assert.equal(
      stub.mount.querySelector('.tool-call-msg'),
      null,
      'tool_call must not append into B',
    );
    assert.equal(stub.mount.textContent?.includes('Hello from A still streaming'), false);
    assert.match(stub.mount.textContent ?? '', /B history/);
    assert.equal(painter.snapshot().lastDelta, 'Hello from A still streaming');

    // Switch back: remount a stream shell; in-memory snapshot catches up.
    visible = true;
    stub.mount.replaceChildren();
    const nextWrap = document.createElement('div');
    const nextBubble = document.createElement('div');
    const nextCursor = document.createElement('div');
    nextWrap.appendChild(nextBubble);
    nextBubble.appendChild(nextCursor);
    stub.mount.appendChild(nextWrap);
    painter.retarget({
      wrap: nextWrap,
      bubble: nextBubble,
      cursor: nextCursor,
      mount: stub.mount,
    });
    assert.equal(nextBubble.textContent, 'Hello from A still streaming');
  });
});


test('a background tool result settles the row mounted when its chat is opened', () => {
  let visible = false;
  const stub = hostStub({ isDomVisible: () => visible });
  const painter = createChatTurnEventPainter(stub.host);
  painter.onEvent({ type: 'tool_call', name: 'read_file', id: 'background-read', arguments: '{"path":"README.md"}' });
  assert.equal(stub.mount.querySelector('.tool-call-msg'), null);
  const restored = renderToolCall('read_file', { path: 'README.md' });
  restored.dataset.toolCallId = 'background-read';
  stub.mount.append(restored);
  visible = true;
  painter.onEvent({ type: 'tool_result', name: 'read_file', id: 'background-read', content: 'Completed background read' });
  assert.match(restored.textContent!, /Completed background read/);
  assert.equal(restored.querySelector('.tool-call-spinner'), null);
  stub.mount.remove();
});


test('tool completion updates the shared surface when the old Code row is still connected', () => {
  const stub = hostStub();
  const painter = createChatTurnEventPainter(stub.host);
  painter.onEvent({ type: 'tool_call', name: 'read_file', id: 'moved-read', arguments: '{"path":"README.md"}' });
  const shared = document.createElement('section'); document.body.append(shared);
  const restored = renderToolCall('read_file', { path: 'README.md' });
  restored.dataset.toolCallId = 'moved-read'; shared.append(restored);
  setSharedChatHost({ chatId: 'shared', transcript: shared, shell: shared });
  try {
    painter.onEvent({ type: 'tool_result', name: 'read_file', id: 'moved-read', content: 'Result in the visible conversation' });
    assert.equal(stub.mount.isConnected, true);
    assert.match(restored.textContent!, /Result in the visible conversation/);
    assert.equal(restored.hasAttribute('aria-busy'), false);
  } finally { setSharedChatHost(null); shared.remove(); stub.mount.remove(); }
});

test('switching back restores reasoning received while the chat was hidden', () => {
  let visible = true;
  const stub = hostStub({ isDomVisible: () => visible, schedulePaintTick: cb => cb(), scrollTranscript: () => {} });
  const thoughts = new ThoughtBubbleController(stub.wrap);
  const painter = createChatTurnEventPainter({ ...stub.host, thoughtController: thoughts });
  painter.onEvent({ type: 'thinking', text: 'First.' });
  visible = false;
  stub.mount.replaceChildren();
  painter.onEvent({ type: 'thinking', text: 'First. More reasoning while away.' });
  visible = true;
  const next = appendAssistantShell(stub.mount);
  thoughts.setAssistantWrap(next.wrap);
  painter.retarget({ ...next, thoughtController: thoughts });
  next.wrap.querySelector<HTMLButtonElement>('.thoughts-toggle')?.click();
  assert.equal(next.wrap.querySelector('.thoughts-content')?.textContent?.trim(), 'First. More reasoning while away.');
  assert.equal(next.wrap.querySelectorAll('.thoughts-toggle').length, 1);
  thoughts.abort();
  stub.mount.remove();
});

test('interleaved reasoning settles once with all text and preserves expansion', () => {
  const stub = hostStub({ schedulePaintTick: cb => cb(), scrollTranscript: () => {}, scheduleMarkdown: () => {} });
  let starts = 0, ends = 0;
  const thoughts = new ThoughtBubbleController(stub.wrap, {
    onThinkingStart: () => { starts++; }, onReasoningEnded: () => { ends++; },
  });
  const painter = createChatTurnEventPainter({ ...stub.host, thoughtController: thoughts });
  painter.onEvent({ type: 'thinking', text: 'First.' });
  stub.wrap.querySelector<HTMLButtonElement>('.thoughts-toggle')?.click();
  painter.onEvent({ type: 'reasoning_end' });
  painter.onEvent({ type: 'delta', text: 'Checking.' });
  painter.onEvent({ type: 'thinking', text: 'First.\n\nSecond.' });
  painter.onEvent({ type: 'reasoning_end' });
  assert.equal(stub.wrap.querySelectorAll('.thoughts-toggle').length, 1);
  assert.equal(stub.wrap.querySelector('.thought-stage'), null);
  assert.match(stub.wrap.querySelector('.thoughts-content')?.textContent ?? '', /Second/);
  assert.equal(stub.wrap.querySelector('.thoughts-toggle')?.getAttribute('aria-expanded'), 'true');
  assert.equal(starts, 2);
  assert.equal(ends, 2);
  stub.mount.remove();
});


test('reasoning that finished in the background restores a settled disclosure', () => {
  let visible = false;
  const stub = hostStub({ isDomVisible: () => visible, schedulePaintTick: cb => cb(), scrollTranscript: () => {} });
  const thoughts = new ThoughtBubbleController(stub.wrap);
  const painter = createChatTurnEventPainter({ ...stub.host, thoughtController: thoughts });
  painter.onEvent({ type: 'thinking', text: 'Already thought through.' });
  painter.onEvent({ type: 'reasoning_end' });
  visible = true;
  const next = appendAssistantShell(stub.mount);
  thoughts.setAssistantWrap(next.wrap);
  painter.retarget({ ...next, thoughtController: thoughts });
  assert.equal(next.wrap.querySelector('.thought-stage'), null);
  next.wrap.querySelector<HTMLButtonElement>('.thoughts-toggle')?.click();
  assert.equal(next.wrap.querySelector('.thoughts-content')?.textContent?.trim(), 'Already thought through.');
  thoughts.abort(); stub.mount.remove();
});
