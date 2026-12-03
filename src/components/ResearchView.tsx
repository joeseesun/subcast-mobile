import { useEffect, useRef, useState } from "react";
import { ArrowUp, AudioLines, BookOpen, Check, ChevronDown, ChevronRight, Copy, Loader2, Play, Share, SlidersHorizontal, Square, SquarePen, Zap } from "lucide-react";
import { api, errorText, rawErrorText, type ChatMessage, type LibraryHit, type LibraryStats } from "../lib/api";
import { askLibrary, expandResearchTerms, type LibraryPassage } from "../lib/ai";
import { selectionFeedback } from "../lib/feedback";
import { clock, parseClock } from "../lib/format";
import { t, tk } from "../lib/i18n";
import { llmReady } from "../lib/jobs";
import { showName } from "../lib/picks";
import { shareText } from "../lib/share";
import { providerFor, useStore } from "../store";
import { AiConnectCard, ResearchEmptyLibraryCard } from "./AiEmptyGuide";
import { ModelPicker } from "./ChatTools";
import { Markdown } from "./Markdown";
import { MobileSheet } from "./MobileSheet";
import { PageHeading } from "./PageHeading";
import { seekEpisode } from "./Players";
import { ReadAloud } from "./ReadAloud";

const RESEARCH_PROMPTS = [
  tk("近期节目有哪些核心共识与分歧？"),
  tk("整理最近提到的 AI Agent 产品与机会"),
  tk("汇总节目里最有启发的一手数据与预测"),
  tk("把收藏金句里的核心方法论串联起来"),
];

type ScopeKind = "all" | "30d" | "highlights";

interface ResearchTurn {
  id: string;
  role: "user" | "assistant";
  content: string;
  model?: string;
  hits?: LibraryHit[];
}

const sourceTag = (s: LibraryHit["source"]) =>
  s === "note" ? t("金句") : s === "quote" ? t("AI 金句") : s === "summary" ? t("导读") : s === "deep" ? t("精读") : t("字幕");

function shortShowTitle(raw: string): string {
  const s = showName(raw).split(/[｜|·:：—–-]/)[0].trim();
  return s.length > 10 ? s.slice(0, 9) + "…" : s;
}

function jumpToHit(hit: LibraryHit, customTime?: number) {
  selectionFeedback();
  useStore.getState().openEpisode(hit.episode);
  const target = customTime ?? hit.time;
  if (target != null) seekEpisode(hit.episode, Math.max(0, target - 1));
}

function resolveReportMarkdown(text: string, hits: LibraryHit[]): string {
  const hitMap = new Map<string, LibraryHit>();
  hits.forEach((h, i) => hitMap.set(`E${i + 1}`, h));
  const body = text.replace(/\[(E\d+)(?:\s*@\s*(\d{1,2}:\d{2}(?::\d{2})?))?\]/g, (_, tag: string, stamp?: string) => {
    const h = hitMap.get(tag);
    if (!h) return `[${tag}]`;
    const s = h.showTitle ? showName(h.showTitle) : "";
    const ts = stamp ?? (h.time != null ? clock(h.time) : "");
    return `（${s ? `${s} · ` : ""}${h.episode.title}${ts ? ` @ ${ts}` : ""}）`;
  });
  if (!hits.length) return body;
  const refs = hits.map((h, i) => {
    const s = h.showTitle ? `${showName(h.showTitle)} · ` : "";
    const ts = h.time != null ? ` @ ${clock(h.time)}` : "";
    return `- [E${i + 1}] ${s}${h.episode.title}${ts}（${sourceTag(h.source)}）`;
  }).join("\n");
  return `${body}\n\n---\n### ${t("参考来源")}\n${refs}\n`;
}

