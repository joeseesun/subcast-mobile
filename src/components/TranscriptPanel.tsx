import { useLongPress } from "../lib/longPress";
import { openLineActions } from "./LineActions";
import { STORE, youtubeOnly } from "../lib/edition";
import { seekEpisode } from "./Players";
import { useShallow } from "zustand/react/shallow";
import { SkeletonLines } from "./Skeleton";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { flushSync } from "react-dom";
import { ALargeSmall, ArrowLeftRight, BookA, Check, ChevronRight, Copy, Languages, Loader2, RefreshCw, Search, X } from "lucide-react";
import { openSubtitleTune } from "./SubtitleTuneSheet";
import { AsrKeyGuide, StoreYoutubeNoTranscriptCard } from "./AiEmptyGuide";
import { Modal } from "./Chrome";
import { BrandGlyph } from "./BrandGlyph";
import { MobileSheet, presentNativeChoices } from "./MobileSheet";
import { selectionFeedback } from "../lib/feedback";
import { exportSubtitleContent } from "../lib/exportMd";
import type { EpisodeContext } from "../lib/ai";
import { recordShowGlossary } from "../lib/showGlossary";
import { CassetteArt, FlatLineArt, TrayArt, WaveToTextArt } from "./Illustrations";
import { bytes } from "../lib/offline";
import { api, errorText, rawErrorText, type Episode, type ModelInfo, type Segment } from "../lib/api";
import { clock } from "../lib/format";
import { focusIfKeyboard } from "../lib/focus";
import { generateTranscript, loadTranscript, llmReady, loadTranslation, needsTranslation, stopTranslation, switchYoutubeTrack, translateEpisode, useJobs } from "../lib/jobs";
import { useLive } from "../lib/liveTranslate";
import { machineFor, usePlaceholders } from "../lib/machinePlaceholder";
import { pauseRefine, resumeRefine, useRefine } from "../lib/refineJob";
import { untranslatedIndices } from "../lib/translationCheck";
import { modelAsr, resolveAsr } from "../lib/transcription";
import { providerFor, useStore } from "../store";
import { ASR_SERVICES, CLOUD_ASR_MAIN, type Settings } from "../lib/settings";
import { lang, t, tk, tr, useLang } from "../lib/i18n";
import { isNoted, notedKeys, useNotes } from "../lib/notes";
import { activeIndex } from "../lib/cueTrack";

const SOURCE_LABEL: Record<string, string> = { youtube: tk("YouTube 字幕"), "youtube-auto": tk("YouTube 自动字幕"), rss: tk("节目方文字稿"), whisper: tk("本机识别"), cloud: tk("云端识别"), qiaomu: tk("精读站原文 · 时间为估算"), "qiaomu-timed": tk("精读站原文"), podscribe: tk("Podscribe 文字稿") };

/** "shared:qwen3" → "共享字幕 · Qwen3"; unknown sources read as plain "字幕" rather than an internal id. */
function sourceLabel(source: string) {
  if (SOURCE_LABEL[source]) return t(SOURCE_LABEL[source]);
  if (source.startsWith("shared:")) {
    const model = source.slice(7);
    const name = /^qwen/i.test(model) ? "Qwen3-ASR" : /whisper/i.test(model) ? "Whisper" : model ? model[0].toUpperCase() + model.slice(1) : "";
    return name ? `${t("共享字幕")} · ${name}` : t("共享字幕");
  }
  return t("字幕");
}

export { activeIndex };

function highlight(text: string, query: string) {
  if (!query) return text;
  const i = text.toLowerCase().indexOf(query.toLowerCase());
  return i < 0 ? text : <>{text.slice(0, i)}<mark>{text.slice(i, i + query.length)}</mark>{text.slice(i + query.length)}</>;
}

const Row = memo(function Row({ index, seg, zh, bad, active, playing, mode, origFirst, pending, onSeek, onMore, query, current, noted }: {
  index: number; seg: Segment; zh?: string | null; bad?: boolean; active: boolean; playing: boolean; mode: string; origFirst?: boolean; pending: boolean;
  onSeek: (t: number) => void; onMore: (i: number) => void; query: string; current: boolean; noted?: boolean;
}) {
  const showZh = mode !== "original";
  const validZh = zh && !bad ? zh : null;
  const showOrig = mode !== "translation" || (!validZh && !pending);
  const zhEl = showZh ? (validZh ? <p className="zh">{highlight(validZh, query)}</p> : pending ? <span className="skeleton" /> : null) : null;
  const origEl = showOrig ? <p className="orig">{highlight(seg.text, query)}</p> : null;
  return (
    <div className={`line ${active ? "active" : ""} ${current ? "hit" : ""} ${noted ? "noted" : ""}`} data-i={index} data-active={active || undefined} data-hit={current || undefined} aria-current={active ? "time" : undefined} role="button" tabIndex={0} onClick={() => onSeek(seg.start)} onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); onSeek(seg.start); } }}>
      <span className="line-time">
        {clock(seg.start)}
        {active && <span className={`eq-bars ${playing ? "on" : ""}`} aria-hidden><i /><i /><i /></span>}
      </span>
      <div className="line-text">
        {origFirst ? <>{origEl}{zhEl}</> : <>{zhEl}{origEl}</>}
      </div>
      <button type="button" className="line-more-btn" aria-label={t("更多")} aria-haspopup="dialog"
        onClick={(e) => { e.stopPropagation(); onMore(index); }}>
        <BrandGlyph name="more" size={18} />
      </button>
    </div>
  );
});

function useModels() {
  const [models, setModels] = useState<ModelInfo[]>([]);
  const refresh = () => api.asrModels().then(setModels);
  useEffect(() => { void refresh(); }, []);
  return { models, refresh };
}

