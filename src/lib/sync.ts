// Cross-device sync state & auto-sync scheduler for E2EE Cloud Sync, iCloud Drive, and WebDAV.
import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import { api, errorText, setBlobMutatedHook, setKeyMutatedHook, setTranscriptMutatedHook, type BackendSyncSummary, type SyncReport, type SyncStatus } from "./api";
import { IS_MAC, setLang, t, tr } from "./i18n";
import { loadFavorites } from "./library";
import { loadNotes } from "./notes";
import { loadSettings } from "./settings";
import { setSettingsMutatedHook, useStore } from "../store";

interface SyncState {
  busy: "cloud" | "icloud" | "webdav" | "all" | null;
  status: SyncStatus | null;
  refreshStatus: () => Promise<SyncStatus | null>;
  run: (target?: "cloud" | "icloud" | "webdav", opts?: { quiet?: boolean }) => Promise<SyncReport | null>;
}

const SYNCED_BLOBS = new Set([
  "summary",
  "summary-from",
  "summary-model",
  "summary-lang",
  "deep-read",
  "article",
  "article-from",
  "article-lang",
  "article-model",
  "chat",
  "chat-archive",
  "ai-chapters",
  "chapters-from",
  "ai-quotes",
  "highlights",
  "notes-zh",
  "zh",
  "zh-tier",
  "favorites",
  "notes",
]);

let autoTimer = 0;
let lastAutoRun = 0;

function anyEnabled(): boolean {
  const s = useStore.getState().settings.sync;
  return !!(s?.cloudEnabled || (IS_MAC && s?.icloudEnabled) || s?.webdavEnabled);
}

function summarizeReport(report: SyncReport): { text: string; hasError: boolean } {
  const errs = report.results.filter((r) => r.error).map((r) => {
    const label = r.backend === "cloud" ? t("云同步") : r.backend === "icloud" ? "iCloud" : "WebDAV";
    return `${label}：${tr(r.error!)}`;
  });
  if (errs.length && errs.length === report.results.length) {
    return { text: errs[0], hasError: true };
  }
  const added = report.results.reduce((n, r) => n + r.addedShows, 0);
  const removed = report.results.reduce((n, r) => n + r.removedShows, 0);
  const eps = report.results.reduce((n, r) => n + r.updatedEpisodes, 0);
  const content = report.results.reduce((n, r) => n + (r.updatedContent ?? 0), 0);
  const ai = report.results.reduce((n, r) => n + (r.updatedAi ?? 0), 0);
  const parts: string[] = [];
  if (added > 0) parts.push(t("新增 {n} 个订阅", { n: added }));
  if (removed > 0) parts.push(t("移除 {n} 个订阅", { n: removed }));
  if (eps > 0) parts.push(t("更新 {n} 集进度", { n: eps }));
  if (content > 0) parts.push(t("更新 {n} 集字幕/导读/精读", { n: content }));
  if (ai > 0) parts.push(t("更新 {n} 项 AI 配置与密钥", { n: ai }));
  if (errs.length) {
    return { text: t("部分同步失败：{err}", { err: errs[0] }), hasError: true };
  }
  if (!parts.length) {
    return { text: t("同步完成，已是最新"), hasError: false };
  }
  return { text: t("同步完成：{detail}", { detail: parts.join(" · ") }), hasError: false };
}

export const useSyncState = create<SyncState>((set, get) => ({
  busy: null,
  status: null,
  async refreshStatus() {
    try {
      const status = await api.syncStatus();
      set({ status });
      return status;
    } catch {
      return null;
    }
  },
  async run(target, opts) {
    if (get().busy) return null;
    const quiet = !!opts?.quiet;
    set({ busy: target ?? "all" });
    try {
      const report = await api.syncRun(target);
      if (report.settingsChanged) {
        const fresh = await loadSettings();
        setLang(fresh.uiLang);
        useStore.setState({ settings: fresh });
        window.dispatchEvent(new Event("subcast-keys-changed"));
      }
      if (report.blobsChanged) {
        await Promise.all([loadFavorites(), loadNotes()]);
        window.dispatchEvent(new Event("subcast-sync-applied"));
      }
      const anyEp = report.results.some((r: BackendSyncSummary) => r.updatedEpisodes > 0);
      if (report.showsChanged || anyEp) {
        await useStore.getState().reloadShows();
      }
      await get().refreshStatus();
      if (!quiet) {
        const { text } = summarizeReport(report);
        useStore.getState().notify(text);
      } else {
        const added = report.results.reduce((n, r) => n + r.addedShows, 0);
        const removed = report.results.reduce((n, r) => n + r.removedShows, 0);
        if (added > 0 || removed > 0) {
          useStore.getState().notify(t("已同步 {n} 个订阅变更", { n: added + removed }));
        }
      }
      return report;
    } catch (e) {
      if (!quiet) useStore.getState().notify(errorText(e));
      return null;
    } finally {
      set({ busy: null });
    }
  },
}));