function ReportReferences({ hits }: { hits: LibraryHit[] }) {
  const [open, setOpen] = useState(false);
  if (!hits.length) return null;
  const eps = new Set(hits.map((h) => h.episode.id)).size;
  return (
    <div className="research-refs">
      <button type="button" className="research-refs-toggle" aria-expanded={open} onClick={() => { selectionFeedback(); setOpen(!open); }}>
        <BookOpen size={13} aria-hidden />
        <span>{t("参考来源 · {n} 条片段（{m} 期播客）", { n: hits.length, m: eps })}</span>
        <ChevronDown size={14} className={open ? "flip" : undefined} aria-hidden />
      </button>
      {open && (
        <div className="research-refs-list">
          {hits.map((h, i) => (
            <button key={`${h.episode.id}-${h.source}-${i}`} type="button" className="research-ref-card" onClick={() => jumpToHit(h)}>
              {h.episode.cover && <img className="research-ref-art" src={h.episode.cover} alt="" />}
              <div className="research-ref-body">
                <div className="research-ref-top">
                  <span className="research-ref-tag">E{i + 1}</span>
                  <span className="research-ref-show clamp1">{h.showTitle ? showName(h.showTitle) : h.episode.title}</span>
                  <span className="research-ref-kind">{sourceTag(h.source)}</span>
                  {h.time != null && <span className="research-ref-time">{clock(h.time)}</span>}
                </div>
                <p className="research-ref-title clamp1">{h.episode.title}</p>
                <p className="research-ref-snippet clamp2">{h.snippet}</p>
              </div>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function ResearchReport({ text, hits }: { text: string; hits: LibraryHit[] }) {
  const hitMap = new Map<string, LibraryHit>();
  hits.forEach((h, i) => hitMap.set(`E${i + 1}`, h));
  return (
    <div className="research-report-body">
      <Markdown
        text={text}
        onSeek={() => {}}
        renderCite={(tag, stamp) => {
          const hit = hitMap.get(tag);
          if (!hit) return `[${tag}${stamp ? ` · ${stamp}` : ""}]`;
          const sec = stamp ? parseClock(stamp) ?? hit.time : hit.time;
          const label = hit.showTitle ? shortShowTitle(hit.showTitle) : tag;
          const tail = stamp ?? (hit.time != null ? clock(hit.time) : sourceTag(hit.source));
          return (
            <button type="button" className="stamp research-cite" onClick={() => jumpToHit(hit, sec)}>
              <Play size={9} fill="currentColor" aria-hidden />
              <span>{label} · {tail}</span>
            </button>
          );
        }}
      />
    </div>
  );
}

export function ResearchView() {
  const settings = useStore((s) => s.settings);
  const settingsOpen = useStore((s) => s.settingsOpen);
  const [connected, setConnected] = useState<boolean | null>(null);
  const [stats, setStats] = useState<LibraryStats | null>(null);
  const [scope, setScope] = useState<ScopeKind>("all");
  const [selectedShows, setSelectedShows] = useState<string[]>([]);
  const [showPickerOpen, setShowPickerOpen] = useState(false);

  const [input, setInput] = useState("");
  const [turns, setTurns] = useState<ResearchTurn[]>([]);
  const [liveHits, setLiveHits] = useState<LibraryHit[]>([]);
  const [streaming, setStreaming] = useState<string | null>(null);
  const [phase, setPhase] = useState<"searching" | "synthesizing" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const scroller = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void api.libraryStats().then(setStats).catch(() => {});
  }, []);

  useEffect(() => {
    if (!settingsOpen) void llmReady("chat").then(setConnected);
  }, [settings, settingsOpen]);

  useEffect(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [turns.length, streaming]);

  const ask = async (rawQuestion: string) => {
    const q = rawQuestion.trim();
    if (!q || streaming != null || phase != null) return;
    setError(null);
    const provider = providerFor(settings, "chat");
    if (!provider?.model) {
      setError(t("请先在设置里选择模型"));
      useStore.getState().openSettings("model");
      return;
    }
    if (provider.needsKey && !(await api.hasApiKey(provider.id))) {
      setError(t("请先在设置里填写「{name}」的 API Key", { name: t(provider.name) }));
      useStore.getState().openSettings("model");
      return;
    }

    setInput("");
    setPhase("searching");
    const sinceMs = scope === "30d" ? Date.now() - 30 * 86_400_000 : undefined;
    const showIds = selectedShows.length ? selectedShows : undefined;

    let found: LibraryHit[] = [];
    try {
      const expanded = await expandResearchTerms(provider, q);
      const mode = expanded.broad ? "overview" : (scope === "highlights" ? "highlights" : "all");
      found = await api.searchLibrary(q, {
        limit: 16,
        showIds,
        sinceMs,
        mode,
        extraTerms: expanded.terms,
      });
    } catch (e) {
      setError(errorText(e));
      setPhase(null);
      return;
    }

    const userTurn: ResearchTurn = { id: `u-${Date.now()}`, role: "user", content: q };
    if (!found.length) {
      setPhase(null);
      setTurns((prev) => [
        ...prev,
        userTurn,
        { id: `a-${Date.now()}`, role: "assistant", content: t("当前范围内还没有匹配的字幕、导读、精读或金句。放宽筛选范围，或先生成几期节目字幕/导读后再试。") },
      ]);
      return;
    }

    const nextTurns = [...turns, userTurn];
    setTurns(nextTurns);
    setLiveHits(found);
    setPhase("synthesizing");
    setStreaming("");

    const ctl = new AbortController();
    abortRef.current = ctl;
    const passages: LibraryPassage[] = found.map((h, i) => ({
      tag: `E${i + 1}`,
      show: h.showTitle ? showName(h.showTitle) : "",
      title: h.episode.title,
      time: h.time,
      source: sourceTag(h.source),
      text: h.snippet,
    }));
    const history: ChatMessage[] = nextTurns.map((turn) => ({ role: turn.role, content: turn.content }));
    let partial = "";
    try {
      const answer = await askLibrary({
        provider,
        question: q,
        passages,
        history,
        onDelta: (d) => { partial = d; setStreaming(d); },
        signal: ctl.signal,
      });
      const content = answer.trim() ? answer : partial;
      setTurns([
        ...nextTurns,
        {
          id: `a-${Date.now()}`,
          role: "assistant",
          content: content.trim() ? content : t("模型没有返回内容，请重试"),
          model: `${t(provider.name)} · ${provider.model}`,
          hits: found,
        },
      ]);
      selectionFeedback();
    } catch (e) {
      const msg = ctl.signal.aborted ? t("（已停止）") : errorText(e);
      setTurns([
        ...nextTurns,
        {
          id: `a-${Date.now()}`,
          role: "assistant",
          content: partial ? `${partial}\n\n${msg}` : rawErrorText(e),
          hits: found,
        },
      ]);
    } finally {
      setStreaming(null);
      setLiveHits([]);
      setPhase(null);
      abortRef.current = null;
    }
  };

  const toggleShow = (id: string) => {
    selectionFeedback();
    setSelectedShows((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const busy = streaming != null || phase != null;
  const liveShowCount = new Set(liveHits.map((h) => h.showTitle || h.episode.showId)).size;
  const showConnectGuide = !busy && turns.length === 0 && connected === false;
  const showEmptyLibraryGuide = !busy && turns.length === 0 && connected !== false && stats != null && stats.indexedEpisodes === 0;
  const hideResearchComposer = showConnectGuide || showEmptyLibraryGuide;

  return (
    <div className="page research-page">
      <div className="research-scroll" ref={scroller}>
        <PageHeading title={t("跨播客研究")}>
          {turns.length > 0 && (
            <button className="heading-tool" aria-label={t("新对话")} onClick={() => { abortRef.current?.abort(); setTurns([]); setLiveHits([]); setStreaming(null); setPhase(null); }}>
              <SquarePen size={18} />
            </button>
          )}
        </PageHeading>

        <div className="research-meta-row">
          <span className="muted">
            {stats && stats.indexedEpisodes > 0
              ? t("本地已索引 {e} 期 · {s} 档播客", { e: stats.indexedEpisodes, s: stats.indexedShows })
              : t("检索本地字幕、精读、导读与金句生成综合研报")}
          </span>
        </div>

        {!hideResearchComposer && (
          <div className="research-scope-bar" role="group" aria-label={t("研究范围")}>
            {(["all", "30d", "highlights"] as const).map((k) => (
              <button
                key={k}
                type="button"
                className={`research-scope-chip ${scope === k ? "on" : ""}`}
                onClick={() => { selectionFeedback(); setScope(k); }}
              >
                {k === "all" ? t("全部内容") : k === "30d" ? t("近 30 天") : t("精读与金句")}
              </button>
            ))}
            {stats && stats.shows.length > 0 && (
              <button
                type="button"
                className={`research-scope-chip ${selectedShows.length > 0 ? "on" : ""}`}
                onClick={() => { selectionFeedback(); setShowPickerOpen(true); }}
              >
                <SlidersHorizontal size={12} aria-hidden />
                <span>{selectedShows.length > 0 ? t("已选 {n} 档", { n: selectedShows.length }) : t("指定播客")}</span>
              </button>
            )}
          </div>
        )}

        {showConnectGuide ? (
          <div className="ai-guide-wrap compact"><AiConnectCard feature="research" /></div>
        ) : showEmptyLibraryGuide ? (
          <div className="ai-guide-wrap compact"><ResearchEmptyLibraryCard /></div>
        ) : turns.length === 0 && !busy && (
          <div className="research-prompts">
            {RESEARCH_PROMPTS.map((p) => (
              <button key={p} className="research-prompt-row" onClick={() => void ask(p)}>
                <Zap size={16} aria-hidden />
                <span>{t(p)}</span>
                <ChevronRight size={15} aria-hidden />
              </button>
            ))}
          </div>
        )}

        <div className="research-thread">
          {turns.map((turn) => {
            if (turn.role === "user") {
              return (
                <div key={turn.id} className="research-query-head">
                  <h2>{turn.content}</h2>
                </div>
              );
            }
            const turnHits = turn.hits ?? [];
            const fullMd = resolveReportMarkdown(turn.content, turnHits);
            return (
              <article key={turn.id} className="research-report">
                {turn.model && (
                  <div className="ai-turn-head">
                    <span className="ai-turn-badge" aria-hidden><AudioLines size={13} /></span>
                    <span className="ai-turn-model">{turn.model}</span>
                  </div>
                )}
                <ResearchReport text={turn.content} hits={turnHits} />
                <ReportReferences hits={turnHits} />
                <div className="research-report-acts">
                  <button
                    type="button"
                    className="btn ghost sm"
                    onClick={async () => {
                      selectionFeedback();
                      try {
                        await navigator.clipboard.writeText(fullMd);
                        useStore.getState().notify(t("已复制研究报告"));
                      } catch {
                        useStore.getState().notify(t("复制失败"));
                      }
                    }}
                  >
                    <Copy size={13} aria-hidden /> {t("复制")}
                  </button>
                  <button
                    type="button"
                    className="btn ghost sm"
                    onClick={async () => {
                      selectionFeedback();
                      try { await shareText(fullMd, `research-${new Date().toISOString().slice(0, 10)}.md`); }
                      catch { useStore.getState().notify(t("导出失败")); }
                    }}
                  >
                    <Share size={13} aria-hidden /> {t("分享")}
                  </button>
                  <ReadAloud text={() => fullMd.replace(/[#*`>\-]/g, " ")} title={t("朗读研究报告")} />
                </div>
              </article>
            );
          })}

          {busy && (
            <article className="research-report is-live">
              <div className="ai-turn-head">
                <span className="ai-turn-badge is-live" aria-hidden><AudioLines size={13} /></span>
                <span className="ai-turn-model">
                  {phase === "searching"
                    ? t("正在理解问题并检索播客库…")
                    : t("已命中 {n} 条片段 · 来自 {m} 档播客，正在综合报告…", { n: liveHits.length, m: Math.max(1, liveShowCount) })}
                </span>
              </div>
              {streaming ? <ResearchReport text={streaming} hits={liveHits} /> : (
                <div className="research-loading-row"><Loader2 size={16} className="spin" aria-hidden /></div>
              )}
              {liveHits.length > 0 && <ReportReferences hits={liveHits} />}
            </article>
          )}
          {error && <p className="error-text">{error}</p>}
        </div>
      </div>

      {!hideResearchComposer && (
        <div className="chat-dock-wrap">
          <div className="composer chat-capsule">
            <textarea
              rows={1}
              value={input}
              placeholder={t("向你听过的所有播客提问…")}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void ask(input);
                }
              }}
            />
            <div className="chat-capsule-bar">
              <div className="chat-capsule-tools">
                <ModelPicker />
              </div>
              {busy ? (
                <button className="capsule-send stop" aria-label={t("停止生成")} onClick={() => abortRef.current?.abort()}>
                  <Square size={12} fill="currentColor" />
                </button>
              ) : (
                <button className="capsule-send" aria-label={t("发送")} disabled={!input.trim()} onClick={() => void ask(input)}>
                  <ArrowUp size={16} />
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {showPickerOpen && stats && (
        <MobileSheet title={t("指定参与研究的播客")} onClose={() => setShowPickerOpen(false)}>
          {selectedShows.length > 0 && (
            <button type="button" onClick={() => { selectionFeedback(); setSelectedShows([]); }}>
              <span>{t("清除全部选择（研究所有播客）")}</span>
            </button>
          )}
          {stats.shows.map((s) => {
            const on = selectedShows.includes(s.id);
            return (
              <button key={s.id} type="button" aria-pressed={on} onClick={() => toggleShow(s.id)}>
                <span className="clamp1">{showName(s.title)}</span>
                <small>{t("{n} 期", { n: s.count })}</small>
                {on && <Check className="row-check" />}
              </button>
            );
          })}
        </MobileSheet>
      )}
    </div>
  );
}
