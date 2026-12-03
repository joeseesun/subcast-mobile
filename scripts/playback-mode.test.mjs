import assert from "node:assert/strict";
import test from "node:test";
import { canPlayEpisodeAudio, episodeForPlayback } from "../src/lib/playbackMode.ts";

const yt = Object.freeze({ id: "example", videoId: "yt", title: "Example", progress: 125 });
const rss = Object.freeze({ id: "rss", audioUrl: "https://example.com/ep.mp3", progress: 27 });
test("global audio preference selects a separate route without mutating history", () => {
  const input = episodeForPlayback(yt, "audio", false, true);
  assert.equal(input.videoId, undefined);
  assert.equal(input.audioOnlyVideoId, "yt");
  assert.equal(input.progress, 125);
  assert.equal(yt.videoId, "yt");
});
test("explicit video works even if the episode has a saved audio track", () => {
  assert.equal(episodeForPlayback(yt, "video", true, true), yt);
});
test("RSS does not change; a video with its own podcast audio keeps that source", () => {
  assert.equal(episodeForPlayback(rss, "audio", false, true), rss);
  const hybrid = { ...yt, audioUrl: rss.audioUrl };
  assert.equal(episodeForPlayback(hybrid, "audio", false, true).audioUrl, rss.audioUrl);
});
test("store builds use existing audio only and do not attempt YouTube extraction", () => {
  assert.equal(canPlayEpisodeAudio(yt, false, false), false);
  assert.equal(episodeForPlayback(yt, "audio", false, false), yt);
  assert.equal(episodeForPlayback(yt, "audio", true, false).videoId, undefined);
  assert.equal(episodeForPlayback(yt, "audio", true, false).audioOnlyVideoId, undefined);
});
test("the manual video choice is identifiable even when publisher audio appears later", () => {
  const chosen = episodeForPlayback(yt, "video", false, false, true);
  assert.equal(chosen.explicitVideo, true);
  assert.equal(chosen.videoId, yt.videoId);
  assert.equal(chosen.progress, yt.progress);
  assert.equal(yt.explicitVideo, undefined);
});
