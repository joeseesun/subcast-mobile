/**
 * [INPUT]: 依赖 store 的 current/view/player，依赖 lib/library 的播放队列
 * [OUTPUT]: 导出 MiniPlayer、Modal、AddDialog 等通用外壳组件
 * [POS]: 全局界面外壳。MiniPlayer 是安卓与旧 iOS 的 Web 播放条；iOS 26+ 由 GlassDock.swift 原生绘制
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { useShallow } from "zustand/react/shallow";
import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { AudioLines, ChevronLeft, ChevronRight, ClipboardPaste, Link2, ListMusic, Loader2, Plus, Search, X, Import } from "lucide-react";
import { api, errorText } from "../lib/api";
import { selectionFeedback } from "../lib/feedback";
import { useLibrary } from "../lib/library";
import { ImportPanel, isPhoneNative } from "./ImportPanel";
import { useStore } from "../store";
import { PICKS, curatedInputForLink, deepPickFor, findSubscribedShow, isSubscribed, pickName, showName } from "../lib/picks";
import { looksLikeLink, useSubscriptionSearch, type MergedSearchResult } from "../lib/searchShows";
import { isChineseUi, t, tr, useLang } from "../lib/i18n";
import { scheduleAutoSync } from "../lib/sync";
import { useShowName } from "../lib/zh";
import { useJobs } from "../lib/jobs";
import { BiTitle, ZhText } from "./Bi";
import { showIcon } from "./Lists";
import { EmptyState, SearchArt } from "./Illustrations";
import { BrandGlyph } from "./BrandGlyph";
import { PageHeading } from "./PageHeading";
import listeningShell from "../assets/editorial/listening-shell.webp";

export function LibraryShows() {
  const { shows, go } = useStore(useShallow((s) => ({ shows: s.shows, go: s.go })));
  useLang((s) => s.lang);
  const curated = PICKS.filter((p) => p.deep && !isSubscribed(p, shows) && !shows.some((s) => deepPickFor(s.title)?.id === p.id));
  return (
    <>
      <div className="library-group">
        {shows.map((s) => (
          <button key={s.id} className="show-item" onClick={() => go({ kind: "show", id: s.id })}>
            <span className="show-cover">{showIcon(s)}</span><SideName title={s.title} />
            {s.unplayed > 0 && s.unplayed <= 99 && <span className="unplayed" aria-label={t("{n} 集新单集", { n: s.unplayed })}>{s.unplayed}</span>}
            <ChevronRight size={18} aria-hidden />
          </button>
        ))}

      </div>
      {!shows.length && <EmptyState art={<img className="listening-shell" src={listeningShell} alt="" />} title={t("还没有订阅")}>
        <button className="btn primary" onClick={() => go({ kind: "discover" })}>{t("去发现节目")}</button>
      </EmptyState>}
      {curated.length > 0 && <>
        <h2 className="module-title">{t("乔木精读")}</h2>
        <div className="library-group">{curated.map((p) => (
          <button key={p.id} className="show-item" onClick={() => go({ kind: "channel", input: p.input })}>
            <span className="show-cover"><img src={p.cover} alt="" loading="lazy" /></span>
            <span className="show-names"><span className="show-title">{pickName(p)}</span>{isChineseUi() && p.zh !== p.title && <span className="show-orig">{p.title}</span>}</span>
            <ChevronRight size={18} aria-hidden />
          </button>
        ))}</div>
      </>}
      <TaskChip />
    </>
  );
}

function SubscriptionResult({ result, subscribed, adding, onOpen, onSubscribe }: {
  result: MergedSearchResult; subscribed: boolean; adding: string | null; onOpen: () => void; onSubscribe: () => void;
}) {
  const detail = [result.source === "youtube" ? t("YouTube 频道") : "", result.author].filter(Boolean).join(" · ");
  const hasCurated = !!result.pick?.deep;
  return <div className="drop-row">
    {result.cover ? <img src={result.cover} alt="" /> : <div className="cover-fallback">{result.title.slice(0, 1)}</div>}
    <button type="button" className="drop-meta search-result-title" onClick={onOpen}>
      <BiTitle as="span" text={result.title} className="ep-name" subClassName="clamp1" />
      {(hasCurated || detail) && (
        <span className="meta-line clamp1">
          {hasCurated && <span className="drop-curated-tag">{t("乔木精读")}</span>}
          {hasCurated && detail ? " · " : ""}
          {detail}
        </span>
      )}
    </button>
    {subscribed ? <span className="sub-done">{t("已订阅")}</span> : <button type="button" className="btn sm" onClick={onSubscribe} disabled={adding != null}>
      {adding === result.feedUrl ? <Loader2 size={13} className="spin" /> : <Plus size={13} />} {t("订阅")}
    </button>}
  </div>;
}

/** Discover header with native full-screen search trigger pill and import shortcut. */
export function TopBar() {
  const { history, back, go } = useStore(useShallow((s) => ({ history: s.history, back: s.back, go: s.go })));
  return (
    <div className="discover-top">
      <PageHeading title={t("发现")}>
        <button className="heading-tool-pill" onClick={() => { selectionFeedback(); useStore.setState({ addOpen: true, addTab: "import" }); }}>
          <Import size={15} aria-hidden /><span>{t("导入订阅")}</span>
        </button>
      </PageHeading>
      <div className="topbar">
        {history.length > 0 && <button className="heading-tool" onClick={back} aria-label={t("返回")}><ChevronLeft size={22} /></button>}
        <button
          type="button"
          className="top-search top-search-trigger"
          aria-label={t("搜节目、YouTube 频道或粘贴链接")}
          onClick={() => {
            selectionFeedback();
            go({ kind: "search" });
          }}
        >
          <BrandGlyph name="search" size={20} />
          <span className="top-search-placeholder">{t("搜节目、YouTube 频道或粘贴链接")}</span>
        </button>
      </div>
    </div>
  );
}

