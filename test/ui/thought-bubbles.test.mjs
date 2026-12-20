import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Window } from 'happy-dom';
import DOMPurify from 'dompurify';
// The renderer lexes with its own Marked instance, so spy on the shared prototype method.
import { Marked } from 'marked';

const {
  ThoughtBubbleController,
  renderThoughtsToggle,
  syncThoughtsCaretPulse,
  updateThoughtsToggleSegments,
} = await import('../../src/ui/thought-bubbles.ts');
const { ThinkingDurationTracker } = await import('../../src/ui/thinking-duration.ts');

function setupDom() {
  const window = new Window();
  globalThis.window = window;
  globalThis.document = window.document;
  globalThis.HTMLElement = window.HTMLElement;
  globalThis.Node = window.Node;
  DOMPurify.sanitize = DOMPurify(window).sanitize;
  const area = document.createElement('div');
  area.id = 'chatArea';
  document.body.appendChild(area);
  return window;
}

function assistantWrap() {
  const wrap = document.createElement('div');
  wrap.className = 'msg assistant';
  wrap.innerHTML =
    '<div class="msg-label">Assistant</div><div class="stream-status"></div><div class="msg-bubble"></div>';
  return wrap;
}

describe('ThoughtBubbleController', { concurrency: false }, () => {
  test('expanded reasoning coalesces Markdown work during a fast response', async (t) => {
    setupDom();
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
    t.mock.method(performance, 'now', () => 0);
    const lexer = t.mock.method(Marked.prototype, 'lexer');
    const wrap = assistantWrap();
    document.body.append(wrap);
    const ctrl = new ThoughtBubbleController(wrap, {}, { expanded: true });
    ctrl.appendReasoningDelta('First thought');
    const content = wrap.querySelector('.thoughts-content');
    const initialCalls = lexer.mock.callCount();
    for (let i = 0; i < 40; i++) ctrl.appendReasoningDelta(` word${i}`);
    assert.equal(lexer.mock.callCount(), initialCalls, 'chunks must not each parse the growing reasoning');
    assert.equal(content.textContent.trim(), 'First thought');
    t.mock.timers.tick(32);
    assert.equal(lexer.mock.callCount(), initialCalls + 1);
    assert.match(content.textContent, /word39/);
    ctrl.appendReasoningDelta(' final');
    await ctrl.flushPendingWork();
    assert.match(content.textContent, /final/);
    ctrl.endReasoningPhase();
  });

  for (const action of ['abort', 'resetFailedResponse', 'endReasoningPhase', 'collapse']) {
    test(`${action} cancels the live reasoning panel's pending Markdown paint`, (t) => {
      setupDom();
      t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
      t.mock.method(performance, 'now', () => 0);
      const lexer = t.mock.method(Marked.prototype, 'lexer');
      const wrap = assistantWrap();
      document.body.append(wrap);
      const ctrl = new ThoughtBubbleController(wrap, {}, { expanded: true });
      ctrl.appendReasoningDelta('First thought');
      const content = wrap.querySelector('.thoughts-content');
      ctrl.appendReasoningDelta(' pending');
      if (action === 'collapse') wrap.querySelector('.thoughts-toggle').click();
      else ctrl[action]();
      const calls = lexer.mock.callCount();
      t.mock.timers.tick(1000);
      assert.equal(lexer.mock.callCount(), calls, 'discarded or hidden reasoning must not repaint');
      assert.equal(content.textContent.trim(), 'First thought');
      if (action === 'endReasoningPhase') {
        assert.match(wrap.querySelector('.thoughts-content').textContent, /pending/,
          'settling reasoning retains the latest text even before its scheduled paint');
      }
      ctrl.abort();
    });
  }

  test('summaries keep a separate working indicator through quiet gaps and expansion', (t) => {
    setupDom();
    t.mock.timers.enable({ apis: ['setInterval'] });
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const wrap = assistantWrap();
    document.body.append(wrap);
    const ctrl = new ThoughtBubbleController(wrap);
    ctrl.setReasoningFormat('summary');
    ctrl.appendReasoningDelta('**Inspecting files**');
    const toggle = wrap.querySelector('.thoughts-toggle');
    const activity = wrap.querySelector('.reasoning-summary-activity');
    assert.equal(toggle.textContent, 'Reasoning summary');
    assert.ok(toggle.querySelector('.activity-shimmer'));
    assert.equal(activity.querySelector('.tool-call-spinner'), null);
    assert.match(activity.textContent, /Working/);
    toggle.click();
    assert.equal(wrap.querySelector('.thoughts-flow').hidden, false);
    assert.ok(activity.isConnected, 'expanding a summary does not hide activity');
    now = 6000;
    t.mock.timers.tick(6000);
    assert.equal(activity.querySelector('.reasoning-summary-activity__elapsed').textContent, '6.0s');
    ctrl.appendReasoningDelta('\n\nChecking the result.');
    assert.equal(wrap.querySelector('.thoughts-toggle'), toggle);
    assert.equal(wrap.querySelector('.reasoning-summary-activity'), activity);
    ctrl.endReasoningPhase();
    syncThoughtsCaretPulse(document.body);
    assert.equal(wrap.querySelector('.reasoning-summary-activity'), null);
    assert.equal(wrap.querySelector('.thoughts-toggle__label').textContent, 'Reasoning summary');
    assert.equal(wrap.querySelector('.thoughts-caret--pulse'), null, 'settled summaries do not look active');
    assert.match(wrap.querySelector('.thoughts-content').textContent, /Checking the result/);
  });

  test('summary activity is removed on abort and resets for a new response', () => {
    setupDom();
    const wrap = assistantWrap();
    document.body.append(wrap);
    const ctrl = new ThoughtBubbleController(wrap);
    ctrl.setReasoningFormat('summary');
    ctrl.appendReasoningDelta('Provider summary.');
    ctrl.resetFailedResponse();
    assert.equal(wrap.querySelector('.reasoning-summary-activity'), null);
    ctrl.appendReasoningDelta('Directly streamed reasoning.');
    assert.equal(wrap.querySelector('.thoughts-toggle__label').textContent, 'Thinking…');
    ctrl.abort();
    assert.equal(wrap.querySelector('.thought-stage'), null);
  });

  test('reasoning prose is collapsed by default during streaming', () => {
    setupDom();
    const wrap = assistantWrap();
    const ctrl = new ThoughtBubbleController(wrap);

    ctrl.appendReasoningDelta('Hidden reasoning text');

    const flow = wrap.querySelector('.thoughts-flow');
    const toggle = wrap.querySelector('.thoughts-toggle');
    const content = wrap.querySelector('.thoughts-content');

    assert.ok(toggle);
    assert.equal(toggle?.getAttribute('aria-expanded'), 'false');
    assert.ok(flow?.hidden);
    assert.equal(content?.textContent, '');
    assert.ok(wrap.querySelector('.stream-status')?.classList.contains('hidden'));

    ctrl.endReasoningPhase();
  });

  test('click expands to reveal streaming reasoning text', () => {
    setupDom();
    const wrap = assistantWrap();
    const ctrl = new ThoughtBubbleController(wrap);

    ctrl.appendReasoningDelta('Visible when expanded');

    const toggle = wrap.querySelector('.thoughts-toggle');
    toggle?.click();

    const flow = wrap.querySelector('.thoughts-flow');
    const content = wrap.querySelector('.thoughts-content');

    assert.equal(toggle?.getAttribute('aria-expanded'), 'true');
    assert.equal(flow?.hidden, false);
    assert.equal(content?.textContent?.trim(), 'Visible when expanded');

    toggle?.click();
    assert.equal(toggle?.getAttribute('aria-expanded'), 'false');
    assert.ok(flow?.hidden);

    ctrl.endReasoningPhase();
  });

  test('expanded streaming thoughts render markdown as it arrives', async () => {
    setupDom();
    const wrap = assistantWrap();
    const ctrl = new ThoughtBubbleController(wrap);

    ctrl.appendReasoningDelta('A **bold** note\n\n```ts\nconst value = 1;');
    wrap.querySelector('.thoughts-toggle')?.click();
    ctrl.appendReasoningDelta('\n```');
    await ctrl.flushPendingWork();

    const content = wrap.querySelector('.thoughts-content');
    assert.equal(content?.querySelector('strong')?.textContent, 'bold');
    assert.equal(content?.querySelector('pre code')?.textContent?.trim(), 'const value = 1;');
    assert.equal(content?.textContent?.includes('```'), false);

    ctrl.endReasoningPhase();
  });

  test('paragraph boundaries split stored segments', async () => {
    setupDom();
    const wrap = assistantWrap();
    const ctrl = new ThoughtBubbleController(wrap);

    ctrl.appendReasoningDelta('First thought');
    ctrl.appendReasoningDelta('\n\n');
    ctrl.appendReasoningDelta('Second thought');

    await ctrl.flushPendingWork();

    assert.deepEqual(ctrl.getSegmentsNormalized(), [
      'First thought',
      'Second thought',
    ]);

    ctrl.endReasoningPhase();
  });

  test('setThinkingElapsed updates live toggle label', () => {
    setupDom();
    const wrap = assistantWrap();
    const ctrl = new ThoughtBubbleController(wrap);

    ctrl.appendReasoningDelta('Reasoning');
    const firstLetter = wrap.querySelector('.activity-shimmer__char');
    ctrl.setThinkingElapsed(5000);

    const label = wrap.querySelector('.thoughts-toggle__label');
    assert.equal(label?.textContent, 'Thinking… 5.0s');
    assert.equal(label.querySelector('.activity-shimmer__char'), firstLetter, 'elapsed ticks preserve the shimmer');
    assert.equal(label.querySelector('.activity-shimmer__suffix').textContent, ' 5.0s');

    ctrl.endReasoningPhase();
  });

  test('endReasoningPhase is idempotent and stops thinking timer for tool calls', () => {
    let now = 0;
    const original = performance.now;
    performance.now = () => now;

    setupDom();
    const wrap = assistantWrap();
    let reasoningEndedCount = 0;
    const tracker = new ThinkingDurationTracker();
    const ctrl = new ThoughtBubbleController(wrap, {
      onThinkingStart: () => tracker.startSegment(),
      onReasoningEnded: () => {
        reasoningEndedCount += 1;
        tracker.endSegment();
      },
    });

    ctrl.appendReasoningDelta('Plan the tool call');
    now += 250;
    ctrl.endReasoningPhase();

    now += 8000;
    assert.equal(reasoningEndedCount, 1);
    assert.equal(tracker.getElapsedMs(), 250);

    ctrl.endReasoningPhase();
    assert.equal(reasoningEndedCount, 1);
    assert.equal(tracker.getElapsedMs(), 250);

    performance.now = original;
  });

  test('endReasoningPhase keeps thoughts on the row as a settled toggle', () => {
    setupDom();
    const wrap = assistantWrap();
    const ctrl = new ThoughtBubbleController(wrap);

    ctrl.appendReasoningDelta('Plan the tool call');
    ctrl.setThinkingElapsed(2500);
    wrap.querySelector('.thoughts-toggle')?.click();
    assert.equal(wrap.querySelector('.thoughts-panel-wrap--live'), wrap.querySelector('.thoughts-panel-wrap'));

    ctrl.endReasoningPhase();

    const panel = wrap.querySelector('.thoughts-panel-wrap');
    const toggle = wrap.querySelector('.thoughts-toggle');
    const flow = wrap.querySelector('.thoughts-flow');
    assert.ok(panel, 'settled thoughts must stay on the assistant row');
    assert.equal(panel?.classList.contains('thoughts-panel-wrap--live'), false);
    assert.equal(wrap.querySelector('.thought-stage'), null);
    assert.equal(toggle?.querySelector('.thoughts-toggle__label')?.textContent, 'Thought for 2.5s');
    assert.equal(toggle?.getAttribute('aria-expanded'), 'true');
    assert.equal(flow?.hidden, false);
    assert.equal(wrap.querySelector('.thoughts-content')?.textContent?.trim(), 'Plan the tool call');
    assert.deepEqual(ctrl.getSegmentsNormalized(), ['Plan the tool call']);
  });

  test('consumePersistedSegments returns segments and clears state for the next response', () => {
    setupDom();
    const wrap = assistantWrap();
    const ctrl = new ThoughtBubbleController(wrap);

    ctrl.appendReasoningDelta('First response');
    assert.deepEqual(ctrl.consumePersistedSegments(), ['First response']);
    assert.deepEqual(ctrl.getSegmentsNormalized(), []);

    ctrl.appendReasoningDelta('Second response');
    assert.deepEqual(ctrl.consumePersistedSegments(), ['Second response']);

    ctrl.endReasoningPhase();
  });
});

