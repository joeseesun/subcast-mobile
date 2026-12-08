// A real Chromium layout check, with Android-sized touch viewports and mocked Tauri IPC.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { createServer } from "vite";

const server = await createServer({ server: { host: "127.0.0.1", port: 0 } });
let browser;
try {
  await server.listen();
  const { port } = server.httpServer.address();
  const base = `http://127.0.0.1:${port}`;
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });

  for (const { width, height, top, bottom, section, finalSwitch, webdav, imeBottom } of [
    { width: 393, height: 600, top: 24, bottom: 24, section: "通用", finalSwitch: "匿名分享我生成的字幕、译文和导读" },
    { width: 393, height: 851, top: 24, bottom: 24, section: "跨设备同步", webdav: true, imeBottom: 320 },
    { width: 360, height: 400, top: 24, bottom: 20, section: "播放", finalSwitch: "自动连播" },
    { width: 760, height: 340, top: 0, bottom: 16, section: "播放", finalSwitch: "自动连播" },
  ]) {
    const context = await browser.newContext({ viewport: { width, height }, locale: "zh-CN", isMobile: true, hasTouch: true });
    try {
      await context.route("**/*", (route) => route.request().url().startsWith(`${base}/`) ? route.continue() : route.abort());
      await context.addInitScript(() => {
        Object.defineProperty(navigator, "platform", { value: "Linux armv8l" });
        window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
        let callback = 0;
        window.__TAURI_INTERNALS__ = {
          metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
          transformCallback: () => ++callback,
          unregisterCallback() {},
          convertFileSrc: (value) => value,
          invoke: async (cmd) => {
            switch (cmd) {
              case "get_settings": return { onboarded: true, uiLang: "zh-CN" };
              case "refresh_all": return { newEpisodes: 0, skipped: true };
              case "plugin:event|listen": return 1;
              case "list_shows":
              case "list_episodes":
              case "recent_episodes":
              case "list_downloads": return [];
              default: return null;
            }
          },
        };
      });
      const page = await context.newPage();
      await page.goto(base);
      await page.waitForFunction(() => window.__store?.getState().ready);
      await page.addStyleTag({ content: `:root { --safe-top: ${top}px; --safe-bottom: ${bottom}px; --ime-bottom: ${imeBottom ?? 0}px; }` });
      await page.evaluate(() => window.__store.getState().openSettings());
      await page.getByRole("button", { name: section, exact: true }).tap();
      const dialog = page.getByRole("dialog", { name: section, exact: true });
      await dialog.waitFor();
      if (webdav) {
        await dialog.getByRole("button", { name: /WebDAV/ }).tap();
        await dialog.getByRole("button", { name: "坚果云", exact: true }).tap();
      }
      const header = dialog.locator(".modal-head");
      const body = dialog.locator(".modal-body");
      const measurements = await body.evaluate((el) => ({ top: el.scrollTop, room: el.scrollHeight - el.clientHeight }));
      assert.equal(measurements.top, 0);
      assert.ok(measurements.room > 0, `${section} must scroll at ${width}×${height}`);
      const before = await header.boundingBox();
      assert.ok(before.y >= top, "header respects the safe area");
      const viewport = await dialog.boundingBox();
      assert.ok(viewport.y + viewport.height <= height + 1, "dialog stays within the screen");
      // Input, not an assignment to scrollTop: exercises the actual hit-tested scroll container.
      const bounds = await body.boundingBox();
      const x = Math.round(bounds.x + bounds.width / 2);
      const y = Math.round(bounds.y + bounds.height * 0.75);
      const cdp = await context.newCDPSession(page);
      await cdp.send("Input.synthesizeScrollGesture", {
        x, y, yDistance: -Math.min(180, Math.round(bounds.height / 2)), speed: 500, gestureSourceType: "touch",
      });
      await body.evaluate((el) => new Promise((resolve, reject) => {
        if (el.scrollTop > 0) return resolve();
        const timeout = setTimeout(() => reject(new Error("vertical touch gesture did not scroll settings")), 1500);
        el.addEventListener("scroll", () => { clearTimeout(timeout); resolve(); }, { once: true });
      }));
      await body.evaluate((el) => el.scrollTo(0, el.scrollHeight));
      assert.equal(await body.evaluate((el) => el.scrollTop), measurements.room, "the last row is reachable");
      if (webdav) {
        const visibleBottom = height - (imeBottom ?? 0);
        const lastSwitch = await dialog.getByRole("switch", { name: "同时同步当前选用的模型", exact: true }).boundingBox();
        assert.ok(lastSwitch && lastSwitch.y >= before.y + before.height - 1 && lastSwitch.y + lastSwitch.height <= visibleBottom + 1, "last sync switch stays reachable above the Android IME keyboard");
        const syncBtnLoc = dialog.getByRole("button", { name: "立即同步", exact: true });
        await syncBtnLoc.scrollIntoViewIfNeeded();
        const syncBtn = await syncBtnLoc.boundingBox();
        assert.ok(syncBtn && syncBtn.y >= before.y + before.height - 1 && syncBtn.y + syncBtn.height <= visibleBottom + 1, "WebDAV sync button stays reachable above the Android IME keyboard");
      } else {
        const last = await dialog.getByRole("switch", { name: finalSwitch, exact: true }).boundingBox();
        assert.ok(last.y >= before.y + before.height && last.y + last.height <= height, "the last switch is visible");
      }
      assert.deepEqual(await header.boundingBox(), before, "navigation stays still while scrolling");
      await dialog.getByRole("button", { name: "完成", exact: true }).tap();
      await dialog.waitFor({ state: "hidden" });
      console.log(`PASS: ${section}, ${width}×${height}, insets ${top}/${bottom}`);
    } finally {
      await context.close();
    }
  }
} finally {
  await browser?.close();
  await server.close();
}
