import { useShallow } from "zustand/react/shallow";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { addPluginListener, invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ALargeSmall, Check, Loader2, Maximize2, Minimize2, Play } from "lucide-react";
import { openSubtitleTune } from "./SubtitleTuneSheet";
import { setSubLift } from "../lib/reading";
import { BrandGlyph } from "./BrandGlyph";
import { MobileSheet, presentNativeChoices } from "./MobileSheet";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { api, type Episode } from "../lib/api";
import { audioRoute, plog } from "../lib/playbackLog";
import { selectionFeedback } from "../lib/feedback";
import { clock } from "../lib/format";
import { loadYouTube } from "../lib/youtube";
import { saveLocalCheckpoint, useStore, type PlayerHandle } from "../store";
import { IS_ANDROID, IS_MAC, t, tr } from "../lib/i18n";
import { audioSrc, useOffline } from "../lib/offline";
import { playNext } from "../lib/library";
import { markEnded, notePlaybackProgress } from "../lib/watched";
import { consumeEndOfEpisodeSleepTimer } from "../lib/sleepTimer";
import { scheduleAutoSync } from "../lib/sync";
import { readNativeVideoLayout, useNativeVideoLayout } from "../lib/nativeVideoLayout";
import { useJobs } from "../lib/jobs";
import { buildCues, type Cue } from "./EpisodeView";
import { chapterAt, type Chapter } from "../lib/chapters";
import { STORE } from "../lib/edition";
import { type PlaybackEpisode } from "../lib/playbackMode";

const SAVE_EVERY = 5;
/** Starts an episode as soon as its player exists: right away when it does, or when it appears (a YouTube
 *  player takes a moment to load). Replaces "wait 400 ms and hope". */
export function playSoon(id: string) {
  const s = useStore.getState();
  waiting(true);
  if (s.current?.id === id && s.player?.episodeId === id) { s.player.play(); return; }
  s.set({ playWhenReady: id });
}
function togglePendingPlayback(id: string) {
  const state = useStore.getState();
  if (state.playWhenReady === id) state.set({ playWhenReady: null, loadingSince: null });
  else playSoon(id);
}
/** Jump into normal playback even if the selected player is still opening. */
export function seekEpisode(ep: Episode, time: number) {
  const state = useStore.getState();
  if (state.current?.id === ep.id && state.player?.episodeId === ep.id) {
    state.player.seek(time);
    return;
  }
  if (state.current?.id !== ep.id) state.load({ ...ep, progress: time });
  useStore.setState({ time, playWhenReady: ep.id });
  playSoon(ep.id);
}

export function startPlayWhenReady() {
  return useStore.subscribe((s, prev) => {
    if (s.player && s.player !== prev.player && s.playWhenReady === s.player.episodeId && s.current?.id === s.playWhenReady) {
      const p = s.player;
      useStore.setState({ playWhenReady: null });
      if (useStore.getState().player === p) p.play();
    }
  });
}

/** Playback asked for, sound not there yet: the controls show it, and say more if it takes long. */
export const waiting = (on: boolean) => { const s = useStore.getState(); if (on ? !s.loadingSince : s.loadingSince) s.set({ loadingSince: on ? Date.now() : null }); };
let lastSaved = { id: "", time: 0 };
function flushProgress(ep: Episode, time: number, force = false, flushBlob = false) {
  if (!Number.isFinite(time) || time < 0) return;
  notePlaybackProgress(ep, time);
  if (force || lastSaved.id !== ep.id || Math.abs(time - lastSaved.time) >= SAVE_EVERY) {
    lastSaved = { id: ep.id, time };
    saveLocalCheckpoint(ep.id, time, flushBlob);
    if (time > 0.2 || force) void api.setProgress(ep.id, time).catch(() => {});
  }
}
if (typeof document !== "undefined") {
  const flushOnHide = () => {
    const s = useStore.getState();
    if (!s.current) return;
    noteListening(s.current, false);
    if (s.time > 0) flushProgress(s.current, s.time, true, true);
  };
  document.addEventListener("visibilitychange", () => { if (document.hidden) flushOnHide(); });
  window.addEventListener("pagehide", flushOnHide);
}
// Listening time: wall-clock time while playing, at most 2 s per tick (a seek or a sleeping laptop adds
// nothing), flushed every 20 s and on pause.
let heard = { id: "", show: "", secs: 0, at: 0, translated: false };
function flushHeard() {
  if (heard.secs >= 1) void api.logListen(heard.id, heard.show, heard.secs, heard.translated).catch(() => {});
  heard.secs = 0;
}
export function noteListening(ep: Episode, playing: boolean) {
  const now = performance.now();
  if (heard.id !== ep.id) { flushHeard(); heard = { id: ep.id, show: ep.showId, secs: 0, at: now, translated: false }; }
  if (playing && heard.at) heard.secs += Math.min(2, (now - heard.at) / 1000);
  heard.at = playing ? now : 0;
  heard.translated ||= useStore.getState().settings.subtitleMode !== "original";
  if (heard.secs >= 20 || (!playing && heard.secs > 0)) flushHeard();
}

const introSkipped = new Set<string>();
const outroTriggered = new Set<string>();

function track(ep: Episode, time: number, length?: number, owner?: PlayerHandle | null) {
  if (!Number.isFinite(time) || time < 0) return;
  const s = useStore.getState();
  if (s.current?.id !== ep.id) return;
  if (owner !== undefined && s.player !== owner) return;
  noteListening(ep, s.playing);
  s.set({ time, ...(length ? { length } : {}) });
  notePlaybackProgress(ep, time, length);
  flushProgress(ep, time, false, false);

  if (!s.playing || !s.player || s.player.episodeId !== ep.id) return;
  const skip = ep.showId !== "single" ? s.settings.showSkips?.[ep.showId] : undefined;
  const totalLen = length ?? s.length;
  if (skip?.intro && skip.intro > 0 && time < 2.5 && (!totalLen || totalLen > skip.intro + 15) && !introSkipped.has(ep.id)) {
    introSkipped.add(ep.id);
    s.player.seek(skip.intro);
    s.notify(t("已跳过片头 {s} 秒", { s: skip.intro }));
    return;
  }
  if (skip?.outro && skip.outro > 0 && totalLen > skip.outro + 30 && time >= totalLen - skip.outro && !outroTriggered.has(ep.id)) {
    outroTriggered.add(ep.id);
    flushProgress(ep, totalLen, true, true);
    markEnded(ep, totalLen);
    scheduleAutoSync();
    s.notify(t("已跳过片尾 {s} 秒", { s: skip.outro }));
    if (!consumeEndOfEpisodeSleepTimer()) void playNext();
    else s.player.pause?.();
    return;
  }
}

function syncBuffer(el: HTMLMediaElement, id: string) {
  const s = useStore.getState();
  if (s.player?.episodeId !== id || s.current?.id !== id) return;
  let end = 0;
  for (let i = 0; i < el.buffered.length; i++) {
    if (el.buffered.start(i) <= el.currentTime + 0.1 && el.buffered.end(i) >= el.currentTime) {
      end = el.buffered.end(i);
      break;
    }
  }
  if (s.bufferedUntil !== end) s.set({ bufferedUntil: end });
}

function mediaHandle(el: HTMLMediaElement, episodeId: string) {
  const play = () => {
    if (el.error) el.load();
    if (el.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) waiting(true);
    void el.play().catch((error: Error) => {
      if (error.name === "AbortError" || useStore.getState().player?.episodeId !== episodeId) return;
      useStore.setState({ playing: false, loadingSince: null });
      if (!el.error) useStore.getState().notify(t("播放失败，请再点一次播放"));
    });
  };
  return {
    episodeId, play,
    seek: (time: number) => {
      const target = Math.max(0, Number.isFinite(el.duration) ? Math.min(time, el.duration) : time);
      el.currentTime = target;
      if (useStore.getState().current?.id === episodeId) useStore.setState({ time: target });
      play();
    },
    pause: () => el.pause(),
    toggle: () => el.paused ? play() : el.pause(),
    setRate: (rate: number) => { el.playbackRate = rate; },
    toggleMute: () => { el.muted = !el.muted; return el.muted; },
  };
}

/** The audio element lives at the app root so playback continues while browsing. */
export function AudioEngine() {
  const current = useStore((s) => s.current);
  return current && !current.videoId ? <SelectedAudio key={current.id} audio={current} /> : null;
}

function SelectedAudio({ audio }: { audio: PlaybackEpisode }) {
  const saved = useOffline((s) => !!s.saved[audio.id]);
  const pending = useStore((s) => s.playWhenReady === audio.id);
  const videoId = audio.audioOnlyVideoId;
  const needsYouTube = !!videoId && !saved && !audio.audioUrl;
  // Once resolution starts, an arriving download or publisher URL must not unmount
  // the player and lose the current play request. Reconsider sources on explicit retry.
  const [pinned, setPinned] = useState(false);
  useEffect(() => { if (pending && needsYouTube) setPinned(true); }, [pending, needsYouTube]);
  if (videoId && (pinned || needsYouTube)) {
    return <YouTubeAudio key={videoId} audio={audio} videoId={videoId} onRetrySource={() => {
      if (needsYouTube) return false;
      setPinned(false);
      return true;
    }} />;
  }
  return <EpisodeAudio audio={audio} />;
}

