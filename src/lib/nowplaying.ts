// Mirrors the player into the phone's lock screen / Control Center (iOS) and media notification (Android, which
// also keeps playback alive in the background), and takes their buttons back. Native side: plugins/mobile.
import { addPluginListener, invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useStore } from "../store";
import { STORE } from "./edition";
import { IS_MAC, t } from "./i18n";
import { snipNow } from "./notes";
import { showName } from "./picks";
import { resumeReadAlongAfterBackground, seekReading, toggleReading, useReadAlong } from "./readAlong";
import { resumeSpeakingAfterBackground, stopSpeaking } from "./tts";

declare global {
  interface Window {
    __subcastBack?: () => boolean;
  }
}

const ROOT_VIEWS = new Set(["latest", "discover", "library"]);

/** Android system back / edge-swipe handler: closes the topmost dialog, exits full screen, or pops view history.
 *  Returns false at a root tab so MainActivity moves the app to the background without stopping audio. */
function handleAndroidBack(): boolean {
  const dialogs = document.querySelectorAll<HTMLDialogElement>("dialog[open]");
  if (dialogs.length) {
    const top = dialogs[dialogs.length - 1];
    top.dispatchEvent(new Event("cancel", { cancelable: true }));
    return true;
  }
  const modals = document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]');
  if (modals.length) {
    const top = modals[modals.length - 1];
    const backBtn = top.querySelector<HTMLButtonElement>(".settings-back");
    if (backBtn) { backBtn.click(); return true; }
    const closeBtn = top.querySelector<HTMLButtonElement>(".sheet-close, .sheet-done");
    if (closeBtn) { closeBtn.click(); return true; }
  }
  const s = useStore.getState();
  if (s.settingsOpen) { s.set({ settingsOpen: false }); return true; }
  if (s.addOpen) { s.set({ addOpen: false }); return true; }
  if (s.theater) {
    s.set({ theater: false });
    (window as unknown as { SubcastAndroid?: { setFullscreen?: (v: boolean) => void } }).SubcastAndroid?.setFullscreen?.(false);
    void getCurrentWindow().setFullscreen(false).catch(() => {});
    return true;
  }
  if (s.history.length > 0 || !ROOT_VIEWS.has(s.view.kind)) {
    s.back();
    return true;
  }
  return false;
}

const send = (info: unknown) => invoke("plugin:mobile|now_playing", { info }).catch(() => {});

