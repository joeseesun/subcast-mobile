import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { api, setThinkingModeGetter, type Episode, type Show } from "./lib/api";
import { DEFAULTS, loadSettings, type Settings } from "./lib/settings";
import { IS_ANDROID, IS_MAC, setLang, t } from "./lib/i18n";
import { STORE } from "./lib/edition";
import { isSaved } from "./lib/offline";
import { episodeForPlayback, type PlaybackEpisode } from "./lib/playbackMode";
import type { Topic } from "./lib/picks";
import type { SearchScope } from "./lib/searchShows";

function isEpisodeDone(e: Episode): boolean {
  if (e.watchedOverride === "done") return true;
  if (e.watchedOverride === "unseen") return false;
  const d = e.duration ?? 0;
  return d > 0 && (e.progress >= d * 0.95 || (d > 300 && d - e.progress <= 90));
}

let settingsMutatedHook: ((patch: Partial<Settings>) => void) | null = null;
export function setSettingsMutatedHook(fn: (patch: Partial<Settings>) => void) {
  settingsMutatedHook = fn;
}
setThinkingModeGetter(() => useStore.getState().settings.thinkingMode ?? "off");

const CHECKPOINT_KEY = "subcast.lastPlayback";
export interface PlaybackCheckpoint { episodeId: string; time: number; updatedAt: number }

export function saveLocalCheckpoint(episodeId: string, time: number, flushBlob = false) {
  const cp: PlaybackCheckpoint = { episodeId, time: Math.max(0, time), updatedAt: Date.now() };
  try { localStorage.setItem(CHECKPOINT_KEY, JSON.stringify(cp)); } catch { /* ignore */ }
  if (flushBlob) void api.setBlob("_app", "last_playback", JSON.stringify(cp)).catch(() => {});
}

function parseCheckpoint(raw: string | null | undefined): PlaybackCheckpoint | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<PlaybackCheckpoint>;
    if (typeof v.episodeId === "string" && v.episodeId && typeof v.time === "number" && Number.isFinite(v.time)) {
      return { episodeId: v.episodeId, time: Math.max(0, v.time), updatedAt: typeof v.updatedAt === "number" ? v.updatedAt : 0 };
    }
  } catch { /* ignore */ }
  return null;
}

export interface ShowFinder {
  searchOpen: boolean;
  query: string;
  filter: "all" | "unplayed" | "played" | "subs";
  sort?: "newest" | "oldest";
  month: string | null;
}

export type ChannelPreviewMeta = { title?: string; author?: string; cover?: string; genre?: string; episodes?: number };

export type View =
  | { kind: "latest" }
  | { kind: "recent"; saved?: boolean }
  | { kind: "stats" }
  | { kind: "discover"; topic?: Topic }
  | { kind: "search"; query?: string; submitted?: boolean; scope?: SearchScope }
  | { kind: "downloads" }
  | { kind: "notes" }
  | { kind: "research" }
  | { kind: "library" }
  | { kind: "show"; id: string; finder?: ShowFinder }
  | { kind: "channel"; input: string; meta?: ChannelPreviewMeta }
  | { kind: "episode"; id: string };

export interface PlayerHandle {
  seek(seconds: number): void;
  toggle(): void;
  play(): void;
  pause?(): void;
  setRate(rate: number): void;
  /** Mutes or unmutes; returns whether it is muted now. */
  toggleMute?(): boolean;
  /** The episode this player plays. A video's player can be ready before the episode becomes current. */
  episodeId?: string;
  systemVideo?: boolean;
  onBackgroundPrepare?(): void;
  onBackgroundResume?(): void;
}