export function useModelDownload(onDone: () => void) {
  const [downloading, setDownloading] = useState<{ id: string; received: number; total?: number } | null>(null);
  useEffect(() => {
    const un = listen<{ id: string; received: number; total?: number }>("model-download", (e) => setDownloading(e.payload));
    return () => { void un.then((f) => f()); };
  }, []);
  /** Tries the China mirror first, then the original source if that fails: no setting needed. */
  // Phones have no local models to download: the cloud stand-in is always ready.
  const start = async (_id: string, _legacy?: boolean) => { onDone(); return true; };
  return { downloading, start, cancel: (id: string) => api.cancelJob(`model:${id}`) };
}

/** Dedicated full-width translation progress/action banner below the transcript mode bar. */
function TranslateBanner({ text, spin, progress, action }: { text: string; spin?: boolean; progress?: number; action?: React.ReactNode }) {
  return (
    <div className="translate-banner">
      <div className="translate-banner-row">
        <span className="translate-banner-text">
          {spin && <Loader2 size={13} className="spin" aria-hidden />}
          <span>{text}</span>
        </span>
        {action}
      </div>
      {progress != null && (
        <div className="translate-banner-bar" aria-hidden>
          <div style={{ width: `${Math.max(2, Math.min(100, progress * 100))}%` }} />
        </div>
      )}
    </div>
  );
}

/** One line for the transcript top bar (mode switcher or source label + search & overflow menu). */
function StatusLine({ left, text, spin, progress, action, right, title }: { left?: React.ReactNode; text: React.ReactNode; spin?: boolean; progress?: number; action?: React.ReactNode; right?: React.ReactNode; title?: string }) {
  return (
    <div className="status-line" title={title}>
      {left}
      <span className="status-text" key={typeof text === "string" ? text : undefined}>{spin && <Loader2 size={13} className="spin" />}{text}</span>
      {progress != null && <div className="bar slim"><div style={{ width: `${Math.max(2, progress * 100)}%` }} /></div>}
      <div className="spacer" />
      {action}
      {right}
    </div>
  );
}