function YouTubeAudio({ audio, videoId, onRetrySource }: { audio: Episode; videoId: string; onRetrySource: () => boolean }) {
  const [attempt, setAttempt] = useState(0);
  const [url, setUrl] = useState<string>();
  const [failed, setFailed] = useState(false);
  const pending = useStore((s) => s.playWhenReady === audio.id);
  const [started, setStarted] = useState(false);
  const loadingSince = useStore((s) => s.current?.id === audio.id ? s.loadingSince : null);
  useEffect(() => { if (pending) setStarted(true); }, [pending]);
  useEffect(() => {
    if (!started || !loadingSince || failed) return;
    // Include relay and decoder startup, not only the resolver request.
    const timer = window.setTimeout(() => {
      if (useStore.getState().loadingSince === loadingSince) setFailed(true);
    }, Math.max(0, 30_000 - (Date.now() - loadingSince)));
    return () => window.clearTimeout(timer);
  }, [started, loadingSince, failed]);
  useEffect(() => {
    if (!started) return;
    let active = true;
    void api.youtubeAudio(videoId).then(({ url }) => {
      if (active) setUrl(url);
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [videoId, attempt, started]);
  if (failed) return <AudioFailed ep={audio} asked={!!loadingSince} reason={t("这集暂时取不到音轨，可以切回视频")} onRetry={() => {
    if (onRetrySource()) return;
    setUrl(undefined);
    setFailed(false);
    setAttempt((n) => n + 1);
  }} />;
  return url ? <WebAudio audio={audio} override={url} onFail={() => setFailed(true)} /> : null;
}

type AudioRoute = "system-local" | "system" | "system-relay" | "web" | "web-original" | "web-relay";
const mediaError = (code: number) =>
  code === 2 ? t("网络中断，音频没能下载下来") : code === 3 ? t("音频文件解码失败") : code === 4 ? t("这个音频地址或格式播放不了") : "";

const HAS_SYSTEM_AUDIO = IS_MAC || IS_ANDROID;

/** Audio never gives up on the first error (after the desktop app): a local copy that won't open falls back to the
 *  original address, the system player gets a second try through SubCast's loopback route (proxy, then direct;
 *  a real audio type when the host sends octet-stream), then the web player tries both. Pressing play after
 *  everything failed starts over. */
function EpisodeAudio({ audio }: { audio: Episode }) {
  const saved = useOffline((s) => s.saved[audio.id]?.path);
  const playing = useStore((s) => s.playing);
  const [local, setLocal] = useState(!!saved);
  useEffect(() => { if (!playing || !saved) setLocal(!!saved); }, [saved, playing]);
  const remote = /^https?:\/\//i.test(audio.audioUrl ?? "");
  const routes: AudioRoute[] = local
    ? (HAS_SYSTEM_AUDIO
        ? (remote ? ["system-local", "web", "web-original", "web-relay"] : ["system-local", "web"])
        : (remote ? ["web", "web-original", "web-relay"] : ["web"]))
    : HAS_SYSTEM_AUDIO && remote ? ["system", "system-relay", "web-original", "web-relay"] : ["web", "web-original", "web-relay"];
  const key = routes.join();
  const [stage, setStage] = useState(0);
  const [relay, setRelay] = useState<string | null>(null);
  const why = useRef("");
  const asked = useRef(false);
  useEffect(() => { setStage(0); }, [audio.audioUrl, key]);
  const route = routes[stage] as AudioRoute | undefined;
  useEffect(() => { plog.start("audio", audio.id, audio.title); }, [audio.id, audio.title]);
  useEffect(() => {
    if (route) plog.route("audio", audio.id, route);
    if (import.meta.env.DEV) console.log(`[audio-route] ${audio.id} ${route ?? "failed"} @${Math.round(performance.now())}`);
  }, [audio.id, route]);
  const advance = (from: number, reason = "") => {
    if (reason) {
      why.current = reason;
      plog.error("audio", audio.id, reason);
    }
    const s = useStore.getState();
    if (s.current?.id === audio.id && (s.playing || s.loadingSince || s.playWhenReady === audio.id)) asked.current = true;
    if (asked.current) s.set({ playWhenReady: audio.id });
    setStage((n) => (n === from ? n + 1 : n));
  };
  // Asked to play, and after 20 s not a second of sound has arrived: the host is stalling, try the next route.
  const stalled = useStore((s) => s.current?.id === audio.id && !!s.loadingSince && s.bufferedUntil === 0 && s.time === (s.current?.progress ?? 0) ? s.loadingSince : 0);
  useEffect(() => {
    if (!stalled || !route) return;
    const timer = window.setTimeout(() => {
      const s = useStore.getState();
      if (s.loadingSince === stalled && s.bufferedUntil === 0) advance(stage, t("网络太慢，音频迟迟没有开始"));
    }, Math.max(0, 20_000 - (Date.now() - stalled)));
    return () => window.clearTimeout(timer);
  }, [stalled, stage]);
  const relayed = route === "system-relay" || route === "web-relay";
  useEffect(() => {
    if (!relayed || relay || !audio.audioUrl) return;
    let on = true;
    api.audioStream(audio.audioUrl).then((u) => { if (on) setRelay(u); }).catch(() => { if (on) advance(stage); });
    return () => { on = false; };
  }, [relayed, audio.audioUrl]);

  if (!route) {
    plog.fail("audio", audio.id, why.current || "all-routes-failed");
    return <AudioFailed ep={audio} asked={asked.current} reason={why.current} onRetry={() => { why.current = ""; asked.current = true; setRelay(null); setStage(0); }} />;
  }
  if (route === "system-local" || route === "system" || route === "system-relay") {
    const localUrl = saved ? (saved.startsWith("file://") ? saved : encodeURI(`file://${saved}`)) : null;
    const src = route === "system-local" ? localUrl : route === "system" ? audio.audioUrl! : relay;
    if (!src) return null;
    return <SystemAudio key={route} ep={audio} src={src} onFallback={(failure) => {
      // The bridge itself failing means the native player is out: go straight to the web player.
      if (failure === "bridge") { const s = stage; setStage(routes.indexOf("web-original") >= 0 ? routes.indexOf("web-original") : s + 1); return; }
      advance(stage);
    }} />;
  }
  const src = route === "web" ? audioSrc(audio) : route === "web-original" ? audio.audioUrl : relay;
  if (!src) return null;
  return <WebAudio key={route} audio={audio} override={route === "web" ? undefined : src}
    onFail={(code) => advance(stage, mediaError(code))} />;
}

/** Every route failed: says why once, and a press on play starts over. */
function AudioFailed({ ep, asked, reason, onRetry }: { ep: Episode; asked: boolean; reason: string; onRetry: () => void }) {
  const retry = useRef(onRetry);
  retry.current = onRetry;
  useEffect(() => {
    const s = useStore.getState();
    s.set({ playing: false, loadingSince: null, playWhenReady: null });
    if (asked || s.playing || s.loadingSince || s.playWhenReady === ep.id) s.notify(`${reason || t("音频加载失败")}${t("，点播放再试一次")}`);
    const again = () => { useStore.setState({ playWhenReady: ep.id }); waiting(true); retry.current(); };
    const handle: PlayerHandle = {
      episodeId: ep.id, play: again, toggle: again, pause: () => {},
      seek: (time) => { useStore.setState({ time }); again(); },
      setRate: () => {}, toggleMute: () => false,
    };
    s.set({ player: handle });
    return () => { if (useStore.getState().player === handle) useStore.getState().set({ player: null }); };
  }, [ep.id]);
  return null;
}

type MediaStatus = {
  session: string; event: string; playing: boolean; waiting: boolean; revision: number;
  time: number; duration: number; buffer: number; lift?: number;
};
type SystemFailure = "bridge" | "source";
type NativeCommand = (action: string, values?: object) => Promise<void>;

/** The bilingual subtitle timeline for players that draw captions themselves (native and system full screen).
 *  Rebuilt at most every 2 s while a translation streams in. */
function useCueTimeline(ep: Episode): Cue[] | null {
  const transcript = useJobs((s) => s.transcripts[ep.id]);
  const items = useJobs((s) => s.translations[ep.id]?.items);
  const mode = useStore((s) => s.settings.subtitleMode);
  const [cues, setCues] = useState<Cue[] | null>(null);
  const built = useRef(0);
  useEffect(() => {
    if (!transcript) { setCues(null); return; }
    const wait = Math.max(0, 2000 - (Date.now() - built.current));
    const timer = window.setTimeout(() => { built.current = Date.now(); setCues(buildCues(transcript.segments, items, mode)); }, wait);
    return () => window.clearTimeout(timer);
  }, [transcript, items, mode]);
  return cues;
}

const vttTime = (x: number) => {
  const ms = Math.max(0, Math.round(x * 1000));
  const h = Math.floor(ms / 3_600_000), m = Math.floor(ms / 60_000) % 60, sec = Math.floor(ms / 1000) % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}.${String(ms % 1000).padStart(3, "0")}`;
};
const vttText = (x: string) => x.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
/** A WebVTT file of the timeline: iOS shows it in its own full-screen video player, where page overlays can't go. */
function useCueTrack(ep: Episode): string | null {
  const cues = useCueTimeline(ep);
  const origFirst = useStore((s) => s.settings.subtitleOrder === "orig-first");
  const url = useMemo(() => {
    if (!cues?.length) return null;
    const body = cues.map((c, i) => `${i + 1}\n${vttTime(c.s)} --> ${vttTime(c.e)}\n${(origFirst ? [c.o, c.zh] : [c.zh, c.o]).filter(Boolean).map((x) => vttText(x!)).join("\n")}`).join("\n\n");
    return URL.createObjectURL(new Blob([`WEBVTT\n\n${body}\n`], { type: "text/vtt" }));
  }, [cues, origFirst]);
  useEffect(() => () => { if (url) URL.revokeObjectURL(url); }, [url]);
  return url;
}

/** Audio and direct video share one AVPlayer session, timeline and transport. */
function useSystemPlayback(ep: Episode, src: string, video: boolean, onFallback: (failure: SystemFailure) => void) {
  const fallbackRef = useRef(onFallback);
  fallbackRef.current = onFallback;
  const [command, setCommand] = useState<NativeCommand | null>(null);
  useEffect(() => {
    const session = Math.random().toString(36).slice(2) + Date.now().toString(36);
    let active = true, failed = false, muted = false, requested = false, played = false, registered = false;
    let lastPosition = 0;
    let revision = 0;
    let pending = Promise.resolve<unknown>(undefined);
    const fallback = (reason: SystemFailure) => {
      if (!active || failed) return;
      failed = true;
      if (requested) useStore.setState({ playWhenReady: ep.id });
      fallbackRef.current(reason);
    };
    const send: NativeCommand = (action, values = {}) => {
      const run = pending.catch(() => {}).then(async () => {
        if (active || action === "dispose") await invoke("plugin:mobile|podcast_audio", { command: { session, action, ...values } });
      });
      pending = run.catch(() => {});
      return run;
    };
    const transport = (action: string, values?: object) => { void send(action, values).catch(() => fallback("bridge")); };
    const setIntent = (action: "play" | "pause" | "seek", value?: number) => {
      requested = action !== "pause";
      waiting(requested);
      transport(action, { value, revision: ++revision });
    };
    const pause = () => setIntent("pause");
    const play = () => setIntent("play");
    const handle: PlayerHandle = {
      episodeId: ep.id, systemVideo: video,
      play, pause,
      toggle: () => requested ? pause() : play(),
      seek: (value) => { useStore.setState({ time: value }); flushProgress(ep, value, true, true); setIntent("seek", value); },
      setRate: (value) => transport("rate", { value }),
      toggleMute: () => { muted = !muted; transport("mute", { value: muted ? 1 : 0 }); return muted; },
    };
    const listener = addPluginListener<MediaStatus>("mobile", "podcast", (status) => {
      const s = useStore.getState();
      if (!active || failed || status.session !== session || s.current?.id !== ep.id || !!s.current.videoId !== video) return;
      if (registered && s.player !== handle) return;
      if (status.event === "failed") { fallback("source"); return; }
      if (!["interrupted", "resumed", "ended", "remote"].includes(status.event) && status.revision < revision) return;
      if (status.event === "interrupted" || (s.playing && !status.playing)) flushProgress(ep, status.time, true, true);
      lastPosition = status.time;
      played ||= status.playing;
      s.set({ playing: status.playing, bufferedUntil: status.buffer });
      requested = status.playing || status.waiting;
      waiting(status.waiting);
      track(ep, status.time, status.duration, registered ? handle : undefined);
      if (status.event === "ended") {
        const finalSec = status.duration || status.time;
        flushProgress(ep, finalSec, true, true);
        markEnded(ep, finalSec);
        scheduleAutoSync();
        if (!consumeEndOfEpisodeSleepTimer()) void playNext();
      }
    });
    const onVisible = () => { if (!document.hidden && active) void send("status").catch(() => {}); };
    document.addEventListener("visibilitychange", onVisible);
    void listener.then(async () => {
      if (!active) return;
      const s = useStore.getState();
      await send("prepare", { episodeId: ep.id, url: src, value: s.time, rate: s.settings.playbackRate, video });
      if (active && !failed) {
        registered = true;
        useStore.setState({ player: handle });
        setCommand(() => send);
      }
    }).catch(() => fallback("bridge"));
    return () => {
      active = false;
      document.removeEventListener("visibilitychange", onVisible);
      if (useStore.getState().player === handle) useStore.setState({ player: null, bufferedUntil: 0, playing: false });
      if (played && lastPosition > 0) flushProgress(ep, lastPosition, true, true);
      void send("dispose").catch(() => {});
      void listener.then((l) => l.unregister()).catch(() => {});
    };
  }, [ep.id, src, video]);
  return command;
}

function SystemAudio({ ep, src, onFallback }: { ep: Episode; src: string; onFallback: (failure: SystemFailure) => void }) {
  useSystemPlayback(ep, src, false, onFallback);
  return null;
}

function SystemVideo({ ep, src, onFallback }: { ep: Episode; src: string; onFallback: (failure: SystemFailure) => void }) {
  const stage = useRef<HTMLDivElement>(null);
  const { playing, loading } = useStore(useShallow((s) => ({ playing: s.playing, loading: !!s.loadingSince })));
  const command = useSystemPlayback(ep, src, true, onFallback);
  const cues = useCueTimeline(ep);
  useEffect(() => { if (command && cues) void command("video-cues", { cues }).catch(() => {}); }, [command, cues]);
  const layout = useMemo(() => command ? (value: object) => command("video-layout", { layout: value }) : null, [command]);
  useNativeVideoLayout(stage, layout);
  return <div className="system-video-frame" ref={stage} data-system-video>
    <img src={`https://i.ytimg.com/vi/${ep.videoId}/hqdefault.jpg`} alt="" />
    <button className="inline-video-toggle" aria-label={playing || loading ? t("暂停") : t("播放")} onClick={() => {
      const { player } = useStore.getState();
      selectionFeedback();
      if (player?.episodeId === ep.id) player.toggle(); else togglePendingPlayback(ep.id);
    }}>
      {!playing && <span>{loading ? <Loader2 size={24} className="spin" /> : <BrandGlyph name="play" size={29} />}</span>}
    </button>
    <button className="inline-fullscreen" aria-label={t("全屏播放")} onClick={() => {
      if (command) void command("video-fullscreen").catch(() => toggleTheater(true));
      else toggleTheater(true);
    }}><Maximize2 size={19} /></button>
  </div>;
}

type VoiceBoostChain = { ctx: AudioContext; boost: BiquadFilterNode; hp: BiquadFilterNode };
const voiceChains = new WeakMap<HTMLAudioElement, VoiceBoostChain>();

function applyVoiceBoost(el: HTMLAudioElement, enabled: boolean) {
  let chain = voiceChains.get(el);
  if (!chain && enabled) {
    try {
      const AC = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!AC) return;
      const ctx = new AC();
      const src = ctx.createMediaElementSource(el);
      const hp = ctx.createBiquadFilter();
      hp.type = "highpass";
      hp.frequency.value = 95;
      const boost = ctx.createBiquadFilter();
      boost.type = "peaking";
      boost.frequency.value = 2400;
      boost.Q.value = 1.0;
      boost.gain.value = 3.5;
      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -22;
      comp.ratio.value = 3;
      src.connect(hp);
      hp.connect(boost);
      boost.connect(comp);
      comp.connect(ctx.destination);
      chain = { ctx, boost, hp };
      voiceChains.set(el, chain);
    } catch { return; }
  }
  if (!chain) return;
  if (enabled && chain.ctx.state === "suspended") void chain.ctx.resume().catch(() => {});
  chain.hp.frequency.value = enabled ? 95 : 10;
  chain.boost.gain.value = enabled ? 3.5 : 0;
}

function WebAudio({ audio, override, onFail }: { audio: Episode; override?: string; onFail: (code: number) => void }) {
  const rate = useStore((s) => s.settings.playbackRate);
  const voiceBoost = useStore((s) => !!s.settings.voiceBoost);
  const ref = useRef<HTMLAudioElement>(null);
  const handleRef = useRef<PlayerHandle | null>(null);
  const carryRef = useRef<number | null>(null);
  const saved = useOffline((s) => s.saved[audio.id]?.path);
  // A completed download takes over at the next pause. Also notice audio URLs hydrated after a queue starts.
  const pick = () => override ?? audioSrc(audio);
  const [src, setSrc] = useState(pick);
  const playingAt = () => {
    const el = ref.current;
    return el && el.readyState > 0 ? el.currentTime : useStore.getState().time;
  };
  useEffect(() => {
    const el = ref.current;
    if (!el || el.paused) {
      const next = pick();
      if (next !== src) {
        if (el && el.readyState > 0) carryRef.current = playingAt();
        setSrc(next);
      }
    }
  }, [audio.audioUrl, saved, override]);
  // A remote address gets one quiet reload before the next route (servers drop the first request now and then).
  const retried = useRef(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const handle = mediaHandle(el, audio.id);
    handleRef.current = handle;
    useStore.getState().set({ player: handle });
    return () => {
      if (handleRef.current === handle) handleRef.current = null;
      if (useStore.getState().player === handle) useStore.getState().set({ player: null });
    };
  }, [audio.id, !!src]);

  useEffect(() => { if (ref.current) ref.current.playbackRate = rate; }, [rate, src]);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (voiceBoost || voiceChains.has(el)) applyVoiceBoost(el, voiceBoost);
  }, [voiceBoost, src]);
  useEffect(() => { if (src) plog.route("audio", audio.id, audioRoute(src)); }, [audio.id, src]);

  if (!src) return null;
  return (
    <audio
      ref={ref}
      src={src}
      preload="auto"
      onLoadedMetadata={(e) => {
        const el = e.currentTarget;
        el.playbackRate = rate;
        const s = useStore.getState();
        const start = carryRef.current ?? (s.current?.id === audio.id ? s.time : audio.progress);
        carryRef.current = null;
        if (start > 0 && (!Number.isFinite(el.duration) || start < el.duration)) el.currentTime = start;
        track(audio, el.currentTime, el.duration, handleRef.current);
      }}
      onProgress={(e) => syncBuffer(e.currentTarget, audio.id)}
      onSeeked={(e) => syncBuffer(e.currentTarget, audio.id)}
      onTimeUpdate={(e) => track(audio, e.currentTarget.currentTime, undefined, handleRef.current)}
      onPlay={() => {
        if (!handleRef.current || useStore.getState().player !== handleRef.current) return;
        plog.wantPlay();
        useStore.getState().set({ playing: true });
        if (ref.current && ref.current.readyState < 3) waiting(true);
      }}
      onWaiting={() => { if (handleRef.current && useStore.getState().player === handleRef.current) { waiting(true); plog.step("audio", audio.id, "stall"); } }}
      onPlaying={() => { if (handleRef.current && useStore.getState().player === handleRef.current) { waiting(false); plog.sound("audio", audio.id); } }}
      onPause={(e) => {
        if (!handleRef.current || useStore.getState().player !== handleRef.current) return;
        waiting(false);
        useStore.getState().set({ playing: false });
        const at = e.currentTarget.currentTime;
        flushProgress(audio, at, true, true);
        const next = pick();
        if (next !== src) {
          carryRef.current = at;
          setSrc(next);
        }
      }}
      onEnded={(e) => {
        if (!handleRef.current || useStore.getState().player !== handleRef.current) return;
        const finalSec = e.currentTarget.duration || e.currentTarget.currentTime;
        flushProgress(audio, finalSec, true, true);
        markEnded(audio, finalSec);
        scheduleAutoSync();
        if (!consumeEndOfEpisodeSleepTimer()) void playNext();
      }}
      onError={(e) => {
        const el = e.currentTarget, code = el.error?.code ?? 0;
        if (code === 1) return; // aborted: a new source is on its way
        plog.error("audio", audio.id, `media:${code}`);
        if (!retried.current && code === 2 && /^https?:/i.test(src)) {
          retried.current = true;
          const at = el.currentTime;
          el.load();
          if (at > 0) el.currentTime = at;
          if (useStore.getState().loadingSince || useStore.getState().playing) void el.play().catch(() => {});
          return;
        }
        onFail(code);
      }}
    />
  );
}

