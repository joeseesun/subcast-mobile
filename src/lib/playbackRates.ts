export const PLAYBACK_RATES = [0.8, 1, 1.15, 1.25, 1.5, 1.75, 2, 2.5, 3];

export function synthesisRate(protocol: string, requested: number): number {
  if (["deepseek", "qwen", "mimo"].includes(protocol)) return 1;
  if (protocol === "elevenlabs") return Math.max(0.7, Math.min(1.2, requested));
  return Math.max(0.5, Math.min(2, requested));
}
