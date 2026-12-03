import { useEffect, useMemo, useRef, useState } from "react";
import { Bookmark, BookmarkCheck, Check, Copy, Image as ImageIcon, Loader2, MessageCircle, Play, Plus, Quote, RefreshCw, Square, Star, Trash2 } from "lucide-react";
import { type Episode } from "../lib/api";
import { selectionFeedback } from "../lib/feedback";
import { clock } from "../lib/format";
import { resolveEpisodeAiContext } from "../lib/episodeContext";
import { t } from "../lib/i18n";
import { llmReady, useJobs } from "../lib/jobs";
import { removeNote, toggleQuoteNote, useNotes, type Note } from "../lib/notes";
import { showName } from "../lib/picks";
import { generateQuotesForEpisode, loadAiQuotes, stopAiQuotes, useAiQuotes, type AiQuote } from "../lib/quotes";
import { useStore } from "../store";
import { AiConnectCard, NeedTranscriptCard } from "./AiEmptyGuide";
import { seekEpisode } from "./Players";

type QuoteViewMode = "both" | "zh" | "orig";

function QuoteCard({ q, mode, saved, onPlay, onPoster, onSave, onCopy, onAsk }: {
  q: AiQuote;
  mode: QuoteViewMode;
  saved: boolean;
  onPlay: () => void;
  onPoster: () => void;
  onSave: () => void;
  onCopy: () => void;
  onAsk: () => void;
}) {
  const showZh = mode !== "orig" || !q.orig;
  const showOrig = !!q.orig && mode !== "zh";
  return (
    <article className={`quote-card ${q.featured ? "is-featured" : ""}`}>
      <div className="quote-card-head">
        <span className="quote-card-meta">
          <Quote size={13} aria-hidden />
          {q.featured && (
            <span className="quote-featured-tag">
              <Star size={10} fill="currentColor" aria-hidden />
              {t("精选")}
            </span>
          )}
          {q.note && <span className="quote-card-note clamp1">{q.note}</span>}
        </span>
        <button type="button" className="quote-card-time" onClick={onPlay} aria-label={t("从 {time} 开始播放", { time: clock(q.start) })}>
          <Play size={10} fill="currentColor" aria-hidden />
          <span>{clock(q.start)}</span>
        </button>
      </div>
      <div className="quote-card-body" role="button" tabIndex={0} onClick={onPlay} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onPlay(); } }}>
        {showZh && <p className="quote-card-zh">{q.zh}</p>}
        {showOrig && <p className={showZh ? "quote-card-orig" : "quote-card-zh"}>{q.orig}</p>}
      </div>
      <div className="quote-card-acts">
        <button type="button" onClick={onPoster}>
          <ImageIcon size={14} aria-hidden /><span>{t("海报")}</span>
        </button>
        <button type="button" className={saved ? "on" : undefined} aria-pressed={saved} onClick={onSave}>
          {saved ? <BookmarkCheck size={14} aria-hidden /> : <Bookmark size={14} aria-hidden />}
          <span>{saved ? t("已收藏") : t("收藏")}</span>
        </button>
        <button type="button" onClick={onCopy}>
          <Copy size={14} aria-hidden /><span>{t("复制")}</span>
        </button>
        <button type="button" onClick={onAsk}>
          <MessageCircle size={14} aria-hidden /><span>{t("追问")}</span>
        </button>
      </div>
    </article>
  );
}

