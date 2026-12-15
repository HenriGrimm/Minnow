/**
 * The pill, region picker and region outline are tiny self-contained pages
 * loaded as data URLs: no preload, no Node, no app bundle. They talk back by
 * changing `location.hash` (main reads `did-navigate-in-page`), and main pushes
 * state with `executeJavaScript`. Pure string builders, so they test without
 * a shell.
 */

import type { FluidRectLike } from './fluid-geometry.js';

export interface FluidPillTheme {
  bg: string;
  fg: string;
  muted: string;
  accent: string;
  danger: string;
  border: string;
  font: string;
  mono: string;
}

/** Used only when the renderer sent nothing usable. */
const FALLBACK_THEME: FluidPillTheme = {
  bg: 'Canvas',
  fg: 'CanvasText',
  muted: 'GrayText',
  accent: 'Highlight',
  danger: 'red',
  border: 'GrayText',
  font: 'system-ui, sans-serif',
  mono: 'ui-monospace, monospace',
};

/**
 * Accept a CSS colour or font-family value from the renderer, or fall back.
 * Anything that could close the declaration or the style element is refused.
 */
export function sanitizeCssValue(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 200) return fallback;
  if (/[<>{};\\@]/.test(trimmed) || /url\s*\(/i.test(trimmed) || /expression\s*\(/i.test(trimmed)) return fallback;
  return trimmed;
}

export function sanitizePillTheme(theme: unknown): FluidPillTheme {
  const source = theme && typeof theme === 'object' ? theme as Record<string, unknown> : {};
  const out = { ...FALLBACK_THEME };
  for (const key of Object.keys(FALLBACK_THEME) as (keyof FluidPillTheme)[]) {
    out[key] = sanitizeCssValue(source[key], FALLBACK_THEME[key]);
  }
  return out;
}

export function htmlDataUrl(html: string): string {
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

const CSP = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">`;

// ── Pill ─────────────────────────────────────────────────────────────────────

export type FluidPillCommand = 'pause' | 'resume' | 'stop' | 'stop-send';

export const FLUID_PILL_SIZE = { width: 360, height: 44 } as const;

export interface FluidPillState {
  elapsedMs: number;
  paused: boolean;
  level: number;
}

/** `m:ss`, or `h:mm:ss` past an hour. */
export function formatPillTime(ms: number): string {
  const total = Math.max(0, Math.floor((Number.isFinite(ms) ? ms : 0) / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

export function renderPillHtml(theme: FluidPillTheme): string {
  const t = theme;
  return `<!doctype html><html><head><meta charset="utf-8">${CSP}<title>Fluid recording</title><style>
:root{color-scheme:light dark}
*{box-sizing:border-box}
html,body{margin:0;height:100%;background:transparent;overflow:hidden;user-select:none}
.pill{display:flex;align-items:center;gap:10px;height:${FLUID_PILL_SIZE.height}px;padding:0 6px 0 14px;
  background:${t.bg};color:${t.fg};border:1px solid ${t.border};border-radius:999px;
  font:500 12px/1 ${t.font};-webkit-app-region:drag}
.dot{width:8px;height:8px;border-radius:50%;background:${t.danger};flex:none;animation:beat 1.4s ease-in-out infinite}
.paused .dot{background:${t.muted};animation:none}
@keyframes beat{50%{opacity:.35}}
.time{font:500 12px/1 ${t.mono};font-variant-numeric:tabular-nums;min-width:38px}
.meter{display:flex;align-items:center;gap:2px;height:16px;flex:none}
.meter i{display:block;width:3px;height:3px;border-radius:2px;background:${t.accent};transition:height 90ms ease-out}
.paused .meter i{background:${t.muted}}
.state{color:${t.muted};min-width:0;flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
button{-webkit-app-region:no-drag;font:500 12px/1 ${t.font};color:${t.fg};background:transparent;
  border:1px solid ${t.border};border-radius:999px;height:28px;padding:0 11px;cursor:pointer;flex:none}
button:hover{border-color:${t.fg}}
button.primary{background:${t.accent};border-color:${t.accent};color:${t.bg}}
@media (prefers-reduced-motion: reduce){.dot{animation:none}.meter i{transition:none}}
</style></head><body>
<div class="pill" id="pill" role="toolbar" aria-label="Recording">
  <span class="dot" aria-hidden="true"></span>
  <span class="time" id="time">0:00</span>
  <span class="meter" id="meter" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></span>
  <span class="state" id="state">Recording</span>
  <button type="button" id="pause">Pause</button>
  <button type="button" id="stop">Stop</button>
  <button type="button" id="send" class="primary">Stop and send</button>
</div>
<script>
(function(){
  var n = 0, paused = false;
  function send(cmd){ n += 1; location.hash = cmd + '.' + n; }
  document.getElementById('pause').addEventListener('click', function(){ send(paused ? 'resume' : 'pause'); });
  document.getElementById('stop').addEventListener('click', function(){ send('stop'); });
  document.getElementById('send').addEventListener('click', function(){ send('stop-send'); });
  var bars = Array.prototype.slice.call(document.querySelectorAll('#meter i'));
  var shape = [0.55, 0.8, 1, 0.8, 0.55];
  window.__fluidPill = function(state){
    paused = !!state.paused;
    document.getElementById('pill').classList.toggle('paused', paused);
    document.getElementById('time').textContent = state.time;
    document.getElementById('state').textContent = paused ? 'Paused' : 'Recording';
    document.getElementById('pause').textContent = paused ? 'Resume' : 'Pause';
    var level = paused ? 0 : Math.max(0, Math.min(1, Number(state.level) || 0));
    bars.forEach(function(bar, i){ bar.style.height = Math.max(3, Math.round(16 * level * shape[i])) + 'px'; });
  };
})();
</script></body></html>`;
}

/** The script main runs to push one state into the pill. */
export function pillUpdateScript(state: FluidPillState): string {
  const payload = {
    time: formatPillTime(state.elapsedMs),
    paused: Boolean(state.paused),
    level: Number.isFinite(state.level) ? Math.max(0, Math.min(1, state.level)) : 0,
  };
  return `window.__fluidPill && window.__fluidPill(${JSON.stringify(payload)})`;
}

/** `#pause.3` → `pause`. Anything else is ignored. */
export function parsePillCommand(url: string): FluidPillCommand | null {
  const hash = hashOf(url);
  const command = hash.split('.', 1)[0];
  return command === 'pause' || command === 'resume' || command === 'stop' || command === 'stop-send' ? command : null;
}

function hashOf(url: string): string {
  const index = typeof url === 'string' ? url.indexOf('#') : -1;
  return index >= 0 ? url.slice(index + 1) : '';
}

// ── Region picker ────────────────────────────────────────────────────────────

export function renderRegionPickerHtml(): string {
  return `<!doctype html><html><head><meta charset="utf-8">${CSP}<title>Select a region</title><style>
*{box-sizing:border-box}
html,body{margin:0;width:100%;height:100%;overflow:hidden;cursor:crosshair;user-select:none;background:transparent}
.dim{position:fixed;inset:0;background:rgba(0,0,0,.32)}
.dragging .dim{display:none}
.box{position:fixed;display:none;border:1px solid rgba(255,255,255,.95);box-shadow:0 0 0 100vmax rgba(0,0,0,.32)}
.dragging .box{display:block}
.size{position:absolute;right:0;bottom:-24px;font:500 11px/18px ui-monospace,monospace;color:rgba(255,255,255,.95);
  background:rgba(0,0,0,.6);padding:0 6px;border-radius:4px;white-space:nowrap}
.hint{position:fixed;top:24px;left:50%;transform:translateX(-50%);font:500 13px/1 system-ui,sans-serif;color:rgba(255,255,255,.95);
  background:rgba(0,0,0,.6);padding:9px 12px;border-radius:999px;pointer-events:none}
.dragging .hint{display:none}
</style></head><body>
<div class="dim"></div><div class="box" id="box"><span class="size" id="size"></span></div>
<div class="hint">Drag to select a region. Esc cancels.</div>
<script>
(function(){
  var start = null, box = document.getElementById('box'), size = document.getElementById('size');
  function rect(e){
    var x0 = Math.min(start.x, e.clientX), y0 = Math.min(start.y, e.clientY);
    return { x: x0, y: y0, w: Math.abs(e.clientX - start.x), h: Math.abs(e.clientY - start.y) };
  }
  window.addEventListener('mousedown', function(e){
    if (e.button !== 0) { location.hash = 'cancel'; return; }
    start = { x: e.clientX, y: e.clientY };
    document.body.classList.add('dragging');
    box.style.left = start.x + 'px'; box.style.top = start.y + 'px'; box.style.width = '0px'; box.style.height = '0px';
  });
  window.addEventListener('mousemove', function(e){
    if (!start) return;
    var r = rect(e);
    box.style.left = r.x + 'px'; box.style.top = r.y + 'px'; box.style.width = r.w + 'px'; box.style.height = r.h + 'px';
    var scale = window.devicePixelRatio || 1;
    size.textContent = Math.round(r.w * scale) + ' \\u00d7 ' + Math.round(r.h * scale);
  });
  window.addEventListener('mouseup', function(e){
    if (!start) return;
    var a = start; start = null;
    location.hash = 'rect=' + [a.x, a.y, e.clientX, e.clientY].map(Math.round).join(',');
    document.body.classList.remove('dragging');
  });
  window.addEventListener('keydown', function(e){ if (e.key === 'Escape') location.hash = 'cancel'; });
  window.addEventListener('contextmenu', function(e){ e.preventDefault(); location.hash = 'cancel'; });
})();
</script></body></html>`;
}

export type FluidRegionPickerMessage =
  | { kind: 'cancel' }
  | { kind: 'drag'; start: { x: number; y: number }; end: { x: number; y: number } };

/** `#rect=x0,y0,x1,y1` (window DIP) or `#cancel`. */
export function parseRegionPickerMessage(url: string): FluidRegionPickerMessage | null {
  const hash = hashOf(url);
  if (hash === 'cancel') return { kind: 'cancel' };
  const match = /^rect=(-?\d+),(-?\d+),(-?\d+),(-?\d+)$/.exec(hash);
  if (!match) return null;
  const [x0, y0, x1, y1] = match.slice(1).map(Number) as [number, number, number, number];
  return { kind: 'drag', start: { x: x0, y: y0 }, end: { x: x1, y: y1 } };
}

// ── Region outline ───────────────────────────────────────────────────────────

export const FLUID_OUTLINE_STROKE = 2;

export function renderOutlineHtml(accent: string): string {
  const color = sanitizeCssValue(accent, FALLBACK_THEME.accent);
  return `<!doctype html><html><head><meta charset="utf-8">${CSP}<style>
html,body{margin:0;width:100%;height:100%;background:transparent;overflow:hidden;pointer-events:none}
.o{position:fixed;inset:0;border:${FLUID_OUTLINE_STROKE}px solid ${color};border-radius:3px}
</style></head><body><div class="o"></div></body></html>`;
}

export type { FluidRectLike };
