/** Charts, diagrams and mockups an agent drew, shown inline in the transcript. */

import '../styles/chat-visual.css';
import { randomUUID } from '../lib/random-id';
import { visualHtml, type ChatVisual } from '../chat/chat-visuals';
import { createIconButton } from './components/button';
import { openDialog } from './components/dialog';

const MIN_HEIGHT = 40;
const MAX_HEIGHT = 2400;
const DEFAULT_HEIGHT = 280;
/** A layout that depends on its own height can bounce; after this many reversals it may only grow. */
const MAX_REVERSALS = 6;

const FRAME = 'chat-visual__frame';

/** No network, no nested frames. The sandbox adds an opaque origin on top. */
const POLICY = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

/** Names the agent draws with, mapped to the app's own tokens. */
const THEME_TOKENS: Record<string, string> = {
  '--background': '--mn-bg',
  '--foreground': '--mn-fg',
  '--muted-foreground': '--mn-fg-muted',
  '--card': '--mn-surface-1',
  '--muted': '--mn-surface-2',
  '--border': '--mn-border',
  '--accent': '--mn-accent',
  '--accent-soft': '--mn-accent-soft',
  '--success': '--mn-success',
  '--warning': '--mn-warning',
  '--danger': '--mn-danger',
  '--chart-1': '--mn-accent',
  '--chart-2': '--mn-label-dusk',
  '--chart-3': '--mn-label-apricot',
  '--chart-4': '--mn-label-tide',
  '--chart-5': '--mn-label-fig',
  '--chart-6': '--mn-label-pollen',
};

interface FrameState {
  channel: string;
  height: number;
  direction: number;
  reversals: number;
  width: number;
}

const states = new WeakMap<HTMLIFrameElement, FrameState>();
/** Last settled height per call, so a repainted transcript keeps its place. */
const heights = new Map<string, number>();

function readTheme(): Record<string, string> {
  const style = getComputedStyle(document.documentElement);
  const theme: Record<string, string> = { 'color-scheme': style.colorScheme || 'dark' };
  for (const [name, token] of Object.entries(THEME_TOKENS)) theme[name] = style.getPropertyValue(token).trim();
  return theme;
}

/** JSON that cannot close the script element it is written into. */
function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

function frameDocument(html: string, channel: string): string {
  const bootstrap = `(() => {
    const channel = ${scriptJson(channel)};
    const root = document.documentElement;
    const paint = theme => { for (const [key, value] of Object.entries(theme)) root.style.setProperty(key, value); };
    paint(${scriptJson(readTheme())});
    addEventListener('message', event => {
      if (event.source === parent && event.data?.channel === channel && event.data.theme) paint(event.data.theme);
    });
    addEventListener('click', event => { if (event.target.closest?.('a[href]:not([href^="#"])')) event.preventDefault(); }, true);
    addEventListener('DOMContentLoaded', () => {
      const report = () => parent.postMessage({ channel, width: innerWidth,
        height: Math.ceil(Math.max(document.body.getBoundingClientRect().height, document.body.scrollHeight)) }, '*');
      new ResizeObserver(report).observe(document.body);
      report();
    });
  })();`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${POLICY}">`
    + '<style>:root{--radius:10px;--font-sans:system-ui,-apple-system,"Segoe UI",sans-serif;--font-mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}'
    + 'html{background:transparent;color:var(--foreground);font:14px/1.5 var(--font-sans)}'
    + 'body{display:flow-root;margin:0}*,::before,::after{box-sizing:border-box}svg,img{max-width:100%}'
    + ':focus-visible{outline:2px solid var(--accent);outline-offset:2px}</style>'
    + `<script>${bootstrap}</script></head><body>${html}</body></html>`;
}

/** The next height for a reported one, or null to leave the frame alone. */
export function nextFrameHeight(state: FrameState, reported: number, width: number): number | null {
  if (!Number.isFinite(reported)) return null;
  if (width !== state.width) { state.width = width; state.reversals = 0; state.direction = 0; }
  const height = Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, Math.ceil(reported)));
  const direction = Math.sign(height - state.height);
  if (!direction) return null;
  if (state.direction && direction !== state.direction) state.reversals++;
  if (state.reversals >= MAX_REVERSALS && direction < 0) return null;
  state.direction = direction;
  state.height = height;
  return height;
}

function frames(): HTMLIFrameElement[] {
  return Array.from(document.querySelectorAll<HTMLIFrameElement>(`iframe.${FRAME}`));
}

function onMessage(event: MessageEvent): void {
  const data = event.data as { channel?: unknown; height?: unknown; width?: unknown } | null;
  if (typeof data?.channel !== 'string' || typeof data.height !== 'number') return;
  const frame = frames().find((node) => node.contentWindow === event.source);
  const state = frame && states.get(frame);
  if (!frame || !state || state.channel !== data.channel || !('visualId' in frame.dataset)) return;
  // A hidden pane reports a zero-width layout; keep the last real height.
  if (!Number(data.width)) return;
  const height = nextFrameHeight(state, data.height, Number(data.width));
  if (height === null) return;
  frame.style.height = `${height}px`;
  heights.set(frame.dataset.visualId!, height);
}

function repaintThemes(): void {
  const live = frames();
  if (!live.length) return;
  const theme = readTheme();
  for (const frame of live) {
    const channel = states.get(frame)?.channel;
    if (channel) frame.contentWindow?.postMessage({ channel, theme }, '*');
  }
}

let installed = false;
function install(): void {
  if (installed) return;
  installed = true;
  document.defaultView!.addEventListener('message', onMessage);
  new document.defaultView!.MutationObserver(repaintThemes).observe(document.documentElement, {
    attributes: true, attributeFilter: ['data-theme', 'style'],
  });
}

function createFrame(visual: ChatVisual): HTMLIFrameElement {
  install();
  const frame = document.createElement('iframe');
  const channel = randomUUID();
  frame.className = FRAME;
  frame.title = visual.title;
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.referrerPolicy = 'no-referrer';
  const height = heights.get(visual.id) ?? DEFAULT_HEIGHT;
  states.set(frame, { channel, height, direction: 0, reversals: 0, width: 0 });
  frame.srcdoc = frameDocument(visualHtml(visual), channel);
  return frame;
}

export function createChatVisual(visual: ChatVisual): HTMLElement {
  const figure = document.createElement('figure');
  figure.className = 'chat-visual';
  figure.dataset.visualId = visual.id;
  const frame = createFrame(visual);
  frame.dataset.visualId = visual.id;
  frame.style.height = `${heights.get(visual.id) ?? DEFAULT_HEIGHT}px`;
  const expand = createIconButton({
    icon: 'expand',
    label: `Open full size: ${visual.title}`,
    tooltip: 'Open full size',
    size: 'sm',
    className: 'chat-visual__expand',
    onClick: () => {
      openDialog({ title: visual.title, body: createFrame(visual), size: 'lg', className: 'chat-visual-dialog' });
    },
  });
  figure.append(frame, expand);
  return figure;
}