export function TranscriptPanel({ ep }: { ep: Episode }) {
  const transcript = useJobs((s) => s.transcripts[ep.id]);
  const official = useJobs((s) => s.officialChecked[ep.id]);
  const officialError = useJobs((s) => s.officialError[ep.id]);
  const translation = useJobs((s) => s.translations[ep.id]);
  const refine = useRefine((s) => s[ep.id]);
  const notedLines = useNotes(notedKeys(ep.id));
  const { settings, saveSettings, current, openSettings } = useStore(useShallow((s) => ({ settings: s.settings, saveSettings: s.saveSettings, current: s.current, openSettings: s.openSettings })));
  const isCurrent = current?.id === ep.id;
  const list = useRef<HTMLDivElement>(null);
  // Press and hold a line for its actions (save, play from, copy, poster, ask).
  useLongPress(list, ".line", (el) => openLineActions(ep, Number(el.dataset.i)));
  const [following, setFollowing] = useState(true);
  const [cueVisible, setCueVisible] = useState(true);
  const scrollBeforeSearch = useRef(0);
  const searchInput = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [hit, setHit] = useState(0);
  const [startError, setStartError] = useState<string | null>(null);
  const [canUpgrade, setCanUpgrade] = useState(false);
  const [copiedAll, setCopiedAll] = useState(false);
  const copyAllTimer = useRef<number | null>(null);
  useEffect(() => () => { if (copyAllTimer.current != null) window.clearTimeout(copyAllTimer.current); }, []);
  useEffect(() => { setCopiedAll(false); }, [ep.id]);
  const copyAll = useCallback(() => {
    const res = exportSubtitleContent(ep, "txt");
    if (!res) return;
    selectionFeedback();
    void navigator.clipboard.writeText(res.text).then(() => {
      setCopiedAll(true);
      if (copyAllTimer.current != null) window.clearTimeout(copyAllTimer.current);
      copyAllTimer.current = window.setTimeout(() => setCopiedAll(false), 1400);
      useStore.getState().notify(t("字幕已复制"));
    }).catch(() => useStore.getState().notify(t("复制失败，请重试")));
  }, [ep]);
  const [showLineTip, setShowLineTip] = useState(() => {
    try { return localStorage.getItem("subcast-line-tip") !== "1"; } catch { return false; }
  });
  const dismissTip = () => {
    setShowLineTip(false);
    try { localStorage.setItem("subcast-line-tip", "1"); } catch { /* ignore */ }
  };
  const segments = transcript?.segments ?? [];
  const active = useStore((s) => isCurrent && transcript ? activeIndex(transcript.segments, s.time) : -1);
  const isPlaying = useStore((s) => isCurrent && s.playing);
  const onMore = useCallback((idx: number) => {
    dismissTip();
    openLineActions(ep, idx);
  }, [ep]);
  const seek = useCallback((time: number) => {
    if (!searching) setFollowing(true);
    seekEpisode(ep, time);
  }, [ep, searching]);
  const wantsZh = transcript ? needsTranslation(transcript) : false;
  const mode = wantsZh ? settings.subtitleMode : "original";
  const badIds = useMemo(() => (wantsZh ? untranslatedIndices(segments, translation?.items) : []), [wantsZh, segments, translation?.items]);
  const badSet = useMemo(() => new Set(badIds), [badIds]);

  useEffect(() => { if (transcript) void loadTranslation(ep.id, transcript.segments.length); }, [transcript, ep.id]);
  useEffect(() => { void llmReady("translate").then(setCanUpgrade); }, [settings]);


  useEffect(() => {
    const pane = list.current;
    const row = pane?.querySelector<HTMLElement>("[data-active]");
    if (!pane || !row || searching) return;
    if (!following) {
      const observer = new IntersectionObserver(([entry]) => {
        setCueVisible(entry.isIntersecting && entry.intersectionRatio >= 0.85);
      }, { root: pane, threshold: [0, 0.85] });
      observer.observe(row);
      return () => observer.disconnect();
    }
    const bounds = pane.getBoundingClientRect();
    const cue = row.getBoundingClientRect();
    if (cue.top <= bounds.top || cue.bottom >= bounds.bottom) {
      const top = cue.top - bounds.top - Math.max(0, (bounds.height - cue.height) / 3);
      pane.scrollBy({ top, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    }
  }, [active, following, searching]);

  const startSearch = useCallback(() => {
    if (!searching) scrollBeforeSearch.current = list.current?.scrollTop ?? 0;
    flushSync(() => setSearching(true));
    searchInput.current?.focus();
  }, [searching]);
  const closeSearch = () => {
    const previous = scrollBeforeSearch.current;
    setQuery("");
    setSearching(false);
    if (!following) requestAnimationFrame(() => list.current?.scrollTo({ top: previous }));
  };

  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f") {
        event.preventDefault();
        startSearch();
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [startSearch]);

  const matches = useMemo(() => {
    if (!query) return null;
    const q = query.toLowerCase();
    return segments.map((s, i) => (s.text.toLowerCase().includes(q) || translation?.items[i]?.toLowerCase().includes(q) ? i : -1)).filter((i) => i >= 0);
  }, [query, segments, translation]);
  useEffect(() => { setHit(0); }, [query]);
  useEffect(() => { list.current?.querySelector<HTMLElement>("[data-hit]")?.scrollIntoView({ block: "center" }); }, [hit, matches]);

  if (!transcript) return <NoTranscript ep={ep} official={official} officialError={officialError} />;

  const total = segments.length;
  const done = Math.max(0, total - badIds.length);
  const running = !!translation?.running;
  const providerName = providerFor(settings, "translate")?.name;
  const engineName = translation?.engine === "shared" ? t("共享译文") : translation?.engine === "youtube" ? t("节目方中文字幕") : translation?.engine === "google" ? t("谷歌翻译") : t("{name}翻译", { name: providerName ? t(providerName) : t("模型") });
  const error = startError ?? translation?.error;
  const retryableStatus = error?.match(/翻译服务返回 (429|5\d{2})\b/)?.[1];
  const pending = wantsZh && running;
  const start = (force?: "llm" | "google", reset = false) => {
    setStartError(null);
    translateEpisode(ep, transcript, force, reset ? { reset: true } : undefined).catch((e) => setStartError(rawErrorText(e)));
  };
  const retryMissing = () => {
    if (!badIds.length) return;
    setStartError(null);
    translateEpisode(ep, transcript, undefined, { ids: badIds }).catch((e) => setStartError(rawErrorText(e)));
  };

  const modeControl = wantsZh && (
    <div className="seg-control" role="radiogroup" aria-label={t("字幕显示（快捷键 C）")}>
      {(["bilingual", "translation", "original"] as const).map((m) => (
        <button key={m} role="radio" aria-checked={settings.subtitleMode === m} className={settings.subtitleMode === m ? "on" : ""} onClick={() => saveSettings({ subtitleMode: m })}>
          {m === "bilingual" ? t("双语") : m === "translation" ? t("中文") : t("原文")}
        </button>
      ))}
    </div>
  );
  const searchBtn = <>
    <button className="icon-btn" aria-label={t("字幕样式")} onClick={() => { selectionFeedback(); openSubtitleTune(!!ep.videoId); }}>
      <ALargeSmall size={18} />
    </button>
    {transcript.source.startsWith("youtube") && <TrackPicker ep={ep} language={transcript.language} auto={transcript.source === "youtube-auto"} />}
    {total > 0 && (
      <button type="button" className="icon-btn" aria-label={t("复制全文")} title={copiedAll ? t("已复制") : t("复制全文")} onClick={copyAll}>
        {copiedAll ? <Check size={15} className="copy-check-svg" /> : <Copy size={15} />}
      </button>
    )}
    <button className="icon-btn" title={t("搜索文稿（⌘F）")} onClick={startSearch}><Search size={15} /></button>
    {wantsZh && canUpgrade && <PanelMenu ep={ep} onRetranslate={() => start("llm", true)} />}
  </>;
  const source = sourceLabel(transcript.source);

  const refineTag = refine && (refine.phase === "running" || refine.phase === "paused" || refine.phase === "done") ? (
    <button
      type="button"
      className={`refine-tag ${refine.phase}`}
      disabled={refine.phase === "done"}
      title={refine.phase === "running" ? t("后台精修中，点击暂停") : refine.phase === "paused" ? t("点击继续后台精修") : t("已完成情景精修")}
      onClick={() => (refine.phase === "running" ? pauseRefine(ep.id) : resumeRefine(ep.id))}
    >
      {refine.phase === "done" ? <Check size={12} aria-hidden /> : <span className="dot" aria-hidden />}
      {refine.phase !== "done" && (
        <span>{refine.phase === "paused" ? t("已暂停精修") : t("精修 {done}/{total}", { done: refine.done, total: refine.total })}</span>
      )}
    </button>
  ) : null;

  const status = (
    <StatusLine
      left={wantsZh ? modeControl : <span className="source-tag">{source}</span>}
      text=""
      title={wantsZh ? `${source} · ${engineName}` : source}
      action={refineTag}
      right={searchBtn}
    />
  );

  let banner: React.ReactNode = null;
  if (wantsZh) {
    if (running) {
      banner = (
        <TranslateBanner
          text={t("{engine} · 正在翻译 {done}/{total}", { engine: engineName, done, total })}
          spin
          progress={total ? done / total : 0}
          action={<button className="btn ghost sm" onClick={() => stopTranslation(ep.id)}>{t("停止")}</button>}
        />
      );
    } else if (retryableStatus) {
      const message = retryableStatus === "429"
        ? t("翻译服务请求过多，请稍后重试（HTTP 429）")
        : t("翻译服务暂时出错（HTTP {status}）", { status: retryableStatus });
      banner = (
        <TranslateBanner
          text={message}
          action={<button className="btn primary sm" onClick={done > 0 ? retryMissing : () => start()}>{t("重试")}</button>}
        />
      );
    } else if (error && /设置|API Key|模型/.test(error)) {
      banner = (
        <TranslateBanner
          text={tr(error)}
          action={<button className="btn primary sm" onClick={() => openSettings("model")}>{t("去设置")}</button>}
        />
      );
    } else if (badIds.length > 0 && done > 0 && (error || translation?.failed)) {
      banner = (
        <TranslateBanner
          text={`${t("{n} 句未译成功", { n: badIds.length })}${error ? ` · ${plainError(tr(error))}` : ""}`}
          action={<button className="btn primary sm" onClick={retryMissing}>{t("重译未成功")}</button>}
        />
      );
    } else if (badIds.length > 0 && (error || translation?.failed)) {
      banner = (
        <TranslateBanner
          text={`${t("已翻译 {done}/{total}", { done, total })}${error ? ` · ${plainError(tr(error))}` : ""}`}
          action={<button className="btn primary sm" onClick={() => start()}>{t("重试")}</button>}
        />
      );
    } else if (badIds.length > 0) {
      banner = (
        <TranslateBanner
          text={done ? t("已翻译 {done}/{total}", { done, total }) : t("将字幕翻译为中文，方便双语对照阅读")}
          action={<button className="btn primary sm" onClick={() => start()}>{done ? t("继续翻译") : t("翻译双语")}</button>}
        />
      );
    } else if (translation?.engine === "google" && canUpgrade) {
      banner = (
        <TranslateBanner
          text={t("当前为谷歌翻译，可用 AI 模型提升译文质量")}
          action={<button className="btn ghost sm" onClick={() => start("llm", true)}>{t("用模型重译")}</button>}
        />
      );
    }
  }

  const rows = matches ?? segments.map((_, i) => i);
  return (
    <div className="transcript">
      {status}
      {banner}
      {searching && (
        <div className="search-row">
          <Search size={14} />
          <input ref={searchInput} spellCheck={false} value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t("搜索中文或原文")}
            onKeyDown={(e) => {
              if (e.key === "Escape") closeSearch();
              if (e.key === "Enter" && matches?.length) setHit((h) => (h + (e.shiftKey ? -1 : 1) + matches.length) % matches.length);
            }} />
          {matches && <span className="muted small">{matches.length ? `${hit + 1}/${matches.length}` : t("无结果")}</span>}
          <button className="icon-btn sm" onClick={closeSearch} aria-label={t("关闭搜索")}><X size={14} /></button>
        </div>
      )}
      <div className="transcript-body">
        <div className="lines" ref={list} onTouchMove={() => !searching && setFollowing(false)}
          onWheel={() => !searching && setFollowing(false)}
          onKeyDown={(event) => {
            if (!searching && ["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"].includes(event.key)) setFollowing(false);
          }}>
          {showLineTip && !searching && segments.length > 0 && (
            <div className="line-tip-banner" role="note">
              <span>{t("长按任意一句字幕，可收藏、做海报或向 AI 提问")}</span>
              <button type="button" className="line-tip-close" aria-label={t("关闭")} onClick={dismissTip}><X size={14} /></button>
            </div>
          )}
          {rows.map((i, k) => (
            <Row key={i} index={i} seg={segments[i]} zh={translation?.items[i]} bad={badSet.has(i)} active={i === active} playing={i === active && isPlaying} mode={mode} origFirst={settings.subtitleOrder === "orig-first"} pending={pending} onSeek={seek} onMore={onMore} query={query} current={!!matches && k === hit} noted={isNoted(notedLines, segments[i].start)} />
          ))}
          {!matches && total > 0 && (
            <div className={`lines-end ${active === total - 1 ? "reached" : ""}`}>
              <FlatLineArt />
              {active === total - 1 && <p>{t("到最后一句了，耳朵辛苦了")}</p>}
            </div>
          )}
        </div>
        {!searching && !following && active >= 0 && !cueVisible && (
          <button className="transcript-follow" onClick={() => {
            selectionFeedback();
            setFollowing(true);
            list.current?.querySelector<HTMLElement>("[data-active]") && focusIfKeyboard(list.current?.querySelector<HTMLElement>("[data-active]"));
          }}>
            <BrandGlyph name="sound" size={17} />{t("回到播放位置")}
          </button>
        )}
      </div>
    </div>
  );
}