describe('renderThoughtsToggle', () => {
  test('durationMs updates button label and starts collapsed', () => {
    setupDom();
    const wrap = assistantWrap();
    renderThoughtsToggle(wrap, ['Segment one'], { durationMs: 5000 });
    const btn = wrap.querySelector('.thoughts-toggle');
    const flow = wrap.querySelector('.thoughts-flow');
    assert.equal(btn?.querySelector('.thoughts-toggle__label')?.textContent, 'Thought for 5.0s');
    assert.equal(btn?.getAttribute('aria-label'), 'Thought for 5.0s');
    assert.equal(btn?.getAttribute('aria-expanded'), 'false');
    assert.ok(flow?.hidden);
  });

  test('click toggles persisted reasoning visibility', () => {
    setupDom();
    const wrap = assistantWrap();
    renderThoughtsToggle(wrap, ['Segment one']);
    const btn = wrap.querySelector('.thoughts-toggle');
    const flow = wrap.querySelector('.thoughts-flow');

    btn?.click();
    assert.equal(btn?.getAttribute('aria-expanded'), 'true');
    assert.equal(flow?.hidden, false);

    btn?.click();
    assert.equal(btn?.getAttribute('aria-expanded'), 'false');
    assert.ok(flow?.hidden);
  });

  test('persisted thoughts use the assistant markdown treatment', () => {
    setupDom();
    const wrap = assistantWrap();
    renderThoughtsToggle(wrap, [
      'Notes on the scaffold:',
      '- **First** item\n- `second` item',
      '```ts\nconst value = 1;\n```',
    ]);
    wrap.querySelector('.thoughts-toggle')?.click();

    const content = wrap.querySelector('.thoughts-content');
    assert.equal(content?.querySelectorAll('li').length, 2);
    assert.equal(content?.querySelector('strong')?.textContent, 'First');
    assert.equal(content?.querySelector('code:not(pre code)')?.textContent, 'second');
    assert.equal(content?.querySelector('pre code')?.textContent?.trim(), 'const value = 1;');
    assert.equal(content?.classList.contains('msg-bubble--md'), true);
    assert.equal(wrap.querySelectorAll('.thoughts-segment').length, 0);
  });

  test('updated thoughts repaint an open panel and defer a closed one', () => {
    setupDom();
    const wrap = assistantWrap();
    renderThoughtsToggle(wrap, ['Initial text']);
    updateThoughtsToggleSegments(wrap, ['**Updated** text']);
    const content = wrap.querySelector('.thoughts-content');
    assert.equal(content?.textContent, '');

    wrap.querySelector('.thoughts-toggle')?.click();
    assert.equal(content?.querySelector('strong')?.textContent, 'Updated');
    updateThoughtsToggleSegments(wrap, ['A [link](https://example.com)']);
    assert.equal(content?.querySelector('a')?.getAttribute('href'), 'https://example.com');
  });

  test('collapsed settled toggle does not pulse by default', () => {
    setupDom();
    const wrap = assistantWrap();
    renderThoughtsToggle(wrap, ['Segment one']);
    const caret = wrap.querySelector('.thoughts-caret');
    assert.ok(caret);
    assert.equal(caret.classList.contains('thoughts-caret--pulse'), false);
    assert.equal(caret.classList.contains('thoughts-caret--expanded'), false);
  });

  test('pulse: true makes the collapsed caret pulse', () => {
    setupDom();
    const wrap = assistantWrap();
    renderThoughtsToggle(wrap, ['Segment one'], { pulse: true });
    const caret = wrap.querySelector('.thoughts-caret');
    assert.ok(caret);
    assert.equal(caret.classList.contains('thoughts-caret--pulse'), true);
  });
});