interface State {
  speaking: boolean;
  ready: boolean;
  /** The hot update of the interface in use (ota.rs), null when it is the one built into the app. */
  uiBuild?: number | null;
  settings: Settings;
  shows: Show[];
  view: View;
  history: View[];
  /** The episode loaded in the player (may differ from the one being viewed). */
  current: PlaybackEpisode | null;
  time: number;
  bufferedUntil: number;
  length: number;
  playing: boolean;
  player: PlayerHandle | null;
  /** Since when playback has been asked for but no sound has come yet (connecting, buffering); null when not waiting. */
  loadingSince?: number | null;
  /** Play as soon as the player for `current` is ready (it may take a few seconds to appear). */
  playWhenReady?: string | null;
  /** Starter shows are being subscribed in the background. */
  settingUp?: boolean;
  /** The video fills the window (and the window the screen), subtitles on it. */
  theater?: boolean;
  /** Which tab the add dialog opens on. */
  addTab?: "search" | "link" | "import";
  addPrefill?: string | null;
  pendingImportFile?: { name: string; content: string } | null;
  toast: string | null;
  toastKind?: "cache";
  settingsOpen: boolean;
  settingsSection?: "model" | "asr" | "reading" | "tts" | "shortcuts" | "general" | "storage" | "about" | "sync";
  addOpen: boolean;
  init(): Promise<void>;
  go(view: View): void;
  back(): void;
  reloadShows(): Promise<void>;
  saveSettings(patch: Partial<Settings>): Promise<void>;
  openEpisode(ep: Episode): void;
  /** Loads an episode into the player without navigating. */
  load(ep: Episode): void;
  notify(text: string, kind?: "cache"): void;
  openSettings(section?: "model" | "asr" | "tts" | "general" | "storage" | "about" | "sync"): void;
  /** Checks every subscription for new episodes; tells the user when there are some. */
  checkUpdates(): Promise<void>;
  lastChecked: number;
  set(patch: Partial<State>): void;
}

const CHECK_EVERY = 30 * 60_000;

let toastTimer: number | undefined;

