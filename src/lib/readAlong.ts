// Read-along (after the desktop app's lib/readAlong.ts): reads an article aloud a sentence at a time with the
// chosen voice service (voices.ts), says which sentence and which characters are being spoken so the page can highlight them, jumps to any
// sentence, and picks up where the reader left off. The next sentence is made while this one plays.
import { create } from "zustand";
import { useStore } from "../store";
import { stopHooks, stopSpeaking } from "./tts";
import { estimateMarks, spokenChars, type Mark } from "./sentences";
import { t } from "./i18n";
import { serviceOf, speakSystem, synthesize, type Spoken } from "./voices";
import { speechRate } from "./speechRate";

export type ReadState = "idle" | "loading" | "playing" | "paused" | "ended" | "error";

interface ReadAlong {
  /** What is being read (e.g. "deep:<episode id>"); null when nothing is. */
  owner: string | null;
  sentences: string[];
  index: number;
  state: ReadState;
  /** Characters of the current sentence already spoken (estimated from the audio's length). */
  spoken: number;
  error: string | null;
  /** When the error happened, so a page opened later doesn't announce an old one. */
  errorAt: number;
}

export const useReadAlong = create<ReadAlong>(() => ({ owner: null, sentences: [], index: 0, state: "idle", spoken: 0, error: null, errorAt: 0 }));
const set = (p: Partial<ReadAlong>) => useReadAlong.setState(p);

let gen = 0;
let audio: HTMLAudioElement | null = null;
let sharedAudio: HTMLAudioElement | null = null;
let audioSynthRate = 1;
let currentMarks: Mark[] = [];
/** The phone's own voice is speaking the current sentence (no audio element then). */
let system = false;
let raf = 0;
const cache = new Map<string, Promise<Spoken>>();

/** Reuse a single Audio element across sentences so iOS/Android keep the media session alive when the screen locks. */
function getAudioElement(): HTMLAudioElement {
  if (!sharedAudio) {
    sharedAudio = new Audio();
    sharedAudio.preload = "auto";
  }
  return sharedAudio;
}

const progressKey = (owner: string) => `subcast-read:${owner}`;
/** Where the reader stopped last time, if inside the article. */
export function resumeIndex(owner: string, total: number): number {
  try { const i = Number(localStorage.getItem(progressKey(owner))); return i > 0 && i < total ? i : 0; } catch { return 0; }
}
function remember(owner: string, index: number | null) {
  try { if (index == null) localStorage.removeItem(progressKey(owner)); else localStorage.setItem(progressKey(owner), String(index)); } catch { /* private mode */ }
}

function synth(text: string): Promise<Spoken> {
  const s = useStore.getState().settings;
  const svc = serviceOf(s);
  const key = JSON.stringify([svc.id, svc.baseUrl, svc.voice, svc.model, svc.resource, s.ttsRate, text]);
  let p = cache.get(key);
  if (!p) {
    p = synthesize(text);
    p.catch(() => cache.delete(key));
    cache.set(key, p);
    if (cache.size > 60) cache.delete(cache.keys().next().value!);
  }
  return p;
}

/** Stops sound without changing the state (the caller sets it). */
function halt() {
  gen++;
  cancelAnimationFrame(raf);
  currentMarks = [];
  if (audio) {
    audio.onloadedmetadata = null;
    audio.onended = null;
    audio.onerror = null;
    audio.pause();
    audio = null;
  }
  if (system) { system = false; speechSynthesis.cancel(); }
}

function ticker(el: HTMLAudioElement, marks: () => Mark[], g: number) {
  cancelAnimationFrame(raf);
  const tick = () => {
    if (g !== gen || el.paused) return;
    const list = marks();
    if (list.length) { const n = spokenChars(list, el.currentTime); if (n !== useReadAlong.getState().spoken) set({ spoken: n }); }
    raf = requestAnimationFrame(tick);
  };
  raf = requestAnimationFrame(tick);
}