export function startNowPlaying() {
  window.__subcastBack = handleAndroidBack;
  // Android draws edge to edge without env(safe-area-inset-*): take the bar heights from the native side.
  void invoke<{ top: number; bottom: number; left?: number; right?: number } | null>("plugin:mobile|insets").then((r) => {
    if (!r || (!r.top && !r.bottom && !r.left && !r.right)) return;
    document.documentElement.style.setProperty("--safe-top", `${r.top}px`);
    document.documentElement.style.setProperty("--safe-bottom", `${r.bottom}px`);
    if (r.left != null) document.documentElement.style.setProperty("--safe-left", `${r.left}px`);
    if (r.right != null) document.documentElement.style.setProperty("--safe-right", `${r.right}px`);
  }).catch(() => {});
  let lastKey = "";
  let lastPush = 0;
  let reconcileTimer: number | undefined;
  const clearReconcile = () => {
    if (reconcileTimer !== undefined) {
      window.clearTimeout(reconcileTimer);
      reconcileTimer = undefined;
    }
  };
  const isReadAloudActive = () => {
    const s = useStore.getState();
    const ra = useReadAlong.getState();
    if (ra.owner && (ra.state === "playing" || ra.state === "loading" || (ra.state === "paused" && !s.playing))) {
      return { kind: "readAlong" as const, ra, s };
    }
    if (s.speaking) return { kind: "tts" as const, ra, s };
    return null;
  };
  const push = (force = false) => {
    const s = useStore.getState();
    const ep = s.current;
    const read = isReadAloudActive();
    if (read) {
      const playing = read.kind === "readAlong"
        ? (read.ra.state === "playing" || read.ra.state === "loading")
        : true;
      const total = read.kind === "readAlong" ? read.ra.sentences.length : 0;
      const pos = read.kind === "readAlong" ? read.ra.index : 0;
      const rate = s.settings.ttsRate ?? 1;
      const id = `readaloud:${read.kind === "readAlong" ? read.ra.owner : (ep?.id ?? "tts")}`;
      const key = `${id}|${playing}|${pos}|${total}|${rate}`;
      if (!force && key === lastKey && Date.now() - lastPush < 15_000) return;
      lastKey = key;
      lastPush = Date.now();
      const artist = read.kind === "readAlong" && total > 0
        ? `${t("精读朗读")} · ${pos + 1}/${total}`
        : t("朗读");
      void send({
        episodeId: id,
        title: ep?.title || "SubCast",
        artist,
        artwork: ep?.cover,
        duration: total,
        position: pos,
        rate,
        playing,
        skipForward: 1,
        skipBackward: 1,
      });
      return;
    }
    if (!ep || (STORE && IS_MAC && ep.videoId)) {
      if (lastKey) { lastKey = ""; void invoke("plugin:mobile|clear_now_playing").catch(() => {}); }
      return;
    }
    const key = `${ep.id}|${s.playing}|${s.settings.playbackRate}|${s.settings.skipForward ?? 30}|${s.settings.skipBack ?? 15}`;
    // Position only needs refreshing now and then: the system extrapolates it from the rate.
    if (!force && key === lastKey && Date.now() - lastPush < 15_000) return;
    lastKey = key;
    lastPush = Date.now();
    void send({
      episodeId: ep.id,
      title: ep.title,
      artist: ep.showTitle && ep.showId !== "single" ? showName(ep.showTitle) : "SubCast",
      artwork: ep.cover,
      duration: s.length || ep.duration || 0,
      position: s.time,
      rate: s.settings.playbackRate ?? 1,
      playing: s.playing,
      skipForward: s.settings.skipForward ?? 30,
      skipBackward: s.settings.skipBack ?? 15,
    });
  };
  const unsubscribe = useStore.subscribe((s, prev) => {
    if (s.playing !== prev.playing) clearReconcile();
    if (s.current?.id !== prev.current?.id || s.playing !== prev.playing || s.speaking !== prev.speaking || s.length !== prev.length || s.settings.ttsRate !== prev.settings.ttsRate) push(true);
    else if (Math.abs(s.time - prev.time) > 3) push(true); // a seek
    else push();
  });
  const unsubscribeReadAlong = useReadAlong.subscribe((ra, prev) => {
    if (ra.owner !== prev.owner || ra.state !== prev.state || ra.index !== prev.index || ra.sentences.length !== prev.sentences.length) {
      push(true);
    }
  });

  const listener = addPluginListener<{ action: string; position?: number }>("mobile", "remote", ({ action, position }) => {
    const s = useStore.getState();
    const read = isReadAloudActive();
    if (read) {
      clearReconcile();
      if (action === "background-prepare") return;
      if (action === "background-resume") {
        if (read.kind === "readAlong") resumeReadAlongAfterBackground();
        else resumeSpeakingAfterBackground();
        reconcileTimer = window.setTimeout(() => { reconcileTimer = undefined; push(true); }, 1_200);
        return;
      }
      if (read.kind === "readAlong") {
        const playing = read.ra.state === "playing" || read.ra.state === "loading";
        if (action === "play") { if (!playing) toggleReading(); }
        else if (action === "pause" || action === "interruption") { if (playing) toggleReading(); }
        else if (action === "toggle") toggleReading();
        else if (action === "forward") seekReading(read.ra.index + 1);
        else if (action === "back") seekReading(read.ra.index - 1);
      } else {
        if (action === "pause" || action === "interruption" || action === "toggle") stopSpeaking();
      }
      window.setTimeout(() => push(true), 80);
      return;
    }
    if (action === "snip" && s.current) { void snipNow(s.current, position ?? s.time); return; }
    const p = s.player;
    if (!p) return;
    clearReconcile();
    if (action === "background-prepare") {
      p.onBackgroundPrepare?.();
      return;
    }
    if (action === "background-resume") {
      if (p.onBackgroundResume) p.onBackgroundResume();
      else if (!s.playing) p.play();
      reconcileTimer = window.setTimeout(() => { reconcileTimer = undefined; push(true); }, 3_600);
      return;
    }
    if (action === "play") {
      p.play();
      reconcileTimer = window.setTimeout(() => { reconcileTimer = undefined; push(true); }, 2_500);
    } else if (action === "pause") {
      if (p.pause) p.pause();
      else if (s.playing) p.toggle();
      window.setTimeout(() => push(true), 60);
    } else if (action === "interruption") {
      p.pause?.();
      window.setTimeout(() => push(true), 60);
    } else if (action === "toggle") {
      p.toggle();
      reconcileTimer = window.setTimeout(() => { reconcileTimer = undefined; push(true); }, 2_500);
    } else if (action === "forward") p.seek(s.time + (s.settings.skipForward ?? 30));
    else if (action === "back") p.seek(Math.max(0, s.time - (s.settings.skipBack ?? 15)));
    else if (action === "seek" && position != null) p.seek(position);
  }).catch(() => null);
  return () => {
    delete window.__subcastBack;
    clearReconcile();
    unsubscribe();
    unsubscribeReadAlong();
    void listener.then((handle) => handle?.unregister()).catch(() => {});
  };
}
