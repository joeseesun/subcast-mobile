import { ConfirmHost } from "./components/ConfirmHost";
import { UpdatePill } from "./components/AppUpdate";
import { checkOnLaunch } from "./lib/appUpdate";
import { useShallow } from "zustand/react/shallow";
import { SelectionTools } from "./components/SelectionTools";
import { useLayout } from "./lib/layout";
import { Component, type ErrorInfo, type ReactNode, useEffect, useRef, useState } from "react";
import { ChevronLeft } from "lucide-react";
import { listen } from "@tauri-apps/api/event";
import { addPluginListener, invoke } from "@tauri-apps/api/core";
import { api, errorText } from "./lib/api";
import { ask } from "./lib/confirm";
import { startAutoSync, useSyncState } from "./lib/sync";
import { DEFAULT_SYNC } from "./lib/settings";
import { selectionFeedback } from "./lib/feedback";
import { hasActiveSelection } from "./lib/selection";
import { useReadingSettings } from "./lib/reading";
import { useThemeSetting } from "./lib/theme";
import { useRevealOnExpand } from "./lib/reveal";
import { startJobListeners } from "./lib/jobs";
import { startRefineWatcher } from "./lib/refineJob";
import { useStore } from "./store";
import { AddDialog, Toast, TopBar } from "./components/Chrome";
import { MobileBack } from "./components/MobileBack";
import { LibraryView } from "./components/MobileNav";
import { DiscoverView, DownloadsView, EpisodeQuickSheet, LatestView, RecentView, ShowView, ChannelView, firstRunSetup } from "./components/Lists";
import { SearchView } from "./components/SearchView";
import { startOffline } from "./lib/offline";
import { startNowPlaying } from "./lib/nowplaying";
import { loadFavorites, loadQueue } from "./lib/library";
import { QueueSheet, SleepTimerSheet } from "./components/QueueSheet";
import { EpisodeView } from "./components/EpisodeView";
import { StatsView } from "./components/StatsView";
import { NotesView } from "./components/NotesView";
import { ResearchView } from "./components/ResearchView";
import { loadNotes } from "./lib/notes";
import { VideoDock } from "./components/VideoDock";
import { AudioEngine, cycleMode, noteListening, startPlayWhenReady, stepRate, toggleTheater } from "./components/Players";
import { actionFor, comboOf, isPlain, useKeysHelp, type ActionId } from "./lib/shortcuts";
import { useJobs } from "./lib/jobs";
import { activeIndex } from "./components/TranscriptPanel";
import { SettingsDialog } from "./components/SettingsDialog";
import { IS_ANDROID, t, useLang } from "./lib/i18n";
import { MobileDock } from "./components/MobileDock";
import logo from "../assets/logo.png";

class ViewBoundary extends Component<{ children: ReactNode }, { error: string | null }> {
  state: { error: string | null } = { error: null };
  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error("View render crash:", error, info.componentStack);
  }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="page" style={{ display: "grid", placeContent: "center", gap: 12, padding: 24, textAlign: "center", minHeight: "60vh" }}>
        <p style={{ margin: 0 }}>{t("这里出了点问题")}</p>
        <p style={{ margin: 0, fontSize: 12, opacity: 0.6, maxWidth: 320, wordBreak: "break-word" }}>{this.state.error}</p>
        <div style={{ display: "flex", gap: 10, justifyContent: "center" }}>
          <button type="button" className="btn" onClick={() => this.setState({ error: null })}>{t("重试")}</button>
          <button type="button" className="btn primary" onClick={() => {
            this.setState({ error: null });
            useStore.setState({ view: { kind: "latest" }, history: [] });
          }}>{t("返回首页")}</button>
        </div>
      </div>
    );
  }
}

