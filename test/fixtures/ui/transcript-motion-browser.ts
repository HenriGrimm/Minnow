import { fadeStreamedText } from '../../../src/markdown/stream-fade';
import { animateChatArrivals } from '../../../src/ui/chat-motion';
import { getTranscriptScroller, transcriptBottomDistance } from '../../../src/ui/transcript-scroll';

const root = document.querySelector<HTMLElement>('#chatArea')!;
const scroller = getTranscriptScroller(root);
scroller.setSmoothFollow(true);

function block(className: string, height: number, id = ''): HTMLElement {
  const row = document.createElement('div');
  row.className = className;
  row.id = id;
  row.style.cssText = `height:${height}px;margin:0;flex:none`;
  return row;
}

const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));

/** Drawn offsets, one per frame, until the view has rested for a while. */
async function watch(change: () => void, rest = 90): Promise<{ tops: number[]; distance: number }> {
  const tops = [root.scrollTop];
  change();
  for (let still = 0; still < rest && tops.length < 900;) {
    await frame();
    // Read after this frame's callbacks, which is what gets painted.
    await new Promise<void>(resolve => { const channel = new MessageChannel(); channel.port1.onmessage = () => resolve(); channel.port2.postMessage(0); });
    still = root.scrollTop === tops.at(-1) ? still + 1 : 0;
    tops.push(root.scrollTop);
  }
  return { tops, distance: transcriptBottomDistance(root) };
}

/** Steps of a turn hold no space at the tail, so a short rest shows they are done. */
const TURN_REST = 24;
const promptTop = () => document.querySelector<HTMLElement>('#prompt')!.getBoundingClientRect().top - root.getBoundingClientRect().top;
const addRow = (row: HTMLElement) => watch(() => { root.append(row); scroller.follow(); }, TURN_REST);

const levels = () => [...CSS.highlights.keys()].filter(name => name.startsWith('mn-fresh-'));

Object.assign(window, {
  testMotion: {
    async reset() {
      scroller.setSmoothFollow(false);
      scroller.setSmoothFollow(true);
      scroller.setTurn(null);
      root.replaceChildren(block('msg user', 1500), block('tool-call-msg', 60, 'tail'));
      scroller.toBottom();
      await frame();
    },
    grow: (height: number) => watch(() => { root.append(block('tool-call-msg', height)); scroller.follow(); }),
    resizeTail: (height: number) => watch(() => {
      document.querySelector<HTMLElement>('#tail')!.style.height = `${height}px`;
      scroller.follow();
    }),
    async composer(px: number) {
      root.style.height = `${root.clientHeight - px}px`;
      scroller.follow();
      const distance = transcriptBottomDistance(root);
      const shrunk = root.scrollTop;
      root.style.height = '';
      scroller.follow();
      const dropped = shrunk - root.scrollTop;
      const { distance: rest } = await watch(() => {});
      return { distance, dropped, rest };
    },
    /** A message sent into an idle chat, then its short reply, steering, folding steps and a long reply. */
    async turn() {
      scroller.setTurn(() => document.querySelector<HTMLElement>('#prompt'), true);
      const waiting = await watch(() => scroller.follow(), TURN_REST);
      const sent = await addRow(block('msg user', 40, 'prompt'));
      const start = promptTop();
      // The saved copy replaces the sent bubble.
      document.querySelector('#prompt')!.replaceWith(block('msg user', 40, 'prompt'));
      await addRow(block('tool-call-msg', 200, 'steps'));
      const replied = promptTop();
      await addRow(block('msg user', 40, 'steer'));
      const steered = promptTop();
      const folded = await watch(() => { document.querySelector('#steps')!.remove(); scroller.follow(); }, TURN_REST);
      return { waiting: waiting.tops, sent, start, replied, steered, folded: folded.tops, afterFold: promptTop() };
    },
    /** Continues the turn: reading the history while it works, coming back, then a long reply. */
    async turnReading() {
      root.dispatchEvent(new WheelEvent('wheel', { deltaY: -300 }));
      root.scrollTop -= 300;
      await frame();
      const reading = root.scrollTop;
      await addRow(block('tool-call-msg', 60));
      const held = root.scrollTop === reading && !scroller.isPinned();
      scroller.toBottom(true);
      const back = await watch(() => {}, TURN_REST);
      const returned = promptTop();
      const long = await addRow(block('msg assistant', 900));
      return { held, back: back.distance, returned, long: long.distance, past: promptTop() };
    },
    jump: () => watch(() => scroller.toBottom(true)),
    scrollUp(px: number) {
      root.dispatchEvent(new WheelEvent('wheel', { deltaY: -px }));
      root.scrollTop -= px;
    },
    pinned: () => scroller.isPinned(),
    async arrivals() {
      root.replaceChildren(block('msg user', 40, 'old'));
      const stop = animateChatArrivals(root);
      const early = block('msg assistant', 40);
      root.append(early);
      await frame();
      await frame();
      const fresh = block('msg user', 40);
      root.append(fresh);
      await Promise.resolve();
      const opening = early.getAnimations().length;
      const arriving = fresh.getAnimations().length;
      fresh.getAnimations().forEach(animation => animation.finish());
      const saved = block('msg user', 40);
      fresh.replaceWith(saved);
      await Promise.resolve();
      const replaced = saved.getAnimations().length;
      stop();
      return { opening, arriving, replaced };
    },
    async text() {
      const bubble = block('msg-bubble', 60);
      root.append(bubble);
      const p = bubble.appendChild(document.createElement('p'));
      p.textContent = 'First words';
      fadeStreamedText(bubble);
      const first = levels().length;
      p.textContent += ' and more';
      fadeStreamedText(bubble);
      const fresh = [...CSS.highlights].filter(([name]) => name.startsWith('mn-fresh-'))
        .flatMap(([, ranges]) => [...ranges].map(range => range.toString()));
      const ink = bubble.style.getPropertyValue('--mn-ink');
      for (let i = 0; i < 600 && levels().length; i++) await frame();
      const left = levels().length;
      const reopened = block('msg-bubble', 60);
      root.append(reopened);
      reopened.textContent = 'x'.repeat(2000);
      fadeStreamedText(reopened);
      return { first, fresh, ink, left, reopened: levels().length, markup: p.innerHTML };
    },
  },
});
