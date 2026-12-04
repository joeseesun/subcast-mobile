// Settings › 阅读与字幕 take effect as CSS variables on the root, so every subtitle (video, audio, full screen)
// and the Q&A follow one set of values. Web fonts load only when chosen.
import { useEffect } from "react";
import { useStore } from "../store";
import { POSTER_FONTS, loadCss } from "./poster";
import type { Settings } from "./settings";

export const SUB_SCALE = { s: 0.86, m: 1, l: 1.18, xl: 1.38 } as const;
export const SCALE_MIN = 0.7;
export const SCALE_MAX = 2;
export const LIFT_MIN = -4;
export const LIFT_MAX = 70;
const clampScale = (n: number) => Math.round(Math.min(SCALE_MAX, Math.max(SCALE_MIN, n)) * 20) / 20;
const clampLift = (n: number) => Math.round(Math.min(LIFT_MAX, Math.max(LIFT_MIN, n)));

export const subScale = (s: Pick<Settings, "subtitleSize" | "subtitleScale">) => clampScale(s.subtitleScale ?? SUB_SCALE[s.subtitleSize ?? "m"]);
export const origScale = (s: Pick<Settings, "subtitleSize" | "subtitleScale" | "subtitleOrigScale">) => clampScale(s.subtitleOrigScale ?? subScale(s));
export const subLift = (s: Pick<Settings, "subtitleLift">) => clampLift(s.subtitleLift ?? 0);

/** The two sizes are independent: the first time 中文字号 moves, 原文字号 is pinned where it stands, so it no
 *  longer follows (an unset 原文字号 means "same as 中文" only for settings saved before the split). */
export function setSubScale(value: number) {
  const s = useStore.getState().settings;
  void useStore.getState().saveSettings({
    subtitleScale: clampScale(value),
    ...(s.subtitleOrigScale === undefined ? { subtitleOrigScale: origScale(s) } : {}),
  });
}
export function setOrigScale(value: number) {
  void useStore.getState().saveSettings({ subtitleOrigScale: clampScale(value) });
}
export function setSubLift(value: number) {
  void useStore.getState().saveSettings({ subtitleLift: clampLift(value) });
}
export function resetSubtitleTuning() {
  void useStore.getState().saveSettings({ subtitleScale: undefined, subtitleOrigScale: undefined, subtitleSize: "m", subtitleLift: 0 });
}

/** Subtitle fonts: the system's, or the poster's open-source ones (loaded from a CDN when picked). */
export const SUB_FONTS = { system: "", serif: "serif", kai: "kai", sans: "sans" } as const;

export const READ_LEADING = { tight: 1.7, normal: 1.95, loose: 2.25 } as const;
export const READ_SIZE = { min: 14, max: 24, base: 17 } as const;
export const CHAT_SIZE = { min: 13, max: 22, base: 16 } as const;
/** AI 问答 text size in px; settings from before the slider keep their 标准 / 大 choice. */
export const chatTextSize = (s: Pick<Settings, "chatTextSize" | "chatSize">) =>
  Math.min(CHAT_SIZE.max, Math.max(CHAT_SIZE.min, s.chatTextSize ?? (s.chatSize === "l" ? 18 : CHAT_SIZE.base)));
/** A poster font id ("system" or legacy "sys" mean the system sans) as a CSS font stack, loading its CSS once. */
function fontStack(id: string | undefined, sysMeans: "serif" | "system"): string {
  const fid = id === "sys" ? sysMeans : id;
  const f = POSTER_FONTS.find((x) => x.id === fid);
  if (f?.css) void loadCss(f.css).catch(() => {});
  return f ? `${f.family}, var(--font, system-ui)` : "var(--font, system-ui)";
}

export function useReadingSettings() {
  const s = useStore((x) => x.settings);
  useEffect(() => {
    const root = document.documentElement.style;
    root.setProperty("--sub-scale", String(subScale(s)));
    root.setProperty("--sub-orig-scale", String(origScale(s)));
    root.setProperty("--sub-lift", `${subLift(s)}%`);
    root.setProperty("--chat-size", `${chatTextSize(s)}px`);
    root.setProperty("--chat-font", fontStack(s.chatFont, "system"));
    document.documentElement.dataset.chatStamps = s.chatStamps ?? "show";
    const f = POSTER_FONTS.find((x) => x.id === SUB_FONTS[s.subtitleFont ?? "sans"]);
    if (f?.css) void loadCss(f.css).catch(() => {});
    root.setProperty("--sub-font", f ? `${f.family}, var(--font, system-ui)` : "inherit");
    document.documentElement.dataset.subLook = s.subtitleLook ?? "outline";
    document.documentElement.dataset.nextLine = s.audioNextLine ? "on" : "off";
    // 精读 articles (乔木精读 and AI 精读). Legacy "sys" maps to Noto Serif SC.
    root.setProperty("--read-font", fontStack(s.readFont, "serif"));
    // Preload real multi-weight Noto Serif SC + Noto Sans SC when online (falls back cleanly to system fonts offline).
    if (navigator.onLine) {
      for (const id of ["serif", "sans"] as const) {
        const font = POSTER_FONTS.find((x) => x.id === id);
        if (font?.css) void loadCss(font.css).catch(() => {});
      }
    }
    root.setProperty("--read-size", `${s.readSize ?? READ_SIZE.base}px`);
    root.setProperty("--read-leading", String(READ_LEADING[s.readLeading ?? "normal"]));
    document.documentElement.dataset.readPaper = s.readPaper ?? "plain";
    document.documentElement.dataset.readStamps = s.readStamps ?? "show";
  }, [s.subtitleSize, s.subtitleScale, s.subtitleOrigScale, s.subtitleLift, s.subtitleFont, s.subtitleLook, s.chatSize, s.chatTextSize, s.chatFont, s.chatStamps, s.audioNextLine, s.readFont, s.readSize, s.readLeading, s.readPaper, s.readStamps]);
}