describe('syncThoughtsCaretPulse', () => {
  function mountWithRows(count, { pulse = true } = {}) {
    const mount = document.createElement('div');
    document.body.appendChild(mount);
    const carets = [];
    for (let i = 0; i < count; i += 1) {
      const wrap = assistantWrap();
      mount.appendChild(wrap);
      renderThoughtsToggle(wrap, [`Segment ${i}`], { pulse });
      carets.push(wrap.querySelector('.thoughts-caret'));
    }
    return { mount, carets };
  }

  test('de-pulses all but the last caret in DOM order', () => {
    setupDom();
    const { mount, carets } = mountWithRows(3);
    assert.equal(carets[0].classList.contains('thoughts-caret--pulse'), true);
    assert.equal(carets[1].classList.contains('thoughts-caret--pulse'), true);
    assert.equal(carets[2].classList.contains('thoughts-caret--pulse'), true);
    syncThoughtsCaretPulse(mount);
    assert.equal(carets[0].classList.contains('thoughts-caret--pulse'), false);
    assert.equal(carets[1].classList.contains('thoughts-caret--pulse'), false);
    assert.equal(carets[2].classList.contains('thoughts-caret--pulse'), true);
  });

  test('expanding the newest toggle stops its pulse; collapsing restores it', () => {
    setupDom();
    const { mount, carets } = mountWithRows(3);
    syncThoughtsCaretPulse(mount);
    const lastBtn = carets[2].closest('.thoughts-toggle');
    lastBtn.click();
    assert.equal(carets[2].classList.contains('thoughts-caret--expanded'), true);
    assert.equal(carets[2].classList.contains('thoughts-caret--pulse'), false);
    lastBtn.click();
    assert.equal(carets[2].classList.contains('thoughts-caret--expanded'), false);
    assert.equal(carets[2].classList.contains('thoughts-caret--pulse'), true);
  });

  test('live stage is the only pulsing caret alongside a prior settled toggle', () => {
    setupDom();
    const mount = document.createElement('div');
    document.body.appendChild(mount);
    const priorWrap = assistantWrap();
    mount.appendChild(priorWrap);
    renderThoughtsToggle(priorWrap, ['Prior thought'], { pulse: true });
    const priorCaret = priorWrap.querySelector('.thoughts-caret');
    const liveWrap = assistantWrap();
    mount.appendChild(liveWrap);
    const ctrl = new ThoughtBubbleController(liveWrap);
    ctrl.appendReasoningDelta('Live reasoning');
    const liveCaret = liveWrap.querySelector('.thoughts-caret');
    assert.ok(liveCaret);
    assert.equal(priorCaret.classList.contains('thoughts-caret--pulse'), false);
    assert.equal(liveCaret.classList.contains('thoughts-caret--pulse'), true);
    ctrl.endReasoningPhase();
  });
});