function SideName({ title }: { title: string }) {
  const { zh, orig } = useShowName(title);
  return (
    <span className="show-names">
      <span className="show-title">{zh ?? orig}</span>
      {zh && <span className="show-orig">{orig}</span>}
    </span>
  );
}

/** A running transcription anywhere in the app, with a way back to its episode. */
function TaskChip() {
  const asr = useJobs((s) => s.asr);
  const go = useStore((s) => s.go);
  const running = Object.entries(asr).find(([, j]) => j.stage === "download" || j.stage === "transcribe");
  if (!running) return null;
  const [id, job] = running;
  return (
    <button className="task-chip" onClick={() => go({ kind: "episode", id })}>
      <Loader2 size={13} className="spin" /> {job.stage === "download" ? (job.message ? tr(job.message) : t("正在准备")) : t("正在生成字幕")} · {Math.round(job.progress * 100)}%
    </button>
  );
}

export function MiniPlayer() {
  const loading = useStore((s) => s.loadingSince);
  const queueCount = useLibrary((s) => s.queue.length);
  const { current, view, playing, player, time, length, openEpisode } = useStore(useShallow((s) => ({ current: s.current, view: s.view, playing: s.playing, player: s.player, time: s.time, length: s.length, openEpisode: s.openEpisode })));
  const [coverFailed, setCoverFailed] = useState(false);
  useEffect(() => { setCoverFailed(false); }, [current?.cover]);
  if (!current || (current.videoId && !player?.systemVideo) || view.kind === "research" || (view.kind === "episode" && view.id === current.id)) return null;
  const pct = length > 0 && time > 0 ? Math.min(100, Math.max(0, (time / length) * 100)) : 0;
  return (
    <div className="mini">
      <button className="mini-open" onClick={() => openEpisode(current)}>
        {current.cover && !coverFailed ? <img className="mini-cover" src={current.cover} alt="" onError={() => setCoverFailed(true)} /> : <span className="mini-cover mini-cover-empty" aria-hidden><AudioLines size={18} /></span>}
        <span className="mini-meta">
          <span className="ep-name"><ZhText text={current.title} /></span>
          {current.showTitle && current.showId !== "single" && <span className="meta-line">{showName(current.showTitle)}</span>}
          {pct > 0 && <span className="mini-progress"><i style={{ width: `${pct}%` }} /></span>}
        </span>
      </button>
      <button className="play-btn sm" aria-label={playing || loading ? t("暂停") : t("播放")} onClick={() => player?.toggle()} disabled={!player} aria-busy={!!loading}>{loading ? <Loader2 size={16} className="spin" /> : playing ? <BrandGlyph name="pause" size={19} /> : <BrandGlyph name="play" size={19} />}</button>
      <button className="mini-queue-btn" aria-label={t("播放列表")} onClick={() => useLibrary.getState().setQueueOpen(true)}>
        <ListMusic size={18} />
        {queueCount > 0 && <span className="mini-queue-badge">{queueCount > 99 ? "99+" : queueCount}</span>}
      </button>
    </div>
  );
}

