/**
 * [INPUT]: depends on react (useEffect, useMemo, useState); api, SearchResult, Show from ./api;
 *          findSubscribedShow, mergeCuratedSearchResults, showName, Pick from ./picks
 * [OUTPUT]: exports SearchScope, MergedSearchResult, looksLikeLink, detectLinkKind, isSingleMediaLink,
 *           getCachedSearch, setCachedSearch, loadRecentSearches, recordRecentSearch, removeRecentSearch,
 *           clearRecentSearches, matchSubscribedShows, filterResultsByScope, useSubscriptionSearch,
 *           getSearchScroll, setSearchScroll
 * [POS]: shared search query, caching, history, scope-filtering, and link-detection state for Chrome TopBar,
 *        AddDialog, and full-screen SearchView
 * [PROTOCOL]: Update this header on change, then check CLAUDE.md
 */
import { useEffect, useMemo, useState } from "react";
import { api, errorText, type SearchResult, type Show } from "./api";
import { findSubscribedShow, mergeCuratedSearchResults, showName, type Pick } from "./picks";

export type SearchScope = "all" | "podcast" | "youtube" | "curated" | "subscribed";
export type MergedSearchResult = SearchResult & { pick?: Pick };
export type LinkKind = "youtube" | "xiaoyuzhou" | "apple" | "rss" | "link";

const RECENT_KEY = "subcast.recentSearches";
const MAX_RECENT = 10;
const CACHE_TTL_MS = 10 * 60_000;
const MAX_CACHE_ENTRIES = 40;

const searchCache = new Map<string, { at: number; results: MergedSearchResult[] }>();
const scrollMemory = new Map<string, number>();

export function looksLikeLink(raw: string): boolean {
  return /^(https?:\/\/|@)|youtube\.com|youtu\.be|xiaoyuzhoufm\.com|feed\.xyzfm\.space|podcasts\.apple\.com|\.(xml|rss)\b/i.test(raw.trim());
}

export function detectLinkKind(raw: string): LinkKind {
  const s = raw.trim().toLowerCase();
  if (/^(https?:\/\/)?([^/]*\.)?(youtube\.com|youtu\.be)|^@/.test(s) || s.includes("youtube.com") || s.includes("youtu.be")) {
    return "youtube";
  }
  if (s.includes("xiaoyuzhoufm.com") || s.includes("feed.xyzfm.space")) return "xiaoyuzhou";
  if (s.includes("podcasts.apple.com")) return "apple";
  if (/\.(xml|rss)(\?|#|$)|\/(feed|rss)\b/.test(s)) return "rss";
  return "link";
}

export function isSingleMediaLink(raw: string): boolean {
  const s = raw.trim().toLowerCase();
  if (/youtu\.be\/[a-z0-9_-]{6,}/i.test(s)) return true;
  if (/youtube\.com\/(watch\b|shorts\/|live\/)/i.test(s)) return true;
  if (/xiaoyuzhoufm\.com\/episode\//i.test(s)) return true;
  if (/podcasts\.apple\.com\/.*[?&]i=\d+/i.test(s)) return true;
  return false;
}

function cacheKey(term: string): string {
  return term.trim().toLowerCase();
}

export function getCachedSearch(term: string): MergedSearchResult[] | null {
  const key = cacheKey(term);
  if (!key) return null;
  const hit = searchCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > CACHE_TTL_MS) {
    searchCache.delete(key);
    return null;
  }
  return hit.results;
}

export function setCachedSearch(term: string, results: MergedSearchResult[]): void {
  const key = cacheKey(term);
  if (!key) return;
  if (searchCache.has(key)) searchCache.delete(key);
  searchCache.set(key, { at: Date.now(), results });
  while (searchCache.size > MAX_CACHE_ENTRIES) {
    const oldest = searchCache.keys().next().value;
    if (!oldest) break;
    searchCache.delete(oldest);
  }
}

export function loadRecentSearches(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw) as unknown;
    if (!Array.isArray(arr)) return [];
    return arr.filter((x): x is string => typeof x === "string" && x.trim().length > 0).slice(0, MAX_RECENT);
  } catch {
    return [];
  }
}

function saveRecentSearches(items: string[]): string[] {
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(items));
  } catch { /* ignore quota failures */ }
  return items;
}

