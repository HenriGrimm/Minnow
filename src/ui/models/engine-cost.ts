import type { EngineResolution } from '../../models/engines';
import { ENGINE_LABELS } from '../../models/engine-ids.mjs';
import { el } from './dom';

export interface CostRow {
  label: string;
  value: string;
  total?: boolean;
}

/** Sizes, one per line, with the total set apart. Used before anything is downloaded. */
export function costList(rows: CostRow[]): HTMLElement {
  const list = el('dl', 'models-cost');
  for (const row of rows) {
    const line = el('div', `models-cost__row${row.total ? ' models-cost__row--total' : ''}`);
    line.append(el('dt', undefined, row.label), el('dd', undefined, row.value));
    list.appendChild(line);
  }
  return list;
}

/** What a model card says about its engine: a benefit for Splash, a plain name for the rest. */
export function engineSummary(resolution: EngineResolution | undefined): string | null {
  if (!resolution?.engine) return null;
  if (resolution.engine === 'splash') return 'Accelerated with Splash';
  return `Runs with ${ENGINE_LABELS[resolution.engine]}`;
}
