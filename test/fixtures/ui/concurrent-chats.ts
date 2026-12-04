import { createEmptyChatObject, setSessionStateForTests } from '../../../src/state/sessions';
import { createSharedChatObserver } from '../../../src/chat/shared-chat-bridge';
import { renderChatFromHistory } from '../../../src/ui/messages';
import { createEmbeddedChatTranscript } from '../../../src/ui/embedded-chat-transcript';
import { renderSidebar } from '../../../src/ui/sidebar';
import { initChatScroll, scrollChatToBottom } from '../../../src/ui/chat-scroll';
import { readChatStreamText } from '../../../src/chat/streaming-state';
import { APPEARANCE_STORAGE_KEYS } from '../../../src/appearance/types';

const area = document.querySelector<HTMLElement>('#chatArea')!;
const input = document.querySelector<HTMLTextAreaElement>('#msgInput')!;
const raf = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function history(rounds: number) {
  const rows = [];
  for (let turn = 0; turn < 3; turn++) {
    rows.push({ role: 'user', content: 'Inspect project ' + turn });
    for (let n = 0; n < rounds; n++) {
      const id = turn + '-' + n;
      rows.push(
        {
          role: 'assistant',
          content: 'Inspecting **file ' + id + '**.',
          tool_calls: [
            {
              id,
              type: 'function',
              function: { name: 'read_file', arguments: JSON.stringify({ path: id + '.ts' }) },
            },
          ],
        },
        { role: 'tool', tool_call_id: id, content: 'export const value = 42;\n'.repeat(40) },
      );
    }
    if (turn < 2) rows.push({ role: 'assistant', content: 'Completed ' + turn });
  }
  return rows;
}

async function verifyTraversal(rounds: number) {
  const until = async (predicate: () => boolean, label: string) => {
    for (let n = 0; n < 240; n++) {
      if (predicate()) return;
      await raf();
    }
    throw Error('Failed to reach ' + label + ' at ' + area.scrollTop + '/' + area.scrollHeight);
  };
  const first = area.querySelector<HTMLButtonElement>('.chat-work')!;
  const tool = (id: string) => area.querySelector<HTMLElement>('[data-tool-call-id="' + id + '"]');
  if (first.getAttribute('aria-expanded') !== 'false' || tool('0-0')) throw Error('History eagerly mounted');
  area.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 }));
  area.scrollTop = 0;
  first.click();
  await until(() => Boolean(tool('0-0')), 'oldest work');
  const details = tool('0-0')!.querySelector('details')!;
  details.open = true;
  scrollChatToBottom();
  await until(() => Boolean(tool('2-' + (rounds - 1))) && !tool('0-0'), 'tail and eviction');
  area.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 }));
  area.scrollTop = 0;
  await until(() => Boolean(tool('0-0')), 'restored oldest work');
  if (!tool('0-0')!.querySelector('details')!.open)
    throw Error(
      'Lost disclosure ' +
        JSON.stringify([
          details.open,
          details.className,
          [...tool('0-0')!.querySelectorAll('details')].map((el) => [el.className, el.open]),
        ]),
    );
  first.click();
  if (tool('0-0')) throw Error('Collapse retained details');
  scrollChatToBottom();
  await wait(300);
  if (area.scrollHeight - area.clientHeight - area.scrollTop > 2) throw Error('Lost pinned tail');
}