/** "…" on the subtitle bar: the rarer tools (本集术语表, retranslating with the model). */
function PanelMenu({ ep, onRetranslate }: { ep: Episode; onRetranslate: () => void }) {
  const [menu, setMenu] = useState(false);
  const [gloss, setGloss] = useState(false);
  return <>
    <button className="icon-btn" aria-label={t("更多")} aria-haspopup="dialog" onClick={() => setMenu(true)}><BrandGlyph name="more" size={21} /></button>
    {menu && <MobileSheet title={t("字幕")} onClose={() => setMenu(false)}>
      <button onClick={() => { setMenu(false); setGloss(true); }}><BookA />{t("本集术语表…")}</button>
      <button onClick={() => { setMenu(false); onRetranslate(); }}><RefreshCw />{t("用模型重新翻译")}</button>
    </MobileSheet>}
    {gloss && <Glossary ep={ep} onRetranslate={onRetranslate} onClose={() => setGloss(false)} />}
  </>;
}

/** The episode's names and terms (made before translating), editable; edits are kept when it is remade. */
function Glossary({ ep, onRetranslate, onClose }: { ep: Episode; onRetranslate: () => void; onClose: () => void }) {
  const [open, setOpenRaw] = useState(false);
  const setOpen = (v: boolean) => { setOpenRaw(v); if (!v) onClose(); };
  useEffect(() => { void load(); }, []);
  const [ctx, setCtx] = useState<EpisodeContext | null>(null);
  const [rows, setRows] = useState<{ src: string; zh: string; meaning?: string; user?: boolean }[]>([]);
  useLang((s) => s.lang);
  const load = async () => {
    let c: EpisodeContext | null = null;
    try { const raw = await api.getBlob(ep.id, "ctx"); c = raw ? JSON.parse(raw) : null; } catch { c = null; }
    setCtx(c); setRows(c?.terms ?? []); setOpen(true);
  };
  const save = async (andRetranslate: boolean) => {
    const terms = rows.map((r) => ({ src: r.src.trim(), zh: r.zh.trim(), ...(r.meaning ? { meaning: r.meaning } : {}), user: true })).filter((r) => r.src && r.zh);
    const next: EpisodeContext = { summary: ctx?.summary ?? "", speakers: ctx?.speakers ?? [], terms, basis: ctx?.basis };
    await api.setBlob(ep.id, "ctx", JSON.stringify(next));
    void recordShowGlossary(ep.showId, ep.id, next);
    setOpen(false);
    if (andRetranslate) onRetranslate();
  };
  return (
    <>
      {open && (
        <Modal title={t("本集术语表")} onClose={() => setOpen(false)}>
          <div className="gloss">
            <p className="muted small">{t("翻译每一句时都会照这里的译法，保证人名和术语前后一致。改动会保留。")}</p>
            {ctx?.summary && <p className="gloss-summary">{ctx.summary}</p>}
            <div className="gloss-list">
              {rows.map((r, i) => (
                <div className="gloss-row" key={i}>
                  <input value={r.src} placeholder={t("原文")} onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, src: e.target.value } : x)))} />
                  <span className="arrow">→</span>
                  <input value={r.zh} placeholder={t("译为")} onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, zh: e.target.value } : x)))} />
                  <button className="icon-btn sm" aria-label={t("删除")} onClick={() => setRows(rows.filter((_, j) => j !== i))}><X size={13} /></button>
                </div>
              ))}
              {!rows.length && <p className="muted small">{t("还没有术语。翻译开始时会自动整理，也可以自己添加。")}</p>}
            </div>
            <div className="gloss-foot">
              <button className="btn sm" onClick={() => setRows([...rows, { src: "", zh: "" }])}>{t("添加")}</button>
              <span className="spacer" />
              <button className="btn sm" onClick={() => void save(false)}>{t("保存")}</button>
              <button className="btn sm primary" onClick={() => void save(true)}>{t("保存并重新翻译")}</button>
            </div>
          </div>
        </Modal>
      )}
    </>
  );
}