export function Modal({ title, onClose, children, wide, head, className, done }: { title: string; onClose: () => void; children: React.ReactNode; wide?: boolean; head?: React.ReactNode; className?: string; done?: boolean }) {
  const bodyRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);
  useEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    const ensureFocusedVisible = () => {
      const active = document.activeElement as HTMLElement | null;
      if (!active || !body.contains(active) || !/^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName)) return;
      window.setTimeout(() => {
        if (document.activeElement === active) active.scrollIntoView({ block: "nearest", behavior: "smooth" });
      }, 120);
    };
    body.addEventListener("focusin", ensureFocusedVisible);
    window.addEventListener("subcast-ime", ensureFocusedVisible);
    return () => {
      body.removeEventListener("focusin", ensureFocusedVisible);
      window.removeEventListener("subcast-ime", ensureFocusedVisible);
    };
  }, []);
  return (
    <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal ${wide ? "wide" : ""} ${className ?? ""}`} role="dialog" aria-modal="true" aria-label={title}>
        <div className="modal-head">{head ?? <h3>{title}</h3>}{done ? <button className="sheet-done" onClick={onClose}>{t("完成")}</button> : <button className="sheet-close" onClick={onClose} aria-label={t("关闭")}><X aria-hidden size={14} /></button>}</div>
        <div className="modal-body" ref={bodyRef}>{children}</div>
      </div>
    </div>
  );
}

export function AddDialog() {
  const { set, reloadShows, go, openEpisode, notify, shows, addPrefill } = useStore(useShallow((s) => ({ set: s.set, reloadShows: s.reloadShows, go: s.go, openEpisode: s.openEpisode, notify: s.notify, shows: s.shows, addPrefill: s.addPrefill })));
  const [tab, setTab] = useState<"search" | "import">(useStore.getState().addTab === "import" ? "import" : "search");
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [hasClipboardUrl, setHasClipboardUrl] = useState(false);
  const { searching, results, error: searchError } = useSubscriptionSearch(tab === "search" ? q : "", 12);
  const close = () => set({ addOpen: false });
  useEffect(() => {
    if (!addPrefill) return;
    setTab("search");
    setQ(addPrefill);
    setError(null);
    set({ addPrefill: null });
  }, [addPrefill, set]);
  useEffect(() => {
    if (tab !== "search" || q.trim() || !isPhoneNative()) { setHasClipboardUrl(false); return; }
    let active = true;
    void invoke<boolean>("plugin:mobile|detect_clipboard_url").then((hit) => { if (active) setHasClipboardUrl(!!hit); }).catch(() => {});
    return () => { active = false; };
  }, [tab, q]);
  const pasteFromClipboard = async () => {
    try {
      const text = (await invoke<string | null>("plugin:mobile|read_clipboard_text"))?.trim();
      if (!text) { notify(t("剪贴板里没有可用链接")); return; }
      selectionFeedback();
      setQ(text);
      setError(null);
    } catch {
      notify(t("未能读取剪贴板"));
    }
  };
  const add = async (value: string, title?: string) => {
    if (adding != null) return;
    setError(null); setAdding(value); setBusy(true);
    try {
      const r = await api.addSubscription(value, title ? { title } : undefined);
      close();
      if (r.show) { await reloadShows(); scheduleAutoSync(); notify(t("已订阅「{name}」", { name: r.show.title })); go({ kind: "show", id: r.show.id }); }
      else if (r.episode) openEpisode(r.episode);
    } catch (err) { setError(errorText(err)); } finally { setBusy(false); setAdding(null); }
  };
  // A link pasted into the search box is simply added.
  const pastedLink = looksLikeLink(q);
  const openResult = (r: MergedSearchResult) => {
    const sub = findSubscribedShow(r, shows);
    close();
    go(sub
      ? { kind: "show", id: sub.id }
      : { kind: "channel", input: r.feedUrl, meta: { title: r.title, author: r.author, cover: r.cover } });
  };
  const head = (
    <div className="add-tabs" role="tablist">
      <button role="tab" aria-selected={tab === "search"} className={tab === "search" ? "on" : ""} onClick={() => { setTab("search"); setError(null); }}><Search size={15} /> {t("搜索节目")}</button>
      <button role="tab" aria-selected={tab === "import"} className={tab === "import" ? "on" : ""} onClick={() => { setTab("import"); setError(null); }}><Import size={15} /> {t("导入订阅")}</button>
    </div>
  );
  return (
    <Modal title={t("添加节目")} onClose={close} head={head}>
      {tab === "import" ? <ImportPanel onDone={close} /> : (
        <form className="add-form" onSubmit={(e) => { e.preventDefault(); if (pastedLink) void add(curatedInputForLink(q.trim())); else (document.activeElement as HTMLElement)?.blur(); }}>
          <div className="add-search">
            {pastedLink ? <Link2 size={16} /> : <Search size={16} />}
            <input autoFocus autoCapitalize="off" autoCorrect="off" spellCheck={false} value={q} onChange={(e) => { setQ(e.target.value); setError(null); }} enterKeyHint={pastedLink ? "go" : "search"} placeholder={t("搜节目或粘贴链接")} />
            {(searching || busy) ? <Loader2 size={14} className="spin muted" /> : q && (
              <button type="button" className="search-clear-btn" aria-label={t("清除搜索")}
                onClick={() => { setQ(""); setError(null); }}>
                <X size={14} aria-hidden />
              </button>
            )}
          </div>
          {(error || searchError) && <p className="error-text" role="status">{error || searchError}</p>}
          <div className="add-results">
            {pastedLink ? (
              <div className="add-empty"><button type="submit" className="btn primary sm" disabled={busy}>{t("添加")}</button></div>
            ) : !q.trim() ? (
              <div className="add-empty">
                <p className="muted small">{t("搜索 YouTube 频道或播客，也可粘贴视频、频道和播放列表链接。")}</p>
                {hasClipboardUrl && (
                  <button type="button" className="btn sm paste-chip" onClick={() => void pasteFromClipboard()}>
                    <ClipboardPaste size={14} aria-hidden /> {t("粘贴剪贴板链接")}
                  </button>
                )}
              </div>
            ) : results && !results.length ? (
              <div className="add-empty"><SearchArt /><p className="muted small">{t("未找到节目")}</p></div>
            ) : results?.map((result) => <SubscriptionResult key={result.feedUrl} result={result} adding={adding}
              subscribed={!!findSubscribedShow(result, shows)}
              onOpen={() => openResult(result)}
              onSubscribe={() => void add(result.feedUrl, result.title)} />)}
          </div>
        </form>
      )}
    </Modal>
  );
}

export function Toast() {
  const { toast, kind } = useStore(useShallow((s) => ({ toast: s.toast, kind: s.toastKind })));
  return toast ? <div className="toast" data-kind={kind} role="status">
    {kind === "cache" && <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.6" aria-hidden="true">
      <path d="M3 14.6v4.6A1.8 1.8 0 0 0 4.8 21h14.4a1.8 1.8 0 0 0 1.8-1.8v-4.6M3 15h4.7l2.1 2.3h4.4l2.1-2.3H21"/>
      <path className="cache-arrival" d="m8.8 10 2.3 2.4 4.4-5.5"/>
    </svg>}
    {toast}
  </div> : null;
}