async function run({
  count,
  rounds,
  duration,
  view,
  verify,
}: {
  count: number;
  rounds: number;
  duration: number;
  view: string;
  verify: boolean;
}) {
  localStorage.setItem(APPEARANCE_STORAGE_KEYS.chatView, view);
  const chats = Array.from({ length: count }, (_, i) =>
    Object.assign(createEmptyChatObject('fixture'), {
      id: 'fixture-' + i,
      chatCommandVersion: 1,
      history: history(rounds),
    }),
  );
  const state = { version: 6 as const, activeId: chats[0].id, sidebarCollapsed: false, chats };
  setSessionStateForTests(state);
  initChatScroll();
  renderSidebar();
  const observer = createSharedChatObserver((active) => {
    if (active) renderChatFromHistory(chats.find((c) => c.id === state.activeId)!);
  });
  let sequence = 0;
  const send = (id: string, text: string) =>
    observer.receive({
      chatId: id,
      hostId: 'minnow-server',
      sequence: ++sequence,
      epoch: 'run',
      running: true,
      live: { lastDelta: text, lastThinking: '', toolCallCount: 0 },
    });
  for (const chat of chats) await send(chat.id, 'Starting');
  renderChatFromHistory(chats[0]);
  // Revisit the beginning and return to the tail, as in a long-lived window.
  for (let n = 0; Number(area.dataset.historyStart) > 0 && n < 1800; n++) {
    area.scrollTop = 0;
    area.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 }));
    await raf();
  }
  if (Number(area.dataset.historyStart) > 0) throw Error('History traversal did not finish');
  area.dispatchEvent(new WheelEvent('wheel', { deltaY: 100 }));
  area.scrollTop = area.scrollHeight;
  await wait(400);
  if (verify) {
    await verifyTraversal(rounds);
    // Simulate the viewport shrinking by one composer line during a paint.
    area.style.maxHeight = (area.clientHeight - 23) + 'px';
    await send(chats[0].id, 'Resize during streaming');
    await raf();
    await raf();
    if (area.scrollHeight - area.clientHeight - area.scrollTop > 2) throw Error('Viewport resize lost follow');
    area.style.maxHeight = '';
    await raf();
    await raf();
  }
  if (verify && count > 1) {
    area.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 }));
    area.scrollTop = 0;
    area.querySelector<HTMLButtonElement>('.chat-work')!.click();
    await wait(350);
    area.scrollTop = 280;
    await wait(250);
    const viewport = area.getBoundingClientRect();
    const anchor = Array.from(
      area.querySelectorAll<HTMLElement>('.msg[data-history-index], .tool-call-msg[data-history-index]'),
    ).find(
      (el) => el.getBoundingClientRect().bottom > viewport.top && el.getBoundingClientRect().height > 0,
    )!;
    const top = anchor.getBoundingClientRect().top;
    const geometry = {
      viewport: viewport.toJSON(),
      kind: anchor.className,
      row: anchor.getBoundingClientRect().toJSON(),
      height: area.scrollHeight,
      scroll: area.scrollTop,
      parents: [area.parentElement, area.parentElement!.parentElement].map((e) =>
        e?.getBoundingClientRect().toJSON(),
      ),
    };
    const index = anchor.dataset.historyIndex;
    state.activeId = chats[1].id;
    renderChatFromHistory(chats[1]);
    state.activeId = chats[0].id;
    renderChatFromHistory(chats[0]);
    await wait(600);
    const restored = area.querySelector<HTMLElement>(
      '.' + (anchor.matches('.msg') ? 'msg' : 'tool-call-msg') + '[data-history-index="' + index + '"]',
    );
    if (!restored || Math.abs(restored.getBoundingClientRect().top - top) > 2) {
      throw Error(
        'Lost switch anchor ' +
          JSON.stringify({
            geometry,
            index,
            top,
            restored: restored?.getBoundingClientRect().top,
            scroll: area.scrollTop,
          }),
      );
    }
    area.querySelector<HTMLButtonElement>('.chat-work')!.click();
    scrollChatToBottom();
  }
  const side = document.createElement('aside');
  side.style.cssText = 'position:fixed;right:0;top:0;width:320px;height:500px;overflow:auto';
  const mount = document.createElement('div');
  side.append(mount);
  if (count > 1) document.body.append(side);
  const embedded = count > 1 ? createEmbeddedChatTranscript(mount, side) : undefined;
  const secondary = chats.at(-1)!;
  input.focus({ preventScroll: true });
  await document.fonts.ready;
  if (
    area.clientWidth < 700 ||
    area.clientHeight < 350 ||
    !getComputedStyle(area).getPropertyValue('--mn-bg')
  ) {
    throw Error('Benchmark requires a desktop transcript with the application theme loaded');
  }
  // Keep the measurement harness itself bounded during the endurance run.
  const samples = () => {
    const bins = new Map<number, number>();
    let length = 0,
      max = 0;
    return {
      get length() {
        return length;
      },
      get max() {
        return max;
      },
      push(value: number) {
        const bin = Math.ceil(value * 10) / 10;
        bins.set(bin, (bins.get(bin) ?? 0) + 1);
        length++;
        max = Math.max(max, value);
      },
      p95() {
        let remaining = Math.ceil(length * 0.95);
        for (const [value, n] of [...bins].sort(([a], [b]) => a - b)) if ((remaining -= n) <= 0) return value;
        return null;
      },
    };
  };
  const frames = samples(),
    inputs = samples(),
    paints = samples(),
    switches = samples(),
    tasks = samples();
  const monitor = new PerformanceObserver((list) => list.getEntries().forEach((e) => tasks.push(e.duration)));
  monitor.observe({ type: 'longtask' });
  input.oninput = (event) => requestAnimationFrame(() => inputs.push(performance.now() - event.timeStamp));
  let previous = performance.now(),
    done = false;
  function frame(now: number) {
    if (done) return;
    frames.push(now - previous);
    previous = now;
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
  const started = performance.now();
  let tick = 0,
    current = 0,
    nextSwitch = started + 2000;
  while (performance.now() - started < duration) {
    tick++;
    Object.assign(window, {
      benchmarkProgress: { tick, switches: switches.length, elements: area.childElementCount },
    });
    if (count > 1 && performance.now() >= nextSwitch) {
      const before = performance.now();
      current = (current + 1) % count;
      state.activeId = chats[current].id;
      renderSidebar();
      renderChatFromHistory(chats[current]);
      await raf();
      switches.push(performance.now() - before);
      nextSwitch += 2000;
    }
    const before = performance.now();
    const text = 'Streaming **Markdown** ' + tick;
    // Cumulative frames can arrive in bursts when a busy renderer catches up.
    const burst = (performance.now() - started) % 10000 < 2000 ? 5 : 1;
    await Promise.all(
      chats.flatMap((c) =>
        Array.from({ length: burst }, (_, i) =>
          send(c.id, text + ' ' + c.id + (i === burst - 1 ? '' : ' pending ' + i)),
        ),
      ),
    );
    for (const chat of chats)
      if (readChatStreamText(chat.id)?.lastDelta !== text + ' ' + chat.id)
        throw Error('Lost stream ' + chat.id);
    embedded?.sync(secondary, { lastDelta: text + ' ' + secondary.id });
    const expected = text.split(' ').at(-1) + ' ' + state.activeId;
    for (let attempts = 0; attempts < 120; attempts++) {
      await raf();
      if (area.querySelector('[data-stream-phase="prose"] .msg-bubble')?.textContent?.includes(expected))
        break;
      if (attempts === 119) throw Error('Missing visible text ' + expected);
    }
    paints.push(performance.now() - before);
    await wait(Math.max(0, 50 - (performance.now() - before)));
  }
  done = true;
  monitor.disconnect();
  if (verify && !area.querySelector('[data-tool-call-id="2-' + (rounds - 1) + '"]'))
    throw Error('Visible tail missing');
  // An injected edit can wrap the composer between frames. Record that instant
  // separately and check the tail once layout and ResizeObserver have run.
  // Stop accepting injected edits before sampling settled layout. Otherwise a
  // fresh edit can wrap the composer inside the measurement itself.
  input.addEventListener('beforeinput', event => event.preventDefault());
  const immediateTail = area.scrollHeight - area.clientHeight - area.scrollTop;
  await raf();
  await raf();
  await wait(0);
  const result = {
    immediateTail,
    viewport: area.getBoundingClientRect().toJSON(),
    tail: area.scrollHeight - area.clientHeight - area.scrollTop,
    count,
    rounds,
    view,
    tick,
    switches: switches.length,
    elements: area.querySelectorAll('*').length,
    children: area.children.length,
    hiddenTools: area.querySelectorAll('.chat-work-hidden .tool-call-msg, .tool-call-msg.chat-work-hidden')
      .length,
    frameP95: frames.p95(),
    inputs: inputs.length,
    inputP95: inputs.p95(),
    paintP95: paints.p95(),
    switchP95: switches.p95(),
    maxTask: tasks.max,
  };
  if (verify && count > 1) {
    // Exercise continued growth on the already-mounted stream. Deliver results
    // separately, as the real server does when tools finish after their calls.
    const chat = chats[current];
    const start = chat.history.length;
    for (let n = 0; n < 96; n++) {
      const id = 'additional-' + n;
      for (const message of [
        {
          role: 'assistant' as const,
          content: 'Read ' + id,
          tool_calls: [{ id, type: 'function' as const, function: { name: 'read_file', arguments: '{}' } }],
        },
        { role: 'tool' as const, tool_call_id: id, content: 'Result ' + id },
      ]) {
        await observer.receive({
          chatId: chat.id,
          hostId: 'minnow-server',
          sequence: ++sequence,
          epoch: 'run',
          running: true,
          live: { lastDelta: '', lastThinking: '', toolCallCount: n + 1 },
          history: { start: chat.history.length, length: chat.history.length + 1, messages: [message] },
        });
      }
      if (n % 4 === 0) await raf();
    }
    await wait(450);
    const latest = area.querySelectorAll('[data-tool-call-id="additional-95"]').length;
    const tools = area.querySelectorAll('.tool-call-msg').length;
    if (latest !== 1 || tools > 64)
      throw Error(
        'Growing transcript mismatch ' +
          JSON.stringify({
            latest,
            tools,
            children: area.children.length,
            ranges: area.querySelectorAll('.history-work-range').length,
            tail: area.scrollHeight - area.scrollTop - area.clientHeight,
            last: area.querySelectorAll<HTMLElement>('.tool-call-msg').item(tools - 1)?.dataset.toolCallId,
          }),
      );
    await send(chat.id, 'A larger reply\\n\\n' + 'Some **formatted** text. '.repeat(400) + 'End of reply.');
    await wait(650);
    if (chat.history.length !== start + 192 || !area.textContent?.includes('End of reply.'))
      throw Error('Lost growing transcript');
    if (area.scrollHeight - area.clientHeight - area.scrollTop > 2) throw Error('Growth lost pinned tail');
  }
  for (const chat of chats)
    await observer.receive({
      chatId: chat.id,
      hostId: 'minnow-server',
      sequence: ++sequence,
      epoch: 'run',
      running: false,
      live: null,
      history: {
        start: chat.history.length,
        length: chat.history.length + 1,
        messages: [{ role: 'assistant', content: 'Finished ' + chat.id }],
      },
    });
  for (const chat of chats) {
    const last = chat.history.at(-1);
    if (last?.role !== 'assistant' || last.content !== 'Finished ' + chat.id || readChatStreamText(chat.id))
      throw Error('Settlement mismatch');
  }
  if (!area.textContent?.includes('Finished ' + state.activeId))
    throw Error('Final answer missing from foreground');
  if (embedded) {
    if (!mount.textContent?.includes(secondary.id)) throw Error('Missing embedded stream');
    embedded.sync(secondary);
    if (!mount.textContent?.includes('Finished ' + secondary.id)) throw Error('Missing embedded settlement');
    embedded.dispose();
    side.remove();
  }
  observer.dispose();
  return result;
}
Object.assign(window, { runChatBenchmark: run });