const trackCache = new Map<string, { language: string; auto: boolean }[]>();
/** The subtitle language, when the video has captions in more than one. */
function TrackPicker({ ep, language, auto }: { ep: Episode; language: string; auto: boolean }) {
  const [tracks, setTracks] = useState(trackCache.get(ep.id) ?? null);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useLang((s) => s.lang);
  useEffect(() => {
    if (!open || tracks) return;
    let visible = true;
    void api.youtubeTracks(ep.id).then((list) => {
      if (!visible) return;
      if (list.length) trackCache.set(ep.id, list);
      setTracks(list);
    }).catch(() => { if (visible) setFailed(true); });
    return () => { visible = false; };
  }, [ep.id, open, tracks, attempt]);

  let names: Intl.DisplayNames | null = null;
  try { names = new Intl.DisplayNames([lang()], { type: "language" }); } catch { /* old WebView */ }
  const label = (track: { language: string; auto: boolean }) => {
    let name = track.language;
    try { name = names?.of(name) ?? name; } catch { /* unknown language */ }
    return track.auto ? `${name} · ${t("自动生成")}` : name;
  };
  const pick = async (track: { language: string; auto: boolean }) => {
    setOpen(false);
    if (track.language === language && track.auto === auto) return;
    selectionFeedback();
    setBusy(true);
    try { await switchYoutubeTrack(ep, track.language, track.auto); }
    catch (e) { useStore.getState().notify(t("切换字幕失败：{error}", { error: errorText(e) })); }
    finally { setBusy(false); }
  };
  const available = tracks?.length ? tracks : [{ language, auto }];
  return <>
    <button className="icon-btn" aria-label={t("字幕语言")} aria-haspopup="dialog" disabled={busy}
      onClick={() => { setFailed(false); setOpen(true); }}>
      {busy ? <Loader2 size={19} className="spin" /> : <Languages size={19} />}
    </button>
    {open && <MobileSheet title={t("字幕语言")} onClose={() => setOpen(false)}>
      {available.map((track) => {
        const selected = track.language === language && track.auto === auto;
        return <button key={`${track.auto}:${track.language}`} aria-pressed={selected} onClick={() => void pick(track)}>
          {label(track)}{selected && <Check className="row-check" />}
        </button>;
      })}
      {failed ? <button onClick={() => { setFailed(false); setAttempt((n) => n + 1); }}><RefreshCw />{t("重试")}</button>
        : !tracks && <p className="sheet-status" role="status"><Loader2 size={16} className="spin" />{t("正在查找字幕…")}</p>}
    </MobileSheet>}
  </>;
}

/** What the episode's pickers offer: the main cloud services and whatever is in use. The rest are in Settings
 *  (the 「更多…」 entry opens it). */
const pickerCloud = (s: Settings) => ASR_SERVICES.filter((a) => CLOUD_ASR_MAIN.includes(a.id) || s.asrEngine === a.id);

/** Episodes transcription was started for automatically this session (never twice). */
const autoStarted = new Set<string>();