export const useStore = create<State>((set, get) => ({
  ready: false,
  speaking: false,
  settings: DEFAULTS,
  shows: [],
  view: { kind: "latest" },
  history: [],
  current: null,
  time: 0,
  bufferedUntil: 0,
  length: 0,
  playing: false,
  player: null,
  toast: null,
  settingsOpen: false,
  addOpen: false,
  async init() {
    const [settings, shows] = await Promise.all([loadSettings(), api.listShows()]);
    setLang(settings.uiLang);
    set({ settings, shows, ready: true });
    // Restore the last active episode (paused) so the MiniPlayer & progress survive interruption or background kill.
    void (async () => {
      try {
        const [nativeCp, blobRaw] = await Promise.all([
          IS_MAC || IS_ANDROID
            ? invoke<Partial<PlaybackCheckpoint> | null>("plugin:mobile|podcast_audio", { command: { session: "", action: "checkpoint" } }).catch(() => null)
            : Promise.resolve(null),
          api.getBlob("_app", "last_playback").catch(() => null),
        ]);
        const candidates = [
          nativeCp && typeof nativeCp.episodeId === "string" && typeof nativeCp.time === "number"
            ? { episodeId: nativeCp.episodeId, time: Math.max(0, nativeCp.time), updatedAt: typeof nativeCp.updatedAt === "number" ? nativeCp.updatedAt : 0 }
            : null,
          parseCheckpoint((() => { try { return localStorage.getItem(CHECKPOINT_KEY); } catch { return null; } })()),
          parseCheckpoint(blobRaw),
        ].filter((c): c is PlaybackCheckpoint => !!c && !!c.episodeId);
        candidates.sort((a, b) => b.updatedAt - a.updatedAt);
        let target: Episode | null = null;
        let targetTime = 0;
        if (candidates[0]) {
          const ep = await api.getEpisode(candidates[0].episodeId).catch(() => null);
          if (ep && !isEpisodeDone(ep)) {
            target = ep;
            targetTime = candidates[0].time > ep.progress + 1 || ep.progress <= 0.5 ? candidates[0].time : ep.progress;
            if (targetTime > ep.progress + 1) void api.setProgress(ep.id, targetTime).catch(() => {});
          }
        }
        if (!target) {
          const recent = await api.recentEpisodes().catch(() => [] as Episode[]);
          const fallback = recent.find((e) => !isEpisodeDone(e) && e.progress > 5 && (e.audioUrl || e.videoId));
          if (fallback) {
            target = fallback;
            targetTime = fallback.progress;
          }
        }
        if (target && !get().current && get().playWhenReady !== target.id) {
          get().load({ ...target, progress: targetTime });
        }
      } catch { /* ignore */ }
    })();
    // First launch with the voice services: keep Doubao for whoever set it up, else Edge (voices.ts).
    void import("./lib/voices").then((m) => m.chooseDefaultEngine()).catch(() => {});
    void get().checkUpdates();
    // Periodically, and when the window comes back after a while (the app may sit in the background for hours).
    window.setInterval(() => void get().checkUpdates(), CHECK_EVERY);
    window.addEventListener("focus", () => {
      if (Date.now() - get().lastChecked > 10 * 60_000) void get().checkUpdates();
    });
  },
  lastChecked: 0,
  async checkUpdates() {
    if (!get().shows.some((s) => s.kind !== "single")) return;
    set({ lastChecked: Date.now() });
    try {
      const r = await api.refreshAll();
      if (r.skipped) return;
      await get().reloadShows();
      if (r.newEpisodes > 0) get().notify(t("订阅有 {n} 期新节目", { n: r.newEpisodes }));
    } catch { /* offline: try again next time */ }
  },
  go(view) {
    set((s) => ({ view, history: [...s.history.slice(-30), s.view] }));
  },
  back() {
    const h = get().history;
    if (h.length) set({ view: h[h.length - 1], history: h.slice(0, -1) });
    else set({ view: { kind: "latest" } });
  },
  async reloadShows() {
    set({ shows: await api.listShows() });
  },
  async saveSettings(patch) {
    const settings = { ...get().settings, ...patch };
    if (patch.uiLang) setLang(patch.uiLang);
    set({ settings });
    await api.setSettings(settings);
    settingsMutatedHook?.(patch);
  },
  openEpisode(ep) {
    // The episode page decides whether to load it into the player (it leaves a playing episode alone).
    get().go({ kind: "episode", id: ep.id });
  },
  load(ep) {
    const s = get();
    if (s.current?.id === ep.id) return;
    const saved = isSaved(ep.id);
    const preferAudio = s.settings.audioOnlyByDefault || (!navigator.onLine && saved) || (STORE && IS_MAC && !!ep.audioUrl);
    const current = episodeForPlayback(ep, preferAudio ? "audio" : "video", saved, !STORE && !IS_MAC);
    const requested = s.playWhenReady === ep.id;
    set({
      current, bufferedUntil: 0, time: ep.progress || 0, length: ep.duration || 0, playing: false,
      player: s.player?.episodeId === ep.id ? s.player : null,
      playWhenReady: requested ? ep.id : null, loadingSince: requested ? s.loadingSince : null,
    });
    saveLocalCheckpoint(ep.id, ep.progress || 0, true);
    // Each show keeps the speed last chosen for it.
    const rate = ep.showId !== "single" ? s.settings.showRates?.[ep.showId] : undefined;
    if (rate && rate !== s.settings.playbackRate) {
      void get().saveSettings({ playbackRate: rate });
      if (requested) get().notify(t("本节目按 {rate}× 播放", { rate }));
    }
  },
  notify(text, kind) {
    set({ toast: text, toastKind: kind });
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => set({ toast: null }), 4200);
  },
  openSettings: (section) => set({ settingsOpen: true, settingsSection: section }),
  set: (patch) => set(patch),
}));

export function providerFor(settings: Settings, use: "chat" | "translate") {
  if (use === "translate") return settings.providers[settings.translateProvider];
  const p = settings.providers[settings.chatProvider];
  return p && settings.chatModel ? { ...p, model: settings.chatModel } : p;
}
