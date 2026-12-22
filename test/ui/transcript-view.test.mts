/**
 * Benchmark / sub-agent transcript rendering (full message text + images).
 */

import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import { Window } from 'happy-dom';
import DOMPurify from 'dompurify';

import { MULTIMODAL_PROBE_PROMPT } from '../../src/benchmark/fixtures/multimodal-probe.ts';
import { appendTranscriptLiveTail, renderTranscriptView } from '../../src/ui/transcript-view.ts';
import { subAgentTranscriptLiveFromRun } from '../../src/ui/sub-agent-live-status.ts';
import { adaptAttemptTranscript } from '../fixtures/attempt-transcript-adapter.ts';

function setupDom(): Window {
  const window = new Window();
  globalThis.window = window as unknown as typeof globalThis.window;
  globalThis.document = window.document;
  globalThis.HTMLElement = window.HTMLElement;
  globalThis.Node = window.Node;
  DOMPurify.sanitize = DOMPurify(window).sanitize;
  document.body.innerHTML = '<div id="transcriptBody"></div>';
  return window;
}

function expandedThoughtText(body: HTMLElement): string {
  const toggle = body.querySelector<HTMLButtonElement>('.thoughts-toggle');
  if (toggle?.getAttribute('aria-expanded') === 'false') toggle.click();
  return body.querySelector('.thoughts-content')?.textContent?.trim() ?? '';
}

