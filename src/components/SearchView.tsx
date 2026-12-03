/**
 * [INPUT]: depends on react, lucide-react, @tauri-apps/api/core; useStore, View from ../store;
 *          api, errorText, Show from ../lib/api; selectionFeedback from ../lib/feedback;
 *          t, tk, useLang from ../lib/i18n; curatedInputForLink, findSubscribedShow, showName, TOPICS from ../lib/picks;
 *          scheduleAutoSync from ../lib/sync; searchShows helpers from ../lib/searchShows;
 *          BiTitle from ./Bi; SearchArt from ./Illustrations; isPhoneNative from ./ImportPanel; showIcon from ./Lists
 * [OUTPUT]: exports SearchView (full-screen native mobile search, typeahead, direct-link & scoped browse experience)
 * [POS]: dedicated mobile search hub entered from Discover TopBar, Home, or Library; routes to ChannelView/ShowView/Discover
 * [PROTOCOL]: Update this header on change, then check CLAUDE.md
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { invoke } from "@tauri-apps/api/core";
import {
  Check,
  ChevronRight,
  ClipboardPaste,
  Clock,
  Compass,
  Import,
  Link2,
  Loader2,
  Plus,
  RotateCw,
  Search,
  TrendingUp,
  X,
} from "lucide-react";
import { api, errorText, type Show } from "../lib/api";
import { selectionFeedback } from "../lib/feedback";
import { isChineseUi, t, tk, useLang } from "../lib/i18n";
import { curatedInputForLink, findSubscribedShow, showName, TOPICS } from "../lib/picks";
import {
  clearRecentSearches,
  detectLinkKind,
  filterResultsByScope,
  getSearchScroll,
  isSingleMediaLink,
  loadRecentSearches,
  looksLikeLink,
  matchSubscribedShows,
  recordRecentSearch,
  removeRecentSearch,
  setSearchScroll,
  useSubscriptionSearch,
  type LinkKind,
  type MergedSearchResult,
  type SearchScope,
} from "../lib/searchShows";
import { scheduleAutoSync } from "../lib/sync";
import { useStore, type View } from "../store";
import { BiTitle } from "./Bi";
import { SearchArt } from "./Illustrations";
import { isPhoneNative } from "./ImportPanel";
import { BrandGlyph } from "./BrandGlyph";
import { showIcon } from "./Lists";

// i18n-ignore-start (proper show titles for instant starter search pills)
const POPULAR_ZH = ["Lex Fridman", "Dwarkesh", "No Priors", "a16z", "知行小酒馆", "张小珺", "晚点聊", "硅谷101"];
const POPULAR_EN = ["Lex Fridman", "Dwarkesh", "No Priors", "a16z", "All-In", "Acquired", "Hard Fork", "Huberman Lab"];
// i18n-ignore-end

const SCOPES: { id: SearchScope; label: string }[] = [
  { id: "all", label: tk("全部") },
  { id: "podcast", label: tk("播客") },
  { id: "youtube", label: "YouTube" },
  { id: "curated", label: tk("乔木精读") },
  { id: "subscribed", label: tk("已订阅") },
];

function linkKindLabel(kind: LinkKind): string {
  switch (kind) {
    case "youtube": return t("YouTube 链接");
    case "xiaoyuzhou": return t("小宇宙链接");
    case "apple": return t("Apple 播客链接");
    case "rss": return t("RSS 订阅源");
    default: return t("订阅链接");
  }
}

function SearchSkeletonRows({ count = 5 }: { count?: number }) {
  return (
    <div className="search-skeleton-list" aria-busy="true" aria-label={t("正在搜索…")}>
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="search-skeleton-row">
          <div className="sk-box search-sk-art" />
          <div className="search-sk-body">
            <div className="sk-line w-70" />
            <div className="sk-line w-45" />
            <div className="sk-line w-30" />
          </div>
          <div className="sk-pill search-sk-pill" />
        </div>
      ))}
    </div>
  );
}

function SearchSuggestionRow({ result, subscribed, adding, onOpen, onSubscribe }: {
  result: MergedSearchResult;
  subscribed: boolean;
  adding: boolean;
  onOpen: () => void;
  onSubscribe: () => void;
}) {
  const detail = [
    result.pick?.deep ? t("乔木精读") : result.source === "youtube" ? t("YouTube 频道") : t("播客"),
    result.author,
  ].filter(Boolean).join(" · ");
  return (
    <div className="search-suggest-row">
      <button type="button" className="search-suggest-main" onClick={onOpen}>
        <span className="search-suggest-art">
          {result.cover ? <img src={result.cover} alt="" loading="lazy" /> : <span className="cover-fallback">{result.title.slice(0, 1)}</span>}
        </span>
        <span className="search-suggest-text">
          <BiTitle as="span" text={result.title} className="search-suggest-title" subClassName="clamp1" />
          {detail && <span className="meta-line clamp1">{detail}</span>}
        </span>
      </button>
      {subscribed ? (
        <button type="button" className="search-card-done-btn compact" onClick={onOpen} aria-label={t("已订阅")}>
          <Check size={14} aria-hidden />
        </button>
      ) : (
        <button type="button" className="search-card-sub-btn compact" onClick={onSubscribe} disabled={adding} aria-label={t("订阅")}>
          {adding ? <Loader2 size={14} className="spin" /> : <Plus size={15} />}
        </button>
      )}
    </div>
  );
}

function SearchResultCard({ result, subscribedShow, adding, onOpen, onSubscribe }: {
  result: MergedSearchResult;
  subscribedShow?: Show;
  adding: boolean;
  onOpen: () => void;
  onSubscribe: () => void;
}) {
  const hasCurated = Boolean(result.pick?.deep);
  const subParts = [
    hasCurated ? t("乔木精读") : result.source === "youtube" ? t("YouTube 频道") : "",
    result.author,
  ].filter(Boolean);
  const metaParts = [
    result.genre && result.genre !== "Podcasts" ? result.genre : "",
    result.episodes ? t("{n} 期节目", { n: result.episodes }) : "",
  ].filter(Boolean);

  return (
    <div className="search-card-row">
      <button type="button" className="search-card-main" onClick={onOpen}>
        <span className="search-card-art">
          {result.cover ? <img src={result.cover} alt="" loading="lazy" /> : <span className="cover-fallback">{result.title.slice(0, 1)}</span>}
          {result.source === "youtube" && (
            <span className="search-card-badge" aria-hidden><BrandGlyph name="film" size={10} /></span>
          )}
        </span>
        <span className="search-card-body">
          <BiTitle as="span" text={result.title} className="search-card-title" subClassName="clamp1" />
          {subParts.length > 0 && (
            <span className="search-card-sub clamp1">
              {hasCurated && <span className="drop-curated-tag">{t("乔木精读")}</span>}
              {hasCurated && result.author ? " · " : ""}
              {hasCurated ? result.author : subParts.join(" · ")}
            </span>
          )}
          {metaParts.length > 0 && (
            <span className="search-card-meta clamp1">{metaParts.join(" · ")}</span>
          )}
        </span>
      </button>
      {subscribedShow ? (
        <button type="button" className="search-card-done-btn" onClick={onOpen}>
          <Check size={13} aria-hidden />
          <span>{t("已订阅")}</span>
        </button>
      ) : (
        <button type="button" className="search-card-sub-btn" onClick={onSubscribe} disabled={adding}>
          {adding ? <Loader2 size={13} className="spin" /> : <Plus size={14} aria-hidden />}
          <span>{t("订阅")}</span>
        </button>
      )}
    </div>
  );
}

function DirectLinkCard({ url, adding, onPreview, onAdd }: {
  url: string;
  adding: boolean;
  onPreview: () => void;
  onAdd: () => void;
}) {
  const kind = detectLinkKind(url);
  const single = isSingleMediaLink(url);
  return (
    <div className="search-link-card">
      <div className="search-link-head">
        <span className="search-link-icon"><Link2 size={18} aria-hidden /></span>
        <div className="search-link-meta">
          <span className="search-link-kind">{linkKindLabel(kind)}</span>
          <p className="search-link-url">{url}</p>
        </div>
      </div>
      <div className="row-actions">
        {!single && (
          <button type="button" className="btn sm primary" onClick={onPreview} disabled={adding}>
            <Compass size={14} aria-hidden /> {t("预览栏目")}
          </button>
        )}
        <button
          type="button"
          className={`btn sm ${single ? "primary" : ""}`}
          onClick={onAdd}
          disabled={adding}
        >
          {adding ? <Loader2 size={14} className="spin" /> : <Plus size={14} aria-hidden />}
          <span>{single ? t("直接打开或订阅") : t("直接订阅")}</span>
        </button>
      </div>
    </div>
  );
}

export function SearchView({ initialQuery, initialSubmitted, initialScope }: {
  initialQuery?: string;
  initialSubmitted?: boolean;
  initialScope?: SearchScope;
}) {
  const { history, shows, back, go, reloadShows, openEpisode, notify } = useStore(useShallow((s) => ({
    history: s.history,
    shows: s.shows,
    back: s.back,
    go: s.go,
    reloadShows: s.reloadShows,
    openEpisode: s.openEpisode,
    notify: s.notify,
  })));
  useLang((s) => s.lang);

  const [query, setQuery] = useState(initialQuery ?? "");
  const [submitted, setSubmitted] = useState(Boolean(initialSubmitted));
  const [scope, setScope] = useState<SearchScope>(initialScope ?? "all");
  const [recent, setRecent] = useState<string[]>(() => loadRecentSearches());
  const [adding, setAdding] = useState<string | null>(null);
  const [retryToken, setRetryToken] = useState(0);
  const [hasClipboardUrl, setHasClipboardUrl] = useState(false);

  const inputRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);

  // Keep local state aligned when returning Back from ChannelView/ShowView.
  useEffect(() => {
    setQuery(initialQuery ?? "");
    setSubmitted(Boolean(initialSubmitted));
    setScope(initialScope ?? "all");
  }, [initialQuery, initialSubmitted, initialScope]);

  const trimmed = query.trim();
  const isLink = looksLikeLink(trimmed);
  const limit = submitted ? 40 : 8;
  const { searching, results, localInstant, error } = useSubscriptionSearch(query, limit, 240, retryToken);

  // Restore scroll position when returning to a previously submitted search.
  useEffect(() => {
    if (!submitted || !trimmed) return;
    const saved = getSearchScroll(trimmed, scope);
    if (saved <= 0) return;
    const raf = window.requestAnimationFrame(() => {
      if (bodyRef.current) bodyRef.current.scrollTop = saved;
    });
    return () => window.cancelAnimationFrame(raf);
  }, [submitted, trimmed, scope]);

  // Check clipboard once on empty native search screen so users can paste links in one tap.
  useEffect(() => {
    if (trimmed || !isPhoneNative()) {
      setHasClipboardUrl(false);
      return;
    }
    let active = true;
    void invoke<boolean>("plugin:mobile|detect_clipboard_url")
      .then((hit) => { if (active) setHasClipboardUrl(Boolean(hit)); })
      .catch(() => {});
    return () => { active = false; };
  }, [trimmed]);

  const dismissKeyboard = () => {
    if (document.activeElement === inputRef.current) inputRef.current?.blur();
  };

  const commitSearch = (nextTerm = trimmed, nextScope: SearchScope = scope) => {
    const clean = nextTerm.trim();
    if (!clean) return;
    selectionFeedback();
    dismissKeyboard();
    if (looksLikeLink(clean)) {
      setQuery(clean);
      setSubmitted(false);
      return;
    }
    setQuery(clean);
    setSubmitted(true);
    setScope(nextScope);
    setRetryToken(0);
    setRecent(recordRecentSearch(clean));
    useStore.setState((s) => ({
      view: s.view.kind === "search" ? { kind: "search", query: clean, submitted: true, scope: nextScope } : s.view,
    }));
  };

  const openResult = (r: MergedSearchResult) => {
    selectionFeedback();
    dismissKeyboard();
    if (bodyRef.current && trimmed) {
      setSearchScroll(trimmed, scope, bodyRef.current.scrollTop);
    }
    if (trimmed && !looksLikeLink(trimmed)) {
      setRecent(recordRecentSearch(trimmed));
    }
    const sub = findSubscribedShow(r, shows);
    const target: View = sub
      ? { kind: "show", id: sub.id }
      : {
        kind: "channel",
        input: r.feedUrl,
        meta: { title: r.title, author: r.author, cover: r.cover, genre: r.genre, episodes: r.episodes },
      };
    // Save submitted search state in history so Back always returns to the full results browse view.
    useStore.setState((s) => ({
      view: target,
      history: [
        ...s.history.slice(-30),
        trimmed && !isLink ? { kind: "search", query: trimmed, submitted: true, scope } : s.view,
      ],
    }));
  };

  const openSubscribed = (show: Show) => {
    selectionFeedback();
    dismissKeyboard();
    if (trimmed) setRecent(recordRecentSearch(trimmed));
    useStore.setState((s) => ({
      view: { kind: "show", id: show.id },
      history: [
        ...s.history.slice(-30),
        trimmed && !isLink ? { kind: "search", query: trimmed, submitted: true, scope } : s.view,
      ],
    }));
  };

  const subscribeInPlace = async (feedUrl: string, title?: string, navigateOnSingle = false) => {
    if (adding != null) return;
    setAdding(feedUrl);
    try {
      const res = await api.addSubscription(curatedInputForLink(feedUrl), title ? { title } : undefined);
      await reloadShows();
      scheduleAutoSync();
      selectionFeedback();
      if (res.show) {
        notify(t("已订阅「{name}」", { name: title || res.show.title }));
        if (navigateOnSingle) go({ kind: "show", id: res.show.id });
      } else if (res.episode) {
        openEpisode(res.episode);
      }
    } catch (err) {
      notify(errorText(err));
    } finally {
      setAdding(null);
    }
  };

  const pasteClipboardLink = async () => {
    try {
      const text = (await invoke<string | null>("plugin:mobile|read_clipboard_text"))?.trim();
      if (!text) {
        notify(t("剪贴板里没有可用链接"));
        return;
      }
      selectionFeedback();
      setQuery(text);
      setSubmitted(false);
    } catch {
      notify(t("未能读取剪贴板"));
    }
  };

  const cancel = () => {
    dismissKeyboard();
    if (history.length > 0) back();
    else go({ kind: "discover" });
  };

  const allItems = useMemo(() => {
    if (results && results.length > 0) return results;
    if (results && results.length === 0) return [];
    return localInstant;
  }, [results, localInstant]);

  const matchedSubs = useMemo(
    () => (trimmed && !isLink ? matchSubscribedShows(trimmed, shows).slice(0, submitted ? 6 : 3) : []),
    [trimmed, isLink, shows, submitted],
  );

  const scopeCounts = useMemo(() => ({
    all: allItems.length,
    podcast: allItems.filter((r) => r.source !== "youtube").length,
    youtube: allItems.filter((r) => r.source === "youtube").length,
    curated: allItems.filter((r) => Boolean(r.pick?.deep)).length,
    subscribed: allItems.filter((r) => Boolean(findSubscribedShow(r, shows))).length,
  }), [allItems, shows]);

  const filteredResults = useMemo(
    () => filterResultsByScope(allItems, scope, shows),
    [allItems, scope, shows],
  );

  const popular = isChineseUi() ? POPULAR_ZH : POPULAR_EN;

  return (
    <div className="page search-page">
      <div className="search-page-head">
        <form
          className="search-bar-form"
          role="search"
          onSubmit={(e) => {
            e.preventDefault();
            if (isLink) void subscribeInPlace(trimmed, undefined, true);
            else commitSearch();
          }}
        >
          <div className="top-search search-page-input focus">
            {isLink ? <Link2 size={17} aria-hidden /> : <Search size={17} aria-hidden />}
            <input
              ref={inputRef}
              type="search"
              value={query}
              autoFocus={!initialSubmitted}
              enterKeyHint={isLink ? "go" : "search"}
              placeholder={t("搜节目、YouTube 频道或粘贴链接")}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              onChange={(e) => {
                const val = e.target.value;
                setQuery(val);
                if (submitted) setSubmitted(false);
                if (scope !== "all") setScope("all");
                setRetryToken(0);
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape") cancel();
              }}
            />
            {searching ? (
              <Loader2 size={15} className="spin muted" aria-hidden />
            ) : query ? (
              <button
                type="button"
                className="search-clear-btn"
                aria-label={t("清除搜索")}
                onClick={() => {
                  setQuery("");
                  setSubmitted(false);
                  setScope("all");
                  inputRef.current?.focus();
                }}
              >
                <X size={12} strokeWidth={3} aria-hidden />
              </button>
            ) : null}
          </div>
        </form>
        <button type="button" className="search-cancel-btn" onClick={cancel}>
          {t("取消")}
        </button>
      </div>

      {submitted && trimmed && !isLink && (allItems.length > 0 || searching) && (
        <div className="search-scope-bar" role="tablist" aria-label={t("搜索结果分类")}>
          {SCOPES.map((s) => {
            const count = scopeCounts[s.id];
            if (s.id !== "all" && count === 0 && scope !== s.id) return null;
            const active = scope === s.id;
            return (
              <button
                key={s.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={`search-scope-chip ${active ? "on" : ""}`}
                onClick={() => {
                  selectionFeedback();
                  setScope(s.id);
                  useStore.setState((st) => ({
                    view: st.view.kind === "search" ? { kind: "search", query: trimmed, submitted: true, scope: s.id } : st.view,
                  }));
                }}
              >
                <span>{t(s.label)}</span>
                {count > 0 && <small>{count}</small>}
              </button>
            );
          })}
        </div>
      )}

      <div
        ref={bodyRef}
        className="search-page-body"
        onTouchMove={dismissKeyboard}
        onScroll={() => {
          if (bodyRef.current && trimmed && submitted) {
            setSearchScroll(trimmed, scope, bodyRef.current.scrollTop);
          }
        }}
      >
        {!trimmed ? (
          <div className="search-empty-hub">
            {hasClipboardUrl && (
              <button type="button" className="search-clipboard-banner" onClick={() => void pasteClipboardLink()}>
                <ClipboardPaste size={17} aria-hidden />
                <span>{t("粘贴并识别剪贴板里的链接")}</span>
                <ChevronRight size={16} aria-hidden />
              </button>
            )}

            {recent.length > 0 && (
              <section className="search-section">
                <div className="search-section-head">
                  <h2>{t("最近搜索")}</h2>
                  <button
                    type="button"
                    className="link-btn small"
                    onClick={() => {
                      selectionFeedback();
                      setRecent(clearRecentSearches());
                    }}
                  >
                    {t("清空")}
                  </button>
                </div>
                <div className="search-chip-wrap">
                  {recent.map((term) => (
                    <div key={term} className="search-recent-chip">
                      <button
                        type="button"
                        className="search-recent-btn"
                        onClick={() => commitSearch(term, "all")}
                      >
                        <Clock size={12} aria-hidden />
                        <span>{term}</span>
                      </button>
                      <button
                        type="button"
                        className="search-recent-del"
                        aria-label={t("删除记录")}
                        onClick={() => {
                          selectionFeedback();
                          setRecent(removeRecentSearch(term));
                        }}
                      >
                        <X size={12} aria-hidden />
                      </button>
                    </div>
                  ))}
                </div>
              </section>
            )}

            <section className="search-section">
              <div className="search-section-head">
                <h2><TrendingUp size={15} aria-hidden /> {t("热门搜索")}</h2>
              </div>
              <div className="search-chip-wrap">
                {popular.map((term) => (
                  <button
                    key={term}
                    type="button"
                    className="search-topic-chip"
                    onClick={() => commitSearch(term, "all")}
                  >
                    {term}
                  </button>
                ))}
              </div>
            </section>

            <section className="search-section">
              <div className="search-section-head">
                <h2><Compass size={15} aria-hidden /> {t("按话题浏览精选")}</h2>
              </div>
              <div className="search-chip-wrap">
                {TOPICS.map((topic) => (
                  <button
                    key={topic}
                    type="button"
                    className="search-topic-chip"
                    onClick={() => {
                      selectionFeedback();
                      dismissKeyboard();
                      go({ kind: "discover", topic });
                    }}
                  >
                    {t(topic)}
                  </button>
                ))}
              </div>
            </section>

            <button
              type="button"
              className="search-import-row"
              onClick={() => {
                selectionFeedback();
                dismissKeyboard();
                useStore.setState({ addOpen: true, addTab: "import" });
              }}
            >
              <Import size={18} aria-hidden />
              <span>
                <strong>{t("批量导入或粘贴订阅")}</strong>
                <small>{t("支持 OPML 文件、小宇宙与 Apple 播客链接")}</small>
              </span>
              <ChevronRight size={17} aria-hidden />
            </button>
          </div>
        ) : isLink ? (
          <DirectLinkCard
            url={trimmed}
            adding={adding === trimmed}
            onPreview={() => {
              selectionFeedback();
              dismissKeyboard();
              go({ kind: "channel", input: curatedInputForLink(trimmed) });
            }}
            onAdd={() => void subscribeInPlace(trimmed, undefined, true)}
          />
        ) : !submitted ? (
          <div className="search-typeahead">
            <button type="button" className="search-suggest-all" onClick={() => commitSearch()}>
              <Search size={17} aria-hidden />
              <span>{t("搜索「{q}」的全部结果", { q: trimmed })}</span>
              <ChevronRight size={17} aria-hidden />
            </button>

            {matchedSubs.length > 0 && (
              <section className="search-section">
                <div className="search-section-head">
                  <h2>{t("你的订阅")}</h2>
                </div>
                <div className="library-group">
                  {matchedSubs.map((s) => (
                    <button key={s.id} type="button" className="show-item" onClick={() => openSubscribed(s)}>
                      <span className="show-cover">{showIcon(s)}</span>
                      <span className="show-names">
                        <span className="show-title">{showName(s.title)}</span>
                        {s.author && <span className="show-orig">{s.author}</span>}
                      </span>
                      <span className="sub-done">{t("已订阅")}</span>
                      <ChevronRight size={17} aria-hidden />
                    </button>
                  ))}
                </div>
              </section>
            )}

            {error && !allItems.length ? (
              <div className="search-state-box" role="status">
                <p className="error-text small">{error}</p>
                <button type="button" className="btn sm" onClick={() => setRetryToken((n) => n + 1)}>
                  <RotateCw size={13} aria-hidden /> {t("重试")}
                </button>
              </div>
            ) : searching && !allItems.length ? (
              <SearchSkeletonRows count={4} />
            ) : allItems.length > 0 ? (
              <section className="search-section">
                <div className="search-section-head">
                  <h2>{t("相关节目推荐")}</h2>
                  {results && results.length > 6 && (
                    <button type="button" className="link-btn small" onClick={() => commitSearch()}>
                      {t("全部 {n} 个", { n: results.length })} <ChevronRight size={13} />
                    </button>
                  )}
                </div>
                <div className="search-suggest-list">
                  {allItems.slice(0, 6).map((item) => {
                    const sub = findSubscribedShow(item, shows);
                    return (
                      <SearchSuggestionRow
                        key={item.feedUrl}
                        result={item}
                        subscribed={Boolean(sub)}
                        adding={adding === item.feedUrl}
                        onOpen={() => openResult(item)}
                        onSubscribe={() => void subscribeInPlace(item.feedUrl, item.title)}
                      />
                    );
                  })}
                </div>
              </section>
            ) : results && !results.length ? (
              <div className="search-state-box">
                <SearchArt />
                <p className="muted small">{t("没有找到「{q}」，按搜索键查看更多来源或换个词试试", { q: trimmed })}</p>
              </div>
            ) : null}
          </div>
        ) : (
          <div className="search-results-full">
            {scope === "all" && matchedSubs.length > 0 && (
              <section className="search-section">
                <div className="search-section-head">
                  <h2>{t("你的订阅")}</h2>
                </div>
                <div className="library-group">
                  {matchedSubs.map((s) => (
                    <button key={s.id} type="button" className="show-item" onClick={() => openSubscribed(s)}>
                      <span className="show-cover">{showIcon(s)}</span>
                      <span className="show-names">
                        <span className="show-title">{showName(s.title)}</span>
                        {s.author && <span className="show-orig">{s.author}</span>}
                      </span>
                      <span className="sub-done">{t("已订阅")}</span>
                      <ChevronRight size={17} aria-hidden />
                    </button>
                  ))}
                </div>
              </section>
            )}

            {error && !allItems.length ? (
              <div className="search-state-box" role="status">
                <p className="error-text small">{error}</p>
                <button type="button" className="btn sm" onClick={() => setRetryToken((n) => n + 1)}>
                  <RotateCw size={13} aria-hidden /> {t("重试")}
                </button>
              </div>
            ) : searching && !allItems.length ? (
              <SearchSkeletonRows count={6} />
            ) : filteredResults.length > 0 ? (
              <>
                <p className="search-result-summary muted small" role="status">
                  {t("共找到 {n} 个结果", { n: filteredResults.length })}
                  {searching ? ` · ${t("正在加载更多…")}` : ""}
                </p>
                <div className="search-card-list">
                  {filteredResults.map((item) => {
                    const sub = findSubscribedShow(item, shows);
                    return (
                      <SearchResultCard
                        key={item.feedUrl}
                        result={item}
                        subscribedShow={sub}
                        adding={adding === item.feedUrl}
                        onOpen={() => openResult(item)}
                        onSubscribe={() => void subscribeInPlace(item.feedUrl, item.title)}
                      />
                    );
                  })}
                </div>
              </>
            ) : (
              <div className="search-state-box">
                <SearchArt />
                <p className="es-title">{t("没有找到「{q}」", { q: trimmed })}</p>
                <p className="muted small">{t("可以换个中英文关键词试试，或直接粘贴 RSS / 小宇宙 / YouTube 链接订阅")}</p>
                <div className="row-actions">
                  {scope !== "all" && allItems.length > 0 && (
                    <button type="button" className="btn sm" onClick={() => setScope("all")}>
                      {t("查看全部结果")}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => useStore.setState({ addOpen: true, addTab: "import" })}
                  >
                    <Import size={14} aria-hidden /> {t("导入或粘贴链接")}
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