/** Schedules a quiet background sync after local subscription, alias, or content edits. */
export function scheduleAutoSync(delayMs = 2000) {
  const s = useStore.getState().settings.sync;
  if (!s?.autoSync || !anyEnabled()) return;
  window.clearTimeout(autoTimer);
  autoTimer = window.setTimeout(() => {
    autoTimer = 0;
    lastAutoRun = Date.now();
    void useSyncState.getState().run(undefined, { quiet: true });
  }, delayMs);
}

/** Immediately runs any pending debounced sync before the OS suspends the WebView. */
export function flushPendingAutoSync() {
  if (!autoTimer) return;
  window.clearTimeout(autoTimer);
  autoTimer = 0;
  const s = useStore.getState().settings.sync;
  if (!s?.autoSync || !anyEnabled()) return;
  lastAutoRun = Date.now();
  void useSyncState.getState().run(undefined, { quiet: true });
}

/** Runs a quiet background sync if auto-sync is enabled and `minIntervalMs` has elapsed. */
export function autoSyncIfDue(minIntervalMs = 2 * 60_000) {
  const s = useStore.getState().settings.sync;
  if (!s?.autoSync || !anyEnabled()) return;
  if (Date.now() - lastAutoRun < minIntervalMs) return;
  lastAutoRun = Date.now();
  void useSyncState.getState().run(undefined, { quiet: true });
}

const AI_ASSET_PATCH_KEYS = new Set([
  "providers",
  "chatPrompt",
  "chatPromptOn",
  "quickPrompts",
  "cloudAsr",
  "ttsServices",
]);

const AI_MODEL_PATCH_KEYS = new Set([
  "chatProvider",
  "chatModel",
  "translateProvider",
  "translateMode",
  "translateQuality",
  "refine",
  "refineConcurrency",
  "refineThinking",
  "refineModel",
  "reviewModel",
  "modelChosen",
  "thinkingMode",
]);

let autoSyncStarted = false;

/** Initializes auto-sync timers, focus/visibility/resume listeners, and mutation hooks after `useStore` is ready. */
export function startAutoSync() {
  if (autoSyncStarted) return;
  autoSyncStarted = true;
  setBlobMutatedHook((episodeId, kind) => {
    if (episodeId === "_sync" || !SYNCED_BLOBS.has(kind)) return;
    if (useStore.getState().settings.sync?.syncContent === false) return;
    scheduleAutoSync(kind === "zh" ? 6000 : 4000);
  });
  setTranscriptMutatedHook(() => {
    if (useStore.getState().settings.sync?.syncContent === false) return;
    scheduleAutoSync(4000);
  });
  setKeyMutatedHook((provider) => {
    if (provider === "sync.webdav" || provider === "sync.cloud" || provider === "opencode-session") return;
    if (useStore.getState().settings.sync?.syncAi === false) return;
    scheduleAutoSync(1500);
  });
  setSettingsMutatedHook((patch) => {
    if ("showAliases" in patch) {
      scheduleAutoSync(2000);
      return;
    }
    const syncCfg = useStore.getState().settings.sync;
    if (syncCfg?.syncAi === false) return;
    const keys = Object.keys(patch);
    if (keys.some((k) => AI_ASSET_PATCH_KEYS.has(k))) {
      scheduleAutoSync(2000);
      return;
    }
    if (syncCfg?.syncAiModels && keys.some((k) => AI_MODEL_PATCH_KEYS.has(k))) {
      scheduleAutoSync(2000);
    }
  });
  window.setTimeout(() => autoSyncIfDue(0), 2500);
  window.setInterval(() => autoSyncIfDue(15 * 60_000), 15 * 60_000);
  window.addEventListener("focus", () => autoSyncIfDue(2 * 60_000));
  window.addEventListener("pagehide", flushPendingAutoSync);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) flushPendingAutoSync();
    else autoSyncIfDue(2 * 60_000);
  });
  void listen("app-resumed", () => autoSyncIfDue(2 * 60_000));
}
