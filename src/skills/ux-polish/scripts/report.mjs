// Build an offline review from a trusted local run directory. No app dependencies.
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

const input = process.argv[2];
if (!input?.endsWith('.json')) throw Error('Usage: node report.mjs path/to/run.json');
const root = realpathSync(dirname(input));
const run = JSON.parse(readFileSync(input, 'utf8'));
const ids = new Set();
const counts = new Map(['changed', 'kept', 'audited', 'blocked', 'deferred'].map(s => [s, 0]));

function required(value, field) {
  if (typeof value !== 'string' || !value.trim()) throw Error(`Missing ${field}`);
  return value;
}

function escape(value, field) {
  return required(value, field).replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function list(items, field, render) {
  if (!Array.isArray(items) || !items.length) throw Error(`Expected nonempty ${field}`);
  return items.map(render).join('');
}

function link(value, field) {
  const label = escape(value, field);
  if (!value.startsWith('https://')) return label;
  const url = new URL(value);
  if (url.username || url.password) throw Error(`Remove credentials from ${field}`);
  return `<a href="${escape(url.href)}" rel="noreferrer">${label}</a>`;
}

function image(path, phase, id) {
  required(path, `${id} ${phase} image`);
  if (isAbsolute(path)) throw Error('Expected relative capture path');
  const file = realpathSync(resolve(root, path));
  const rel = relative(root, file);
  if (isAbsolute(rel) || rel.split(sep)[0] === '..') throw Error('Capture outside run folder');
  const bytes = readFileSync(file);
  const format = bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' ? 'png'
    : bytes.subarray(0, 3).toString('hex') === 'ffd8ff' ? 'jpeg'
    : bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP' ? 'webp'
    : null;
  if (!format) throw Error(`${id}: expected PNG, JPEG or WebP`);
  return `<figure><figcaption>${phase}</figcaption>
    <img alt="${id} — ${phase}" src="data:image/${format};base64,${bytes.toString('base64')}"></figure>`;
}

function surface(item) {
  const id = escape(item.id, 'surface id');
  if (ids.has(id)) throw Error(`Duplicate id: ${id}`);
  ids.add(id);
  const state = item.status;
  if (!counts.has(state)) throw Error(`${id}: invalid status`);
  counts.set(state, counts.get(state) + 1);
  const pair = state === 'changed' || state === 'kept';
  if (!pair && item.after) throw Error(`${id}: unexpected after`);
  if (state !== 'changed' && item.changes?.length) throw Error(`${id}: unexpected changes`);
  const changes = state === 'changed' ? list(item.changes, `${id} changes`, change =>
    `<li><strong>${escape(change.what, 'what')}</strong> ${escape(change.why, 'why')}</li>`) : '';
  const before = pair || state === 'audited' || item.before ? image(item.before, 'Before', id) : '';
  const after = pair ? image(item.after, 'After', id) : '';
  return `<article><small>${id} · ${state}</small>
    <h3>${escape(item.name, 'surface name')}</h3><div>${escape(item.context, 'context')}</div>
    <p>${escape(item.observation, 'observation')}</p>
    ${before ? `<div class="pair">${before}${after}</div>` : ''}
    ${changes ? `<h4>What changed and why</h4><ul>${changes}</ul>` : ''}</article>`;
}

function log(label, entries) {
  return `<div><h4>${label}</h4><ul>${list(entries, label, entry => `<li>${escape(entry, label)}</li>`)}</ul></div>`;
}

if (!['single', 'swarm'].includes(run.mode)) throw Error('Expected mode single or swarm');
const title = escape(run.title, 'title');
const sections = list(run.areas, 'areas', (area, i) => `
  <section id="area-${i}"><h2>${escape(area.name, 'area name')}</h2>
    <div>${escape(area.owner, 'owner')} · ${escape(area.base, 'base')} · ${link(area.pr, 'PR or disposition')}</div>
    ${list(area.surfaces, 'surfaces', surface)}
    <footer>${log('Checks', area.checks)}${log('Reviews', area.reviews)}</footer>
  </section>`);
const totals = [...counts].map(([status, count]) => `${count} ${status}`).join(' · ');
const output = input.slice(0, -5) + '.html';
const html = `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'">
<title>${title}</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#faf9f5;color:#23372c;font:1rem/1.55 system-ui,sans-serif;overflow-wrap:anywhere}
main{width:min(92%,84rem);margin:clamp(1rem,5vw,4rem) auto}
a{color:#235941;text-underline-offset:.2em}
header,section{border-top:2px solid;padding:1.5rem 0}
h1,h2{font:normal clamp(2.2rem,5vw,4rem)/1.1 Georgia,serif;letter-spacing:-.03em;margin:.5rem 0}
h2{font-size:2.25rem}
h3{font-size:1.4rem;line-height:1.25;margin:.4rem 0}
h4{margin:1.2rem 0 .25rem}
small,figcaption{font-size:.8rem;font-weight:650;text-transform:uppercase;letter-spacing:.09em;color:#725132}
nav{display:flex;flex-wrap:wrap;gap:.5rem 1.5rem}
article{border-top:1px solid #cad1c8;margin-top:1.5rem;padding-top:1.5rem}
.pair,footer{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:1.25rem}
figure{margin:0;min-width:0}
img{display:block;max-width:100%;height:auto;border:1px solid #cad1c8;margin-top:.5rem}
ul{margin:.25rem 0;padding-left:1.25rem}
li+li{margin-top:.4rem}
@media(max-width:48rem){.pair,footer{grid-template-columns:1fr}}
@media print{figure,li{break-inside:avoid}h2,h3,h4{break-after:avoid}}
</style>
<main><header><small>UX review · ${run.mode}</small><h1>${title}</h1>
<div>${escape(run.scope, 'scope')} · ${link(run.tracker, 'tracker')}</div>
<p><strong>${ids.size} checkpoints</strong> · ${totals}</p>
<nav aria-label="Areas">${run.areas.map((area, i) => `<a href="#area-${i}">${escape(area.name)}</a>`).join('')}</nav>
</header>${sections}</main></html>`;
writeFileSync(output, html, { flag: 'wx' });
console.log(`${output}: ${totals}`);