function AsrEngineSheet({ settings, onSelect, onClose }: { settings: Settings; onSelect: (value: string) => void; onClose: () => void }) {
  const choices = pickerCloud(settings);
  const followed = modelAsr(settings);
  return (
    <MobileSheet title={t("选择识别方式")} onClose={onClose}>
      {followed && (
        <button key="model" aria-pressed={settings.asrEngine === "model"} onClick={() => { onClose(); selectionFeedback(); onSelect("cloud:model"); }}>
          <span>{t("跟随当前 AI 模型")}（{t(followed.name)}）</span>
          {settings.asrEngine === "model" && <Check className="row-check" />}
        </button>
      )}
      {choices.map((a) => {
        const selected = settings.asrEngine === a.id;
        return (
          <button key={a.id} aria-pressed={selected} onClick={() => { onClose(); selectionFeedback(); onSelect(`cloud:${a.id}`); }}>
            <span>{t(a.name)}</span>
            {selected && <Check className="row-check" />}
          </button>
        );
      })}
      <button onClick={() => { onClose(); selectionFeedback(); onSelect("more"); }}>
        <span>{t("更多识别设置…")}</span>
        <ChevronRight size={16} />
      </button>
    </MobileSheet>
  );
}

function AsrProgressView({
  ep,
  asr,
  engineName,
  isCurrent,
  onSeek,
  onOpenSwitch,
  onCancel,
}: {
  ep: Episode;
  asr: { stage: "download" | "transcribe" | "done" | "error"; progress: number; message?: string; live: Segment[] };
  engineName?: string;
  isCurrent: boolean;
  onSeek: (start: number) => void;
  onOpenSwitch: (trigger: HTMLButtonElement) => void;
  onCancel: () => void;
}) {
  const liveTrack = useLive((s) => s[ep.id]);
  const placeholders = usePlaceholders((s) => s[ep.id]);
  const isDecode = asr.stage === "transcribe" && /正在解码音频|解码/.test(asr.message ?? "");
  const pct = Math.max(0, Math.min(100, Math.round(asr.progress * 100)));
  const isIndeterminate = asr.progress <= 0.01 && (asr.stage === "download" || isDecode);
  const liveSegs = liveTrack?.lines.length ? liveTrack.lines : asr.live;

  if (liveSegs.length > 0) {
    const label = ep.duration
      ? t("正在识别 · {elapsed} / {total}", { elapsed: clock(asr.progress * ep.duration), total: clock(ep.duration) })
      : t("正在识别");
    return (
      <div className="transcript">
        <div className="asr-live-bar">
          <div className="asr-live-row">
            <span className="asr-live-status">
              <Loader2 size={14} className="spin" aria-hidden />
              <span>{`${label} · ${pct}%`}</span>
            </span>
            <button type="button" className="btn ghost sm" onClick={(e) => onOpenSwitch(e.currentTarget)}>{t("切换")}</button>
            <button type="button" className="btn ghost sm" onClick={onCancel}>{t("取消")}</button>
          </div>
          <div className="asr-live-track" aria-hidden><div style={{ width: `${Math.max(2, pct)}%` }} /></div>
        </div>
        <div className="lines">
          {liveSegs.map((s, i) => {
            const liveZh = liveTrack?.items[i];
            const ph = !liveZh && liveTrack?.translate ? machineFor(placeholders, s.text) : undefined;
            const isLast = i === liveSegs.length - 1;
            return (
              <div className="line live" key={`${s.start}-${i}`} role="button" tabIndex={0} onClick={() => isCurrent && onSeek(s.start)}>
                <span className="line-time">{clock(s.start)}</span>
                <div className="line-text">
                  {liveZh ? <p className="zh">{liveZh}</p> : ph ? <p className="zh machine">{ph}</p> : null}
                  <p className="orig">{s.text}{isLast && <span className="live-caret" aria-hidden />}</p>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  const step1 = asr.stage === "download" ? "active" : "done";
  const step2 = asr.stage === "download" ? "pending" : isDecode ? "active" : "done";
  const step3 = asr.stage === "transcribe" && !isDecode ? "active" : "pending";
  const title = asr.stage === "download" ? t("正在获取音频") : isDecode ? t("正在处理音频") : t("云端正在听写");
  const hint = asr.stage === "download" ? t("先把音频取回来，马上开始听写") : t("识别完成后将自动呈现完整字幕");
  const subtitle = [engineName, hint].filter(Boolean).join(" · ");
  const dur = ep.duration ?? 0;
  const leftMetric = asr.stage === "transcribe" && !isDecode && dur > 0
    ? `${clock(asr.progress * dur)} / ${clock(dur)}`
    : asr.stage === "download" ? t("音频传输中") : t("音频格式转换中");

  const steps: { label: string; state: "done" | "active" | "pending" }[] = [
    { label: t("获取音频"), state: step1 },
    { label: t("解码准备"), state: step2 },
    { label: t("云端识别"), state: step3 },
  ];

  return (
    <div className="transcript">
      <div className="asr-stage-wrap">
        <div className="asr-stage-card">
          <div className="asr-art-halo" aria-hidden>
            <CassetteArt mode={asr.stage === "download" ? "fetch" : "listen"} />
          </div>
          <h3 className="asr-stage-title">{title}</h3>
          <p className="asr-stage-sub">{subtitle}</p>

          <div className="asr-steps" aria-label={title}>
            {steps.map((step, i) => (
              <div className="asr-step-group" key={step.label}>
                <div className={`asr-step is-${step.state}`}>
                  <span className="asr-step-dot" aria-hidden>
                    {step.state === "done" && <Check size={10} strokeWidth={2.7} />}
                  </span>
                  <span className="asr-step-label">{step.label}</span>
                </div>
                {i < steps.length - 1 && <span className={`asr-step-line ${step.state === "done" ? "done" : ""}`} aria-hidden />}
              </div>
            ))}
          </div>

          <div className="asr-progress-block">
            <div className="asr-progress-head">
              <span>{leftMetric}</span>
              <span className="num">{isIndeterminate ? t("准备中") : `${pct}%`}</span>
            </div>
            <div className="asr-track" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
              <div className={`asr-fill ${isIndeterminate ? "indeterminate" : ""}`} style={{ width: `${Math.max(isIndeterminate ? 32 : 3, pct)}%` }} />
            </div>
          </div>

          <p className="asr-bg-note">{t("可继续收听或离开此页，转写将在后台完成")}</p>

          <div className="asr-actions">
            <button type="button" className="asr-btn-switch" onClick={(e) => onOpenSwitch(e.currentTarget)}>
              <ArrowLeftRight size={15} />
              <span>{t("切换引擎")}</span>
            </button>
            <button type="button" className="asr-btn-cancel" onClick={onCancel}>
              <X size={15} />
              <span>{t("取消转写")}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function NoTranscript({ ep, official, officialError }: { ep: Episode; official?: string; officialError?: string }) {
  const asr = useJobs((s) => s.asr[ep.id]);
  const { settings, saveSettings, player, current } = useStore(useShallow((s) => ({ settings: s.settings, saveSettings: s.saveSettings, player: s.player, current: s.current })));
  const { models, refresh } = useModels();
  const { downloading, start, cancel } = useModelDownload(refresh);
  const [pickerMode, setPickerMode] = useState<"pick" | "switch" | "error" | null>(null);
  const model = models.find((m) => m.id === settings.asrModel) ?? models[0];
  const cloud = settings.asrEngine === "model"
    ? modelAsr(settings)
    : settings.asrEngine !== "local" ? settings.cloudAsr[settings.asrEngine] : undefined;
  const [cloudKey, setCloudKey] = useState<boolean | null>(null);
  const settingsOpen = useStore((s) => s.settingsOpen);
  useEffect(() => {
    let active = true;
    setCloudKey(null);
    if (settings.asrEngine !== "local" && !settingsOpen) {
      void resolveAsr(settings).then(({ service, ready }) => {
        if (active) setCloudKey(service ? ready : false);
      });
    }
    return () => { active = false; };
  }, [settings.asrEngine, settings.chatProvider, cloud?.id, settingsOpen]);
  const missingKey = settings.asrEngine !== "local" && cloudKey === false;
  const pickEngine = (value: string) => {
    if (value === "more") { useStore.getState().openSettings("asr"); return; }
    const [kind, id] = value.split(":");
    void saveSettings(kind === "cloud" ? { asrEngine: id } : { asrEngine: "local", asrModel: id });
  };
  const generate = async () => {
    if (!model) return;
    if (missingKey) { useStore.getState().openSettings("asr"); return; }
    if (!cloud && !model.installed && !(await start(model.id, settings.mirrorFirst))) return;
    void generateTranscript(ep, model.id, settings.asrLanguage);
  };
  const retry = () => useJobs.setState((s) => { const a = { ...s.asr }; delete a[ep.id]; return { asr: a }; });
  const rerun = () => {
    retry();
    void generate();
  };
  // Once a way of transcribing is ready (local model downloaded, or a cloud service the listener chose with its
  // key), pressing play on an episode that has no subtitles anywhere (cache, publisher, shared library: all
  // checked by now) starts transcribing by itself. The first time still takes a click (it downloads ~1 GB).
  const playing = useStore((s) => s.playing && s.current?.id === ep.id);
  // The store edition never fetches a YouTube video's audio to transcribe it (App Review 5.2.3).
  const noTranscribe = STORE && youtubeOnly(ep);
  const ready = !noTranscribe && !!model && (cloud ? cloudKey === true || !cloud.needsKey : model.installed);
  useEffect(() => {
    if (playing && ready && official === "none" && !asr && !autoStarted.has(ep.id)) { autoStarted.add(ep.id); void generateTranscript(ep, model!.id, settings.asrLanguage); }
  }, [playing, ready, official, !!asr, ep.id]);
  /** Stops the running transcription and waits until it has stopped. */
  const stopRunning = async () => {
    await api.cancelJob(ep.id);
    for (let i = 0; i < 80 && useJobs.getState().asr[ep.id]?.stage !== "error" && useJobs.getState().asr[ep.id]?.stage !== "done"; i++) await new Promise((r) => setTimeout(r, 100));
    retry();
  };
  /** Mid-way, switch to another way of transcribing: the running one stops, the new one starts from the beginning. */
  const switchEngine = async (value: string) => {
    if (value === "more") { useStore.getState().openSettings("asr"); return; }
    const [kind, id] = value.split(":");
    await saveSettings(kind === "cloud" ? { asrEngine: id } : { asrEngine: "local", asrModel: id });
    await stopRunning();
    const m = kind === "cloud" ? models.find((x) => x.id === settings.asrModel) ?? models[0] : models.find((x) => x.id === id);
    if (!m) return;
    if (kind !== "cloud" && !m.installed && !(await start(m.id, settings.mirrorFirst))) return;
    void generateTranscript(ep, m.id, settings.asrLanguage);
  };
  const restartWith = async (value: string) => {
    if (value === "more") { useStore.getState().openSettings("asr"); return; }
    const [kind, id] = value.split(":");
    await saveSettings(kind === "cloud" ? { asrEngine: id } : { asrEngine: "local", asrModel: id });
    retry();
    const m = kind === "cloud" ? models.find((x) => x.id === settings.asrModel) ?? models[0] : models.find((x) => x.id === id);
    if (!m) return;
    void generateTranscript(ep, m.id, settings.asrLanguage);
  };
  const handleEngineChoice = (value: string, mode: "pick" | "switch" | "error") => {
    if (mode === "switch") void switchEngine(value);
    else if (mode === "error") void restartWith(value);
    else pickEngine(value);
  };
  const openEnginePicker = async (trigger: HTMLButtonElement, mode: "pick" | "switch" | "error") => {
    const choices = pickerCloud(settings).map((a) => ({
      id: `cloud:${a.id}`,
      title: t(a.name),
      selected: settings.asrEngine === a.id,
    }));
    const moreRows = [{ id: "more", title: t("更多识别设置…"), selected: false, symbol: "slider.horizontal.3" }];
    const choice = await presentNativeChoices(t("选择识别方式"), choices, trigger, moreRows);
    if (choice === null) { setPickerMode(mode); return; }
    if (choice) handleEngineChoice(choice, mode);
  };

  if (official === "searching" || official === undefined) {
    return <div className="transcript"><StatusLine text={t("正在查找字幕…")} spin /><SkeletonLines /></div>;
  }
  if (noTranscribe && !asr) {
    return <div className="transcript"><div className="ai-guide-wrap"><StoreYoutubeNoTranscriptCard ep={ep} /></div></div>;
  }
  if (downloading) {
    const pct = downloading.total ? downloading.received / downloading.total : 0;
    return (
      <GenCard icon={<TrayArt busy />} title={t("正在准备识别模型")} note={t("只需下载这一次，完成后自动生成字幕。可以先听着。")}>
        <div className="gen-progress"><div className="bar live"><div style={{ width: `${Math.max(2, pct * 100)}%` }} /></div><span>{Math.round(pct * 100)}%</span></div>
        {downloading.total ? <p className="gen-size num">{bytes(downloading.received)} / {bytes(downloading.total)}</p> : null}
        <button className="btn ghost sm" onClick={() => cancel(downloading.id)}>{t("取消")}</button>
      </GenCard>
    );
  }
  if (asr && asr.stage !== "done") {
    if (asr.stage === "error") {
      const msg = asr.message ? tr(asr.message) : "";
      const isKeyErr = /API Key|密钥|401|未配置|权限/i.test(msg);
      return (
        <>
          <GenCard icon={<CassetteArt mode="tangled" />} title={t("字幕没有生成成功")} note={t("可以换一个识别模型，或检查网络后再试。")}>
            {msg && <div className="asr-error-box" title={msg}>{plainError(msg)}</div>}
            <div className="asr-error-actions">
              {isKeyErr ? (
                <button className="btn primary asr-cta" onClick={() => useStore.getState().openSettings("asr")}>{t("检查识别设置")}</button>
              ) : (
                <button className="btn primary asr-cta" onClick={rerun}>{t("重新识别")}</button>
              )}
              <button type="button" className="asr-btn-switch" onClick={(e) => void openEnginePicker(e.currentTarget, "error")}>
                <ArrowLeftRight size={15} />
                <span>{t("切换引擎")}</span>
              </button>
            </div>
          </GenCard>
          {pickerMode && <AsrEngineSheet settings={settings} onSelect={(v) => handleEngineChoice(v, pickerMode)} onClose={() => setPickerMode(null)} />}
        </>
      );
    }
    return (
      <>
        <AsrProgressView ep={ep} asr={asr} engineName={cloud ? t(cloud.name) : undefined} isCurrent={current?.id === ep.id}
          onSeek={(sec) => current?.id === ep.id && player?.seek(sec)}
          onOpenSwitch={(btn) => void openEnginePicker(btn, "switch")}
          onCancel={() => void stopRunning()} />
        {pickerMode && <AsrEngineSheet settings={settings} onSelect={(v) => handleEngineChoice(v, pickerMode)} onClose={() => setPickerMode(null)} />}
      </>
    );
  }
  return (
    <>
      <GenCard icon={<WaveToTextArt />} title={official === "error" ? t("字幕暂未载入") : t("这集还没有字幕")}
        note={t("转写后即可查看双语字幕、生成精读与 AI 问答")}>
        {missingKey && <AsrKeyGuide cloudName={cloud ? t(cloud.name) : undefined} isDeepSeek={cloud?.protocol === "deepseek"} />}
        <button type="button" className="asr-engine-chip" onClick={(e) => void openEnginePicker(e.currentTarget, "pick")}>
          <span className="asr-engine-chip-label">{t("识别引擎")}</span>
          <span className="asr-engine-chip-val">
            <span>{cloud ? t(cloud.name) : t("默认引擎")}</span>
            {missingKey && <span className="asr-engine-warn">{t("未配置密钥")}</span>}
            <ChevronRight size={15} aria-hidden />
          </span>
        </button>
        <button className="btn primary asr-cta" onClick={generate} disabled={!model}>{missingKey ? t("配置识别 API Key") : t("开始生成字幕")}</button>
        <button className="link-btn gen-more" title={officialError ? plainError(tr(officialError)) : undefined} onClick={() => void loadTranscript(ep)}>
          {official === "error" ? t("重新获取官方字幕") : t("重新检查官方 / 社区字幕")}
        </button>
      </GenCard>
      {pickerMode && <AsrEngineSheet settings={settings} onSelect={(v) => handleEngineChoice(v, pickerMode)} onClose={() => setPickerMode(null)} />}
    </>
  );
}

/** An error for reading: long addresses carry no meaning for the listener (the full text stays in the tooltip). */
const plainError = (m: string) => m.replace(/[：:]?\s*https?:\/\/\S+/g, "").trim() || m;

/** The centred card shown in the subtitle panel while an episode has no subtitles yet. */
function GenCard({ icon, title, note, children }: { icon: React.ReactNode; title: string; note?: string; children?: React.ReactNode }) {
  return (
    <div className="transcript"><div className="gen-wrap"><div className="gen-card">
      <span className="gen-art" aria-hidden>{icon}</span>
      <h3 className="gen-title">{title}</h3>
      {note && <p className="gen-note">{note}</p>}
      {children}
    </div></div></div>
  );
}