/** Our subtitles replace YouTube's: turning the caption module off alone is not enough when the viewer has captions on. */
function hideYouTubeCaptions(player: any) {
  try { player.setOption?.("captions", "track", {}); } catch { /* module not loaded yet */ }
  try { player.unloadModule?.("captions"); player.unloadModule?.("cc"); } catch { /* not loaded */ }
}

export const RATES = [0.8, 1, 1.15, 1.25, 1.5, 1.75, 2, 3];

/** Store edition on iOS: YouTube's official IFrame player embedded inline over the video slot with bilingual captions. */
function InlineEmbedVideo({ ep, onFailed }: { ep: Episode; onFailed: (reason: string) => void }) {
  const stage = useRef<HTMLDivElement>(null);
  const failedRef = useRef(onFailed);
  failedRef.current = onFailed;
  const sessionRef = useRef<string | null>(null);
  const [preparedSession, setPreparedSession] = useState<string | null>(null);
  const cues = useCueTimeline(ep);
  useEffect(() => {
    if (!preparedSession || !cues) return;
    void invoke("plugin:mobile|podcast_audio", { command: { session: preparedSession, action: "embed-cues", cues } }).catch(() => {});
  }, [preparedSession, cues]);
  const layout = useMemo(() => preparedSession
    ? (value: object) => invoke("plugin:mobile|podcast_audio", { command: { session: preparedSession, action: "embed-layout", layout: value } })
    : null, [preparedSession]);
  useNativeVideoLayout(stage, layout);

  useEffect(() => {
    const session = Math.random().toString(36).slice(2) + Date.now().toString(36);
    sessionRef.current = session;
    let active = true, failed = false, muted = false, requested = false, waitingSince = 0, played = false, registered = false;
    let lastPosition = useStore.getState().current?.id === ep.id ? useStore.getState().time : ep.progress;
    let revision = 0;
    let pending = Promise.resolve<unknown>(undefined);
    const fail = (reason: string) => {
      if (!active || failed) return;
      failed = true;
      waiting(false);
      useStore.setState({ playing: false, playWhenReady: null });
      failedRef.current(reason);
    };
    const send: NativeCommand = (action, values = {}) => {
      const run = pending.catch(() => {}).then(async () => {
        if (active || action === "embed-dispose") await invoke("plugin:mobile|podcast_audio", { command: { session, action, ...values } });
      });
      pending = run.catch(() => {});
      return run;
    };
    const setIntent = (action: "embed-play" | "embed-pause" | "embed-seek", value?: number) => {
      requested = action !== "embed-pause";
      waitingSince = requested ? Date.now() : 0;
      waiting(requested);
      void send(action, { value, revision: ++revision }).catch(() => fail(t("暂时无法播放视频")));
    };
    const play = () => setIntent("embed-play");
    const pause = () => setIntent("embed-pause");
    const handle: PlayerHandle = {
      episodeId: ep.id,
      systemVideo: true,
      play,
      pause,
      toggle: () => {
        const isPlaying = useStore.getState().playing;
        if (isPlaying) pause();
        else if (requested && waitingSince && Date.now() - waitingSince < 3000) pause();
        else play();
      },
      seek: (value) => { useStore.setState({ time: value }); flushProgress(ep, value, true, true); setIntent("embed-seek", value); },
      setRate: (rate) => { void send("embed-rate", { rate }).catch(() => {}); },
      toggleMute: () => { muted = !muted; void send("embed-mute", { value: muted ? 1 : 0 }).catch(() => {}); return muted; },
    };
    const listener = addPluginListener<MediaStatus>("mobile", "podcast", (status) => {
      const s = useStore.getState();
      if (!active || failed || status.session !== session || s.current?.id !== ep.id || !s.current.videoId) return;
      if (registered && s.player !== handle) return;
      if (status.event === "failed") { fail(t("暂时无法播放视频")); return; }
      if (status.event === "fullscreen-exit") {
        if (s.theater) toggleTheater(false);
        return;
      }
      if (status.event === "subtitle-lift" && typeof status.lift === "number") {
        setSubLift(status.lift);
        return;
      }
      if (!["ready", "ended", "fullscreen-exit", "subtitle-lift"].includes(status.event) && status.revision < revision) return;
      if (s.playing && !status.playing) flushProgress(ep, status.time, true, true);
      lastPosition = status.time;
      played ||= status.playing;
      s.set({ playing: status.playing });
      requested = status.playing;
      waitingSince = status.waiting ? (waitingSince || Date.now()) : 0;
      waiting(status.waiting);
      track(ep, status.time, status.duration || undefined, registered ? handle : undefined);
      if (status.event === "ended") {
        const finalSec = status.duration || status.time;
        flushProgress(ep, finalSec, true, true);
        markEnded(ep, finalSec);
        scheduleAutoSync();
        if (!consumeEndOfEpisodeSleepTimer()) void playNext();
      }
    });
    void listener.then(async () => {
      if (!active) return;
      const s = useStore.getState();
      const startTime = s.current?.id === ep.id ? s.time : ep.progress;
      const autoplay = s.playWhenReady === ep.id;
      if (autoplay) {
        requested = true;
        waitingSince = Date.now();
        useStore.setState({ playWhenReady: null });
      }
      const initialLayout = readNativeVideoLayout(stage.current);
      await send("embed-prepare", {
        episodeId: ep.id,
        youtubeID: ep.videoId,
        value: startTime,
        rate: s.settings.playbackRate,
        autoplay,
        layout: initialLayout ?? undefined,
        cues: cues ?? [],
      });
      if (active && !failed) {
        registered = true;
        useStore.setState({ player: handle });
        setPreparedSession(session);
      }
    }).catch(() => fail(t("暂时无法播放视频")));
    return () => {
      active = false;
      sessionRef.current = null;
      setPreparedSession(null);
      if (useStore.getState().player === handle) useStore.setState({ player: null, playing: false });
      if (played && lastPosition > 0) flushProgress(ep, lastPosition, true, true);
      void send("embed-dispose").catch(() => {});
      void listener.then((l) => l.unregister()).catch(() => {});
    };
  }, [ep.id]);

  return <div className="system-video-frame inline-yt-frame" ref={stage} data-system-video>
    <img src={`https://i.ytimg.com/vi/${ep.videoId}/hqdefault.jpg`} alt="" />
  </div>;
}

