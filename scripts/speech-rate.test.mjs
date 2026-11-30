import assert from "node:assert/strict";
import test from "node:test";
import { speechRate, speechRates, TTS_RATES } from "../src/lib/speechRate.ts";

test("2× and 3× use the playback clock for each voice protocol", () => {
  for (const rate of [2, 3]) {
    assert.ok(TTS_RATES.includes(rate));
    for (const protocol of ["edge", "system", "doubao", "mimo", "openai", "qwen", "minimax", "elevenlabs", "deepseek"]) {
      assert.deepEqual(speechRates(protocol, rate), { synthesis: 1, playback: rate }, protocol);
    }
  }
});

test("existing speech settings retain provider pacing and handle missing rates", () => {
  assert.deepEqual(speechRates("mimo", 1.25), { synthesis: 1.25, playback: 1 });
  assert.deepEqual(speechRates("deepseek", 1.25), { synthesis: 1, playback: 1.25 });
  assert.deepEqual(speechRates("qwen", 1.25), { synthesis: 1, playback: 1.25 });
  assert.equal(speechRate(0), 1);
  assert.equal(speechRate(1), 1);
  assert.equal(speechRate(Infinity), 1);
});