export function QuotesPanel({ ep, onSubtitles }: { ep: Episode; onSubtitles: () => void }) {
  const transcript = useJobs((s) => s.transcripts[ep.id]);
  const stored = useAiQuotes((s) => s.byId[ep.id]);
  const job = useAiQuotes((s) => s.jobs[ep.id]);
  const err = useAiQuotes((s) => s.errors[ep.id]);
  const settings = useStore((s) => s.settings);
  const settingsOpen = useStore((s) => s.settingsOpen);
  const allNotes = useNotes((s) => s.notes);
  const [connected, setConnected] = useState<boolean | null>(null);
  const [hasOfficialDoc, setHasOfficialDoc] = useState(false);
  const [mode, setMode] = useState<QuoteViewMode>("both");
  const [copiedAll, setCopiedAll] = useState(false);
  const [copiedNotes, setCopiedNotes] = useState(false);
  const copiedAllTimer = useRef<number | null>(null);
  const copiedNotesTimer = useRef<number | null>(null);

  useEffect(() => () => {
    if (copiedAllTimer.current != null) window.clearTimeout(copiedAllTimer.current);
    if (copiedNotesTimer.current != null) window.clearTimeout(copiedNotesTimer.current);
  }, []);

  useEffect(() => {
    setCopiedAll(false);
    setCopiedNotes(false);
    void loadAiQuotes(ep.id);
    let active = true;
    setHasOfficialDoc(false);
    void resolveEpisodeAiContext(ep).then((c) => { if (active) setHasOfficialDoc(!!c.officialDoc); });
    return () => { active = false; };
  }, [ep.id]);
  useEffect(() => { if (!settingsOpen) void llmReady("chat").then(setConnected); }, [settings, settingsOpen]);
  const hasContent = !!transcript || hasOfficialDoc;

  const epNotes = useMemo(
    () => allNotes.filter((n) => n.episodeId === ep.id).sort((a, b) => a.time - b.time),
    [allNotes, ep.id],
  );
  const quotes = useMemo(() => {
    if (job?.streaming && job.partial.length) return job.partial;
    return stored ?? [];
  }, [job, stored]);
  const hasBilingual = quotes.some((q) => !!q.orig);
  const showLabel = ep.showTitle && ep.showId !== "single" ? showName(ep.showTitle) : "";

  const jumpPlay = (sec: number) => {
    selectionFeedback();
    seekEpisode(ep, sec);
    useStore.getState().notify(t("已跳转到原声 {time}", { time: clock(sec) }));
  };

  const openPoster = (text: string, sec: number, zh?: string, orig?: string) => {
    selectionFeedback();
    window.dispatchEvent(new CustomEvent("subcast-poster", {
      detail: { text, ts: clock(sec), episodeId: ep.id, zh, orig },
    }));
  };

  const copyQuote = async (text: string, sec: number) => {
    selectionFeedback();
    const src = `——《${ep.title}》${showLabel ? ` · ${showLabel}` : ""} · ${clock(sec)}${ep.link ? `\n${ep.link}` : ""}`;
    try {
      await navigator.clipboard.writeText(`“${text}”\n${src}`);
      useStore.getState().notify(t("已复制，带出处"));
    } catch {
      useStore.getState().notify(t("复制失败"));
    }
  };

  const copyAllQuotes = () => {
    if (!quotes.length) return;
    selectionFeedback();
    const blocks = quotes.map((q) => {
      const showZh = mode !== "orig" || !q.orig;
      const showOrig = !!(q.orig && q.orig !== q.zh && mode !== "zh");
      const first = `${showZh ? q.zh : q.orig!} [${clock(q.start)}]`;
      return [first, showZh && showOrig ? q.orig : "", q.note ? `— ${q.note}` : ""].filter(Boolean).join("\n");
    });
    void navigator.clipboard.writeText(`# ${ep.title}\n\n${blocks.join("\n\n")}`).then(() => {
      setCopiedAll(true);
      if (copiedAllTimer.current != null) window.clearTimeout(copiedAllTimer.current);
      copiedAllTimer.current = window.setTimeout(() => setCopiedAll(false), 1400);
      useStore.getState().notify(t("已复制全部金句"));
    }).catch(() => useStore.getState().notify(t("复制失败，请重试")));
  };

  const copyAllNotes = () => {
    if (!epNotes.length) return;
    selectionFeedback();
    const blocks = epNotes.map((n) => {
      const first = `${n.zh || n.orig} [${clock(n.time)}]`;
      return [first, n.zh && n.orig && n.orig !== n.zh ? n.orig : "", n.summary ? `— ${n.summary}` : ""].filter(Boolean).join("\n");
    });
    void navigator.clipboard.writeText(`# ${ep.title}\n\n${blocks.join("\n\n")}`).then(() => {
      setCopiedNotes(true);
      if (copiedNotesTimer.current != null) window.clearTimeout(copiedNotesTimer.current);
      copiedNotesTimer.current = window.setTimeout(() => setCopiedNotes(false), 1400);
      useStore.getState().notify(t("已复制收藏金句"));
    }).catch(() => useStore.getState().notify(t("复制失败，请重试")));
  };

  const askQuote = (text: string) => {
    selectionFeedback();
    window.dispatchEvent(new CustomEvent("subcast-ask-selection", { detail: text }));
  };

  const renderSavedSection = () => {
    if (!epNotes.length) return null;
    return (
      <section className="quotes-saved-section">
        <div className="quotes-section-head">
          <BookmarkCheck size={14} aria-hidden />
          <span>{t("我收藏的（{n}）", { n: epNotes.length })}</span>
          <span className="spacer" />
          <button type="button" className="icon-btn sm" aria-label={t("复制收藏金句")} title={copiedNotes ? t("已复制") : t("复制收藏金句")} onClick={copyAllNotes}>
            {copiedNotes ? <Check size={14} className="copy-check-svg" /> : <Copy size={14} />}
          </button>
        </div>
        <div className="quotes-list">
          {epNotes.map((n: Note) => {
            const text = [n.zh, n.orig].filter(Boolean).join("\n");
            return (
              <article key={n.id} className="quote-card is-personal">
                <div className="quote-card-head">
                  <span className="quote-card-meta">
                    {n.summary && <span className="quote-card-note clamp1">{n.summary}</span>}
                  </span>
                  <button type="button" className="quote-card-time" onClick={() => jumpPlay(n.time)}>
                    <Play size={10} fill="currentColor" aria-hidden />
                    <span>{clock(n.time)}</span>
                  </button>
                </div>
                <div className="quote-card-body" role="button" tabIndex={0} onClick={() => jumpPlay(n.time)}>
                  {n.zh && <p className="quote-card-zh">{n.zh}</p>}
                  {n.orig && n.orig !== n.zh && <p className={n.zh ? "quote-card-orig" : "quote-card-zh"}>{n.orig}</p>}
                </div>
                <div className="quote-card-acts">
                  <button type="button" onClick={() => openPoster(text, n.time, n.zh, n.orig)}>
                    <ImageIcon size={14} aria-hidden /><span>{t("海报")}</span>
                  </button>
                  <button type="button" onClick={() => void copyQuote(text, n.time)}>
                    <Copy size={14} aria-hidden /><span>{t("复制")}</span>
                  </button>
                  <button type="button" onClick={() => askQuote(n.zh || n.orig)}>
                    <MessageCircle size={14} aria-hidden /><span>{t("追问")}</span>
                  </button>
                  <button type="button" className="danger" onClick={() => { selectionFeedback(); removeNote(n.id); useStore.getState().notify(t("已取消收藏")); }}>
                    <Trash2 size={14} aria-hidden /><span>{t("移除")}</span>
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      </section>
    );
  };

  if (!quotes.length && !job?.streaming) {
    return (
      <div className="quotes-panel">
        {!hasContent ? (
          <div className="ai-guide-wrap compact">
            <NeedTranscriptCard ep={ep} feature="quotes" connected={connected} onSubtitles={onSubtitles} />
          </div>
        ) : connected === false ? (
          <div className="ai-guide-wrap compact">
            <AiConnectCard feature="quotes" />
          </div>
        ) : (
          <div className="panel-empty">
            <div className="quotes-hero-icon" aria-hidden><Quote size={26} /></div>
            <p className="es-title">{t("AI 提炼本集金句")}</p>
            <p className="muted small quotes-empty-sub">{t("通读全集字幕，精选双语/中文金句，方便生成海报或点按跳播原声")}</p>
            {err && <p className="error-text">{err.message}</p>}
            {err?.needsSetup && <button className="btn" onClick={() => useStore.getState().openSettings("model")}>{t("去设置")}</button>}
            <button className="btn primary" onClick={() => void generateQuotesForEpisode(ep)}>
              <Quote size={15} aria-hidden /> {t("提炼本集金句")}
            </button>
          </div>
        )}
        {renderSavedSection()}
      </div>
    );
  }

  return (
    <div className="quotes-panel">
      <div className="quotes-head">
        <div className="quotes-head-left">
          <span className="quotes-count">
            <Quote size={14} aria-hidden />
            {quotes.length > 0 ? t("AI 精选 · {n} 条", { n: quotes.length }) : t("AI 金句")}
          </span>
          {hasBilingual && (
            <div className="quotes-mode-switch" role="group" aria-label={t("语言显示")}>
              {(["both", "zh", "orig"] as const).map((m) => (
                <button key={m} type="button" className={mode === m ? "on" : undefined} onClick={() => { selectionFeedback(); setMode(m); }}>
                  {m === "both" ? t("双语") : m === "zh" ? t("仅中文") : t("仅原文")}
                </button>
              ))}
            </div>
          )}
        </div>
        {job?.streaming ? (
          <button type="button" className="btn sm" onClick={() => stopAiQuotes(ep.id)}>
            <Square size={11} fill="currentColor" aria-hidden /> {t("停止")}
          </button>
        ) : (
          <div className="quotes-head-acts">
            <button type="button" className="icon-btn sm" aria-label={t("复制全部金句")} title={copiedAll ? t("已复制") : t("复制全部金句")} onClick={copyAllQuotes}>
              {copiedAll ? <Check size={14} className="copy-check-svg" /> : <Copy size={14} />}
            </button>
            <button type="button" className="btn ghost sm" onClick={() => void generateQuotesForEpisode(ep, { more: true })}>
              <Plus size={13} aria-hidden /> {t("再挖一批")}
            </button>
            <button type="button" className="btn ghost sm" onClick={() => void generateQuotesForEpisode(ep)}>
              <RefreshCw size={13} aria-hidden /> {t("重新提炼")}
            </button>
          </div>
        )}
      </div>

      {job?.streaming && (
        <div className="quotes-live-bar" role="status">
          <Loader2 size={14} className="spin" aria-hidden />
          <span>
            {job.phase === "mining"
              ? t("分段精读全集中（{done}/{total} 段）…", { done: job.doneSlices ?? 0, total: job.totalSlices ?? 3 })
              : job.phase === "curating" && job.found === 0
                ? t("已初筛 {n} 条候选，主编终审精选中…", { n: job.candidates ?? 0 })
                : job.found > 0
                  ? t("正在提炼金句 · 已发现 {n} 条", { n: job.found })
                  : t("正在通读文字稿提炼金句…")}
          </span>
        </div>
      )}

      {err && <p className="error-text">{err.message}</p>}

      <div className="quotes-list">
        {quotes.map((q) => {
          const saved = epNotes.some((n) => Math.abs(n.time - q.start) < 4);
          const text = [mode !== "orig" ? q.zh : "", mode !== "zh" && q.orig ? q.orig : ""].filter(Boolean).join("\n") || q.zh;
          return (
            <QuoteCard
              key={q.start}
              q={q}
              mode={mode}
              saved={saved}
              onPlay={() => jumpPlay(q.start)}
              onPoster={() => openPoster(text, q.start, mode === "orig" && q.orig ? q.orig : q.zh, mode === "both" ? q.orig : undefined)}
              onSave={() => {
                const added = toggleQuoteNote(ep, q);
                selectionFeedback();
                useStore.getState().notify(added ? t("已收藏到金句库") : t("已取消收藏"));
              }}
              onCopy={() => void copyQuote(text, q.start)}
              onAsk={() => askQuote(q.zh || q.orig || "")}
            />
          );
        })}
      </div>

      {renderSavedSection()}
    </div>
  );
}