/** On iOS, direct video uses AVPlayer with the system full-screen controls.
 * Android tries the embed first. Each failed source advances at most once. */
export function YouTubePlayer({ ep, overlay, onUnplayable, onRecoveryChange }: {
  ep: Episode; overlay?: React.ReactNode; onUnplayable?: () => void; onRecoveryChange?: (showing: boolean) => void;
}) {
  // The store edition plays YouTube only in YouTube's own embedded player.
  const routes = STORE ? ["embed"] as const : IS_MAC ? ["native-hls", "relay-hls", "relay-mp4", "embed"] as const : ["embed", "relay-hls", "relay-mp4", "mp4"] as const;
  const [attempt, setAttempt] = useState(0);
  const [webAttempt, setWebAttempt] = useState(-1);
  const [media, setMedia] = useState<{ url: string; kind: "hls" | "mp4"; attempt: number } | null>(null);
  const [reason, setReason] = useState("");
  const [openingBackup, setOpeningBackup] = useState(false);
  const [embedFailed, setEmbedFailed] = useState(false);
  const route = routes[attempt];
  const nativeBackup = IS_MAC && !STORE && route === "embed";
  // Store edition: when the inline embed fails, YouTube's player in a native sheet is the backup.
  const embedBackup = IS_MAC && (nativeBackup || (STORE && !route));
  // Store edition on iPhone: YouTube's own player embedded inline in a native WKWebView (with https origin so
  // YouTube never returns error 153), and bilingual subtitles drawn inside it.
  const sheetOnly = STORE && IS_MAC;
  const showingRecovery = sheetOnly ? embedFailed : (!route || nativeBackup);
  const theater = useStore((s) => s.theater);
  const pending = useStore((s) => s.playWhenReady === ep.id);
  const cues = useCueTimeline(ep);
  const fail = (message: string) => {
    const s = useStore.getState();
    if (s.current?.id !== ep.id || !s.current.videoId) return;
    if (s.playing || s.loadingSince) s.set({ playWhenReady: ep.id });
    setReason(message);
    setAttempt((n) => n === attempt ? n + 1 : n);
  };
  useEffect(() => { setEmbedFailed(false); }, [ep.id]);
  useEffect(() => { onRecoveryChange?.(showingRecovery); }, [showingRecovery, onRecoveryChange]);
  useEffect(() => {
    useStore.setState({ bufferedUntil: 0 });
    if (sheetOnly) return;
    if (showingRecovery) {
      useStore.setState({ playing: false, loadingSince: null, playWhenReady: null });
      return;
    }
    if (route === "embed") return;
    let active = true;
    void api.youtubeStream(ep.videoId!, route, route !== "native-hls").then((result) => {
      if (active) setMedia({ ...result, attempt });
    }).catch((err) => { if (active) fail(tr(String(err?.message ?? err))); });
    return () => { active = false; };
  }, [ep.id, attempt]);
  useEffect(() => () => { if (useStore.getState().theater) toggleTheater(false); }, []);
  const openBackup = async () => {
    if (openingBackup) return;
    setOpeningBackup(true);
    try {
      const time = await invoke<number>("plugin:mobile|podcast_audio", {
        command: {
          action: "present-embed", session: ep.id, youtubeID: ep.videoId, value: useStore.getState().time,
          youtubeLabels: { title: t("视频"), close: t("关闭"), unavailable: t("暂时无法播放视频") },
          cues: cues ?? [],
        },
      });
      if (useStore.getState().current?.id === ep.id && Number.isFinite(time)) {
        useStore.setState({ time });
        void api.setProgress(ep.id, time).catch(() => {});
      }
    } catch {
      useStore.getState().notify(t("暂时无法播放视频"));
    } finally {
      setOpeningBackup(false);
    }
  };
  const openVideo = () => {
    const time = Math.floor(useStore.getState().time);
    void openUrl(`https://www.youtube.com/watch?v=${ep.videoId}&t=${time}s`);
  };
  if (sheetOnly) return (
    <div className={`video ${theater ? "theater" : ""}`}>
      {embedFailed ? (
        <div className="video-error" role="status">
          <div>
            <p title={reason}>{t("暂时无法播放视频")}</p>
            {reason && <p className="video-error-reason">{reason}</p>}
            <div className="row-actions">
              <button className="btn primary sm" onClick={() => { setEmbedFailed(false); setAttempt((n) => n + 1); playSoon(ep.id); }}>{t("重试")}</button>
              {onUnplayable && <button className="btn sm" onClick={onUnplayable}>{t("仅音频")}</button>}
              <button className="btn sm" onClick={openVideo}>{t("在 YouTube 打开")}</button>
            </div>
          </div>
        </div>
      ) : (
        <InlineEmbedVideo key={`${ep.id}-${attempt}`} ep={ep} onFailed={(msg) => { setReason(msg); setEmbedFailed(true); }} />
      )}
      {overlay}
    </div>
  );
  return (
    <div className={`video ${theater ? "theater" : ""}`}>
      {showingRecovery ? <div className="video-error" role="status">
        <div>
          <p title={reason}>{nativeBackup ? t("换一种方式播放") : t("暂时无法播放视频")}</p>
          {reason && <p className="video-error-reason">{reason}</p>}
          <div className="row-actions">
            {embedBackup && <button className="btn primary sm" disabled={openingBackup} onClick={() => void openBackup()}><BrandGlyph name="play" size={17} />{t("在应用内观看")}</button>}
            <button className="btn sm" onClick={() => { playSoon(ep.id); setMedia(null); setWebAttempt(-1); setAttempt(0); }}>{t("重试")}</button>
            {onUnplayable && <button className="btn sm" onClick={onUnplayable}>{t("仅音频")}</button>}
            {(STORE || !IS_MAC) && <button className="btn sm" onClick={openVideo}>{t("在 YouTube 打开")}</button>}
          </div>
        </div>
      </div> : route === "embed" ? <EmbedVideo ep={ep} onBlocked={fail} onError={fail} /> :
        media?.attempt === attempt ? (
          IS_MAC && webAttempt !== attempt
            ? <SystemVideo key={attempt} ep={ep} src={media.url} onFallback={(failure) => {
                if (failure === "bridge") setWebAttempt(attempt);
                else fail(t("视频地址失效，请稍后再试"));
              }} />
            : <NativeVideo key={attempt} ep={ep} src={media.url} kind={media.kind} onFail={() => fail(t("视频地址失效，请稍后再试"))} />
        ) :
        <button className="video-loading" onClick={() => { selectionFeedback(); togglePendingPlayback(ep.id); }} aria-label={pending ? t("暂停") : t("播放")}>
          <img src={`https://i.ytimg.com/vi/${ep.videoId}/hqdefault.jpg`} alt="" />
          <span className="big-play">{pending ? <Loader2 className="spin" /> : <Play fill="currentColor" />}</span>
        </button>}
      {overlay}
      {theater && (
        <>
          <button className="icon-btn theater-tune" aria-label={t("字幕样式")} onClick={() => { selectionFeedback(); openSubtitleTune(true); }}><ALargeSmall size={19} /></button>
          <button className="icon-btn theater-exit" aria-label={t("退出全屏")} onClick={() => toggleTheater(false)}><Minimize2 /></button>
        </>
      )}
    </div>
  );
}

