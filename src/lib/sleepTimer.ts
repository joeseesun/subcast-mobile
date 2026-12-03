// Sleep timer for mobile playback (duration countdown or pause at the end of the current episode).
import { create } from "zustand";
import { t } from "./i18n";
import { useStore } from "../store";

export type SleepTimerMode = "off" | "duration" | "end-of-episode";

interface SleepTimerState {
  mode: SleepTimerMode;
  endsAt: number | null;
  remainingSec: number;
  sheetOpen: boolean;
  setSheetOpen: (open: boolean) => void;
}

export const useSleepTimer = create<SleepTimerState>((set) => ({
  mode: "off",
  endsAt: null,
  remainingSec: 0,
  sheetOpen: false,
  setSheetOpen: (sheetOpen) => set({ sheetOpen }),
}));

let ticker: number | undefined;

function stopTicker() {
  if (ticker !== undefined) {
    window.clearInterval(ticker);
    ticker = undefined;
  }
}

function triggerSleepPause() {
  stopTicker();
  useSleepTimer.setState({ mode: "off", endsAt: null, remainingSec: 0 });
  const s = useStore.getState();
  if (s.player) {
    if (s.player.pause) s.player.pause();
    else if (s.playing) s.player.toggle();
  }
  s.set({ playWhenReady: null, loadingSince: null });
  s.notify(t("睡眠定时已暂停播放"));
}

export function setSleepTimer(target: number | "episode" | null) {
  stopTicker();
  if (target === null) {
    useSleepTimer.setState({ mode: "off", endsAt: null, remainingSec: 0 });
    return;
  }
  if (target === "episode") {
    useSleepTimer.setState({ mode: "end-of-episode", endsAt: null, remainingSec: 0 });
    useStore.getState().notify(t("将在本集播完后暂停"));
    return;
  }
  const mins = Math.max(1, target);
  const endsAt = Date.now() + mins * 60_000;
  useSleepTimer.setState({ mode: "duration", endsAt, remainingSec: mins * 60 });
  useStore.getState().notify(t("睡眠定时已设为 {n} 分钟", { n: mins }));
  ticker = window.setInterval(() => {
    const { mode, endsAt: deadline } = useSleepTimer.getState();
    if (mode !== "duration" || !deadline) { stopTicker(); return; }
    const left = Math.ceil((deadline - Date.now()) / 1000);
    if (left <= 0) {
      triggerSleepPause();
    } else {
      useSleepTimer.setState({ remainingSec: left });
    }
  }, 1000);
}

/** Called right when an episode naturally finishes; returns true if sleep timer consumed the end-of-episode pause. */
export function consumeEndOfEpisodeSleepTimer(): boolean {
  if (useSleepTimer.getState().mode !== "end-of-episode") return false;
  triggerSleepPause();
  return true;
}

export function formatSleepCountdown(secs: number): string {
  const s = Math.max(0, Math.floor(secs));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${String(rem).padStart(2, "0")}`;
}