describe('renderTranscriptView', () => {
  test('Glimmer self messages stay in Thoughts when replaying a saved response', () => {
    setupDom();
    const body = document.getElementById('transcriptBody')!;
    renderTranscriptView(body, [{ role: 'assistant', content: 'to=selfCheck first.<|eom|>Reviewing the repo.<|eom|>' }]);
    assert.equal(body.querySelector('.transcript-view__assistant')?.textContent, 'Reviewing the repo.');
    assert.equal(expandedThoughtText(body), 'Check first.');
  });

  test('board provider reasoning and response use the shared chat components', () => {
    setupDom();
    const body = document.getElementById('transcriptBody')!;
    renderTranscriptView(body, adaptAttemptTranscript([
      { type: 'tool_call', id: 'read', name: 'read_file', arguments: { path: 'a.ts' } },
      { type: 'tool_result', id: 'read', content: 'source' },
      { type: 'round_end', reasoning: 'Provider thoughts. '.repeat(80), text: 'Response before the tool.' },
      { type: 'delta', text: 'Complete live response. '.repeat(80) },
    ]).messages);
    assert.equal(expandedThoughtText(body), 'Provider thoughts. '.repeat(80).trim());
    assert.equal(body.querySelectorAll('.transcript-view__assistant').length, 2);
    assert.equal(body.querySelectorAll('.transcript-view__assistant')[1].textContent, 'Complete live response. '.repeat(80).trim());
    assert.ok(body.querySelector('.tool-call-msg'));
  });
  test('keeps the actual response visible while tool arguments stream', () => {
    setupDom();
    const body = document.getElementById('transcriptBody')!;
    const text = 'I found the source. Now I am checking it. '.repeat(20);
    renderTranscriptView(body, [], { isLive: true, phase: 'tools', currentToolName: 'read_file', partialText: text });
    assert.equal(body.querySelector('.transcript-view__assistant--partial')?.textContent, text.trim());
    assert.ok(body.querySelector('.tool-start-indicator'));
    appendTranscriptLiveTail(body, { isLive: true, phase: 'tools', currentToolName: 'read_file', partialText: text + ' New detail.' });
    assert.equal(body.querySelector('.transcript-view__assistant--partial')?.textContent, (text + ' New detail.').trim());
  });
  afterEach(() => {
    document.body.replaceChildren();
  });

  test('board patch calls keep readable targets, change counts, and pending status', () => {
    setupDom();
    const body = document.getElementById('transcriptBody')!;
    const patch = '*** Begin Patch\n*** Add File: test/save.test.ts\n+export const saved = true;\n*** End Patch';
    const events = [
      { type: 'tool_call', id: 'done', name: 'apply_patch', arguments: { patch } },
      { type: 'tool_result', id: 'done', content: 'Applied patch:\nAdd: test/save.test.ts',
        codeChange: { source: 'file-tool', paths: ['test/save.test.ts'], additions: 1, deletions: 0 } },
      { type: 'tool_call', id: 'pending', name: 'apply_patch', arguments: { patch } },
    ];
    renderTranscriptView(body, adaptAttemptTranscript(events).messages);
    const [done, pending] = body.querySelectorAll('.tool-call-msg');
    assert.equal(done.querySelector('.tool-call-target')?.textContent, 'test/save.test.ts');
    assert.equal(done.querySelector('.tool-call-summary')?.textContent?.includes('***'), false);
    assert.equal(done.querySelector('.tool-call-code-change__add')?.textContent, '+1');
    assert.equal(done.hasAttribute('aria-busy'), false);
    assert.equal(pending.getAttribute('aria-busy'), 'true');
    assert.ok(pending.querySelector('.tool-call-spinner'));
    assert.equal(pending.classList.contains('tool-call-msg--ok'), false);
    assert.equal(done.querySelector('.tool-diff__file')?.textContent, 'test/save.test.ts');
    assert.equal(done.querySelector('.tool-diff__row--add .tool-diff__text')?.textContent, 'export const saved = true;');
  });

  test('shows full user string and assistant reply for speed-style probe', () => {
    setupDom();
    const body = document.getElementById('transcriptBody')!;
    const userPrompt =
      'Write exactly three short sentences about local LLM inference. No preamble.';
    const assistant =
      'Local LLMs run on your machine. They keep data private. Inference speed depends on hardware.';

    renderTranscriptView(body, [
      { role: 'user', content: userPrompt },
      { role: 'assistant', content: assistant },
    ]);

    const userEl = body.querySelector('.transcript-view__user');
    const assistantEl = body.querySelector('.transcript-view__assistant');
    assert.equal(userEl?.textContent, userPrompt);
    assert.equal(assistantEl?.textContent, assistant);
  });

  test('shows Thoughts toggle for reasoning-only assistant (not as prose)', () => {
    setupDom();
    const body = document.getElementById('transcriptBody')!;
    renderTranscriptView(body, [
      { role: 'user', content: 'Count to three.' },
      {
        role: 'assistant',
        content: null,
        reasoning_content: 'One, two, three.',
      },
    ]);

    assert.equal(body.querySelector('.transcript-view__assistant'), null);
    assert.equal(
      body.querySelector('.thoughts-toggle__label')?.textContent,
      'Thoughts',
    );
    assert.equal(
      expandedThoughtText(body),
      'One, two, three.',
    );
    assert.equal(body.textContent?.includes('(empty assistant message)'), false);
  });

  test('shows Thoughts toggle before prose when both exist', () => {
    setupDom();
    const body = document.getElementById('transcriptBody')!;
    renderTranscriptView(body, [
      { role: 'user', content: 'Solve the bat-and-ball puzzle.' },
      {
        role: 'assistant',
        content: 'The ball costs $0.05.',
        reasoning_content: '1.10 - 1.00 = 0.10',
      },
    ]);

    assert.equal(
      body.querySelector('.transcript-view__assistant')?.textContent,
      'The ball costs $0.05.',
    );
    assert.equal(
      expandedThoughtText(body),
      '1.10 - 1.00 = 0.10',
    );
    const turn = body.querySelector('.transcript-view__assistant-turn');
    assert.ok(turn);
    const thoughts = turn!.querySelector('.thoughts-panel-wrap');
    const prose = turn!.querySelector('.transcript-view__assistant');
    assert.ok(thoughts && prose);
    assert.equal(
      thoughts!.compareDocumentPosition(prose!) & Node.DOCUMENT_POSITION_FOLLOWING,
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  test('reads main-chat thinking[] segments for Thoughts', () => {
    setupDom();
    const body = document.getElementById('transcriptBody')!;
    renderTranscriptView(body, [
      {
        role: 'assistant',
        content: null,
        thinking: ['First check the fixtures.', 'Then list sizes.'],
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'list_directory', arguments: '{"path":"tool-test/fixtures"}' },
          },
        ],
      },
    ]);

    assert.equal(body.querySelector('.thoughts-toggle__label')?.textContent, 'Thoughts');
    const thoughtText = expandedThoughtText(body);
    assert.match(thoughtText, /First check the fixtures\./);
    assert.match(thoughtText, /Then list sizes\./);
    const turn = body.querySelector('.transcript-view__assistant-turn');
    assert.ok(turn);
    // Thoughts + tools are siblings under the transcript body; Thoughts comes first.
    const afterTurn = turn!.nextElementSibling;
    assert.ok(afterTurn?.classList.contains('tool-call-msg'));
  });

  test('shows full multimodal user prompt text, not a single token', () => {
    setupDom();
    const body = document.getElementById('transcriptBody')!;
    renderTranscriptView(body, [
      {
        role: 'user',
        content: [
          { type: 'text', text: MULTIMODAL_PROBE_PROMPT },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,abc' } },
        ],
      },
      { role: 'assistant', content: 'A small silvery fish rests on wet wood.' },
    ]);

    const userText = body.querySelector('.transcript-view__user-text');
    assert.ok(userText);
    assert.equal(userText?.textContent, MULTIMODAL_PROBE_PROMPT);
    assert.ok(body.querySelector('.transcript-view__user-image'));
    assert.equal(
      body.querySelector('.transcript-view__assistant')?.textContent,
      'A small silvery fish rests on wet wood.',
    );
  });

  test('appends live thinking and tool indicators for in-flight sub-agent turns', () => {
    setupDom();
    const body = document.getElementById('transcriptBody')!;

    renderTranscriptView(
      body,
      [
        { role: 'user', content: 'Explore src/' },
        { role: 'assistant', content: 'Scanning the tree…' },
      ],
      {
        isLive: true,
        phase: 'tools',
        currentToolName: 'list_directory',
      },
    );

    assert.ok(body.querySelector('.transcript-view__live-tail'));
    assert.ok(body.querySelector('.tool-start-indicator'));
    assert.match(
      body.querySelector('.tool-start-indicator__label')?.textContent ?? '',
      /List Directory/i,
    );

    body.replaceChildren();
    // Live thinking with no messages yet → Thoughts toggle in the live tail.
    renderTranscriptView(body, [{ role: 'user', content: 'Go' }], {
      isLive: true,
      phase: 'thinking',
      partialReasoning: 'Need to check package.json first.',
    });

    assert.equal(
      body.querySelector('.thoughts-toggle__label')?.textContent,
      'Thinking…',
    );
    assert.ok(body.querySelector('.thoughts-panel-wrap--live'));
    assert.equal(
      expandedThoughtText(body),
      'Need to check package.json first.',
    );
  });

  test('live thinking pulses message Thoughts and does not duplicate in the tail', () => {
    setupDom();
    const body = document.getElementById('transcriptBody')!;
    renderTranscriptView(
      body,
      [
        {
          role: 'assistant',
          content: '',
          reasoning: 'Need to check package.json first.',
        },
      ],
      {
        isLive: true,
        phase: 'thinking',
        partialReasoning: 'Need to check package.json first.',
      },
    );

    const toggles = body.querySelectorAll('.thoughts-toggle');
    assert.equal(toggles.length, 1);
    assert.equal(
      body.querySelector('.thoughts-toggle__label')?.textContent,
      'Thinking…',
    );
    assert.ok(body.querySelector('.thoughts-panel-wrap--live'));
    assert.equal(body.querySelector('.transcript-view__live-tail'), null);
  });

  test('stream updates grow hydrated Thoughts in place while expanded or collapsed', () => {
    setupDom();
    const body = document.getElementById('transcriptBody')!;
    const messages = [{ role: 'assistant', content: '', reasoning: 'First' }];
    renderTranscriptView(body, messages, {
      isLive: true, phase: 'thinking', partialReasoning: 'First',
    });
    const toggle = body.querySelector<HTMLElement>('.thoughts-toggle')!;
    toggle.click();

    for (const expanded of [true, false]) {
      const reasoning = expanded ? 'First, inspect the code.' : 'First, inspect the code. Then test.';
      appendTranscriptLiveTail(body, {
        isLive: true, phase: 'thinking', partialReasoning: reasoning,
      }, messages);
      assert.equal(body.querySelector('.thoughts-toggle'), toggle);
      assert.equal(toggle.getAttribute('aria-expanded'), String(expanded));
      if (expanded) assert.equal(expandedThoughtText(body), reasoning);
      assert.equal(body.querySelectorAll('.thoughts-toggle').length, 1);
      if (expanded) toggle.click();
    }
  });

  test('new reasoning after a tool result stays after the tool and leaves earlier thoughts intact', () => {
    setupDom();
    const body = document.getElementById('transcriptBody')!;
    const messages = adaptAttemptTranscript([
      { type: 'thinking', text: 'Inspect the source.' },
      { type: 'round_end', index: 0, reasoning: 'Inspect the source.', text: '' },
      { type: 'tool_call', id: 'read', name: 'read_file', arguments: { path: 'a.ts' } },
      { type: 'tool_result', id: 'read', content: 'source' },
      { type: 'round_end', index: 1, text: '' },
    ]).messages;
    renderTranscriptView(body, messages, {
      isLive: true, phase: 'thinking', partialReasoning: 'Now check the tests.', thoughtsExpanded: true,
    });
    assert.equal(body.querySelectorAll('.thoughts-toggle').length, 2);
    assert.equal(expandedThoughtText(body), 'Inspect the source.');
    const tail = body.querySelector('.transcript-view__live-tail')!;
    assert.equal(tail.querySelector('.thoughts-content')?.textContent?.trim(), 'Now check the tests.');
    assert.equal(body.lastElementChild, tail);
  });

  test('thinking hydration ahead of the mounted rows keeps the live thoughts visible', () => {
    setupDom();
    const body = document.getElementById('transcriptBody')!;
    renderTranscriptView(body, [], {
      isLive: true, phase: 'thinking', partialReasoning: 'Checking', thoughtsExpanded: true,
    });
    const toggle = body.querySelector('.thoughts-toggle');
    appendTranscriptLiveTail(body, {
      isLive: true, phase: 'thinking', partialReasoning: 'Checking the code.', thoughtsExpanded: true,
    }, [{ role: 'assistant', content: '', reasoning: 'Checking the code.' }]);
    assert.equal(body.querySelector('.thoughts-toggle'), toggle);
    assert.equal(expandedThoughtText(body), 'Checking the code.');
  });

  test('cumulative reasoning with multiple paragraphs grows without repeating earlier paragraphs', () => {
    setupDom();
    const body = document.getElementById('transcriptBody')!;
    const messages = [{ role: 'assistant', content: '', reasoning: 'Read the source.\n\nCheck' }];
    renderTranscriptView(body, messages);
    appendTranscriptLiveTail(body, {
      isLive: true, phase: 'thinking', partialReasoning: 'Read the source.\n\nCheck the tests.',
    }, messages);
    expandedThoughtText(body);
    assert.equal(body.querySelector('.thoughts-content')?.textContent?.trim(),
      'Read the source.\nCheck the tests.');
  });

  test('subAgentTranscriptLiveFromRun maps orchestrator live fields', () => {
    const live = subAgentTranscriptLiveFromRun(
      {
        runId: 'run-1',
        type: 'explore',
        task: 't',
        status: 'running',
        parentChatId: 'chat-1',
        parentToolCallId: null,
        parentTurnId: null,
        summary: '',
        error: null,
        startedAt: null,
        endedAt: null,
        toolTurns: 0,
        cancelled: false,
        messages: [],
        livePhase: 'generating',
      },
      true,
    );
    assert.equal(live?.phase, 'generating');
    assert.equal(live?.isLive, true);
  });

  test('generating live tail paints partial prose so the row is not empty', () => {
    setupDom();
    const body = document.getElementById('transcriptBody')!;
    renderTranscriptView(body, [{ role: 'user', content: 'Explore src/' }], {
      isLive: true,
      phase: 'generating',
      partialText: 'Here is what I found in src/.',
    });
    assert.ok(body.querySelector('.stream-status--generating'));
    assert.match(body.textContent ?? '', /Generating response/);
    const partial = body.querySelector('.transcript-view__assistant--partial');
    assert.ok(partial);
    assert.equal(partial?.textContent, 'Here is what I found in src/.');
  });

  test('growing live thinking keeps the same collapsed Thoughts toggle', () => {
    setupDom();
    const body = document.getElementById('transcriptBody')!;
    renderTranscriptView(body, [{ role: 'user', content: 'Go' }], {
      isLive: true,
      phase: 'thinking',
      partialReasoning: 'Need to check',
    });
    const toggle = body.querySelector('.thoughts-toggle');
    const caret = body.querySelector('.thoughts-caret');
    assert.ok(toggle);
    assert.equal(toggle?.getAttribute('aria-expanded'), 'false');

    appendTranscriptLiveTail(
      body,
      {
        isLive: true,
        phase: 'thinking',
        partialReasoning: 'Need to check package.json first.',
      },
      [{ role: 'user', content: 'Go' }],
    );

    assert.equal(body.querySelector('.thoughts-toggle'), toggle);
    assert.equal(body.querySelector('.thoughts-caret'), caret);
    assert.equal(toggle?.getAttribute('aria-expanded'), 'false');
    assert.equal(expandedThoughtText(body), 'Need to check package.json first.');
  });

  test('mid-chain thinking grows on a row painted without the live pulse', () => {
    setupDom();
    const body = document.getElementById('transcriptBody')!;
    // The board paints its thread and only afterwards patches streaming
    // activity, so the mounted panel carries no --live marker.
    const messages = [{ role: 'assistant', content: '', reasoning: 'Need to check' }];
    renderTranscriptView(body, messages);
    assert.equal(body.querySelector('.thoughts-panel-wrap--live'), null);
    const toggle = body.querySelector('.thoughts-toggle');

    appendTranscriptLiveTail(
      body,
      { isLive: true, phase: 'thinking', partialReasoning: 'Need to check package.json first.' },
      messages,
    );

    assert.equal(body.querySelector('.thoughts-toggle'), toggle);
    assert.equal(expandedThoughtText(body), 'Need to check package.json first.');
    assert.equal(body.querySelector('.transcript-view__live-tail'), null);
  });

  test('growing the open thought leaves earlier thoughts of the turn intact', () => {
    setupDom();
    const body = document.getElementById('transcriptBody')!;
    const messages = [
      { role: 'assistant', content: '', reasoning: 'Read the file.\n\nNow decide' },
    ];
    renderTranscriptView(body, messages, {
      isLive: true, phase: 'thinking', partialReasoning: 'Now decide',
    });

    appendTranscriptLiveTail(
      body,
      { isLive: true, phase: 'thinking', partialReasoning: 'Now decide what to change.' },
      messages,
    );

    expandedThoughtText(body);
    const segments = [...body.querySelectorAll('.thoughts-content p')].map((s) => s.textContent);
    assert.deepEqual(segments, ['Read the file.', 'Now decide what to change.']);
  });

  test('live tail remounts when the phase changes from thinking to tools', () => {
    setupDom();
    const body = document.getElementById('transcriptBody')!;
    renderTranscriptView(body, [{ role: 'user', content: 'Go' }], {
      isLive: true,
      phase: 'thinking',
      partialReasoning: 'Need to check package.json first.',
    });
    const toggle = body.querySelector('.thoughts-toggle');
    assert.ok(toggle);

    appendTranscriptLiveTail(
      body,
      {
        isLive: true,
        phase: 'tools',
        currentToolName: 'read_file',
      },
      [{ role: 'user', content: 'Go' }],
    );

    assert.equal(body.querySelector('.thoughts-toggle'), null);
    assert.ok(body.querySelector('.tool-start-indicator'));
    assert.match(
      body.querySelector('.tool-start-indicator__label')?.textContent ?? '',
      /Read/i,
    );
  });
});