/** Full screen for the video: the window goes full screen and the video fills it, with its subtitles. A layout
 *  mode rather than the element Fullscreen API, which the macOS WebView doesn't enable. */
export function toggleTheater(on?: boolean) {
  const s = useStore.getState();
  const next = on ?? !s.theater;
  if (next && !document.querySelector(".video")) return false;
  s.set({ theater: next });
  (window as unknown as { SubcastAndroid?: { setFullscreen?: (v: boolean) => void } }).SubcastAndroid?.setFullscreen?.(next);
  void getCurrentWindow().setFullscreen(next).catch(() => {});
}
if (typeof window !== "undefined") {
  (window as unknown as { __subcastTheater?: typeof toggleTheater }).__subcastTheater = toggleTheater;
}

function EmbedVideo({ ep, onBlocked, onError }: { ep: Episode; onBlocked: (why: string) => void; onError: (m: string) => void }) {
  const host = useRef<HTMLDivElement>(null);
  const rate = useStore((s) => s.settings.playbackRate);
  const playerRef = useRef<any>(null);
  const [hostIndex, setHostIndex] = useState(0);
  useEffect(() => { setHostIndex(0); }, [ep.id]);

  useEffect(() => {
    let player: any, timer: number | undefined, disposed = false, handle: PlayerHandle | null = null;
    let stalledAt = 0;
    let previousTime = -1;
    let wantBgResume = false;
    let bgResuming = false;
    let bgGraceUntil = 0;
    let bgRetryTimer: number | undefined;
    let bgVerifyTimer: number | undefined;
    let bgFailTimer: number | undefined;
    const clearBgTimers = () => {
      window.clearTimeout(bgRetryTimer);
      window.clearTimeout(bgVerifyTimer);
      window.clearTimeout(bgFailTimer);
      bgRetryTimer = undefined;
      bgVerifyTimer = undefined;
      bgFailTimer = undefined;
    };
    const clearBgState = () => {
      wantBgResume = false;
      bgResuming = false;
      bgGraceUntil = 0;
      clearBgTimers();
    };
    const playerState = () => {
      try { return player?.getPlayerState?.(); } catch { return -1; }
    };
    const start = useStore.getState().current?.id === ep.id ? useStore.getState().time : ep.progress;
    const embedHost = hostIndex === 0 ? "https://www.youtube.com" : "https://www.youtube-nocookie.com";
    const timeout = window.setTimeout(() => onBlocked(t("无法加载 YouTube 播放器，请检查网络或代理")), 15000);
    loadYouTube().then((YT) => {
      if (disposed || !host.current) return;
      const iframe = document.createElement("iframe");
      iframe.width = "100%";
      iframe.height = "100%";
      iframe.style.border = "0";
      iframe.referrerPolicy = "strict-origin-when-cross-origin";
      iframe.allow = "accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share; fullscreen";
      iframe.allowFullscreen = true;
      const params = new URLSearchParams({
        enablejsapi: "1",
        controls: "1",
        fs: "1",
        playsinline: "1",
        rel: "0",
        modestbranding: "1",
        cc_load_policy: "0",
        iv_load_policy: "3",
        start: String(Math.floor(Math.max(0, start))),
        origin: window.location.origin,
        widget_referrer: window.location.origin,
      });
      iframe.src = `${embedHost}/embed/${ep.videoId}?${params.toString()}`;
      host.current.replaceChildren(iframe);
      player = new YT.Player(iframe, {
        events: {
          onReady: () => {
            if (disposed) return;
            window.clearTimeout(timeout);
            playerRef.current = player;
            hideYouTubeCaptions(player);
            player.setPlaybackRate?.(useStore.getState().settings.playbackRate);
            const play = () => {
              clearBgState();
              waiting(true);
              if (IS_ANDROID && document.hidden && playerState() === 1) {
                try { player.pauseVideo(); } catch { /* ignore */ }
                bgRetryTimer = window.setTimeout(() => {
                  bgRetryTimer = undefined;
                  if (!disposed) try { player.playVideo(); } catch { /* ignore */ }
                }, 120);
                return;
              }
              player.playVideo();
            };
            const pause = () => {
              clearBgState();
              waiting(false);
              const wasPlaying = playerState() === 1;
              try { player.pauseVideo(); } catch { /* ignore */ }
              if (!wasPlaying) useStore.setState({ playing: false });
            };
            handle = {
                episodeId: ep.id,
                seek: (t: number) => { clearBgState(); player.seekTo(t, true); useStore.setState({ time: t }); player.playVideo(); },
                toggle: () => (useStore.getState().playing || playerState() === 1 ? pause() : play()),
                play,
                pause,
                setRate: (r: number) => player.setPlaybackRate(r),
                toggleMute: () => { if (player.isMuted?.()) { player.unMute(); return false; } player.mute(); return true; },
                onBackgroundPrepare: () => {
                  if (!IS_ANDROID || disposed) return;
                  const st = playerState();
                  if (!useStore.getState().playing && st !== 1 && st !== 3) return;
                  wantBgResume = true;
                  bgResuming = false;
                  bgGraceUntil = performance.now() + 3_500;
                  clearBgTimers();
                  try { player.pauseVideo(); } catch { /* ignore */ }
                },
                onBackgroundResume: () => {
                  if (!IS_ANDROID || disposed || !wantBgResume) return;
                  bgResuming = true;
                  clearBgTimers();
                  const before = Number(player.getCurrentTime?.() ?? 0);
                  try { player.playVideo(); } catch { /* ignore */ }
                  bgVerifyTimer = window.setTimeout(() => {
                    bgVerifyTimer = undefined;
                    if (disposed || !wantBgResume) return;
                    const st = playerState();
                    const now = Number(player.getCurrentTime?.() ?? 0);
                    if (st === 1 && now > before + 0.05) {
                      clearBgState();
                      waiting(false);
                      useStore.setState({ playing: true });
                      return;
                    }
                    if (st === 1) {
                      try { player.pauseVideo(); } catch { /* ignore */ }
                      bgRetryTimer = window.setTimeout(() => {
                        bgRetryTimer = undefined;
                        if (!disposed && wantBgResume) try { player.playVideo(); } catch { /* ignore */ }
                      }, 120);
                    } else {
                      try { player.playVideo(); } catch { /* ignore */ }
                    }
                    bgFailTimer = window.setTimeout(() => {
                      bgFailTimer = undefined;
                      if (disposed || !wantBgResume) return;
                      const finalState = playerState();
                      const finalTime = Number(player.getCurrentTime?.() ?? 0);
                      const advancing = finalState === 1 && finalTime > before + 0.05;
                      clearBgState();
                      waiting(false);
                      useStore.setState({ playing: advancing });
                    }, 1_800);
                  }, 700);
                },
            };
            useStore.getState().set({
              length: player.getDuration?.() || ep.duration || 0,
              player: handle,
            });
            timer = window.setInterval(() => {
              if (!handle || useStore.getState().player !== handle) return;
              const time = player.getCurrentTime?.();
              if (typeof time !== "number") return;
              track(ep, time, player.getDuration?.(), handle);
              const status = player.getPlayerState();
              const loading = useStore.getState().loadingSince;
              if ((status === 3 || ((status === -1 || status === 5) && loading)) && Math.abs(time - previousTime) < 0.1) {
                if (!stalledAt) stalledAt = performance.now();
                if (performance.now() - stalledAt > 12_000) {
                  window.clearInterval(timer);
                  onError(t("视频缓冲超时"));
                }
              } else stalledAt = 0;
              previousTime = time;
            }, 250);
          },
          onStateChange: (e: any) => {
            if (disposed || (handle && useStore.getState().player !== handle)) return;
            if (e.data === 2 && IS_ANDROID && wantBgResume && performance.now() < bgGraceUntil) {
              flushProgress(ep, player.getCurrentTime(), true, true);
              return;
            }
            if (e.data === 1 && bgResuming) clearBgState();
            // 3 = buffering; -1/5 after a play request = still starting. 1 = playing.
            if (e.data === 3) waiting(true); else if (e.data === 1 || e.data === 2 || e.data === 0) waiting(false);
            useStore.getState().set({ playing: e.data === 1 });
            if (e.data === 1) hideYouTubeCaptions(player);
            if (e.data === 2) flushProgress(ep, player.getCurrentTime(), true, true);
            if (e.data === 0) {
              const finalSec = player.getDuration?.() ?? player.getCurrentTime();
              flushProgress(ep, finalSec, true, true);
              markEnded(ep, finalSec);
              scheduleAutoSync();
              if (!consumeEndOfEpisodeSleepTimer()) void playNext();
            }
          },
          onError: (e: any) => {
            // 101/150: the owner disallows embedding. 152/153 are player/referrer problems on this side, not the owner's choice.
            if (disposed) return;
            console.warn("YouTube player error", e.data, ep.videoId);
            if ([152, 153].includes(e.data) && hostIndex === 0) {
              setHostIndex(1);
              return;
            }
            if ([100, 101, 150, 152, 153].includes(e.data)) onBlocked(e.data === 100 ? t("视频不存在或已设为私享")
              : e.data === 101 || e.data === 150 ? t("作者限制了嵌入播放")
              : t("YouTube 播放器加载失败（错误 {code}）", { code: e.data }));
            else onError(t("视频无法播放（错误 {code}）", { code: e.data }));
          },
        },
      });
    }).catch((e) => { if (!disposed) onError(tr(String(e.message ?? e))); });
    return () => {
      disposed = true;
      clearBgState();
      window.clearTimeout(timeout);
      window.clearInterval(timer);
      try { if (player?.getCurrentTime?.() > 0) void api.setProgress(ep.id, player.getCurrentTime()); player?.destroy?.(); } catch { /* already gone */ }
      host.current?.replaceChildren();
      const s = useStore.getState();
      if (handle ? s.player === handle : (s.current?.id === ep.id && s.current.videoId && s.player?.episodeId === ep.id)) s.set({ player: null, playing: false });
    };
  }, [ep.id, hostIndex]);

  useEffect(() => { playerRef.current?.setPlaybackRate?.(rate); }, [rate]);
  return <div className="video-host" ref={host} />;
}

