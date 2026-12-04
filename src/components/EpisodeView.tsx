import { STORE } from "../lib/edition";
import { canPlayEpisodeAudio, episodeForPlayback } from "../lib/playbackMode";
import { BrandGlyph } from "./BrandGlyph";
import { MobileSheet, presentNativeChoices } from "./MobileSheet";
import { selectionFeedback } from "../lib/feedback";
import { ask } from "../lib/confirm";
import { useShallow } from "zustand/react/shallow";
import { Component, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { IS_MAC, t, tk } from "../lib/i18n";

class PanelBoundary extends Component<{ children: ReactNode }, { error: string | null }> {
  state = { error: null as string | null };
  static getDerivedStateFromError(e: Error) { return { error: e.message }; }
  render() {
    return this.state.error ? (
      <div className="panel-empty"><p className="lead">{t("这里出了点问题")}</p><p className="muted small">{this.state.error}</p>
        <button className="btn" onClick={() => this.setState({ error: null })}>{t("重试")}</button></div>
    ) : this.props.children;
  }
}
import { ALargeSmall, Bookmark, Check, CheckCheck, ChevronDown, ChevronLeft, ChevronRight, Copy, ExternalLink, FileText, ListMusic, ListOrdered, ListPlus, ListStart, Loader2, MessageSquare, MoonStar, Plus, RefreshCw, Share, Trash2, X } from "lucide-react";
import { SubtitleTuneHost, openSubtitleTune } from "./SubtitleTuneSheet";
import { LIFT_MAX, LIFT_MIN, setSubLift, subLift } from "../lib/reading";
import { isNoted, notedKeys, useNotes } from "../lib/notes";
import { episodePlatformLinks } from "../lib/sourceLinks";
import { buildEpisodeMarkdown, exportSubtitleContent } from "../lib/exportMd";
import { exportEpisodePdf, exportSubtitlePdf } from "../lib/exportPdf";
import { CAN_EXPORT_PDF } from "../lib/platform";
import { clearReadingSelection, hasActiveSelection, isHorizontallyScrollable } from "../lib/selection";
import { LineActions, openLineActions } from "./LineActions";
import { useLongPress } from "../lib/longPress";
import { DeepRead } from "./DeepRead";
import { SkeletonEpisode } from "./Skeleton";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api, errorText, type Episode } from "../lib/api";
import { date, duration, notesText } from "../lib/format";
import { sameFeed, showName, youtubeChannelId } from "../lib/picks";
import { scheduleAutoSync } from "../lib/sync";
import { isZh, useZh, useZhParagraphs } from "../lib/zh";
import { autoTranslate, loadTranscript, useJobs } from "../lib/jobs";
import { recognizing, useCueTrack } from "../lib/cueTrack";
import { machineFor, usePlaceholders } from "../lib/machinePlaceholder";
import { useStore } from "../store";
import { ArticlePanel, ChatPanel, SummaryPanel } from "./AiPanels";
import { QuotesPanel } from "./QuotesPanel";
import { Controls, playSoon, seekEpisode, toggleTheater } from "./Players";
import { chapterAt, generateChaptersForEpisode, loadAiChapters, parseChapters, stopAiChapters, useAiChapters, type Chapter } from "../lib/chapters";
import { VideoSlot } from "./VideoDock";
import { bytes, cancelDownload, downloadEpisode, removeDownload, useOffline } from "../lib/offline";
import { addToQueue, playNextInQueue, toggleFavorite, useLibrary } from "../lib/library";
import { markWatched, useEpisodeWatch } from "../lib/watched";
import { formatSleepCountdown, useSleepTimer } from "../lib/sleepTimer";
import { shareText } from "../lib/share";
import { activeIndex, TranscriptPanel } from "./TranscriptPanel";

type Tab = "transcript" | "deep" | "summary" | "quotes" | "chat" | "notes";
const TAB_NAMES: Record<Tab, string> = { transcript: tk("字幕"), deep: tk("乔木精读"), summary: tk("AI 导读"), quotes: tk("AI 金句"), chat: tk("AI 问答"), notes: tk("本集简介") };

/** Splits a subtitle block into reading-sized pieces: at the end of each sentence, at a comma once a piece is
 *  long enough, and between words only when a sentence runs on too long. */
