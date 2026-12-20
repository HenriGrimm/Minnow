import path from 'node:path';
import { parseSplitGgufFilename } from './split-gguf.js';

export function isProjector(file) {
  return /mmproj.*\.gguf$/i.test(path.posix.basename(file));
}

const PRECISIONS = ['f16', 'fp16', 'bf16', 'f32', 'fp32', 'q8_0'];
const QUANT = /(?:^|[-_.])(?:ud-)?(b?fp?16|fp?32|i?q\d+(?:_[a-z0-9]+)*)$/i;

function modelName(file) {
  const stem = parseSplitGgufFilename(file)?.prefix ?? path.posix.basename(file).replace(/\.gguf$/i, '');
  // Some publishers use the generic llama.cpp conversion name mmproj-model-f16.
  if (/^mmproj[-_.]model$/i.test(stem.replace(QUANT, ''))) return '';
  return stem.replace(/mmproj/i, '').replace(/[-_.]+$/, '').replace(QUANT, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

/**
 * A projector can be shared across quants. Search the weights' directory and its
 * ancestors (including dedicated projector folders), never another model's tree.
 * Prefer a model-specific match, then F16 as in llama.cpp launch settings.
 */
export function matchingProjector(model, paths) {
  const name = modelName(model);
  const dir = path.posix.dirname(model);
  const matches = [];
  for (const file of paths) {
    if (!isProjector(file) || parseSplitGgufFilename(file)) continue;
    const folder = path.posix.dirname(file);
    const scope = /^(?:mmproj|projectors?)$/i.test(path.posix.basename(folder))
      ? path.posix.dirname(folder) : folder;
    if (scope !== '.' && scope !== dir && !dir.startsWith(scope + '/')) continue;
    const target = modelName(file);
    if (target && !`-${name}-`.includes(`-${target}-`)) continue;
    const quant = path.posix.basename(file, path.posix.extname(file)).match(QUANT)?.[1]?.toLowerCase();
    const index = PRECISIONS.indexOf(quant);
    matches.push({
      file, depth: scope === '.' ? 0 : scope.split('/').length,
      specificity: target.length, rank: index < 0 ? PRECISIONS.length : index,
    });
  }
  matches.sort((a, b) => b.depth - a.depth || b.specificity - a.specificity ||
    a.rank - b.rank || a.file.localeCompare(b.file));
  return matches[0]?.file ?? null;
}
