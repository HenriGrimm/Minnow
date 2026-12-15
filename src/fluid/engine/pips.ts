/** The live strip's pips: moments Fluid noticed, merged the way keyframes merge. */

import type { FluidPip } from '../types';
import { PIP_MERGE_MS } from './constants';

/** Merges moments within 700 ms of the first in a run into one pip with every reason. */
export function mergePips(moments: FluidPip[], mergeMs = PIP_MERGE_MS): FluidPip[] {
  const sorted = moments.filter(m => Number.isFinite(m.t)).sort((a, b) => a.t - b.t);
  const out: FluidPip[] = [];
  for (const moment of sorted) {
    const last = out[out.length - 1];
    if (last && moment.t - last.t <= mergeMs) {
      for (const reason of moment.reasons) if (!last.reasons.includes(reason)) last.reasons.push(reason);
      continue;
    }
    out.push({ t: moment.t, reasons: [...moment.reasons] });
  }
  return out;
}