type IOSVideo = HTMLVideoElement & {
  webkitEnterFullscreen?: () => void;
  webkitDisplayingFullscreen?: boolean;
};

/** `onFail`: the stream can't be played (stale address, or HLS unsupported here); the caller gets another. */
function NativeVideo({ ep, src, kind, onFail }: { ep: Episode; src: string; kind: "hls" | "mp4"; onFail?: () => void }) {
  const ref = useRef<HTMLVideoElement>(null);
  // The subtitle track only shows in the system's full screen; inline, the page's own overlay draws the subtitles.
  const cueTrack = useCueTrack(ep);
  useEffect(() => {
    const el = ref.current as IOSVideo | null;
    if (!el) return;
    const sync = () => { for (const tt of Array.from(el.textTracks)) tt.mode = el.webkitDisplayingFullscreen ? "showing" : "hidden"; };
    sync();
    const tracks = el.textTracks;
    el.addEventListener("webkitbeginfullscreen", sync);
    el.addEventListener("webkitendfullscreen", sync);
    tracks.addEventListener("addtrack", sync);
    return () => {
      el.removeEventListener("webkitbeginfullscreen", sync);
      el.removeEventListener("webkitendfullscreen", sync);
      tracks.removeEventListener("addtrack", sync);
    };
  }, [cueTrack]);
  const rate = useStore((s) => s.settings.playbackRate);
  const handleRef = useRef<PlayerHandle | null>(null);
  const priming = useRef(false);
  const quietPause = useRef(false);
  const shouldPlay = useRef(false);
  const wantBgResume = useRef(false);
  const bgGraceUntil = useRef(0);
  const bgTimer = useRef<number | undefined>(undefined);
  const bgFailTimer = useRef<number | undefined>(undefined);
  const recoveredAt = useRef(0);
  const recovering = useRef<number | undefined>(undefined);
  const recentWaits = useRef<number[]>([]);
  const stalled = useRef<number | undefined>(undefined);
  const failure = useRef(onFail);
  const playing = useStore((s) => s.playing);
  failure.current = onFail;

  const clearBgTimers = () => {
    window.clearTimeout(bgTimer.current);
    window.clearTimeout(bgFailTimer.current);
    bgTimer.current = undefined;
    bgFailTimer.current = undefined;
  };

  const clearRecovery = () => {
    window.clearTimeout(recovering.current);
    recovering.current = undefined;
  };

  const clearStall = () => {
    window.clearTimeout(stalled.current);
    stalled.current = undefined;
  };
  const onStall = (el: HTMLVideoElement) => {
    if (priming.current || el.paused) return;
    waiting(true);
    if (stalled.current !== undefined) return;
    const now = performance.now();
    recentWaits.current = recentWaits.current.filter((time) => now - time < 20_000);
    recentWaits.current.push(now);
    if (recentWaits.current.length >= 3 && !el.seeking && shouldPlay.current) {
      failure.current?.();
      return;
    }
    const position = el.currentTime;
    stalled.current = window.setTimeout(() => {
      stalled.current = undefined;
      if (!el.paused && el.currentTime <= position + 0.1 && ref.current === el) {
        failure.current?.();
      }
    }, 10_000);
  };

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const mayPrime = IS_MAC && document.visibilityState === "visible"
      && !(navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData;
    priming.current = mayPrime;
    quietPause.current = false;
    shouldPlay.current = false;
    recoveredAt.current = 0;
    recentWaits.current = [];
    el.muted = mayPrime;
    let hls: any;
    let active = true;
    if (kind === "mp4") el.src = src;
    else if (IS_MAC && el.canPlayType("application/vnd.apple.mpegurl")) el.src = src;
    else void import("hls.js").then(({ default: Hls }) => {
      if (!active) return;
      if (Hls.isSupported()) {
        let recoveries = 0;
        hls = new Hls();
        hls.on(Hls.Events.ERROR, (_: unknown, d: { fatal?: boolean; type?: string }) => {
          if (!d.fatal) return;
          if (recoveries < 2) {
            recoveries++;
            if (d.type === Hls.ErrorTypes.NETWORK_ERROR) { hls.startLoad(); return; }
            if (d.type === Hls.ErrorTypes.MEDIA_ERROR) { hls.recoverMediaError(); return; }
          }
          hls.destroy();
          hls = null;
          onFail?.();
        });
        hls.loadSource(src);
        hls.attachMedia(el);
      } else if (el.canPlayType("application/vnd.apple.mpegurl")) {
        el.src = src;
      } else {
        onFail?.();
      }
    }).catch(() => { if (active) onFail?.(); });
    const ordinary = mediaHandle(el, ep.id);
    const takeControl = () => {
      if (priming.current) {
        priming.current = false;
        el.muted = false;
      }
      quietPause.current = false;
    };
    const play = () => {
      wantBgResume.current = false;
      bgGraceUntil.current = 0;
      clearBgTimers();
      takeControl();
      shouldPlay.current = true;
      window.clearTimeout(recovering.current);
      ordinary.play();
    };
    const pause = () => {
      wantBgResume.current = false;
      bgGraceUntil.current = 0;
      clearBgTimers();
      shouldPlay.current = false;
      clearRecovery();
      clearStall();
      waiting(false);
      if (useStore.getState().player === handle) useStore.setState({ playing: false });
      ordinary.pause();
    };
    const handle = {
      ...ordinary,
      play, pause,
      toggle: () => shouldPlay.current ? pause() : play(),
      seek: (time: number) => {
        wantBgResume.current = false;
        bgGraceUntil.current = 0;
        clearBgTimers();
        takeControl();
        clearRecovery();
        recentWaits.current = [];
        shouldPlay.current = true;
        ordinary.seek(time);
      },
      onBackgroundPrepare: () => {
        if (!IS_ANDROID || !active) return;
        if (!shouldPlay.current && el.paused) return;
        wantBgResume.current = true;
        bgGraceUntil.current = performance.now() + 3_500;
        clearBgTimers();
        quietPause.current = true;
        el.pause();
      },
      onBackgroundResume: () => {
        if (!IS_ANDROID || !active || !wantBgResume.current) return;
        clearBgTimers();
        quietPause.current = false;
        shouldPlay.current = true;
        void el.play().catch(() => {});
        bgTimer.current = window.setTimeout(() => {
          bgTimer.current = undefined;
          if (!active || !wantBgResume.current || ref.current !== el) return;
          if (!el.paused) {
            wantBgResume.current = false;
            bgGraceUntil.current = 0;
            waiting(false);
            useStore.setState({ playing: true });
            return;
          }
          void el.play().catch(() => {});
          bgFailTimer.current = window.setTimeout(() => {
            bgFailTimer.current = undefined;
            if (!active || !wantBgResume.current || ref.current !== el) return;
            wantBgResume.current = false;
            bgGraceUntil.current = 0;
            if (el.paused) {
              shouldPlay.current = false;
              waiting(false);
              useStore.setState({ playing: false });
            }
          }, 1_600);
        }, 500);
      },
    };
    handleRef.current = handle;
    useStore.getState().set({ player: handle });
    // WebKit may ignore preload=auto on iPhone. Decode the first frame silently in the
    // selected element, then park it. A transport tap always takes over immediately.
    const park = () => {
      if (!active || !priming.current) return;
      priming.current = false;
      quietPause.current = true;
      el.pause();
      el.muted = false;
      syncBuffer(el, ep.id);
    };
    const whenPlaying = () => { if (!el.seeking) park(); };
    el.addEventListener("playing", whenPlaying);
    const timer = window.setTimeout(park, 8000);
    if (priming.current) void el.play().catch(park);
    return () => {
      active = false;
      wantBgResume.current = false;
      bgGraceUntil.current = 0;
      clearBgTimers();
      window.clearTimeout(timer);
      clearStall();
      clearRecovery();
      el.removeEventListener("playing", whenPlaying);
      el.pause();
      hls?.destroy?.();
      if (el.currentTime > 0) void api.setProgress(ep.id, el.currentTime);
      if (handleRef.current === handle) handleRef.current = null;
      const s = useStore.getState();
      if (s.player === handle) s.set({ player: null, playing: false });
    };
  }, [src, ep.id]);
  useEffect(() => { if (ref.current) ref.current.playbackRate = rate; }, [rate]);
  return (
    <>
      <video ref={ref} className="video-native" playsInline controls={!IS_MAC} poster={`https://i.ytimg.com/vi/${ep.videoId}/hqdefault.jpg`} preload="auto"
        onError={onFail}
        onLoadedMetadata={(e) => { const el = e.currentTarget; el.playbackRate = rate; const start = useStore.getState().time; if (start > 0 && (!Number.isFinite(el.duration) || start < el.duration)) el.currentTime = start; track(ep, el.currentTime, el.duration, handleRef.current); }}
        onProgress={(e) => syncBuffer(e.currentTarget, ep.id)}
        onSeeked={(e) => { syncBuffer(e.currentTarget, ep.id); if (!priming.current) track(ep, e.currentTarget.currentTime, undefined, handleRef.current); }}
        onTimeUpdate={(e) => { if (!priming.current && !quietPause.current) track(ep, e.currentTarget.currentTime, undefined, handleRef.current); }}
        onPlay={(e) => {
          if (priming.current || !handleRef.current || useStore.getState().player !== handleRef.current) return;
          if ((e.currentTarget as IOSVideo).webkitDisplayingFullscreen) shouldPlay.current = true;
          quietPause.current = false;
          useStore.getState().set({ playing: true });
          if (e.currentTarget.readyState < 3) onStall(e.currentTarget);
        }}
        onPlaying={() => {
          if (!handleRef.current || useStore.getState().player !== handleRef.current) return;
          clearStall();
          if (!priming.current && !quietPause.current && !ref.current?.paused) {
            wantBgResume.current = false;
            bgGraceUntil.current = 0;
            clearBgTimers();
            useStore.setState({ playing: true });
            waiting(false);
          }
        }}
        onWaiting={(e) => { if (handleRef.current && useStore.getState().player === handleRef.current) onStall(e.currentTarget); }}
        onPause={(e) => {
          if (!handleRef.current || useStore.getState().player !== handleRef.current) return;
          clearStall();
          const el = e.currentTarget as IOSVideo;
          if (priming.current || quietPause.current || !el.paused) return;
          const stillCurrent = useStore.getState().current?.id === ep.id && ref.current === el;
          if (IS_ANDROID && wantBgResume.current && performance.now() < bgGraceUntil.current) {
            if (stillCurrent) flushProgress(ep, el.currentTime, true, true);
            return;
          }
          if (IS_MAC && shouldPlay.current && stillCurrent && !el.ended && !document.hidden && !el.webkitDisplayingFullscreen) {
            const now = performance.now();
            if (recoveredAt.current && now - recoveredAt.current < 12_000) {
              failure.current?.();
              return;
            }
            recoveredAt.current = now;
            waiting(true);
            recovering.current = window.setTimeout(() => {
              recovering.current = undefined;
              if (!shouldPlay.current || ref.current !== el) return;
              if (document.hidden) {
                shouldPlay.current = false;
                waiting(false);
                useStore.setState({ playing: false });
                return;
              }
              void el.play().catch(() => { if (shouldPlay.current && ref.current === el) failure.current?.(); });
            }, 220);
            return;
          }
          shouldPlay.current = false;
          if (stillCurrent) {
            waiting(false);
            useStore.setState({ playing: false });
            flushProgress(ep, el.currentTime, true, true);
          }
        }}
        onEnded={(e) => {
          if (!handleRef.current || useStore.getState().player !== handleRef.current) return;
          shouldPlay.current = false;
          clearStall();
          clearRecovery();
          const finalSec = e.currentTarget.duration || e.currentTarget.currentTime;
          flushProgress(ep, finalSec, true, true);
          markEnded(ep, finalSec);
          scheduleAutoSync();
          if (!consumeEndOfEpisodeSleepTimer()) void playNext();
        }}>
        {cueTrack && <track key={cueTrack} kind="subtitles" srcLang="zh" label={t("双语字幕")} src={cueTrack} default />}
      </video>
      {IS_MAC ? <>
        <button className="inline-video-toggle" aria-label={playing ? t("暂停") : t("播放")} onClick={() => {
          const player = useStore.getState().player;
          if (player?.episodeId === ep.id) player.toggle();
          else playSoon(ep.id);
        }}>
          {!playing && <span><BrandGlyph name="play" size={29} /></span>}
        </button>
        <button className="inline-fullscreen" aria-label={t("全屏播放")} onClick={() => {
          const video = ref.current as IOSVideo | null;
          if (video?.webkitEnterFullscreen && video.readyState >= 2) {
            try { video.webkitEnterFullscreen(); return; } catch { /* Use the app's expanded view. */ }
          }
          toggleTheater(true);
        }}><Maximize2 size={19} /></button>
      </> : (
        <button className="inline-fullscreen" aria-label={t("全屏播放")} onClick={() => toggleTheater(true)}><Maximize2 size={19} /></button>
      )}
    </>
  );
}