export default function App() {
  useThemeSetting();
  useReadingSettings();
  useRevealOnExpand();
  const { ready, view, settingsOpen, addOpen, init } = useStore(useShallow((s) => ({ ready: s.ready, view: s.view, settingsOpen: s.settingsOpen, addOpen: s.addOpen, init: s.init })));

  useEffect(() => {
    startJobListeners();
    startRefineWatcher();
    const stopNowPlaying = startNowPlaying();
    const stopPlayWhenReady = startPlayWhenReady();
    void startOffline();
    void loadFavorites();
    void loadQueue();
    void loadNotes();
    // Listening time is flushed when playback stops, not only every 20 s.
    const offPlaying = useStore.subscribe((s, prev) => { if (prev.playing && !s.playing && s.current) noteListening(s.current, false); });
    window.addEventListener("beforeunload", () => { const c = useStore.getState().current; if (c) noteListening(c, false); });
    // A fresh page owns no native player: one left from before a reload (iOS killed the web content process)
    // would keep playing, or keep its video layer over the page. Android has no such command.
    void invoke("plugin:mobile|podcast_audio", { command: { session: "", action: "reset" } }).catch(() => {});
    const handleIncomingUrls = async (urls: string[]) => {
      for (const raw of urls) {
        const s = raw.trim();
        if (!s) continue;
        if (/^(?:file|content):\/\//i.test(s)) {
          try {
            const file = await invoke<{ name: string; content: string } | null>("plugin:mobile|read_text_file", { url: s });
            if (file?.content) {
              useStore.setState({ pendingImportFile: file, addOpen: true, addTab: "import", settingsOpen: false });
              return;
            }
          } catch (e) {
            useStore.getState().notify(errorText(e));
          }
          continue;
        }
        if (/^subcast:\/\//i.test(s)) {
          try {
            const u = new URL(s);
            const action = (u.hostname || u.pathname.replace(/^\/+/, "")).toLowerCase();
            const target = u.searchParams.get("url")?.trim();
            if (action === "sync" && u.searchParams.get("k")?.trim()) {
              const ok = await ask({
                title: t("加入跨设备云同步？"),
                message: t("将使用此配对密钥连接云同步空间，并与当前设备同步订阅、进度和笔记。"),
                ok: t("加入并同步"),
              });
              if (ok) {
                try {
                  const curSync = { ...DEFAULT_SYNC, ...(useStore.getState().settings.sync ?? {}) };
                  const joined = await api.syncCloudJoin(s, curSync.cloudUrl);
                  await useStore.getState().saveSettings({
                    sync: {
                      ...curSync,
                      cloudEnabled: true,
                      ...(joined.cloudUrl ? { cloudUrl: joined.cloudUrl } : {}),
                    },
                  });
                  useStore.getState().openSettings("sync");
                  void useSyncState.getState().run("cloud");
                } catch (e) {
                  useStore.getState().notify(errorText(e));
                }
              }
              return;
            }
            if (action === "import") {
              useStore.setState({ addOpen: true, addTab: "import", settingsOpen: false });
              return;
            }
            if ((action === "add" || action === "subscribe") && target) {
              useStore.setState({ addOpen: true, addTab: "search", addPrefill: target, settingsOpen: false });
              return;
            }
          } catch { /* ignore malformed custom URL */ }
          continue;
        }
        if (/^(?:https?|feed|feeds|itpc|pcast|podcast|podcasts):\/\//i.test(s)) {
          const normalized = s
            .replace(/^(?:feed|feeds|itpc|pcast|podcast|podcasts):(?=https?:\/\/)/i, "")
            .replace(/^(?:feed|feeds|itpc|pcast|podcast|podcasts):\/\//i, "https://");
          useStore.setState({ addOpen: true, addTab: "search", addPrefill: normalized, settingsOpen: false });
          return;
        }
      }
    };
    const offOpenUrl = listen<string[]>("app-open-url", (e) => { void handleIncomingUrls(e.payload); });
    const offAndroidOpenUrl = IS_ANDROID
      ? addPluginListener<{ urls: string[] }>("mobile", "open-url", (e) => { void handleIncomingUrls(e.urls); })
      : null;
    // Ready only once the library has loaded: a launch stuck on the boot screen is then reloaded by the app
    // (uiserver.rs watch_launch / resumed) instead of counting as rendered.
    void init().then(() => {
      startAutoSync();
      void checkOnLaunch();
      void firstRunSetup();
      void api.uiReady().then((info) => useStore.setState({ uiBuild: info.build })).catch(() => {});
      void api.takePendingUrls().then(handleIncomingUrls).catch(() => {});
      if (offAndroidOpenUrl) {
        void offAndroidOpenUrl
          .then(() => invoke<string[]>("plugin:mobile|take_pending_urls"))
          .then(handleIncomingUrls)
          .catch(() => {});
      }
    });
    // Shortcuts come from one registry (lib/shortcuts.ts), so Settings › 快捷键 can change them.
    const onKey = (e: KeyboardEvent) => {
      const combo = comboOf(e);
      if (!combo) return;
      const { settings } = useStore.getState();
      const action = actionFor(combo, settings.shortcuts);
      if (!action) return;
      const typing = (e.target as HTMLElement).closest?.("input, textarea, select, [contenteditable], [role=separator], .shortcut-recorder");
      if (typing && isPlain(combo)) return;
      if (document.querySelector(".shortcut-recorder.recording")) return;
      const { player, time, current } = useStore.getState();
      const segs = current ? useJobs.getState().transcripts[current.id]?.segments : undefined;
      const lineSeek = (dir: -1 | 1) => {
        if (!segs?.length) return false;
        const i = activeIndex(segs, time);
        const j = Math.min(segs.length - 1, Math.max(0, dir < 0 ? (time - (segs[i]?.start ?? 0) > 2 ? i : i - 1) : i + 1));
        player?.seek(segs[j].start);
        return true;
      };
      const run: Record<ActionId, () => boolean | void> = {
        playPause: () => player?.toggle(),
        back: () => player?.seek(Math.max(0, time - (settings.skipBack ?? 15))),
        forward: () => player?.seek(time + (settings.skipForward ?? 30)),
        backShort: () => player?.seek(Math.max(0, time - 5)),
        forwardShort: () => player?.seek(time + 5),
        prevLine: () => lineSeek(-1),
        nextLine: () => lineSeek(1),
        speedUp: () => stepRate(1),
        speedDown: () => stepRate(-1),
        mute: () => { const m = player?.toggleMute?.(); if (m != null) useStore.getState().notify(m ? t("已静音") : t("已取消静音")); },
        fullscreen: () => toggleTheater(),
        subtitleMode: () => cycleMode(),
        toggleSidebar: () => { const l = useLayout.getState(); l.put({ sideOpen: !l.sideOpen }); },
        togglePanel: () => { const l = useLayout.getState(); l.put({ panelOpen: !l.panelOpen }); },
        search: () => { const box = document.querySelector<HTMLInputElement>(".top-search input"); if (!box) return false; box.focus(); box.select(); },
        settings: () => useStore.getState().openSettings(),
        keysHelp: () => useKeysHelp.setState((s) => ({ open: !s.open })),
      };
      if (run[action]() !== false) e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    const offMenu = listen("open-settings", () => useStore.getState().openSettings());
    // The first time our subtitles help someone else, say so once (and where to turn it off).
    const offShared = listen("shared-upload", () => {
      if (localStorage.getItem("sharedNoticeShown")) return;
      localStorage.setItem("sharedNoticeShown", "1");
      useStore.getState().notify(t("你的字幕已匿名分享给其他听友（设置 › 通用 可关闭）"));
    });
    return () => { stopNowPlaying(); stopPlayWhenReady(); offPlaying(); window.removeEventListener("keydown", onKey); void offMenu.then((f) => f()); void offShared.then((f) => f()); void offOpenUrl.then((f) => f()); void offAndroidOpenUrl?.then((l) => l.unregister()).catch(() => {}); };
  }, []);

  useLang(); // re-render the tree when the interface language changes
  const historyLen = useStore((s) => s.history.length);
  const canSwipeBack = historyLen > 0 || !["latest", "discover", "library"].includes(view.kind);
  const [edgePull, setEdgePull] = useState(0);
  const swipeRef = useRef<{ x: number; y: number; at: number; movedAt: number; active: boolean; armed: boolean; pull: number; cancelled: boolean } | null>(null);
  useEffect(() => {
    const onSelectionChange = () => {
      if (swipeRef.current) {
        swipeRef.current = null;
        setEdgePull(0);
      }
    };
    document.addEventListener("selectionchange", onSelectionChange);
    return () => document.removeEventListener("selectionchange", onSelectionChange);
  }, []);
  const onTouchStart = (e: React.TouchEvent) => {
    swipeRef.current = null;
    if (!canSwipeBack || e.touches.length !== 1 || hasActiveSelection()) return;
    if (document.querySelector('[aria-modal="true"], .mobile-sheet[open]')) return;
    if ((e.target as HTMLElement | null)?.closest('input, textarea, select, [role="slider"], .seek-wrap, .sel-bar, [data-no-swipe]')) return;
    const touch = e.touches[0];
    if (touch.clientX <= 28) swipeRef.current = { x: touch.clientX, y: touch.clientY, at: performance.now(), movedAt: 0, active: false, armed: false, pull: 0, cancelled: false };
  };
  const onTouchMove = (e: React.TouchEvent) => {
    const g = swipeRef.current;
    if (!g) return;
    if (e.touches.length !== 1 || g.cancelled || hasActiveSelection()) {
      swipeRef.current = null;
      setEdgePull(0);
      return;
    }
    const dx = e.touches[0].clientX - g.x;
    const dy = Math.abs(e.touches[0].clientY - g.y);
    if (!g.movedAt && (Math.abs(dx) > 8 || dy > 8)) {
      g.movedAt = performance.now();
      if (g.movedAt - g.at >= 320) {
        swipeRef.current = null;
        setEdgePull(0);
        return;
      }
    }
    if (!g.active) {
      if (dy > 18 && dy > dx) { swipeRef.current = null; return; }
      if (dx > 14 && dx > dy * 1.3) g.active = true;
      else return;
    }
    const pull = Math.max(0, Math.min(110, dx));
    g.pull = pull;
    if (pull >= 72 && !g.armed) { g.armed = true; selectionFeedback(); }
    else if (pull < 72 && g.armed) g.armed = false;
    setEdgePull(pull);
  };
  const onTouchEnd = () => {
    const g = swipeRef.current;
    swipeRef.current = null;
    if (g?.active && !g.cancelled && g.pull >= 72 && !hasActiveSelection()) useStore.getState().back();
    setEdgePull(0);
  };
  const onTouchCancel = () => {
    swipeRef.current = null;
    setEdgePull(0);
  };

  if (!ready) return (
    <div className="boot" role="status" aria-label={t("正在启动")}>
      <img className="boot-logo" src={logo} width={64} height={64} alt="" />
      <span className="boot-name">{t("声渡")}</span>
    </div>
  );
  const viewKey = view.kind === "episode" ? `ep:${view.id}` : view.kind === "show" ? `show:${view.id}` : view.kind === "channel" ? `ch:${view.input}` : view.kind === "recent" ? `recent:${view.saved ? 1 : 0}` : view.kind;
  return (
    <div className={`app m-app ${view.kind === "episode" || view.kind === "research" ? "m-full" : ""}`}
      onTouchStart={onTouchStart} onTouchMove={onTouchMove} onTouchEnd={onTouchEnd} onTouchCancel={onTouchCancel}>
      <main className="main">
        <div key={viewKey} className="m-view-stage">
          <ViewBoundary key={viewKey}>
            {view.kind === "discover" ? <TopBar /> : !["latest", "episode", "library", "show", "search"].includes(view.kind) && <MobileBack />}
            {view.kind === "latest" && <LatestView />}
            {view.kind === "recent" && <RecentView savedFirst={view.saved} />}
            {view.kind === "stats" && <StatsView />}
            {view.kind === "discover" && <DiscoverView initialTopic={view.topic} />}
            {view.kind === "search" && <SearchView initialQuery={view.query} initialSubmitted={view.submitted} initialScope={view.scope} />}
            {view.kind === "downloads" && <DownloadsView />}
            {view.kind === "notes" && <NotesView />}
            {view.kind === "research" && <ResearchView />}
            {view.kind === "library" && <LibraryView />}
            {view.kind === "show" && <ShowView key={view.id} id={view.id} finder={view.finder} />}
            {view.kind === "channel" && <ChannelView key={view.input} input={view.input} meta={view.meta} />}
            {view.kind === "episode" && <EpisodeView key={view.id} id={view.id} />}
          </ViewBoundary>
        </div>
      </main>
      {edgePull > 4 && (
        <div className={`edge-back-pill ${edgePull >= 72 ? "armed" : ""}`} aria-hidden
          style={{ transform: `translate3d(${Math.round(edgePull * 0.42) - 42}px, -50%, 0)`, opacity: Math.min(1, edgePull / 56) }}>
          <ChevronLeft size={20} />
        </div>
      )}
      <MobileDock />
      <AudioEngine />
      <VideoDock />
      <QueueSheet />
      <SleepTimerSheet />
      <EpisodeQuickSheet />
      {settingsOpen && <SettingsDialog />}
      {addOpen && <AddDialog />}
      <SelectionTools />
      <ConfirmHost />
      <UpdatePill />
      <Toast />
    </div>
  );
}