describe('compaction dividers (context compaction v2)', () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  const checkpoint = (droppedTurns: number, before: number, after: number, summary: string) => ({
    role: 'context',
    policy: 'compact',
    droppedTurns,
    summaryText: summary,
    createdAt: 0,
    compaction: { version: 1, foldThroughIndex: 3, summary, state: null, trigger: 'auto', tokensBefore: before, tokensAfter: after },
  });

  test('a checkpoint row renders a divider with its label and the exact summary', () => {
    setupDom();
    const body = document.getElementById('transcriptBody')!;
    renderTranscriptView(body, [
      { role: 'user', content: 'Refactor the logger.' },
      checkpoint(38, 142_000, 29_000, '## Prior context (compacted — rows #0–#3 folded)'),
      { role: 'assistant', content: 'Done.' },
    ]);
    const dividers = body.querySelectorAll('.compaction-divider');
    assert.equal(dividers.length, 1);
    assert.equal(
      dividers[0].querySelector('.compaction-divider__label')?.textContent,
      'Context compacted · 38 turns folded · 142k → 29k tokens',
    );
    const details = dividers[0].querySelector('details')!;
    details.open = true;
    details.dispatchEvent(new document.defaultView!.Event('toggle'));
    assert.equal(
      dividers[0].querySelector('.compaction-divider__text')?.textContent,
      '## Prior context (compacted — rows #0–#3 folded)',
    );
    assert.equal(dividers[0].classList.contains('compaction-divider--superseded'), false);
  });

  test('earlier checkpoints are marked superseded; plain context notices stay hidden', () => {
    setupDom();
    const body = document.getElementById('transcriptBody')!;
    renderTranscriptView(body, [
      checkpoint(2, 9000, 4000, 'first'),
      { role: 'context', policy: 'slide', droppedTurns: 1, createdAt: 0 },
      checkpoint(5, 12_500, 4200, 'second'),
    ]);
    const dividers = [...body.querySelectorAll('.compaction-divider')];
    assert.equal(dividers.length, 2);
    assert.equal(dividers[0].classList.contains('compaction-divider--superseded'), true);
    assert.equal(dividers[1].classList.contains('compaction-divider--superseded'), false);
    assert.match(dividers[1].querySelector('.compaction-divider__label')?.textContent ?? '', /13k → 4\.2k tokens$/);
  });
});
