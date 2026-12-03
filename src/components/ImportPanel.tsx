import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Check, Cloud, FileUp, Loader2, Search, Share2 } from "lucide-react";
import { api, errorText, type SearchResult } from "../lib/api";
import { useStore } from "../store";
import { IS_ANDROID, IS_MAC, t } from "../lib/i18n";
import { DEFAULT_SYNC } from "../lib/settings";
import { scheduleAutoSync } from "../lib/sync";
import { sameFeed } from "../lib/picks";

export interface ImportItem { input: string; htmlUrl?: string; title: string; thumb?: string; source: "opml" | "csv" | "newpipe" | "freetube" }
interface PickedTextFile { name: string; content: string }

const ytChannel = (id: string) => `https://www.youtube.com/channel/${id}`;
const extractYoutubeChannelId = (url: string) =>
  url.match(/(?:channel_id=|\/(?:yt-rss|youtube-channel|youtube\/channel)\/|youtube\.com\/channel\/)(UC[\w-]{22})(?:[/?#&.]|$)/i)?.[1] ?? null;
const extractXiaoyuzhouPodcastUrl = (url: string) => {
  const pid = url.match(/xiaoyuzhoufm\.com\/podcast\/([0-9a-f]{24})(?:[/?#]|$)/i)?.[1];
  return pid ? `https://www.xiaoyuzhoufm.com/podcast/${pid.toLowerCase()}` : null;
};
const normalizeXimalayaUrl = (url: string) => {
  const id = url.match(/ximalaya\.com\/album\/(\d+)(?:[/?#]|$)/i)?.[1];
  return id ? `https://www.ximalaya.com/album/${id}.xml` : null;
};
const hostOf = (input: string) => {
  try { return new URL(input).hostname.toLowerCase(); } catch { return ""; }
};
const OVERSEAS_HOST_RE = /youtube\.com|fireside\.fm|anchor\.fm|megaphone\.fm|firstory\.me|typlog\.io|substack\.com|simplecast\.com|libsyn\.com|buzzsprout\.com/i;
const TRANSIENT_ERR_RE = /429|502|503|超时|timed?\s*out|reset|connection|ECONN/i;
function interleaveByHost<T>(list: T[], getInput: (x: T) => string): T[] {
  const buckets = new Map<string, T[]>();
  for (const item of list) {
    const h = hostOf(getInput(item));
    const arr = buckets.get(h) ?? [];
    arr.push(item);
    buckets.set(h, arr);
  }
  const queues = Array.from(buckets.values());
  const out: T[] = [];
  while (queues.length) {
    for (let i = 0; i < queues.length; i++) {
      const next = queues[i].shift();
      if (next !== undefined) out.push(next);
    }
    for (let i = queues.length - 1; i >= 0; i--) {
      if (!queues[i].length) queues.splice(i, 1);
    }
  }
  return out;
}

function normalizeFeedScheme(raw: string): string {
  return raw
    .trim()
    .replace(/^(?:feed|feeds|itpc|pcast|podcast|podcasts):(?=https?:\/\/)/i, "")
    .replace(/^(?:feed|feeds|itpc|pcast|podcast|podcasts):\/\//i, "https://");
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&(apos|#0*39);/gi, "'")
    .trim();
}

function sanitizeBrokenXml(xml: string): string {
  return xml.replace(/&(?!amp;|lt;|gt;|quot;|apos;|#\d+;|#x[\da-fA-F]+;)/gi, "&amp;");
}

export function isPhoneNative(): boolean {
  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return false;
  return /iPhone|iPad|iPod|Android/i.test(navigator.userAgent)
    || (navigator.maxTouchPoints > 1 && /Mac/i.test(navigator.platform));
}

function extractXmlOutlines(xml: string, push: (item: ImportItem) => void) {
  const pushUrl = (rawUrl: string, rawTitle: string, rawHtmlUrl = "") => {
    const url = normalizeFeedScheme(rawUrl);
    const html = normalizeFeedScheme(rawHtmlUrl);
    const xyzUrl = extractXiaoyuzhouPodcastUrl(url)
      || ((/xyzfm\.space\//i.test(url) || !url) ? extractXiaoyuzhouPodcastUrl(html) : null);
    const ytId = extractYoutubeChannelId(url) || extractYoutubeChannelId(html);
    const ximalayaUrl = normalizeXimalayaUrl(url) || (!url ? normalizeXimalayaUrl(html) : null);
    const resolved = xyzUrl ?? (ytId ? ytChannel(ytId) : ximalayaUrl ?? url);
    if (!resolved || /^(?:javascript|data|mailto):/i.test(resolved)) return;
    if (!/^https?:\/\//i.test(resolved) && !resolved.includes(".")) return;
    const title = rawTitle.trim() || resolved;
    const cleanHtml = html && /^https?:\/\//i.test(html) && html !== resolved ? html : undefined;
    push({ input: resolved, htmlUrl: cleanHtml, title, source: "opml" });
  };

  const readDoc = (doc: Document): number => {
    let found = 0;
    doc.querySelectorAll("outline").forEach((o) => {
      const attrs = new Map<string, string>();
      for (const a of Array.from(o.attributes)) attrs.set(a.name.toLowerCase(), a.value);
      const kind = (attrs.get("type") ?? "").toLowerCase();
      const htmlUrl = attrs.get("htmlurl") ?? "";
      const rawUrl = attrs.get("xmlurl")
        || attrs.get("rssurl")
        || attrs.get("feedurl")
        || ((kind === "rss" || kind === "atom" || !htmlUrl) ? (attrs.get("url") ?? "") : "");
      if (!rawUrl && !htmlUrl) return;
      if (!rawUrl && !extractXiaoyuzhouPodcastUrl(htmlUrl) && !extractYoutubeChannelId(htmlUrl)) return;
      found++;
      pushUrl(rawUrl, attrs.get("title") || attrs.get("text") || "", htmlUrl);
    });
    return found;
  };

  const parser = new DOMParser();
  const rawDoc = parser.parseFromString(xml, "text/xml");
  if (!rawDoc.querySelector("parsererror") && readDoc(rawDoc) > 0) return;

  const fixedXml = sanitizeBrokenXml(xml);
  const fixedDoc = parser.parseFromString(fixedXml, "text/xml");
  if (!fixedDoc.querySelector("parsererror") && readDoc(fixedDoc) > 0) return;

  const htmlDoc = parser.parseFromString(fixedXml, "text/html");
  if (readDoc(htmlDoc) > 0) return;

  // Last-resort attribute scan for OPML exports with severe XML syntax issues.
  for (const tag of xml.matchAll(/<outline\b([^>]*)>/gi)) {
    const body = tag[1] ?? "";
    const attrs = new Map<string, string>();
    for (const m of body.matchAll(/([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
      attrs.set(m[1].toLowerCase(), decodeXmlEntities(m[2] ?? m[3] ?? ""));
    }
    const kind = (attrs.get("type") ?? "").toLowerCase();
    const htmlUrl = attrs.get("htmlurl") ?? "";
    const rawUrl = attrs.get("xmlurl")
      || attrs.get("rssurl")
      || attrs.get("feedurl")
      || ((kind === "rss" || kind === "atom" || !htmlUrl) ? (attrs.get("url") ?? "") : "");
    if (rawUrl || extractXiaoyuzhouPodcastUrl(htmlUrl) || extractYoutubeChannelId(htmlUrl)) {
      pushUrl(rawUrl, attrs.get("title") || attrs.get("text") || "", htmlUrl);
    }
  }
}

/** Every subscription a file holds, whatever app wrote it. */
export function parseImport(name: string, text: string): ImportItem[] {
  const out: ImportItem[] = [];
  const push = (x: ImportItem) => { if (x.input && !out.some((o) => o.input === x.input)) out.push(x); };
  const trimmed = text.replace(/^\uFEFF/, "").trim();
  if (trimmed.startsWith("<") || /<(?:opml|outline)\b/i.test(trimmed)) {
    // OPML: Xiaoyuzhou, Pocket Casts, Overcast, Apple Podcasts (macOS), Invidious…
    extractXmlOutlines(trimmed, push);
    return out;
  }
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const v = JSON.parse(trimmed);
      // NewPipe: { subscriptions: [{ service_id, url, name }] }
      for (const s of v?.subscriptions ?? []) if (typeof s?.url === "string") push({ input: s.url, title: s.name ?? s.url, source: "newpipe" });
      // FreeTube profiles: [{ subscriptions: [{ id, name, thumbnail }] }]; Takeout JSON: [{ snippet: { resourceId: { channelId }, title } }]
      for (const p of Array.isArray(v) ? v : v?.profiles ?? []) {
        for (const s of p?.subscriptions ?? []) if (typeof s?.id === "string") push({ input: ytChannel(s.id), title: s.name ?? s.id, thumb: s.thumbnail, source: "freetube" });
        const c = p?.snippet?.resourceId?.channelId;
        if (c) push({ input: ytChannel(c), title: p.snippet.title ?? c, source: "csv" });
      }
    } catch { /* not JSON after all */ }
    if (out.length || !/\.db$/i.test(name)) return out;
  }
  // FreeTube .db: one JSON profile per line.
  if (/\.db$/i.test(name)) {
    for (const line of trimmed.split("\n")) { try { for (const s of JSON.parse(line)?.subscriptions ?? []) if (s?.id) push({ input: ytChannel(s.id), title: s.name ?? s.id, source: "freetube" }); } catch { /* skip */ } }
    if (out.length) return out;
  }
  // Google Takeout subscriptions.csv: Channel Id,Channel Url,Channel Title
  for (const line of trimmed.split(/\r?\n/)) {
    const id = line.match(/^(UC[\w-]{22})\s*,/)?.[1];
    if (id) { const cols = line.split(","); push({ input: ytChannel(id), title: cols.slice(2).join(",").trim() || id, source: "csv" }); }
  }
  return out;
}

export function ImportPanel({ onDone }: { onDone?: () => void }) {
  const shows = useStore((s) => s.shows);
  const settings = useStore((s) => s.settings);
  const pendingImportFile = useStore((s) => s.pendingImportFile);
  const [items, setItems] = useState<ImportItem[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<{ done: number; total: number; failed: number } | null>(null);
  const [failedItems, setFailedItems] = useState<{ item: ImportItem; reason: string }[]>([]);
  const [altSearch, setAltSearch] = useState<Record<string, { loading: boolean; results?: SearchResult[]; error?: string }>>({});
  const fileInput = useRef<HTMLInputElement>(null);
  const has = (input: string) => {
    const normalized = normalizeFeedScheme(input);
    return shows.some((s) => sameFeed(s.feedUrl, normalized));
  };

  const offer = (list: ImportItem[]) => {
    const currentShows = useStore.getState().shows;
    const alreadyHas = (input: string) => {
      const normalized = normalizeFeedScheme(input);
      return currentShows.some((s) => sameFeed(s.feedUrl, normalized));
    };
    setFailedItems([]);
    setItems(list);
    setPicked(new Set(list.filter((x) => !alreadyHas(x.input)).map((x) => x.input)));
    setError(list.length ? null : t("文件里没有找到订阅"));
  };
  useEffect(() => {
    if (!pendingImportFile) return;
    const file = pendingImportFile;
    useStore.setState({ pendingImportFile: null });
    offer(parseImport(file.name, file.content));
  }, [pendingImportFile]);
  const fromFile = async (f: File) => {
    setBusy(true); setError(null); setItems(null);
    try { offer(parseImport(f.name, await f.text())); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  const pickFile = async () => {
    if (!isPhoneNative()) {
      fileInput.current?.click();
      return;
    }
    setBusy(true); setError(null); setItems(null);
    try {
      const pickedFile = await invoke<PickedTextFile | null>("plugin:mobile|pick_text_file");
      if (pickedFile) offer(parseImport(pickedFile.name, pickedFile.content));
    } catch (e) {
      const msg = errorText(e);
      if (/only on phones|not allowed|not found|unknown command/i.test(msg)) {
        fileInput.current?.click();
      } else {
        setError(msg);
      }
    } finally {
      setBusy(false);
    }
  };
  const go = async (overrideList?: ImportItem[]) => {
    const rawList = overrideList ?? (items ?? []).filter((x) => picked.has(x.input));
    const list = interleaveByHost(rawList, (x) => x.input);
    if (!list.length) return;
    let done = 0, failed = 0;
    const failedList: { item: ImportItem; reason: string }[] = [];
    setFailedItems([]);
    setAltSearch({});
    setProgress({ done, total: list.length, failed });
    const queue = [...list];
    const hostInFlight = new Set<string>();

    const takeNext = async (): Promise<ImportItem | null> => {
      while (queue.length > 0) {
        const idx = queue.findIndex((it) => {
          const h = hostOf(it.input);
          return !h || !hostInFlight.has(h);
        });
        if (idx >= 0) {
          const [pickedItem] = queue.splice(idx, 1);
          const h = hostOf(pickedItem.input);
          if (h) hostInFlight.add(h);
          return pickedItem;
        }
        await new Promise((r) => setTimeout(r, 120));
      }
      return null;
    };

    const subscribeOne = async (x: ImportItem) => {
      try {
        await api.addSubscription(x.input, { htmlUrl: x.htmlUrl, title: x.title });
      } catch (err) {
        const msg = errorText(err);
        if (TRANSIENT_ERR_RE.test(msg)) {
          await new Promise((r) => setTimeout(r, 1200));
          await api.addSubscription(x.input, { htmlUrl: x.htmlUrl, title: x.title });
        } else {
          throw err;
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(4, list.length) }, async () => {
      for (let x = await takeNext(); x; x = await takeNext()) {
        const h = hostOf(x.input);
        try {
          await subscribeOne(x);
        } catch (err) {
          failed++;
          failedList.push({ item: x, reason: errorText(err) });
        } finally {
          if (/ximalaya\.com|xiaoyuzhoufm\.com/i.test(x.input)) {
            await new Promise((r) => setTimeout(r, 200));
          }
          if (h) hostInFlight.delete(h);
        }
        done++;
        setProgress({ done, total: list.length, failed });
        if (done - failed === 1 || done % 4 === 0) {
          void useStore.getState().reloadShows();
        }
      }
    }));

    await useStore.getState().reloadShows();
    const okCount = done - failed;
    if (okCount > 0) scheduleAutoSync();
    useStore.getState().notify(failed ? t("已导入 {n} 个，{f} 个没有成功", { n: okCount, f: failed }) : t("已导入 {n} 个订阅", { n: done }));
    setProgress(null);
    if (failedList.length > 0) {
      setItems(null);
      setFailedItems(failedList);
    } else {
      setFailedItems([]);
      setItems(null);
      onDone?.();
    }
  };

  const searchAlternative = async (item: ImportItem) => {
    setAltSearch((prev) => ({ ...prev, [item.input]: { loading: true } }));
    try {
      const results = await api.searchPodcasts(item.title);
      setAltSearch((prev) => ({ ...prev, [item.input]: { loading: false, results: results.slice(0, 3) } }));
    } catch (err) {
      setAltSearch((prev) => ({ ...prev, [item.input]: { loading: false, error: errorText(err) } }));
    }
  };

  const subscribeAlternative = async (failedInput: string, candidate: SearchResult) => {
    setAltSearch((prev) => ({ ...prev, [failedInput]: { ...prev[failedInput], loading: true } }));
    try {
      await api.addSubscription(candidate.feedUrl, { title: candidate.title });
      await useStore.getState().reloadShows();
      scheduleAutoSync();
      setFailedItems((prev) => prev.filter((x) => x.item.input !== failedInput));
      useStore.getState().notify(t("已订阅「{name}」", { name: candidate.title }));
    } catch (err) {
      setAltSearch((prev) => ({ ...prev, [failedInput]: { loading: false, error: errorText(err) } }));
    }
  };

  if (failedItems.length > 0) {
    const overseasTimeouts = failedItems.filter(({ item, reason }) => OVERSEAS_HOST_RE.test(item.input) && TRANSIENT_ERR_RE.test(reason)).length;
    return (
      <div className="import">
        <div className="import-list-head">
          <p className="small">{t("以下 {n} 个订阅未能导入", { n: failedItems.length })}</p>
        </div>
        {overseasTimeouts >= 2 && (
          <p className="import-overseas-tip">{t("其中部分海外源连接超时，开启网络代理后再点重试通常即可导入")}</p>
        )}
        <div className="import-list import-failed-list">
          {failedItems.map(({ item, reason }) => {
            const alt = altSearch[item.input];
            return (
              <div key={item.input} className="import-fail-row">
                <div className="import-fail-top">
                  <strong className="clamp1">{item.title}</strong>
                  <button
                    type="button"
                    className="import-alt-btn"
                    disabled={alt?.loading || progress != null}
                    onClick={() => void searchAlternative(item)}
                  >
                    {alt?.loading ? <Loader2 size={12} className="spin" /> : <Search size={12} />}
                    <span>{t("搜替代源")}</span>
                  </button>
                </div>
                <small className="clamp2">{reason}</small>
                {alt?.error && <small className="error-text">{alt.error}</small>}
                {alt?.results && (
                  <div className="import-alt-list">
                    {alt.results.length === 0 ? (
                      <small className="muted">{t("没有找到同名播客")}</small>
                    ) : alt.results.map((cand) => (
                      <button
                        key={cand.feedUrl}
                        type="button"
                        className="import-alt-row"
                        disabled={alt.loading}
                        onClick={() => void subscribeAlternative(item.input, cand)}
                      >
                        {cand.cover ? <img src={cand.cover} alt="" /> : <span className="import-ph">{cand.title.slice(0, 1)}</span>}
                        <span className="import-alt-meta">
                          <span className="clamp1">{cand.title}</span>
                          {cand.author && <small className="clamp1">{cand.author}</small>}
                        </span>
                        <span className="import-alt-pick">{t("订阅")}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
        <div className="modal-foot">
          {progress && (
            <span className="small muted">
              <Loader2 size={13} className="spin" /> {t("正在导入 {done} / {total}（成功 {ok}）", { done: progress.done, total: progress.total, ok: progress.done - progress.failed })}
            </span>
          )}
          <div className="spacer" />
          <button className="btn ghost" onClick={() => { setFailedItems([]); onDone?.(); }} disabled={progress != null}>{t("完成")}</button>
          <button className="btn primary" onClick={() => void go(failedItems.map((x) => x.item))} disabled={progress != null}>{t("重试失败的 {n} 个", { n: failedItems.length })}</button>
        </div>
      </div>
    );
  }

  if (items?.length) {
    const fresh = items.filter((x) => !has(x.input));
    return (
      <div className="import">
        <div className="import-list-head">
          <p className="small">{t("找到 {n} 个，其中 {m} 个还没订阅", { n: items.length, m: fresh.length })}</p>
          <button className="link-btn small" onClick={() => setPicked(picked.size === fresh.length ? new Set() : new Set(fresh.map((x) => x.input)))}>{picked.size === fresh.length ? t("全不选") : t("全选")}</button>
        </div>
        <div className="import-list">
          {items.map((x) => {
            const done = has(x.input);
            return (
              <label key={x.input} className={`import-row ${done ? "done" : ""}`}>
                <input type="checkbox" disabled={done || progress != null} checked={done || picked.has(x.input)} onChange={(e) => { const n = new Set(picked); e.target.checked ? n.add(x.input) : n.delete(x.input); setPicked(n); }} />
                {x.thumb ? <img src={x.thumb} alt="" loading="lazy" /> : <span className="import-ph">{x.title.slice(0, 1)}</span>}
                <span className="clamp1">{x.title}</span>
                {done && <span className="sub-done"><Check size={12} /> {t("已订阅")}</span>}
              </label>
            );
          })}
        </div>
        <div className="modal-foot">
          {progress && <span className="small muted"><Loader2 size={13} className="spin" /> {t("正在导入 {done} / {total}（成功 {ok}）", { done: progress.done, total: progress.total, ok: progress.done - progress.failed })}</span>}
          <div className="spacer" />
          <button className="btn ghost" onClick={() => setItems(null)} disabled={progress != null}>{t("返回")}</button>
          <button className="btn primary" onClick={() => void go()} disabled={!picked.size || progress != null}>{t("订阅 {n} 个", { n: picked.size })}</button>
        </div>
      </div>
    );
  }

  const syncCfg = { ...DEFAULT_SYNC, ...(settings.sync ?? {}) };
  const syncOn = syncCfg.cloudEnabled || (IS_MAC && syncCfg.icloudEnabled) || syncCfg.webdavEnabled;

  return (
    <div className="import import-stack">
      <div className="import-card">
        <div className="import-card-head">
          <span className="import-icon-badge"><FileUp size={18} aria-hidden /></span>
          <div>
            <h3>{t("订阅文件导入")}</h3>
            <p className="muted">{t("支持小宇宙、Pocket Casts、Overcast、Apple Podcasts（Mac）的 OPML，以及 Google Takeout CSV、FreeTube")}</p>
          </div>
        </div>
        <button className="btn primary" onClick={() => void pickFile()} disabled={busy}>{t("选择 OPML / CSV 文件")}</button>
        <input ref={fileInput} type="file" className="sr-only" accept=".opml,.xml,.csv,.json,.db,text/xml,application/xml,text/x-opml,text/csv,application/json" onChange={(e) => { const f = e.target.files?.[0]; if (f) void fromFile(f); e.target.value = ""; }} />
        <details className="import-guide">
          <summary>{t("如何从小宇宙导出 OPML？")}</summary>
          <ol>
            <li>{t("打开小宇宙 App，进入「个人」→「订阅」")}</li>
            <li>{t("点右上角的分享按钮，选择「导出 OPML」")}</li>
            <li>{t("可直接选「用声渡打开」，或存到「文件」后再点上方按钮选择")}</li>
          </ol>
        </details>
      </div>

      <div className="import-card">
        <div className="import-card-head">
          <span className="import-icon-badge"><Cloud size={18} aria-hidden /></span>
          <div>
            <h3>{t("从电脑版同步订阅")}</h3>
            <p className="muted">{IS_ANDROID
              ? t("在电脑版 SubCast 一键导入 YouTube 或播客后，可通过 WebDAV（坚果云、Nextcloud 等）或端到端加密云同步自动同步到手机。")
              : t("在电脑版 SubCast 一键导入 YouTube 或播客后，可通过 iCloud 云盘、云同步或 WebDAV 自动同步到手机。")}</p>
          </div>
          {syncOn && <span className="sync-badge on">{t("已开启")}</span>}
        </div>
        <button className="btn" onClick={() => { onDone?.(); useStore.getState().openSettings("sync"); }}>{t("前往同步设置")}</button>
      </div>

      <div className="import-card">
        <div className="import-card-head">
          <span className="import-icon-badge"><Share2 size={18} aria-hidden /></span>
          <div>
            <h3>{t("从其他 App 一键导入")}</h3>
          </div>
        </div>
        <ul className="import-tips">
          {IS_ANDROID ? (
            <>
              <li>{t("在 YouTube、小宇宙或浏览器点系统分享 → 选择「声渡」，即可直接添加订阅或导入 OPML。")}</li>
              <li>{t("复制 YouTube、小宇宙或 Apple Podcasts 链接后，切回「搜索节目」页可一键粘贴。")}</li>
            </>
          ) : (
            <>
              <li>{t("OPML 文件可在系统分享菜单直接选「用声渡打开」完成导入。")}</li>
              <li>{t("复制 YouTube、小宇宙或 Apple Podcasts 链接后，切回「搜索节目」页可一键粘贴。")}</li>
              <li>{t("支持通过 iOS 快捷指令调用")} <code>subcast://add?url=链接</code></li>
            </>
          )}
        </ul>
      </div>

      {error && <p className="error-text">{error}</p>}
    </div>
  );
}
