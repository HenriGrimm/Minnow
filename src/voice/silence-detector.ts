/**
 * Microphone level readout for meters (the Fluid recorder's speech bursts).
 */

/** Average frequency energy on the 0–255 scale used by composer mic UI. */
export function readAudioLevel(analyser: AnalyserNode): number {
  const samples = new Uint8Array(analyser.frequencyBinCount);
  analyser.getByteFrequencyData(samples);
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) {
    sum += samples[i]!;
  }
  return sum / samples.length;
}

/** Level above which the meter counts as speech (0–255 scale). */
export const DEFAULT_SPEECH_THRESHOLD = 5;
