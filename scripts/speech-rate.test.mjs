import assert from "node:assert/strict";
import test from "node:test";
import { PLAYBACK_RATES, synthesisRate } from "../src/lib/playbackRates.ts";

test("podcast and reading speeds include 2× and 3×", () => {
  assert.ok(PLAYBACK_RATES.includes(2));
  assert.ok(PLAYBACK_RATES.includes(3));
});

test("3× reading respects each service's synthesis limit", () => {
  for (const protocol of ["edge", "doubao", "openai", "minimax"]) {
    assert.equal(synthesisRate(protocol, 3), 2);
  }
  assert.equal(synthesisRate("elevenlabs", 3), 1.2);
  for (const protocol of ["deepseek", "qwen", "mimo"]) {
    assert.equal(synthesisRate(protocol, 3), 1);
  }
});

test("normal and slower reading keep a valid playback multiplier", () => {
  for (const protocol of ["edge", "doubao", "openai", "minimax", "elevenlabs", "deepseek", "qwen", "mimo"]) {
    for (const requested of PLAYBACK_RATES) {
      const native = synthesisRate(protocol, requested);
      const playback = requested / native;
      assert.ok(native >= 0.5 && native <= 2);
      assert.ok(playback > 0 && playback <= 3);
      assert.ok(Math.abs(native * playback - requested) < 0.000001);
    }
  }
});