export function pieces(text: string, cjk: boolean, compact = false): string[] {
  const soft = cjk ? (compact ? 12 : 14) : (compact ? 30 : 38);
  const hard = cjk ? (compact ? 22 : 30) : (compact ? 58 : 80);
  // A "." inside a number ("1.5") doesn't end anything.
  const units = cjk ? text.split(/(?<=[，。！？；：、,!?;]|\.(?!\d))/) : text.split(/(?<=\s)/);
  const out: string[] = [];
  let cur = "";
  for (let n = 0; n < units.length; n++) {
    const u = units[n];
    // A sentence only ends at "." when what follows starts a new one (a capital, a digit-free quote, CJK), so
    // "raised to 1. point five" or "e.g. this" stay together.
    const nextStart = (units[n + 1] ?? "").trimStart()[0] ?? "";
    const continues = !cjk && /\.$/.test(u.trim()) && /[a-z0-9]/.test(nextStart);
    if (cur && (cur + u).trim().length > hard) { out.push(cur.trim()); cur = ""; }
    cur += u;
    const t = cur.trim();
    // Initials and titles end in a full stop without ending the sentence ("J.P.", "Mr.", "U.S.").
    const last = u.trim();
    const abbrev = !cjk && /^(?:[A-Z]\.)+(?:[A-Z]\.?)?$|^(?:Mr|Mrs|Ms|Dr|St|vs|etc|Inc|Co|Jr|Sr|No|Vol)\.$/.test(last);
    if ((!abbrev && !continues && /[。！？.!?]["”')）]*$/.test(t)) || (t.length >= soft && /[，；：,;:]$/.test(t))) { out.push(t); cur = ""; }
  }
  if (cur.trim()) out.push(cur.trim());
  return out.length ? out : [text];
}

/** The piece being spoken now, assuming speech is spread evenly over the block. */
function pieceAt(text: string, cjk: boolean, progress: number): string {
  const ps = pieces(text, cjk);
  const total = ps.reduce((n, p) => n + p.length, 0);
  let acc = 0;
  for (const p of ps) { acc += p.length; if (acc / total >= progress) return p; }
  return ps[ps.length - 1];
}

export type Cue = { s: number; e: number; zh: string | null; o: string | null };

/** The whole subtitle timeline as the on-screen overlay shows it (same pieces, same timing), for players that
 *  draw captions themselves: the native full-screen player and the system's own video full screen. */
export function buildCues(segments: { start: number; end: number; text: string }[], items: (string | null | undefined)[] | undefined, mode: string): Cue[] {
  const out: Cue[] = [];
  segments.forEach((seg, i) => {
    const next = segments[i + 1];
    const start = Math.max(0, seg.start - 0.15);
    const end = Math.max(start + 0.2, Math.min(seg.end + 1.5, next ? next.start - 0.15 : seg.end + 1.5));
    const span = Math.max(0.5, seg.end - seg.start);
    const zh = items?.[i] ?? null;
    const showOrig = mode !== "translation" || !zh;
    const showZh = !!zh && mode !== "original";
    const origPs = showOrig ? pieces(seg.text, /[\u4e00-\u9fff]/.test(seg.text)) : [];
    const zhPs = showZh && zh ? pieces(zh, true) : [];
    // Each piece covers its share of characters of the block; the cue changes wherever either line changes.
    const marks = (ps: string[]) => { const total = ps.reduce((n, p) => n + p.length, 0) || 1; let acc = 0; return ps.map((p) => (acc += p.length) / total); };
    const om = marks(origPs), zm = marks(zhPs);
    const cuts = [...new Set([...om, ...zm])].filter((x) => x < 1).sort((a, b) => a - b);
    let from = 0;
    for (const to of [...cuts, 1]) {
      const at = (from + to) / 2;
      const pick = (ps: string[], m: number[]) => ps.length ? ps[Math.max(0, m.findIndex((x) => x >= at))] ?? ps[ps.length - 1] : null;
      const s = from === 0 ? start : seg.start + from * span;
      const e = to === 1 ? end : seg.start + to * span;
      if (e > s) out.push({ s, e, zh: pick(zhPs, zm), o: pick(origPs, om) });
      from = to;
    }
  });
  // Overlapping source blocks can step back slightly; players look cues up by start time.
  return out.sort((a, b) => a.s - b.s);
}

/** Which piece (sentence-sized) of a block is being spoken, assuming speech is spread evenly over it. */
function pieceIndex(ps: string[], progress: number): number {
  const total = ps.reduce((n, p) => n + p.length, 0) || 1;
  let acc = 0;
  for (let k = 0; k < ps.length; k++) { acc += ps[k].length; if (acc / total >= progress) return k; }
  return ps.length - 1;
}

/** Audio episodes: the sentence being spoken, and the next one already there, faded, so reading runs ahead of
 *  the voice. Both are sentence pieces, not whole blocks, so it stays two short lines (four when bilingual). */
function AudioSubtitles({ ep }: { ep: Episode }) {
  const track = useCueTrack(ep.id);
  const placeholders = usePlaceholders((s) => s[ep.id]);
  const time = useStore((s) => (s.current?.id === ep.id ? s.time : ep.progress));
  const mode = useStore((s) => s.settings.subtitleMode);
  const origFirst = useStore((s) => s.settings.subtitleOrder === "orig-first");
  const showNext = useStore((s) => s.settings.audioNextLine === true);
  const notedLines = useNotes(notedKeys(ep.id));
  if (!track) return null;
  if (recognizing(track, time)) {
    return (
      <div className="asub is-single" aria-live="off">
        <div className="asub-line now"><p className="sub-orig">{t("识别中…")}</p></div>
      </div>
    );
  }
  const segs = track.segs;
  const items = track.items;
  const i = Math.max(0, activeIndex(segs, time));
  const seg = segs[i];
  if (!seg) return null;
  const progress = Math.min(1, Math.max(0, (time - seg.start) / Math.max(0.5, seg.end - seg.start)));
  const cjk = (x: string) => /[\u4e00-\u9fff]/.test(x);
  const origPs = pieces(seg.text, cjk(seg.text), true);
  const draftZh = items[i];
  const zh = draftZh ?? (track.wantsZh ? machineFor(placeholders, seg.text) : undefined);
  const zhIsPlaceholder = !draftZh && !!zh;
  const zhPs = zh ? pieces(zh, true, true) : [];
  const hasTranslation = items.some((x) => !!x) || !!zh;
  const isBilingual = mode === "bilingual" && hasTranslation;
  const k = pieceIndex(origPs, progress);
  // The translation has its own pieces; the matching one is at the same share of the block.
  const kz = zhPs.length ? Math.min(zhPs.length - 1, Math.floor((k / origPs.length) * zhPs.length + 1e-9)) : 0;
  const nextSeg = segs[i + 1];
  const nextDraftZh = items[i + 1];
  const nextZh = nextDraftZh ?? (nextSeg && track.wantsZh ? machineFor(placeholders, nextSeg.text) : undefined);
  const nextIsPlaceholder = !nextDraftZh && !!nextZh;
  const nowLine = { orig: origPs[k], zh: zhPs.length ? (zhPs.length === origPs.length ? zhPs[k] : zhPs[kz]) : undefined, placeholder: zhIsPlaceholder };
  const nextLine = k + 1 < origPs.length
    ? { orig: origPs[k + 1], zh: zhPs.length ? (zhPs.length === origPs.length ? zhPs[k + 1] : kz + 1 < zhPs.length ? zhPs[kz + 1] : undefined) : undefined, placeholder: zhIsPlaceholder }
    : nextSeg ? { orig: pieces(nextSeg.text, cjk(nextSeg.text), true)[0], zh: nextZh ? pieces(nextZh, true, true)[0] : undefined, placeholder: nextIsPlaceholder } : null;
  const line = (l: { orig: string; zh?: string; placeholder?: boolean }, role: "now" | "next", key: string) => {
    const zhEl = l.zh && mode !== "original" ? <p className={`sub-zh ${l.placeholder ? "is-placeholder" : ""}`}>{l.zh}</p> : null;
    const origEl = (mode !== "translation" || !l.zh) ? <p className="sub-orig">{l.orig}</p> : null;
    return (
      <div key={key} className={`asub-line ${role}`} aria-hidden={role === "next"}>
        {origFirst ? <>{origEl}{zhEl}</> : <>{zhEl}{origEl}</>}
      </div>
    );
  };
  return (
    <div
      className={`asub ${isBilingual ? "is-bilingual" : "is-single"} ${showNext ? "has-next" : ""} ${isNoted(notedLines, seg.start) ? "noted" : ""}`}
      data-i={i}
      aria-live="off"
    >
      {line(nowLine, "now", `${i}-${k}`)}
      {showNext && (nextLine ? line(nextLine, "next", `${i}-${k}-n`) : <div className="asub-line next" aria-hidden />)}
    </div>
  );
}

function SubtitleOverlay({ ep }: { ep: Episode }) {
  const track = useCueTrack(ep.id);
  const placeholders = usePlaceholders((s) => s[ep.id]);
  const mode = useStore((s) => s.settings.subtitleMode);
  const origFirst = useStore((s) => s.settings.subtitleOrder === "orig-first");
  const videoCaptions = useStore((s) => s.settings.videoCaptions !== false);
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<{ startY: number; startLift: number; boxH: number; lastLift: number; moved: boolean } | null>(null);
  const lastTapRef = useRef(0);
  // Render only when the words change. The video clock also updates while a cue is on screen.
  const cue = useStore(useShallow(({ time }) => {
    if (!track || !videoCaptions) return null;
    if (recognizing(track, time)) return { original: t("识别中…"), translated: null, placeholder: false };
    const i = activeIndex(track.segs, time);
    const segment = track.segs[i];
    if (!segment || time > segment.end + 1.5) return null;
    const progress = Math.min(1, Math.max(0, (time - segment.start) / Math.max(0.5, segment.end - segment.start)));
    const draft = track.items[i];
    const zh = draft ?? (track.wantsZh ? machineFor(placeholders, segment.text) : undefined);
    return {
      original: mode !== "translation" || !zh ? pieceAt(segment.text, /[\u4e00-\u9fff]/.test(segment.text), progress) : null,
      translated: zh && mode !== "original" ? pieceAt(zh, true, progress) : null,
      placeholder: !draft && !!zh,
    };
  }));
  if (!videoCaptions || !cue) return null;
  const zhEl = cue.translated ? <p className={`sub-zh ${cue.placeholder ? "is-placeholder" : ""}`}>{cue.translated}</p> : null;
  const origEl = cue.original ? <p className="sub-orig">{cue.original}</p> : null;

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!e.isPrimary) return;
    e.stopPropagation();
    const box = e.currentTarget;
    box.setPointerCapture?.(e.pointerId);
    const hostH = box.closest(".video")?.getBoundingClientRect().height || 200;
    const current = subLift(useStore.getState().settings);
    dragRef.current = { startY: e.clientY, startLift: current, boxH: Math.max(120, hostH), lastLift: current, moved: false };
  };
  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    const dy = drag.startY - e.clientY;
    if (!drag.moved && Math.abs(dy) < 4) return;
    drag.moved = true;
    setDragging(true);
    const next = Math.round(Math.min(LIFT_MAX, Math.max(LIFT_MIN, drag.startLift + (dy / drag.boxH) * 100)));
    drag.lastLift = next;
    document.documentElement.style.setProperty("--sub-lift", `${next}%`);
  };
  const finishDrag = (e: React.PointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const drag = dragRef.current;
    dragRef.current = null;
    if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
      try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
    }
    setDragging(false);
    if (!drag) return;
    if (drag.moved && !cancelled) {
      setSubLift(drag.lastLift);
      return;
    }
    if (!cancelled) {
      const now = performance.now();
      if (now - lastTapRef.current < 320) {
        lastTapRef.current = 0;
        selectionFeedback();
        setSubLift(0);
      } else {
        lastTapRef.current = now;
      }
    }
  };

  return (
    <div className="subtitle-overlay">
      <div
        className={`sub-box ${dragging ? "dragging" : ""}`}
        data-no-swipe
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={(e) => finishDrag(e, false)}
        onPointerCancel={(e) => finishDrag(e, true)}
      >
        {origFirst ? <>{origEl}{zhEl}</> : <>{zhEl}{origEl}</>}
      </div>
    </div>
  );
}

