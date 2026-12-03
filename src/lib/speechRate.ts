export const TTS_RATES = [0.8, 1, 1.15, 1.25, 1.5, 2, 3];

export function speechRate(rate: number) {
  return Number.isFinite(rate) && rate > 0 ? Math.max(0.5, Math.min(3, rate)) : 1;
}

export function speechRates(protocol: string, rate: number) {
  const playback = speechRate(rate);
  const synthesis = playback >= 2 || protocol === "deepseek" || protocol === "qwen" ? 1 : playback;
  return { synthesis, playback: playback / synthesis };
}