function PlaybackRate({ rate }: { rate: number }) {
  const [webSheet, setWebSheet] = useState(false);
  const options = Array.from(new Set([...RATES, rate])).sort((a, b) => a - b);
  const choose = (value: number) => {
    const state = useStore.getState();
    if (state.settings.playbackRate === value) return;
    state.player?.setRate(value);
    const show = state.current?.showId;
    void state.saveSettings(show && show !== "single"
      ? { playbackRate: value, showRates: { ...state.settings.showRates, [show]: value } }
      : { playbackRate: value });
  };
  const open = async (trigger: HTMLButtonElement) => {
    const choice = await presentNativeChoices(t("播放速度"),
      options.map((value) => ({ id: String(value), title: `${value}×`, selected: value === rate })), trigger);
    if (choice === null) { setWebSheet(true); return; }
    const value = options.find((value) => String(value) === choice);
    if (value !== undefined) choose(value);
  };
  return <>
    <button className={`rate-btn ${rate === 1 ? "" : "fast"}`}
      aria-label={`${t("播放速度")} ${rate}×`} aria-haspopup="dialog" onClick={(e) => void open(e.currentTarget)}>{rate}×</button>
    {webSheet && <MobileSheet title={t("播放速度")} onClose={() => setWebSheet(false)}>
      {options.map((value) => <button key={value} aria-pressed={value === rate} onClick={() => {
        setWebSheet(false);
        if (value !== rate) selectionFeedback();
        choose(value);
      }}>
        {value}×{value === rate && <Check className="row-check" />}
      </button>)}
    </MobileSheet>}
  </>;
}

