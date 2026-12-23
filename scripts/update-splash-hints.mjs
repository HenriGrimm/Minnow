#!/usr/bin/env node
/**
 * Regenerate `server/models/splash/preinstall-families.json` from a Splash release.
 *
 *   node scripts/update-splash-hints.mjs /path/to/unpacked/splash-1.9.1-arm64-macos26
 *
 * Before Splash is installed, Minnow cannot ask it about a model. These header
 * shapes let Discover say what to expect and show the sizes. They are read from
 * the models the release itself suggests, and they decide nothing: once the
 * runtime is installed its own checks answer, before any weights download.
 */

import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { askSplash } from '../server/models/splash/runtime.js';
import { configShape, ggufShape } from '../server/models/splash/hints.js';
import { readHubGgufMetadata } from '../server/models/hf-gguf-meta.js';
import { listRepoFiles } from '../server/models/hf-client.js';

const root = path.resolve(process.argv[2] ?? '');
const suggested = (await fsp.readFile(path.join(root, 'install', 'suggested-models.tsv'), 'utf8'))
  .split('\n').filter((line) => line && !line.startsWith('#')).map((line) => line.split('\t')[0]);
const contract = await askSplash({ op: 'contract' }, { root });

const families = {};
for (const id of suggested) {
  const [repo, variant] = id.split(':');
  const listed = (await listRepoFiles(repo, { recursive: true })).map((file) => file.path);
  let shape;
  let files;
  if (variant) {
    const wanted = listed.filter((file) => file.endsWith('.gguf') && !/mmproj|dflash|imatrix/i.test(file) && file.includes(variant));
    files = wanted.filter((file) => /-00001-of-\d+\.gguf$/.test(file)).slice(0, 1);
    if (files.length) files = wanted.filter((file) => file.startsWith(files[0].replace(/-00001-of-\d+\.gguf$/, '-')));
    else files = wanted.slice(0, 1);
    shape = { format: 'gguf', ...ggufShape(await readHubGgufMetadata(repo, files[0])) };
  } else {
    const res = await fetch(`https://huggingface.co/${repo}/resolve/main/config.json`);
    shape = { format: 'mlx', ...configShape(await res.json()) };
  }
  const answer = await askSplash({ op: 'inspect', repo, ...(files ? { files } : {}) }, { root, timeoutMs: 120_000 });
  if (!answer.supported) { console.warn(`${id}: ${answer.reason}`); continue; }
  const family = families[answer.family] ??= {
    draftRepo: contract.families[answer.family].draft_repo,
    vision: contract.families[answer.family].vision,
    shapes: [],
  };
  if (!family.shapes.some((known) => JSON.stringify(known) === JSON.stringify(shape))) family.shapes.push(shape);
  console.log(`${id} → ${answer.family} ${JSON.stringify(shape)}`);
}

const out = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server', 'models', 'splash', 'preinstall-families.json');
await fsp.writeFile(out, `${JSON.stringify({ splashVersion: contract.version, families }, null, 2)}\n`);
console.log(`Wrote ${path.relative(process.cwd(), out)}`);