export function recordRecentSearch(term: string): string[] {
  const trimmed = term.trim();
  if (!trimmed || looksLikeLink(trimmed)) return loadRecentSearches();
  const norm = trimmed.toLowerCase();
  const next = [trimmed, ...loadRecentSearches().filter((x) => x.toLowerCase() !== norm)].slice(0, MAX_RECENT);
  return saveRecentSearches(next);
}

export function removeRecentSearch(term: string): string[] {
  const norm = term.trim().toLowerCase();
  return saveRecentSearches(loadRecentSearches().filter((x) => x.toLowerCase() !== norm));
}

export function clearRecentSearches(): string[] {
  return saveRecentSearches([]);
}

export function matchSubscribedShows(term: string, shows: Show[]): Show[] {
  const q = term.trim().toLowerCase();
  if (!q) return [];
  return shows.filter((s) => {
    if (s.kind === "single") return false;
    const display = showName(s.title).toLowerCase();
    return s.title.toLowerCase().includes(q)
      || display.includes(q)
      || (s.author?.toLowerCase().includes(q) ?? false);
  });
}

export function filterResultsByScope(results: MergedSearchResult[], scope: SearchScope, shows: Show[]): MergedSearchResult[] {
  switch (scope) {
    case "podcast":
      return results.filter((r) => r.source !== "youtube");
    case "youtube":
      return results.filter((r) => r.source === "youtube");
    case "curated":
      return results.filter((r) => Boolean(r.pick?.deep));
    case "subscribed":
      return results.filter((r) => Boolean(findSubscribedShow(r, shows)));
    case "all":
    default:
      return results;
  }
}

export function getSearchScroll(query: string, scope: SearchScope): number {
  return scrollMemory.get(`${cacheKey(query)}|${scope}`) ?? 0;
}

export function setSearchScroll(query: string, scope: SearchScope, y: number): void {
  const key = `${cacheKey(query)}|${scope}`;
  if (scrollMemory.has(key)) scrollMemory.delete(key);
  scrollMemory.set(key, Math.max(0, y));
  while (scrollMemory.size > 30) {
    const oldest = scrollMemory.keys().next().value;
    if (!oldest) break;
    scrollMemory.delete(oldest);
  }
}

export function useSubscriptionSearch(input: string, limit: number, debounceMs = 260, retryToken = 0) {
  const term = looksLikeLink(input) ? "" : input.trim();
  const cached = useMemo(() => (term ? getCachedSearch(term) : null), [term]);
  const localInstant = useMemo(
    () => (term ? (mergeCuratedSearchResults(term, [], Math.min(limit, 12)) as MergedSearchResult[]) : []),
    [term, limit],
  );
  const [state, setState] = useState<{ term: string; attempt: number; results: MergedSearchResult[] | null; error?: string } | null>(null);

  useEffect(() => {
    if (!term) return;
    if (retryToken === 0 && getCachedSearch(term)) return;
    let active = true;
    const timer = window.setTimeout(() => {
      void api.searchPodcasts(term, /[\u4e00-\u9fff]/.test(term) ? "CN" : "US").then((raw) => {
        if (!active) return;
        const full = mergeCuratedSearchResults(term, raw, Math.max(limit, 40));
        setCachedSearch(term, full);
        setState({ term, attempt: retryToken, results: full });
      }, (err) => {
        if (!active) return;
        const local = mergeCuratedSearchResults(term, [], limit);
        if (local.length) setCachedSearch(term, local);
        setState(local.length ? { term, attempt: retryToken, results: local } : { term, attempt: retryToken, results: null, error: errorText(err) });
      });
    }, retryToken > 0 ? 0 : debounceMs);
    return () => { active = false; window.clearTimeout(timer); };
  }, [term, limit, debounceMs, retryToken]);

  if (!term) {
    return { searching: false, results: null as MergedSearchResult[] | null, localInstant: [] as MergedSearchResult[], error: undefined as string | undefined };
  }
  const activeState = state?.term === term && state.attempt === retryToken ? state : null;
  const resolved = activeState?.results ?? (retryToken === 0 ? cached : null);
  return {
    searching: Boolean(!resolved && !activeState?.error),
    results: resolved ? resolved.slice(0, limit) : null,
    localInstant,
    error: activeState?.error,
  };
}