export function Controls({ compact = false, leading, trailing, chapters }: { compact?: boolean; leading?: React.ReactNode; trailing?: React.ReactNode; chapters?: Chapter[] }) {
  const current = useStore((s) => s.current);
  const { time, length, bufferedUntil, playing, player, settings, loadingSince } = useStore(useShallow((s) => ({ time: s.time, length: s.length, bufferedUntil: s.bufferedUntil, playing: s.playing, player: s.player, settings: s.settings, loadingSince: s.loadingSince })));
  const [drag, setDrag] = useState<number | null>(null);
  const dragRef = useRef<number | null>(null);
  const dragChapterIdx = useRef<number>(-1);
  const scrubbingRef = useRef(false);
  const seekInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    scrubbingRef.current = false;
    dragChapterIdx.current = -1;
    dragRef.current = null;
    setDrag(null);
  }, [current?.id]);

  const finishScrub = useCallback((commit: boolean, input?: HTMLInputElement | null) => {
    scrubbingRef.current = false;
    dragChapterIdx.current = -1;
    const prev = dragRef.current;
    dragRef.current = null;
    setDrag(null);
    if (commit && prev !== null) {
      const target = input && Number.isFinite(input.valueAsNumber) ? input.valueAsNumber : prev;
      player?.seek(target);
    }
  }, [player]);

  useEffect(() => {
    if (drag === null) return;
    const onEnd = () => finishScrub(true, seekInputRef.current);
    const onCancel = () => finishScrub(false);
    window.addEventListener("pointerup", onEnd);
    window.addEventListener("touchend", onEnd);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("touchcancel", onCancel);
    return () => {
      window.removeEventListener("pointerup", onEnd);
      window.removeEventListener("touchend", onEnd);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("touchcancel", onCancel);
    };
  }, [drag !== null, finishScrub]);

  const shown = drag ?? time;
  const pct = length ? Math.max(0, Math.min(100, (shown / length) * 100)) : 0;
  const dragIdx = drag !== null && chapters?.length ? chapterAt(chapters, shown) : -1;
  const dragChapter = dragIdx >= 0 ? chapters![dragIdx]?.title : null;
  const ticks = useMemo(() => {
    if (!chapters?.length || !length || length < 30) return [];
    return chapters
      .filter((c) => c.start > 2 && c.start < length - 2)
      .slice(0, 28)
      .map((c) => (c.start / length) * 100);
  }, [chapters, length]);
  const onScrub = (val: number) => {
    // On iOS WKWebView a tap fires onChange after pointerup; seek directly without leaving the bubble open.
    if (!scrubbingRef.current) {
      dragChapterIdx.current = -1;
      dragRef.current = null;
      setDrag(null);
      player?.seek(val);
      return;
    }
    if (chapters?.length) {
      const idx = chapterAt(chapters, val);
      if (dragChapterIdx.current >= 0 && idx !== dragChapterIdx.current) selectionFeedback();
      dragChapterIdx.current = idx;
    }
    dragRef.current = val;
    setDrag(val);
  };
  return (
    <div className={`controls ${compact ? "compact" : ""} ${drag !== null ? "is-scrubbing" : ""}`}>
      {leading}
      <button className="icon-btn" title={t("后退 {n} 秒（←）", { n: settings.skipBack ?? 15 })} onClick={() => player?.seek(Math.max(0, time - (settings.skipBack ?? 15)))} disabled={!player}><BrandGlyph name="back" interval={settings.skipBack ?? 15} /></button>
      <button className={`play-btn ${loadingSince ? "loading" : ""}`} title={loadingSince ? t("正在加载…") : playing ? t("暂停（空格）") : t("播放（空格）")} aria-label={playing || loadingSince ? t("暂停") : t("播放")} onClick={() => { selectionFeedback(); if (player) player.toggle(); else if (current) togglePendingPlayback(current.id); }} disabled={!player && !current} aria-busy={!!loadingSince}>
        {loadingSince ? <Loader2 size={20} className="spin" /> : playing ? <BrandGlyph name="pause" size={25} /> : <BrandGlyph name="play" size={25} />}
      </button>
      <button className="icon-btn" title={t("前进 {n} 秒（→）", { n: settings.skipForward ?? 30 })} onClick={() => player?.seek(time + (settings.skipForward ?? 30))} disabled={!player}><BrandGlyph name="next" interval={settings.skipForward ?? 30} /></button>
      <span className="time">{clock(shown)}</span>
      <div className="seek-wrap">
        {drag !== null && (
          <div className="seek-bubble" style={{ left: `${Math.max(14, Math.min(86, pct))}%` }} aria-hidden>
            <span className="seek-bubble-time">{clock(shown)}</span>
            {dragChapter && <span className="seek-bubble-ch clamp1">{dragChapter}</span>}
          </div>
        )}
        {ticks.length > 0 && (
          <div className="seek-ticks" aria-hidden>
            {ticks.map((pos, i) => <i key={i} className={pos <= pct ? "passed" : ""} style={{ left: `${pos}%` }} />)}
          </div>
        )}
        <input
          ref={seekInputRef}
          className={`seek ${drag !== null ? "dragging" : ""}`}
          type="range"
          min={0}
          max={Math.max(length, 1)}
          step={1}
          value={Math.min(shown, length || shown)}
          onPointerDown={() => { scrubbingRef.current = true; }}
          onTouchStart={() => { scrubbingRef.current = true; }}
          onChange={(e) => onScrub(Number(e.target.value))}
          onPointerUp={(e) => finishScrub(true, e.currentTarget)}
          onTouchEnd={(e) => finishScrub(true, e.currentTarget)}
          onPointerCancel={() => finishScrub(false)}
          onTouchCancel={() => finishScrub(false)}
          onLostPointerCapture={(e) => finishScrub(true, e.currentTarget)}
          onBlur={() => finishScrub(false)}
          onKeyUp={(e) => { if (drag !== null) finishScrub(true, e.currentTarget); }}
          style={{ "--buffer": `${length ? Math.min(100, bufferedUntil / length * 100) : 0}%`, "--fill": `${pct}%` } as React.CSSProperties}
          aria-label={t("播放进度")}
        />
      </div>
      <span className="time">{length ? clock(length) : "--:--"}</span>
      <PlaybackRate rate={settings.playbackRate} />
      {trailing}
    </div>
  );
}

export function cycleMode() {
  const { settings, saveSettings } = useStore.getState();
  const order = ["bilingual", "translation", "original"] as const;
  void saveSettings({ subtitleMode: order[(order.indexOf(settings.subtitleMode) + 1) % 3] });
}

/** Steps the speed up or down one notch (for shortcuts). */
export function stepRate(dir: 1 | -1) {
  const { settings, saveSettings, player, notify } = useStore.getState();
  const i = RATES.indexOf(settings.playbackRate);
  const r = RATES[Math.min(RATES.length - 1, Math.max(0, (i < 0 ? RATES.indexOf(1) : i) + dir))];
  player?.setRate(r);
  void saveSettings({ playbackRate: r });
  notify(`${r}×`);
}

export function cycleRate() {
  const { settings, saveSettings, player } = useStore.getState();
  const r = RATES[(RATES.indexOf(settings.playbackRate) + 1) % RATES.length];
  player?.setRate(r);
  void saveSettings({ playbackRate: r });
}