export function EpisodeView({ id }: { id: string }) {
  const { load } = useStore(useShallow((s) => ({ load: s.load })));
  const [ep, setEp] = useState<Episode | null>(null);
  const [tab, setTab] = useState<Tab>("transcript");

  useEffect(() => {
    let active = true;
    api.getEpisode(id).then(async (e) => {
      if (!active || !e) return;
      setEp(e);
      const s = useStore.getState();
      if (s.current?.id !== e.id && ((!s.playing && !s.loadingSince) || s.playWhenReady === e.id)) load(e);
      // A known video can start buffering immediately while the publisher's detail page supplies its audio.
      if (e.transcriptType === "qiaomu" && !e.audioUrl) {
        try {
          await api.qiaomuDetail(e.id);
          e = (await api.getEpisode(id)) ?? e;
          if (!active) return;
          setEp(e);
        } catch { /* keep the episode supplied by the feed */ }
      }
      if (!active) return;
      const current = useStore.getState().current;
      if (current?.id === e.id && !current.audioUrl && e.audioUrl) {
        // The store edition switches to the audio that just arrived rather than staying on the video sheet.
        const toAudio = STORE && IS_MAC && !!current.videoId && !current.explicitVideo;
        const s = useStore.getState();
        const resume = toAudio && (s.playing || !!s.loadingSince || s.playWhenReady === e.id);
        useStore.setState(toAudio
          ? { current: { ...current, audioUrl: e.audioUrl, videoId: undefined }, player: null, playWhenReady: resume ? e.id : s.playWhenReady }
          : { current: { ...current, audioUrl: e.audioUrl } });
      }
      void loadTranscript(e);
    });
    return () => { active = false; };
  }, [id]);

  if (!ep) return <SkeletonEpisode />;
  return <EpisodeBody ep={ep} tab={tab} setTab={setTab} />;
}