describe('anchorPersistedThoughtsOnRow', () => {
  test('pins thinking on a row and removes empty streaming chrome', async () => {
    setupDom();
    const { anchorPersistedThoughtsOnRow } = await import('../../src/ui/messages.ts');
    const wrap = assistantWrap();
    const streamStatus = wrap.querySelector('.stream-status');

    anchorPersistedThoughtsOnRow(wrap, ['Round one thought'], { durationMs: 2500 });

    assert.ok(wrap.querySelector('.thoughts-panel-wrap'));
    assert.equal(
      wrap.querySelector('.thoughts-toggle__label')?.textContent,
      'Thought for 2.5s',
    );
    assert.equal(wrap.querySelector('.msg-bubble'), null);
    assert.equal(wrap.querySelector('.stream-status'), null);
    assert.equal(streamStatus?.isConnected, false);
  });
});

describe('live reasoning step titles', { concurrency: false }, () => {
  const heading = (wrap) => wrap.querySelector('.thoughts-panel-wrap--live .thoughts-toggle__heading');
  const label = (wrap) => wrap.querySelector('.thoughts-panel-wrap--live .thoughts-toggle__label .activity-shimmer__text')?.textContent;

  for (const providerId of [undefined, 'lmstudio', 'openai', 'anthropic', 'cursor-agent-cli']) {
    test(`keeps reasoning behind the toggle for ${providerId ?? 'unknown providers'}`, () => {
      setupDom();
      const wrap = assistantWrap();
      document.body.append(wrap);
      const ctrl = new ThoughtBubbleController(wrap, {}, { providerId });
      ctrl.setThinkingElapsed(4000);
      ctrl.appendReasoningDelta('Checking the files.');
      assert.equal(heading(wrap).hidden, true);
      ctrl.appendReasoningDelta('\n\n**Reading files**\n\nDetails.');
      assert.equal(heading(wrap).hidden, true);
      assert.equal(label(wrap), 'Thinking…');
      assert.match(wrap.querySelector('.activity-shimmer__suffix').textContent, /4/);
      const toggle = wrap.querySelector('.thoughts-toggle');
      assert.doesNotMatch(toggle.getAttribute('aria-label'), /files|Details/);
      toggle.click();
      assert.equal(toggle.getAttribute('aria-expanded'), 'true');
      ctrl.abort();
    });
  }

  test('shows the latest bold or markdown title beside Thinking…', () => {
    setupDom();
    const wrap = assistantWrap();
    document.body.append(wrap);
    const ctrl = new ThoughtBubbleController(wrap, {}, { providerId: 'codex-cli' });
    ctrl.appendReasoningDelta('**Inspecting PR');
    assert.equal(heading(wrap).hidden, true, 'a half-streamed title must not show');
    ctrl.appendReasoningDelta(' workflow**\n\nLooking at CI.');
    assert.equal(heading(wrap).hidden, false);
    assert.equal(heading(wrap).textContent.trim(), 'Inspecting PR workflow');
    assert.equal(label(wrap), 'Thinking…');
    assert.match(wrap.querySelector('.thoughts-toggle').getAttribute('aria-label'), /Inspecting PR workflow/);
    ctrl.appendReasoningDelta('\n\nMore plain thinking with no title.\n\n');
    assert.equal(heading(wrap).textContent.trim(), 'Inspecting PR workflow', 'title holds until the next one');
    ctrl.appendReasoningDelta('## Seed data specifics\nThe fixtures');
    assert.equal(heading(wrap).textContent.trim(), 'Seed data specifics');
    ctrl.endReasoningPhase();
    assert.equal(heading(wrap), null);
    assert.ok(!wrap.querySelector('.thoughts-toggle__heading'), 'settled toggle carries no live title');
  });

  test('without titles shows the newest finished prose paragraph, never code', () => {
    setupDom();
    const wrap = assistantWrap();
    document.body.append(wrap);
    const ctrl = new ThoughtBubbleController(wrap, {}, { providerId: 'claude-code-cli' });
    ctrl.appendReasoningDelta('The user wants a fix. I should **really** check\n\n```py\n# not a title\n');
    ctrl.appendReasoningDelta('\n\n## still code\n```\nok');
    assert.equal(heading(wrap).hidden, false);
    assert.equal(heading(wrap).querySelector('.thoughts-toggle__heading-text').textContent, 'The user wants a fix. I should really check');
    assert.equal(label(wrap), 'Thinking…');
    assert.equal(wrap.querySelector('.thoughts-toggle').getAttribute('aria-label'), 'Show reasoning: The user wants a fix. I should really check');
  });

  test('stays plain Thinking… until a paragraph or sentence is finished', () => {
    setupDom();
    const wrap = assistantWrap();
    document.body.append(wrap);
    const ctrl = new ThoughtBubbleController(wrap, {}, { providerId: 'claude-code-cli' });
    ctrl.appendReasoningDelta('Still writing the map, now on');
    assert.equal(heading(wrap).hidden, true);
    ctrl.appendReasoningDelta(' the woods.');
    assert.equal(heading(wrap).querySelector('.thoughts-toggle__heading-text').textContent, 'Still writing the map, now on the woods.');
  });

  test('moves the elapsed time after the title', () => {
    setupDom();
    const wrap = assistantWrap();
    document.body.append(wrap);
    const ctrl = new ThoughtBubbleController(wrap, {}, { providerId: 'codex-cli' });
    ctrl.setThinkingElapsed(4000);
    ctrl.appendReasoningDelta('thinking');
    const suffix = () => wrap.querySelector('.thoughts-toggle__label .activity-shimmer__suffix').textContent;
    assert.match(suffix(), /4/);
    ctrl.appendReasoningDelta('\n**Reading files**\n');
    assert.equal(suffix(), '');
    assert.match(wrap.querySelector('.thoughts-toggle__heading-elapsed').textContent, /4/);
  });

  test('a new think after tools drops the previous title', () => {
    setupDom();
    const wrap = assistantWrap();
    document.body.append(wrap);
    const ctrl = new ThoughtBubbleController(wrap, {}, { providerId: 'codex-cli' });
    ctrl.appendReasoningDelta('**Old step**\n\nbody');
    ctrl.endReasoningPhase();
    ctrl.appendReasoningDelta('fresh thinking without a title');
    assert.equal(heading(wrap).hidden, true);
    ctrl.resetFailedResponse();
    ctrl.appendReasoningDelta('retry');
    assert.equal(heading(wrap).hidden, true);
  });
});
