// Chromium checks the UI and real HTML audio; only Tauri and the media origin are mocked.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { createServer } from "vite";

const rate = 8000;
const fixture = Buffer.alloc(44 + 120 * rate);
fixture.write("RIFF"); fixture.writeUInt32LE(fixture.length - 8, 4); fixture.write("WAVEfmt ", 8);
fixture.writeUInt32LE(16, 16); fixture.writeUInt16LE(1, 20); fixture.writeUInt16LE(1, 22);
fixture.writeUInt32LE(rate, 24); fixture.writeUInt32LE(rate, 28); fixture.writeUInt16LE(1, 32);
fixture.writeUInt16LE(8, 34); fixture.write("data", 36); fixture.writeUInt32LE(fixture.length - 44, 40);
fixture.fill(128, 44);
const server = await createServer({
  server: { host: "127.0.0.1", port: 0 },
  plugins: [{
    name: "fixture-audio", configureServer({ middlewares }) {
      middlewares.use("/fixture.wav", (req, res) => {
        const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
        const first = range ? Number(range[1]) : 0;
        const last = range?.[2] ? Math.min(Number(range[2]), fixture.length - 1) : fixture.length - 1;
        const data = fixture.subarray(first, last + 1);
        res.writeHead(range ? 206 : 200, {
          "Content-Type": "audio/wav", "Content-Length": data.length, "Accept-Ranges": "bytes",
          ...(range && { "Content-Range": `bytes ${first}-${last}/${fixture.length}` }),
        });
        res.end(data);
      });
      middlewares.use("/stall.wav", () => {});
    },
  }],
});
let browser;
let page;
try {
  await server.listen();
  const base = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  const context = await browser.newContext({ viewport: { width: 393, height: 851 }, isMobile: true, hasTouch: true });
  await context.route("**/*", (route) => route.request().url().startsWith(`${base}/`) ? route.continue() : route.abort());
  await context.addInitScript(() => {
    Object.defineProperty(navigator, "platform", { value: "Linux armv8l" });
    const episodes = Object.fromEntries(["example", "stall"].map(id => [id, {
      id, videoId: id, guid: id, title: id, showId: "single", progress: 12, duration: 120, hasTranscript: false,
    }]));
    let callback = 0;
    window.__audioRequests = [];
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
      transformCallback: () => ++callback, unregisterCallback() {}, convertFileSrc: value => value,
      invoke: async (cmd, args) => {
        switch (cmd) {
          case "get_settings": return JSON.parse(localStorage.testSettings ?? '{"onboarded":true,"uiLang":"zh-CN"}');
          case "set_settings": localStorage.testSettings = JSON.stringify(args.settings); return null;
          case "get_episode": return episodes[args.id];
          case "youtube_stream":
            if (args.mode !== "audio") return null;
            window.__audioRequests.push(args.videoId);
            return { url: args.videoId === "stall" ? "/stall.wav" : "/fixture.wav", kind: "mp4" };
          case "refresh_all": return { newEpisodes: 0, skipped: true };
          case "plugin:event|listen": return 1;
          case "list_shows": case "list_episodes": case "recent_episodes": case "list_downloads": return [];
          default: return null;
        }
      },
    };
  });
  page = await context.newPage();
  page.setDefaultTimeout(8000);
  await page.goto(base);
  await page.waitForFunction(() => window.__store?.getState().ready);
  await page.evaluate(() => window.__store.getState().openSettings());
  await page.getByRole("button", { name: "播放", exact: true }).tap();
  const dialog = page.getByRole("dialog", { name: "播放", exact: true });
  await dialog.getByRole("switch", { name: "默认仅音频" }).tap();
  await page.waitForFunction(() => JSON.parse(localStorage.testSettings).audioOnlyByDefault);
  await page.reload();
  await page.waitForFunction(() => window.__store?.getState().settings.audioOnlyByDefault);
  const open = (id) => page.evaluate(id => window.__store.getState().go({ kind: "episode", id }), id);
  const playButton = () => page.locator(".controls-slot .play-btn");
  await open("example");
  await playButton().tap();
  await page.waitForFunction(() => {
    const audio = document.querySelector("audio[src='/fixture.wav']");
    return audio && !audio.paused && audio.currentTime >= 12;
  });
  await page.evaluate(async () => {
    window.__originalAudio = document.querySelector("audio[src='/fixture.wav']");
    const store = window.__store;
    store.setState({ current: { ...store.getState().current, audioUrl: "/fixture.wav?publisher" } });
    const { useOffline } = await import("/src/lib/offline.ts");
    useOffline.setState({ saved: { example: { path: "/fixture.wav?saved" } } });
  });
  await page.waitForFunction(() => document.querySelector("audio[src='/fixture.wav']") === window.__originalAudio
    && !window.__originalAudio.paused && window.__originalAudio.currentTime > 12.3);
  assert.deepEqual(await page.evaluate(() => window.__audioRequests), ["example"]);
  await playButton().tap();
  const before = await page.evaluate(() => window.__store.getState().time);
  await page.getByRole("button", { name: "切换播放方式" }).tap();
  await page.getByRole("dialog", { name: "播放方式" }).getByText("视频", { exact: true }).tap();
  await page.waitForFunction(() => window.__store.getState().current?.videoId === "example");
  const after = await page.evaluate(() => {
    const s = window.__store.getState();
    return { time: s.time, playing: s.playing, setting: s.settings.audioOnlyByDefault };
  });
  assert.ok(after.time >= before && after.time - before < 2);
  assert.equal(after.playing, false);
  assert.equal(after.setting, true);

  await page.clock.install();
  await open("stall");
  await playButton().tap();
  await page.locator("audio[src='/stall.wav']").waitFor({ state: "attached" });
  await page.clock.fastForward(31_000);
  await page.waitForFunction(() => !window.__store.getState().loadingSince
    && window.__store.getState().toast?.includes("可以切回视频"));
  console.log("PASS: persisted preference, real audio, late sources do not interrupt, paused video switch, stall recovery");
  await context.close();
} catch (error) {
  if (page) console.error(await page.evaluate(() => {
    const state = window.__store?.getState();
    const media = document.querySelector("audio");
    return { episode: state?.current?.id, pending: state?.playWhenReady, playing: state?.playing, loading: state?.loadingSince,
      toast: state?.toast, requests: window.__audioRequests, media: media && { time: media.currentTime,
        error: media.error?.message, ready: media.readyState, paused: media.paused } };
  }).catch(() => null));
  throw error;
} finally {
  await browser?.close();
  await server.close();
}