/** Chapter times in show notes ("00:00 开场", "1:02:30") become buttons that seek; links open in the browser. */
function withStamps(text: string, seek: (s: number) => void): ReactNode[] {
  return text.split(/(https?:\/\/[^\s<>"'）)】]+|\b(?:\d{1,2}:)?\d{1,2}:\d{2}\b)/g).map((part, i) => {
    if (i % 2 === 0) return part;
    if (/^https?:/.test(part)) return <a key={i} href={part} className="notes-link" onClick={(e) => { e.preventDefault(); e.stopPropagation(); void openUrl(part); }}>{part.replace(/^https?:\/\/(www\.)?/, "").slice(0, 60)}</a>;
    const sec = part.split(":").map(Number).reduce((a, b) => a * 60 + b, 0);
    return <button key={i} type="button" className="stamp" title={t("跳到这里播放")} onClick={(e) => { e.stopPropagation(); seek(sec); }}>{part}</button>;
  });
}

function Notes({ ep, text, defaultOpen = false }: { ep: Episode; text: string; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const [orig, setOrig] = useState(false);
  const zhAlready = isZh(text);
  // Translated with Google in the background as soon as the page opens, so it is ready before the card is.
  const google = useZhParagraphs(text, !zhAlready);
  const [model, setModel] = useState<{ paras: string[]; by: string; src?: string } | null>(null);
  const paras = text.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const srcKey = `${text.length}:${text.slice(0, 40)}`;
  const seek = (sec: number) => {
    const s = useStore.getState();
    if (s.current?.id === ep.id) s.player?.seek(sec);
    else { s.load({ ...ep, progress: sec }); window.setTimeout(() => useStore.getState().player?.seek(sec), 600); }
  };

  useEffect(() => {
    setModel(null);
    api.getBlob(ep.id, "notes-zh").then((raw) => { if (raw) try { const m = JSON.parse(raw); if (!m.src || m.src === srcKey) setModel(m); } catch { /* ignore */ } });
  }, [ep.id, srcKey]);

  const zh = model?.paras.length ? model.paras : google;
  const shown = zhAlready || orig || !zh ? paras : zh;
  return (
    <div className={`notes ${open ? "open" : ""}`}>
      <div className="notes-head" role="button" tabIndex={0} onClick={() => setOpen(!open)} onKeyDown={(e) => e.key === "Enter" && setOpen(!open)}>
        <span>{t("本集简介")}</span>
        {open && zh && !zhAlready && <span className="notes-by">{model?.paras.length ? t("{name} 翻译", { name: t(model.by) }) : t("谷歌翻译")}</span>}
        {open && zh && !zhAlready && <button className="link-btn" onClick={(e) => { e.stopPropagation(); setOrig(!orig); }}>{orig ? t("看中文") : t("原文")}</button>}
        <ChevronDown size={14} className={open ? "flip" : ""} />
      </div>
      {open && (
        <div className="notes-body">
          {!zh && !orig && !zhAlready && <p className="muted small">{t("正在翻译…")}</p>}
          {shown.map((p, i) => <p key={i}>{withStamps(p, seek)}</p>)}
        </div>
      )}
    </div>
  );
}
/** Save for offline listening, queue, watched status, chapters, AI chapters, PKM export, platform comments, and subtitle export. */
function EpisodeActions({
  ep, chapterCount, hasOfficialChapters, onChapters, onExport, onPkm, close,
}: {
  ep: Episode; chapterCount: number; hasOfficialChapters: boolean;
  onChapters: () => void; onExport: () => void; onPkm: () => void; close: () => void;
}) {
  const fav = useLibrary((s) => s.favorites.some((f) => f.id === ep.id));
  const queued = useLibrary((s) => s.queue.some((q) => q.id === ep.id));
  const saved = useOffline((s) => s.saved[ep.id]);
  const progress = useOffline((s) => s.active[ep.id]);
  const hasSubs = useJobs((s) => !!s.transcripts[ep.id]?.segments.length);
  const aiChapBusy = useAiChapters((s) => !!s.progress[ep.id]);
  const watch = useEpisodeWatch(ep);
  const done = watch.status === "watched";
  const playable = !!(ep.audioUrl || ep.videoId || saved);
  const [bookmarkMotion, setBookmarkMotion] = useState(0);
  const [subscribing, setSubscribing] = useState(false);
  const [channelFeed, setChannelFeed] = useState<string>();
  useEffect(() => {
    if (!ep.videoId || ep.showId !== "single") return;
    let active = true;
    void api.getBlob(ep.id, "youtube-channel-feed").then((feed) => {
      if (active && feed) setChannelFeed(feed);
    }, (error) => {
      if (active) useStore.getState().notify(errorText(error));
    });
    return () => { active = false; };
  }, [ep.id, ep.showId, ep.videoId]);
  const channel = useStore((state) => state.shows.find((show) => show.kind === "youtube" && youtubeChannelId(show.feedUrl)
    && (show.id === ep.showId || (channelFeed && sameFeed(show.feedUrl, channelFeed)))));
  const subscribeChannel = async () => {
    if (!ep.videoId || subscribing) return;
    const { go, notify, reloadShows } = useStore.getState();
    if (channel) { close(); go({ kind: "show", id: channel.id }); return; }
    setSubscribing(true);
    try {
      const feed = channelFeed ?? await api.youtubeChannelFeed(ep.videoId);
      setChannelFeed(feed);
      const existing = useStore.getState().shows.find((show) => sameFeed(show.feedUrl, feed));
      const show = existing ?? (await api.addSubscription(feed)).show;
      if (!show) throw new Error(t("没有在这个页面找到 YouTube 频道"));
      if (!existing) {
        await reloadShows();
        scheduleAutoSync();
        notify(t("已订阅「{name}」", { name: showName(show.title) }));
      } else {
        close();
        go({ kind: "show", id: show.id });
      }
    } catch (error) { notify(errorText(error)); }
    finally { setSubscribing(false); }
  };
  const links = episodePlatformLinks(ep);
  return <MobileSheet title={t("本集操作")} onClose={close}>
    {playable && <>
      <button onClick={() => { close(); selectionFeedback(); playNextInQueue(ep); }}><ListStart size={20} />{t("下一首播放")}</button>
      <button onClick={() => { close(); selectionFeedback(); addToQueue(ep); }}><ListPlus size={20} />{queued ? t("已在播放列表中") : t("加入播放列表")}{queued && <Check className="row-check" />}</button>
    </>}
    <button onClick={() => {
      close();
      selectionFeedback();
      void markWatched(ep, !done);
      useStore.getState().notify(done ? t("已标为未听") : t("已标为已听"));
    }}><CheckCheck size={20} />{done ? t("标为未听") : t("标为已听")}</button>
    <button className="favorite-row" aria-pressed={fav} onClick={() => {
      toggleFavorite(ep, false);
      setBookmarkMotion((n) => n + 1);
      selectionFeedback();
    }}><span key={bookmarkMotion} className={bookmarkMotion && fav ? "bookmark-placed" : undefined}><BrandGlyph name="saved" /></span>{fav ? t("取消收藏") : t("收藏这一集")}{fav && <Check className="row-check" />}</button>
    {ep.videoId && <button type="button" disabled={subscribing} aria-busy={subscribing} onClick={() => void subscribeChannel()}>
      {subscribing ? <Loader2 size={20} className="spin" aria-hidden /> : channel ? <Check size={20} aria-hidden /> : <Plus size={20} aria-hidden />}
      {channel ? t("已订阅 · 查看") : t("订阅发布频道")}
    </button>}
    {chapterCount > 0 && <button onClick={() => { close(); onChapters(); }}><ListOrdered size={20} />{t("章节")}<small>{chapterCount}</small></button>}
    {!hasOfficialChapters && hasSubs && (
      <button disabled={aiChapBusy} onClick={() => { close(); void generateChaptersForEpisode(ep); }}>
        {aiChapBusy ? <Loader2 size={20} className="spin" /> : <ListOrdered size={20} />}
        {chapterCount > 0 ? t("重新 AI 分章") : t("AI 生成章节")}
      </button>
    )}
    <button onClick={() => { close(); onPkm(); }}><FileText size={20} />{t("导出知识笔记")}</button>
    {ep.videoId && <button onClick={() => { close(); selectionFeedback(); openSubtitleTune(true); }}><ALargeSmall size={20} />{t("视频字幕样式与位置")}</button>}
    {hasSubs && <button onClick={() => { close(); onExport(); }}><Share size={20} />{t("导出字幕")}</button>}
    {links.map((l) => (
      <button key={l.url} onClick={() => { close(); void openUrl(l.url); }}>
        {l.kind === "web" ? <ExternalLink size={20} /> : <MessageSquare size={20} />}
        <span>{l.label}</span>
        <small>{l.sub}</small>
      </button>
    ))}
    {saved ? <>
      <button onClick={() => { close(); useStore.getState().go({ kind: "downloads" }); }}><BrandGlyph name="cache" />{t("管理离线音频")}<small>{bytes(saved.bytes)}</small></button>
      <button className="destructive" onClick={async () => { close(); if (await ask({ title: t("清理这一集的离线音频？"), ok: t("清理"), danger: true })) void removeDownload(ep.id); }}><Trash2 />{saved.cached ? t("清理缓存") : t("删除下载")}</button>
    </> : (ep.audioUrl || (!STORE && ep.videoId)) && <button onClick={() => { if (progress !== undefined) cancelDownload(ep.id); else void downloadEpisode(ep); close(); }}>
      <BrandGlyph name="cache" />{progress !== undefined ? t("取消缓存") : t("缓存音频")}{typeof progress === "number" && <small>{Math.round(progress * 100)}%</small>}
    </button>}
  </MobileSheet>;
}

const chapterClock = (s: number) => { const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = Math.floor(s % 60); return h ? `${h}:${String(m).padStart(2, "0")}:${String(x).padStart(2, "0")}` : `${m}:${String(x).padStart(2, "0")}`; };
const chapterTitle = (c: Chapter) => c.title || t("开场");

function ChapterSheet({ ep, chapters, canRegenerate, onRegenerate, onClose }: { ep: Episode; chapters: Chapter[]; canRegenerate?: boolean; onRegenerate?: () => void; onClose: () => void }) {
  const { now, totalLen, playing } = useStore(useShallow((s) => ({
    now: s.current?.id === ep.id ? s.time : ep.progress,
    totalLen: s.current?.id === ep.id && s.length > 0 ? s.length : ep.duration ?? 0,
    playing: s.current?.id === ep.id && s.playing,
  })));
  const index = chapterAt(chapters, now);
  return <MobileSheet title={t("章节（{n}）", { n: chapters.length })} onClose={onClose} className="chapter-sheet">
    {chapters.map((c, i) => {
      const end = chapters[i + 1]?.start ?? (totalLen > c.start ? totalLen : 0);
      const spanSecs = end > c.start ? end - c.start : 0;
      const active = i === index;
      const pct = active && spanSecs > 0 ? Math.max(0, Math.min(100, ((now - c.start) / spanSecs) * 100)) : 0;
      return (
        <button key={c.start} className={`chapter-row ${active ? "is-active" : ""}`} aria-pressed={active} onClick={() => {
          onClose(); selectionFeedback(); seekEpisode(ep, c.start);
        }}>
          <span className="chapter-time">{chapterClock(c.start)}</span>
          <span className="chapter-row-main">
            <span className="chapter-row-title">{chapterTitle(c)}</span>
            {spanSecs >= 30 && <span className="chapter-row-dur">{duration(spanSecs)}</span>}
          </span>
          {active && <span className={`eq-bars ${playing ? "on" : ""}`} aria-hidden><i /><i /><i /></span>}
          {active && pct > 0 && <span className="chapter-row-bar" aria-hidden><i style={{ width: `${pct}%` }} /></span>}
        </button>
      );
    })}
    {canRegenerate && onRegenerate && (
      <button type="button" className="chapter-regen-row" onClick={() => { onClose(); onRegenerate(); }}>
        <RefreshCw size={16} aria-hidden />
        <span>{t("重新 AI 分章")}</span>
      </button>
    )}
  </MobileSheet>;
}

function ReaderProgress() {
  const pct = useStore((s) => (s.length > 0 ? Math.max(0, Math.min(100, (s.time / s.length) * 100)) : 0));
  return <span className="reader-progress" aria-hidden><i style={{ width: `${pct}%` }} /></span>;
}

function EpisodeBody({ ep, tab, setTab }: { ep: Episode; tab: Tab; setTab: (t: Tab) => void }) {
  // Feeds sometimes mark a deep-read that isn't there: then the tab goes away.
  const [noDeep, setNoDeep] = useState<string | null>(null);
  const { current, load } = useStore(useShallow((s) => ({ current: s.current, load: s.load })));
  const epShow = useStore((s) => (ep.showId !== "single" ? s.shows.find((show) => show.id === ep.showId) : undefined));
  const followed = !!epShow;
  const hasDeep = !!ep.deep && noDeep !== ep.id;
  const titleZh = useZh(ep.title);
  const isCurrent = current?.id === ep.id;
  const [draft, setDraft] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [videoRecovery, setVideoRecovery] = useState(false);
  const reading = tab === "summary" || tab === "quotes" || tab === "chat" || tab === "deep";
  const showingRecovery = isCurrent && !!current.videoId && videoRecovery;
  // Reading the transcript of an audio episode: once the list scrolls, the player folds into one row.
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => { setScrolled(false); }, [ep.id, tab]);
  const collapsible = reading || (tab === "transcript" && scrolled);
  const compact = collapsible && !expanded && isCurrent && !showingRecovery;
  useEffect(() => {
    const askSelection = (event: Event) => {
      const quote = (event as CustomEvent<string>).detail;
      setDraft((previous) => previous ? previous + "\n\n“" + quote + "”" : "“" + quote + "”\n");
      setExpanded(false); setTab("chat");
    };
    window.addEventListener("subcast-ask-selection", askSelection);
    return () => window.removeEventListener("subcast-ask-selection", askSelection);
  }, [ep.id, setTab]);
  const [sheet, setSheet] = useState<"actions" | "media" | "chapters" | "export" | "pkm" | null>(null);
  const queueCount = useLibrary((s) => s.queue.length);
  const { sleepMode, sleepRemaining } = useSleepTimer(useShallow((s) => ({ sleepMode: s.mode, sleepRemaining: s.remainingSec })));
  const officialChapters = useMemo(() => parseChapters(ep.notes, ep.duration), [ep.notes, ep.duration]);
  const aiChapters = useAiChapters((s) => s.byId[ep.id]);
  const aiChapProgress = useAiChapters((s) => s.progress[ep.id]);
  const aiChapErr = useAiChapters((s) => s.errors[ep.id]);
  useEffect(() => { if (!officialChapters.length) void loadAiChapters(ep.id); }, [ep.id, officialChapters.length]);
  const chapters = officialChapters.length ? officialChapters : (aiChapters ?? []);
  const fav = useLibrary((s) => s.favorites.some((f) => f.id === ep.id));
  const [favMotion, setFavMotion] = useState(0);
  // Translate foreign-language subtitles whichever tab is open: the video's subtitles need the Chinese too.
  const transcript = useJobs((s) => s.transcripts[ep.id]);
  const hasCueTrack = !!useCueTrack(ep.id);
  const mode = useStore((s) => s.settings.subtitleMode);
  const audioCaptions = useStore((s) => s.settings.audioCaptions !== false);
  useEffect(() => { if (transcript) autoTranslate(ep); }, [transcript, mode]);
  // rss.qiaomu.ai channels only carry a ~300-character summary; fetch the full notes once (YouTube or 小宇宙).
  const [fullNotes, setFullNotes] = useState<string | null>(null);
  useEffect(() => {
    setFullNotes(null);
    const short = notesText(ep.notes).length < 800;
    if (short && (ep.videoId || ep.link?.includes("xiaoyuzhoufm.com/episode/"))) void api.fullNotes(ep.id).then((n) => n && setFullNotes(n)).catch(() => {});
  }, [ep.id]);
  const notes = notesText(fullNotes ?? ep.notes);
  const saved = useOffline((s) => !!s.saved[ep.id]);
  const preferAudio = useStore((s) => s.settings.audioOnlyByDefault);
  const both = !!ep.videoId && canPlayEpisodeAudio(ep, saved, !STORE && !IS_MAC);
  const audioMode = isCurrent ? !current.videoId
    : !ep.videoId || (both && (preferAudio || (!navigator.onLine && saved) || (STORE && IS_MAC && !!ep.audioUrl)));
  const showVideo = !!ep.videoId && !audioMode;
  // Only the reader's own drag folds the player; the transcript following playback scrolls by itself and must not.
  const onListDrag = (e: React.TouchEvent<HTMLElement>) => {
    if (tab !== "transcript" || showVideo || !isCurrent || scrolled) return;
    const list = (e.target as HTMLElement).closest(".lines");
    if (list && list.scrollTop > 80) { setScrolled(true); setExpanded(false); }
  };
  const onListScroll = (e: React.UIEvent<HTMLElement>) => {
    if (scrolled && (e.target as HTMLElement).scrollTop < 8) setScrolled(false);
  };
  // Turning the phone sideways while a video plays fills the screen with it (subtitles included); upright restores the page.
  useEffect(() => {
    if (!showVideo || !isCurrent) return;
    const landscape = window.matchMedia("(orientation: landscape) and (max-height: 560px)");
    const apply = () => { if (landscape.matches !== useStore.getState().theater) toggleTheater(landscape.matches); };
    apply();
    landscape.addEventListener("change", apply);
    return () => { landscape.removeEventListener("change", apply); if (useStore.getState().theater) toggleTheater(false); };
  }, [showVideo, isCurrent]);
  const startPlayback = () => {
    if (!isCurrent) load(ep);
    playSoon(ep.id);
  };
  const switchTo = (audio: boolean) => {
    const s = useStore.getState();
    const time = isCurrent ? s.time : ep.progress;
    const resume = isCurrent && (s.playing || !!s.loadingSince || s.playWhenReady === ep.id);
    s.set({ current: episodeForPlayback({ ...ep, progress: time }, audio ? "audio" : "video", saved, !STORE && !IS_MAC, true), time,
      bufferedUntil: 0, length: isCurrent ? s.length : ep.duration || 0, player: null, playing: false,
      playWhenReady: resume ? ep.id : null, loadingSince: resume ? Date.now() : null });
  };

  const videoOverlay = useMemo(() => <SubtitleOverlay ep={ep} />, [ep.id]);
  const switchRef = useRef(switchTo);
  switchRef.current = switchTo;
  const onUnplayable = useMemo(() => () => { switchRef.current(true); playSoon(ep.id); }, [ep.id]);

  const tabs: [Tab, string][] = [["transcript", t("字幕")]];
  tabs.push(["deep", t("精读")]);
  tabs.push(["summary", t("导读")], ["quotes", t("金句")], ["chat", t("问答")]);
  const mediaOptions = [
    { id: "video", title: t("视频"), glyph: "film", symbol: "film", selected: !audioMode },
    { id: "audio", title: t("仅音频"), glyph: "sound", symbol: "waveform", selected: audioMode },
  ] as const;
  const chooseMedia = async (trigger: HTMLButtonElement) => {
    const choice = await presentNativeChoices(t("播放方式"), [...mediaOptions], trigger);
    if (choice === null) { setSheet("media"); return; }
    const mode = mediaOptions.find((option) => option.id === choice);
    if (mode && !mode.selected) switchTo(mode.id === "audio");
  };
  const modeButton = both && <button className="media-mode" aria-label={t("切换播放方式")} aria-haspopup="dialog" onClick={(e) => void chooseMedia(e.currentTarget)}>
    {audioMode ? <BrandGlyph name="sound" size={21} /> : <BrandGlyph name="film" size={21} />}<span>{audioMode ? t("音频") : t("视频")}</span><ChevronDown size={12} />
  </button>;
  const queueControl = (
    <button
      type="button"
      className={`ctrl-queue-btn ${queueCount > 0 ? "has-items" : ""}`}
      aria-label={t("播放列表")}
      onClick={() => { selectionFeedback(); useLibrary.getState().setQueueOpen(true); }}
    >
      <ListMusic size={21} />
      {queueCount > 0 && <span className="ctrl-badge">{queueCount > 99 ? "99+" : queueCount}</span>}
    </button>
  );
  // Keep visited tabs mounted so switching between 字幕 / 精读 / 导读 / 问答 never loses scroll position.
  const [visited, setVisited] = useState<Tab[]>([tab]);
  useEffect(() => { setVisited([tab]); }, [ep.id]);
  useEffect(() => { setVisited((v) => (v.includes(tab) ? v : [...v, tab])); }, [tab]);
  useEffect(() => { clearReadingSelection(); }, [ep.id, tab]);
  const tabSwipe = useRef<{ x: number; y: number; at: number; movedAt: number; maxDy: number; cancelled: boolean } | null>(null);
  useEffect(() => {
    const onSelectionChange = () => { if (tabSwipe.current) tabSwipe.current.cancelled = true; };
    document.addEventListener("selectionchange", onSelectionChange);
    return () => document.removeEventListener("selectionchange", onSelectionChange);
  }, []);
  const onTabTouchStart = (e: React.TouchEvent) => {
    tabSwipe.current = null;
    if (e.touches.length !== 1 || hasActiveSelection()) return;
    if (document.querySelector('[aria-modal="true"], .mobile-sheet[open]')) return;
    const touch = e.touches[0];
    if (touch.clientX <= 30) return; // reserve left edge for swipe-back
    if ((e.target as HTMLElement | null)?.closest(".prompt-chips, .reading-segments, input, textarea, select, [role='slider'], .seek-wrap, [data-no-swipe]")) return;
    if (isHorizontallyScrollable(e.target, e.currentTarget as HTMLElement)) return;
    tabSwipe.current = { x: touch.clientX, y: touch.clientY, at: performance.now(), movedAt: 0, maxDy: 0, cancelled: false };
  };
  const onTabTouchMove = (e: React.TouchEvent) => {
    const start = tabSwipe.current;
    if (!start) return;
    if (e.touches.length !== 1 || start.cancelled || hasActiveSelection()) { tabSwipe.current = null; return; }
    const dx = e.touches[0].clientX - start.x;
    const dy = Math.abs(e.touches[0].clientY - start.y);
    if (dy > start.maxDy) start.maxDy = dy;
    if (!start.movedAt && (Math.abs(dx) > 10 || dy > 10)) {
      start.movedAt = performance.now();
      if (start.movedAt - start.at >= 320) { tabSwipe.current = null; return; }
    }
    if (dy > 20 && dy > Math.abs(dx) * 1.1) tabSwipe.current = null;
  };
  const onTabTouchCancel = () => { tabSwipe.current = null; };
  const onTabTouchEnd = (e: React.TouchEvent) => {
    const start = tabSwipe.current;
    tabSwipe.current = null;
    if (!start || start.cancelled || !e.changedTouches.length) return;
    if (hasActiveSelection() || document.querySelector('[aria-modal="true"], .mobile-sheet[open]')) return;
    const dx = e.changedTouches[0].clientX - start.x;
    const dy = Math.abs(e.changedTouches[0].clientY - start.y);
    const dominantDy = Math.max(dy, start.maxDy);
    if (Math.abs(dx) < 64 || Math.abs(dx) < dominantDy * 2.1) return;
    if (!start.movedAt && performance.now() - start.at >= 320) return;
    const i = tabs.findIndex(([k]) => k === tab);
    const next = dx < 0 ? i + 1 : i - 1;
    if (next >= 0 && next < tabs.length) {
      selectionFeedback();
      setExpanded(false);
      setTab(tabs[next][0]);
    }
  };
  // Press and hold the caption under the player for that line's actions (save, play from, copy, poster, ask).
  const caption = useRef<HTMLDivElement>(null);
  useLongPress(caption, ".asub", (el) => openLineActions(ep, Number(el.dataset.i)));
  // Phone layout: the player stays on top (title, picture or cover, controls); the tabs fill the rest.
  return (
    <div className="episode m-episode">
      <header className="m-episode-nav">
        <button className="m-back" onClick={() => useStore.getState().back()} aria-label={t("返回")}><ChevronLeft size={24} /></button>
        <span className="m-ep-nav-title clamp1">{compact && ep.showTitle && ep.showId !== "single" ? showName(ep.showTitle) : ""}</span>
        <div className="m-ep-nav-trail">
          {modeButton}
          <button
            type="button"
            className={`nav-fav-btn ${fav ? "on" : ""}`}
            aria-label={fav ? t("取消收藏") : t("收藏这一集")}
            aria-pressed={fav}
            onClick={() => {
              toggleFavorite(ep, true);
              setFavMotion((n) => n + 1);
              selectionFeedback();
            }}
          >
            <span key={favMotion} className={`nav-icon-slot ${favMotion && fav ? "bookmark-placed" : ""}`}>
              <Bookmark size={20} strokeWidth={1.85} fill={fav ? "currentColor" : "none"} />
            </span>
          </button>
          <button
            type="button"
            className={`nav-sleep-btn ${sleepMode !== "off" ? "on" : ""}`}
            aria-label={t("睡眠定时")}
            onClick={() => { selectionFeedback(); useSleepTimer.getState().setSheetOpen(true); }}
          >
            <MoonStar size={sleepMode !== "off" ? 14 : 20} strokeWidth={sleepMode !== "off" ? 2 : 1.85} />
            {sleepMode === "duration" && <span>{formatSleepCountdown(sleepRemaining)}</span>}
            {sleepMode === "end-of-episode" && <span>{t("本集")}</span>}
          </button>
          <button className="m-back" aria-label={t("本集操作")} aria-haspopup="dialog" onClick={() => setSheet("actions")}><BrandGlyph name="more" /></button>
        </div>
      </header>
      {sheet === "actions" && <EpisodeActions ep={ep} chapterCount={chapters.length} hasOfficialChapters={officialChapters.length > 0} onChapters={() => setSheet("chapters")} onExport={() => setSheet("export")} onPkm={() => setSheet("pkm")} close={() => setSheet(null)} />}
      {sheet === "chapters" && (
        <ChapterSheet
          ep={ep}
          chapters={chapters}
          canRegenerate={!officialChapters.length && !!transcript}
          onRegenerate={() => void generateChaptersForEpisode(ep)}
          onClose={() => setSheet(null)}
        />
      )}
      {sheet === "pkm" && <MobileSheet title={t("导出知识笔记")} onClose={() => setSheet(null)}>
        <button onClick={async () => {
          setSheet(null);
          try {
            const md = await buildEpisodeMarkdown(ep);
            const name = `${ep.title.replace(/[/\\:*?"<>|]/g, "_").trim().slice(0, 48) || "episode"}.md`;
            await shareText(md, name);
          } catch { useStore.getState().notify(t("导出失败")); }
        }}>
          <Share size={18} />
          <span>{t("导出完整 Markdown")}</span>
          <small>{t("包含导读、精读、金句与章节，适配 Obsidian / Notion / 飞书")}</small>
        </button>
        <button onClick={async () => {
          setSheet(null);
          try {
            const md = await buildEpisodeMarkdown(ep);
            await navigator.clipboard.writeText(md);
            useStore.getState().notify(t("已复制完整笔记，可粘贴到笔记软件"));
          } catch { useStore.getState().notify(t("复制失败")); }
        }}>
          <Copy size={18} />
          <span>{t("复制全文 Markdown")}</span>
          <small>{t("一键复制到剪贴板")}</small>
        </button>
        {CAN_EXPORT_PDF && (
          <button onClick={async () => {
            setSheet(null);
            try {
              await exportEpisodePdf(ep);
            } catch (err) { useStore.getState().notify(t("导出 PDF 失败：{error}", { error: errorText(err) })); }
          }}>
            <FileText size={18} />
            <span>{t("导出完整 PDF")}</span>
            <small>{t("包含导读、精读、金句、章节与双语文稿的 A4 排版 PDF")}</small>
          </button>
        )}
      </MobileSheet>}
      {sheet === "export" && <MobileSheet title={t("导出字幕")} onClose={() => setSheet(null)}>
        {([
          ["srt", "SRT", t("带时间轴，适合视频剪辑与播放器")],
          ["txt", "TXT", t("纯文本带时间戳，适合阅读与整理")],
          ["md", "Markdown", t("标题与分段，适合导入笔记工具")],
        ] as const).map(([fmt, label, desc]) => (
          <button key={fmt} onClick={async () => {
            setSheet(null);
            const res = exportSubtitleContent(ep, fmt);
            if (!res) return;
            try { await shareText(res.text, res.name); }
            catch { useStore.getState().notify(t("导出失败")); }
          }}>
            <Share size={18} />
            <span>{label}</span>
            <small>{desc}</small>
          </button>
        ))}
        {CAN_EXPORT_PDF && (
          <button onClick={async () => {
            setSheet(null);
            try {
              const ok = await exportSubtitlePdf(ep);
              if (!ok) useStore.getState().notify(t("还没有可导出的字幕"));
            } catch (err) { useStore.getState().notify(t("导出 PDF 失败：{error}", { error: errorText(err) })); }
          }}>
            <FileText size={18} />
            <span>PDF</span>
            <small>{t("文稿按段落排版导出为 A4 PDF，适合阅读、批注与打印")}</small>
          </button>
        )}
      </MobileSheet>}
      {sheet === "media" && <MobileSheet title={t("播放方式")} onClose={() => setSheet(null)}>
        {mediaOptions.map(({ id, title, glyph, selected }) => <button key={id} aria-pressed={selected} onClick={() => {
          setSheet(null); if (!selected) { selectionFeedback(); switchTo(id === "audio"); }
        }}><BrandGlyph name={glyph} />{title}{selected && <Check className="row-check" />}</button>)}
      </MobileSheet>}
      <section className={`m-ep-top ${compact ? "reader-player" : ""} ${showVideo ? "with-video" : ""}`}>
        <div className={`ep-title-block ${showVideo ? "" : "audio-heading"}`}>
          {!showVideo && ep.cover && <img className="episode-artwork" src={ep.cover} alt="" />}
          <div className="ep-title">
            <h1>{titleZh ?? ep.title}</h1>
            {titleZh && titleZh !== ep.title && <p className="orig-line clamp1">{ep.title}</p>}
            <p className="meta-line ep-byline">
              {followed && ep.showTitle ? <button className="ep-show-link" onClick={() => useStore.getState().go({ kind: "show", id: ep.showId })}>{showName(ep.showTitle)}<ChevronRight size={13} aria-hidden /></button>
                : ep.showTitle && ep.showId !== "single" ? <span className="ep-show-name">{showName(ep.showTitle)}</span> : null}
              <span>{[duration(ep.duration), date(ep.published)].filter(Boolean).join(" · ")}</span>
              {aiChapProgress ? (
                <button type="button" className="ep-chapter-link is-busy" onClick={() => { selectionFeedback(); stopAiChapters(ep.id); }}>
                  <Loader2 size={12} className="spin" aria-hidden />
                  <span>{aiChapProgress.found > 0 ? t("AI 分章中 · 已识别 {n} 章", { n: aiChapProgress.found }) : t("正在生成 AI 章节…")}</span>
                  <X size={11} aria-hidden />
                </button>
              ) : chapters.length > 0 ? (
                <button type="button" className="ep-chapter-link" onClick={() => { selectionFeedback(); setSheet("chapters"); }}>
                  <ListOrdered size={12} aria-hidden /><span>{t("{n} 个章节", { n: chapters.length })}</span><ChevronRight size={12} aria-hidden />
                </button>
              ) : (!officialChapters.length && !!transcript) && (
                <button type="button" className="ep-chapter-link is-trigger" onClick={() => void generateChaptersForEpisode(ep)}>
                  <ListOrdered size={12} aria-hidden /><span>{aiChapErr ? t("重试 AI 分章") : t("AI 生成章节")}</span>
                </button>
              )}
            </p>
          </div>
        </div>
        {showVideo ? (
          isCurrent ? <VideoSlot ep={ep} overlay={videoOverlay} onUnplayable={both ? onUnplayable : undefined} onRecoveryChange={setVideoRecovery} onClick={compact ? () => setExpanded(true) : undefined} /> :
          <button className="video-slot video-preview" onClick={startPlayback} aria-label={t("播放这一集")}>
            <img src={`https://i.ytimg.com/vi/${ep.videoId}/hqdefault.jpg`} alt="" /><BrandGlyph name="play" size={28} />
          </button>
        ) : audioCaptions && hasCueTrack && (
          <div className="audio-sub mobile-caption" ref={caption}><AudioSubtitles ep={ep} /></div>
        )}
        {!ep.audioUrl && !ep.videoId && !saved ? <p className="muted small">{t("这集没有音频地址")}</p> : isCurrent ? <div className="controls-slot"><Controls trailing={queueControl} chapters={chapters} /></div> : (
          <div className="m-start-row"><button className="btn primary m-play" onClick={startPlayback}><BrandGlyph name="play" size={22} /> {t("播放这一集")}</button>{queueControl}</div>
        )}
        <LineActions />
        <SubtitleTuneHost ep={ep} />
        {collapsible && isCurrent && !showingRecovery && <button className="reader-toggle" aria-label={compact ? t("展开播放器") : t("收起播放器")} aria-expanded={!compact} onClick={() => setExpanded(!expanded)}><ChevronDown size={20} className={compact ? "" : "flip"} /></button>}
        {compact && isCurrent && <ReaderProgress />}
      </section>
      <section className="ep-right m-ep-tabs">
        <div className="reading-segments" role="tablist" style={{ "--count": tabs.length, "--index": Math.max(0, tabs.findIndex(([k]) => k === tab)) } as React.CSSProperties}>
          <i aria-hidden />
          {tabs.map(([k, label]) => <button key={k} role="tab" aria-label={t(TAB_NAMES[k])} aria-selected={tab === k} onClick={() => {
            if (tab !== k) { selectionFeedback(); setExpanded(false); setTab(k); }
          }}>{label}</button>)}
        </div>
        <div className="tab-body" onScrollCapture={onListScroll} onTouchMoveCapture={onListDrag} onTouchStart={onTabTouchStart} onTouchMove={onTabTouchMove} onTouchEnd={onTabTouchEnd} onTouchCancel={onTabTouchCancel}>
          {visited.includes("transcript") && (
            <div className={`tab-pane ${tab === "transcript" ? "" : "off"}`} hidden={tab !== "transcript"}>
              <PanelBoundary><TranscriptPanel ep={ep} /></PanelBoundary>
            </div>
          )}
          {visited.includes("deep") && (
            <div className={`tab-pane ${tab === "deep" ? "" : "off"}`} hidden={tab !== "deep"}>
              <PanelBoundary>{hasDeep
                ? <DeepRead ep={ep} onMissing={() => setNoDeep(ep.id)}><ArticlePanel ep={ep} onSubtitles={() => setTab("transcript")} /></DeepRead>
                : <ArticlePanel ep={ep} onSubtitles={() => setTab("transcript")} />}</PanelBoundary>
            </div>
          )}
          {visited.includes("summary") && (
            <div className={`tab-pane ${tab === "summary" ? "" : "off"}`} hidden={tab !== "summary"}>
              <PanelBoundary><div className="guide-tab">
                <SummaryPanel ep={ep} onSubtitles={() => setTab("transcript")} />
                {notes && <div className="guide-notes"><Notes ep={ep} text={notes} /></div>}
              </div></PanelBoundary>
            </div>
          )}
          {visited.includes("quotes") && (
            <div className={`tab-pane ${tab === "quotes" ? "" : "off"}`} hidden={tab !== "quotes"}>
              <PanelBoundary><QuotesPanel ep={ep} onSubtitles={() => setTab("transcript")} /></PanelBoundary>
            </div>
          )}
          {visited.includes("chat") && (
            <div className={`tab-pane ${tab === "chat" ? "" : "off"}`} hidden={tab !== "chat"}>
              <PanelBoundary><ChatPanel ep={ep} input={draft} setInput={setDraft} onSubtitles={() => setTab("transcript")} /></PanelBoundary>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