async function playFrom(i: number) {
  const { owner, sentences } = useReadAlong.getState();
  if (!owner) return;
  halt();
  const g = gen;
  if (i >= sentences.length) { set({ state: "ended", index: sentences.length - 1, spoken: 0 }); remember(owner, null); return; }
  set({ index: i, spoken: 0, state: "loading", error: null });
  remember(owner, i);
  const text = sentences[i];
  const fail = (e: unknown) => { if (g === gen) set({ state: "error", error: String((e as Error)?.message ?? e), errorAt: Date.now() }); };
  try {
    const spoken = await synth(text);
    if (g !== gen) return;
    if (spoken.kind === "system") {
      // The phone's voice says where it is word by word, so the spoken part is exact here.
      system = true;
      set({ state: "playing" });
      await speakSystem(text, (char) => { if (g === gen) set({ spoken: char }); });
      if (g !== gen) return;
      system = false;
      set({ spoken: text.length });
      void playFrom(i + 1);
      return;
    }
    if (i + 1 < sentences.length) synth(sentences[i + 1]).catch(() => {});
    const el = getAudioElement();
    el.onloadedmetadata = null;
    el.onended = null;
    el.onerror = null;
    el.src = spoken.url;
    el.defaultPlaybackRate = el.playbackRate = spoken.playbackRate;
    audioSynthRate = spoken.synthesisRate;
    audio = el;
    currentMarks = [];
    el.onloadedmetadata = () => {
      if (g !== gen) return;
      el.playbackRate = spoken.playbackRate;
      currentMarks = estimateMarks(text, el.duration);
    };
    el.onended = () => { set({ spoken: text.length }); if (g === gen) void playFrom(i + 1); };
    el.onerror = () => fail(new Error(t("音频播放失败")));
    await el.play();
    if (g !== gen) { el.pause(); return; }
    set({ state: "playing" });
    ticker(el, () => currentMarks, g);
  } catch (e) { fail(e); }
}

/** Called when Android/iOS resumes the WebView after a screen-off/background transition. */
export function resumeReadAlongAfterBackground() {
  const { state, index, sentences } = useReadAlong.getState();
  if (state !== "playing") return;
  if (audio && audio.paused && !audio.ended) {
    const g = gen;
    const el = audio;
    void el.play().then(() => {
      if (g !== gen) return;
      if (!currentMarks.length && Number.isFinite(el.duration) && el.duration > 0) {
        currentMarks = estimateMarks(sentences[index] ?? "", el.duration);
      }
      ticker(el, () => currentMarks, g);
    }).catch(() => {});
  } else if (audio && !audio.paused) {
    ticker(audio, () => currentMarks, gen);
  }
}

function pauseEpisode() {
  const { player, playing } = useStore.getState();
  if (playing) player?.toggle();
}

/** Starts reading `sentences` for `owner` at sentence `index`. */
export function startReading(owner: string, sentences: string[], index = 0) {
  stopSpeaking(); // anything else reading aloud (and an earlier read-along) stops
  pauseEpisode();
  set({ owner, sentences, index, state: "loading", spoken: 0, error: null });
  void playFrom(index);
}

/** Reads from sentence `i` (tapping a sentence, previous / next). */
export function seekReading(i: number) {
  const { owner, sentences } = useReadAlong.getState();
  if (!owner) return;
  pauseEpisode();
  void playFrom(Math.max(0, Math.min(sentences.length - 1, i)));
}

export function toggleReading() {
  const { state, index, sentences } = useReadAlong.getState();
  if (state === "playing" || state === "loading") {
    if (system && state === "playing") { speechSynthesis.pause(); set({ state: "paused" }); return; }
    if (audio && state === "playing") { audio.pause(); cancelAnimationFrame(raf); set({ state: "paused" }); return; }
    halt();
    set({ state: "paused", spoken: 0 });
    return;
  }
  if (state === "paused" && system) { pauseEpisode(); speechSynthesis.resume(); set({ state: "playing" }); return; }
  if (state === "paused" && audio) {
    pauseEpisode();
    const el = audio, g = gen;
    void el.play().then(() => {
      if (g !== gen) return;
      set({ state: "playing" });
      currentMarks = estimateMarks(sentences[index] ?? "", el.duration);
      ticker(el, () => currentMarks, g);
    }).catch((e) => set({ state: "error", error: String(e?.message ?? e), errorAt: Date.now() }));
    return;
  }
  seekReading(state === "ended" ? 0 : index);
}

export function stopReading() {
  halt();
  set({ owner: null, sentences: [], index: 0, state: "idle", spoken: 0, error: null });
}

// Something else started speaking (another 朗读 button): this stops.
stopHooks.add(() => { if (useReadAlong.getState().owner) stopReading(); });

// The episode starting to play pauses the reading; changing 语速 applies right away.
useStore.subscribe((s, prev) => {
  if (s.playing && !prev.playing && useReadAlong.getState().state === "playing") toggleReading();
  if (s.settings.ttsRate !== prev.settings.ttsRate) {
    if (audio) {
      const next = Math.max(0.5, Math.min(3, speechRate(s.settings.ttsRate) / audioSynthRate));
      audio.defaultPlaybackRate = audio.playbackRate = next;
    } else if (system && useReadAlong.getState().state === "playing") {
      seekReading(useReadAlong.getState().index);
    }
  }
});

if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") resumeReadAlongAfterBackground();
  });
}
