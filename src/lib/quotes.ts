// Full-episode AI quotes extracted via stratified mining + Chief Editor curation,
// preferring official proofread transcripts (with subtitle timestamp alignment) and full show/Shownotes context,
// snapped to exact transcript segment timestamps, persisted in SQLite ("ai-quotes"), and synced.
import { create } from "zustand";
import { api, errorText, type Episode, type Segment } from "./api";
import { curateFinalQuotes, generateAiQuotes, mineSegmentQuotes, normalizeAiQuotes, transcriptForModel, type AiQuote } from "./ai";
import { alignOfficialDocWithSubtitles, formatEpisodeContextBlock, resolveEpisodeAiContext } from "./episodeContext";
import { selectionFeedback } from "./feedback";
import { parseClock } from "./format";
import { t } from "./i18n";
import { useJobs } from "./jobs";
import { showName } from "./picks";
import { scheduleAutoSync } from "./sync";
import { providerFor, useStore } from "../store";

export type { AiQuote };

export interface AiQuoteJob {
  streaming: boolean;
  phase: "mining" | "curating" | "extracting";
  doneSlices?: number;
  totalSlices?: number;
  candidates?: number;
  found: number;
  partial: AiQuote[];
  startedAt: number;
}

interface AiQuoteStore {
  byId: Record<string, AiQuote[] | undefined>;
  jobs: Record<string, AiQuoteJob | undefined>;
  errors: Record<string, { message: string; needsSetup?: boolean } | undefined>;
}

export const useAiQuotes = create<AiQuoteStore>(() => ({ byId: {}, jobs: {}, errors: {} }));
const quoteAborts = new Map<string, AbortController>();

function isChineseSegments(segments: Segment[]): boolean {
  const sample = segments.slice(0, 40).map((s) => s.text).join("").replace(/\s+/g, "");
  if (!sample) return false;
  const cjk = (sample.match(/[\u4e00-\u9fff]/g) ?? []).length;
  return cjk / sample.length >= 0.52;
}

function isChineseText(text: string): boolean {
  const sample = text.slice(0, 1500).replace(/\s+/g, "");
  if (!sample) return false;
  const cjk = (sample.match(/[\u4e00-\u9fff]/g) ?? []).length;
  return cjk / sample.length >= 0.45;
}

/** Progressively parses completed `{...}` quote entries from a streaming JSON buffer. */
export function parsePartialQuotes(raw: string, maxDur?: number): AiQuote[] {
  const objs: { start?: unknown; zh?: unknown; orig?: unknown; note?: unknown; featured?: unknown }[] = [];
  const startIdx = raw.indexOf("[");
  if (startIdx < 0) return [];
  let depth = 0;
  let objStart = -1;
  let inStr = false;
  let esc = false;
  for (let i = startIdx + 1; i < raw.length; i++) {
    const ch = raw[i];
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (ch === "\\") { esc = true; continue; }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === "{") {
      if (depth === 0) objStart = i;
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0 && objStart >= 0) {
        try {
          const obj = JSON.parse(raw.slice(objStart, i + 1));
          if (obj && typeof obj === "object") objs.push(obj);
        } catch { /* ignore partial */ }
        objStart = -1;
      }
    } else if (ch === "]" && depth === 0) {
      break;
    }
  }
  return normalizeAiQuotes(objs, maxDur);
}

function snapTokens(text: string): string[] {
  const tokens: string[] = [];
  const ascii = text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? [];
  for (const w of ascii) if (!tokens.includes(w)) tokens.push(w);
  const cjkRuns = text.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
  for (const run of cjkRuns) {
    for (let i = 0; i < run.length - 1; i++) {
      const bi = run.slice(i, i + 2);
      if (!tokens.includes(bi)) tokens.push(bi);
    }
  }
  return tokens;
}

/** Aligns each AI-estimated timestamp to the closest matching transcript segment within ±65s. */
function snapQuoteTimestamps(quotes: AiQuote[], segments: Segment[], translation?: (string | null)[]): AiQuote[] {
  if (!segments.length) return quotes;
  const snapped = quotes.map((q) => {
    const tokens = snapTokens(`${q.orig ?? ""} ${q.zh}`);
    if (!tokens.length) return q;
    const lo = q.start - 65;
    const hi = q.start + 65;
    let bestScore = 0;
    let bestStart: number | null = null;
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      if (seg.start < lo || seg.start > hi) continue;
      const hay = `${seg.text} ${translation?.[i] ?? ""}`.toLowerCase();
      let hits = 0;
      for (const tok of tokens) if (hay.includes(tok)) hits++;
      if (hits === 0) continue;
      const ratio = hits / tokens.length;
      const distPenalty = Math.abs(seg.start - q.start) * 0.0005;
      const score = ratio - distPenalty;
      if ((hits >= 2 || ratio >= 0.35) && score > bestScore) {
        bestScore = score;
        bestStart = Math.round(seg.start);
      }
    }
    return bestStart != null ? { ...q, start: bestStart } : q;
  });
  return normalizeAiQuotes(snapped);
}

interface TextSlice {
  label: string;
  text: string;
  minStart: number;
  maxEnd: number;
}

function splitChronologicalSlices(
  segments: Segment[],
  translation: (string | null)[] | undefined,
  trIndex: Map<Segment, number>,
  count: number,
): TextSlice[] {
  if (!segments.length || count <= 1) {
    const tr = translation ? segments.map((s) => translation[trIndex.get(s) ?? -1] ?? null) : undefined;
    return [{
      label: "第 1 段", // i18n-ignore (prompt label)
      text: transcriptForModel(segments, tr, 95_000),
      minStart: segments[0]?.start ?? 0,
      maxEnd: segments[segments.length - 1]?.end ?? 0,
    }];
  }
  const minS = segments[0].start;
  const maxE = Math.max(minS + 1, segments[segments.length - 1].end);
  const step = (maxE - minS) / count;
  const slices: TextSlice[] = [];
  for (let idx = 0; idx < count; idx++) {
    const from = minS + idx * step;
    const to = idx === count - 1 ? maxE + 1 : minS + (idx + 1) * step;
    const part = segments.filter((s) => s.start >= from && s.start < to);
    if (part.length) {
      const partTr = translation ? part.map((s) => translation[trIndex.get(s) ?? -1] ?? null) : undefined;
      slices.push({
        label: `第 ${idx + 1}/${count} 段`, // i18n-ignore (prompt label)
        text: transcriptForModel(part, partTr, 95_000),
        minStart: part[0].start,
        maxEnd: part[part.length - 1].end,
      });
    }
  }
  return slices;
}

function splitDocSlices(doc: string, totalDur: number, count: number): TextSlice[] {
  const paras = doc.split(/\n{2,}/).filter((p) => p.trim().length > 0);
  if (!paras.length || count <= 1) {
    return [{ label: "第 1 段", text: doc.slice(0, 95_000), minStart: 0, maxEnd: totalDur }]; // i18n-ignore (prompt label)
  }
  const totalChars = paras.reduce((n, p) => n + p.length + 2, 0);
  const targetChunk = totalChars / count;
  const chunks: string[] = [];
  let buf: string[] = [];
  let bufLen = 0;
  for (const p of paras) {
    buf.push(p);
    bufLen += p.length + 2;
    if (bufLen >= targetChunk && chunks.length < count - 1) {
      chunks.push(buf.join("\n\n"));
      buf = [];
      bufLen = 0;
    }
  }
  if (buf.length) chunks.push(buf.join("\n\n"));
  const n = chunks.length;
  return chunks.map((text, idx) => {
    const stamps = [...text.matchAll(/\[(\d{1,2}:\d{2}(?::\d{2})?)\]/g)]
      .map((m) => parseClock(m[1]))
      .filter((v): v is number => v != null);
    const minStart = stamps.length ? stamps[0] : Math.round((idx / n) * totalDur);
    const maxEnd = stamps.length ? stamps[stamps.length - 1] : Math.round(((idx + 1) / n) * totalDur);
    return {
      label: `第 ${idx + 1}/${n} 段`, // i18n-ignore (prompt label)
      text: text.slice(0, 95_000),
      minStart,
      maxEnd: Math.max(minStart + 10, maxEnd),
    };
  });
}

export async function loadAiQuotes(episodeId: string): Promise<AiQuote[]> {
  const existing = useAiQuotes.getState().byId[episodeId];
  if (existing) return existing;
  try {
    const raw = await api.getBlob(episodeId, "ai-quotes");
    if (!raw) return [];
    const parsed = JSON.parse(raw) as AiQuote[];
    if (Array.isArray(parsed) && parsed.length) {
      useAiQuotes.setState((s) => ({ byId: { ...s.byId, [episodeId]: parsed } }));
      return parsed;
    }
  } catch { /* ignore */ }
  return [];
}

export function stopAiQuotes(episodeId: string) {
  quoteAborts.get(episodeId)?.abort();
}

export async function generateQuotesForEpisode(ep: Episode, opts?: { more?: boolean }): Promise<AiQuote[]> {
  if (useAiQuotes.getState().jobs[ep.id]?.streaming) return [];
  const transcript = useJobs.getState().transcripts[ep.id];
  const epCtx = await resolveEpisodeAiContext(ep);
  if (!transcript?.segments.length && !epCtx.officialDoc) {
    useStore.getState().notify(t("需要先有字幕才能提炼金句"));
    return [];
  }
  const s = useStore.getState();
  const provider = providerFor(s.settings, "chat");
  if (!provider?.model) {
    useAiQuotes.setState((st) => ({ errors: { ...st.errors, [ep.id]: { message: t("请先在设置里选择模型"), needsSetup: true } } }));
    s.notify(t("请先在设置里选择模型"));
    s.openSettings("model");
    return [];
  }
  if (provider.needsKey && !(await api.hasApiKey(provider.id))) {
    const msg = t("请先在设置里填写「{name}」的 API Key", { name: t(provider.name) });
    useAiQuotes.setState((st) => ({ errors: { ...st.errors, [ep.id]: { message: msg, needsSetup: true } } }));
    s.notify(msg);
    s.openSettings("model");
    return [];
  }

  const segments = transcript?.segments ?? [];
  const maxDur = segments[segments.length - 1]?.end ?? ep.duration ?? 0;
  const translation = useJobs.getState().translations[ep.id]?.items;
  const trIndex = new Map<Segment, number>();
  segments.forEach((seg, idx) => trIndex.set(seg, idx));

  const bodySegs = maxDur >= 600
    ? segments.filter((seg) => seg.start >= 90)
    : segments;
  const effectiveSegs = bodySegs.length >= 20 ? bodySegs : segments;
  const effectiveTr = translation
    ? effectiveSegs.map((seg) => translation[trIndex.get(seg) ?? -1] ?? null)
    : undefined;

  const alignedDoc = epCtx.officialDoc
    ? alignOfficialDocWithSubtitles(epCtx.officialDoc, segments, translation)
    : null;
  const isZhEpisode = alignedDoc ? isChineseText(alignedDoc) : isChineseSegments(effectiveSegs);
  const fullText = alignedDoc
    ? alignedDoc.slice(0, 300_000)
    : transcriptForModel(effectiveSegs, effectiveTr, 300_000);
  const contextBlock = formatEpisodeContextBlock(ep, epCtx);
  const existing = opts?.more ? (useAiQuotes.getState().byId[ep.id] ?? []) : [];
  const exclude = existing.map((q) => q.zh);
  const show = epCtx.showName || (ep.showTitle ? showName(ep.showTitle) : "");

  const ctl = new AbortController();
  quoteAborts.set(ep.id, ctl);
  selectionFeedback();

  const useTwoPass = maxDur >= 2400 || fullText.length >= 36_000;
  const sliceCount = maxDur >= 6000 || fullText.length >= 90_000 ? 4 : 3;

  useAiQuotes.setState((st) => ({
    errors: { ...st.errors, [ep.id]: undefined },
    jobs: {
      ...st.jobs,
      [ep.id]: {
        streaming: true,
        phase: useTwoPass ? "mining" : "extracting",
        ...(useTwoPass ? { doneSlices: 0, totalSlices: sliceCount } : {}),
        found: 0,
        partial: [],
        startedAt: Date.now(),
      },
    },
  }));

  try {
    let rawItems: AiQuote[] = [];
    if (useTwoPass) {
      const slices = alignedDoc
        ? splitDocSlices(alignedDoc, maxDur || 3600, sliceCount)
        : splitChronologicalSlices(effectiveSegs, translation, trIndex, sliceCount);
      let done = 0;
      let lastSliceErr: unknown = null;
      const perSliceTarget = opts?.more ? 5 : 8;
      const sliceResults = await Promise.all(slices.map(async (sl) => {
        try {
          const list = await mineSegmentQuotes(provider, {
            title: ep.title,
            show,
            contextBlock,
            sliceLabel: sl.label,
            minStart: sl.minStart,
            maxEnd: sl.maxEnd,
            isZhEpisode,
            transcript: sl.text,
            targetCount: perSliceTarget,
            exclude,
            signal: ctl.signal,
          });
          done++;
          const cur = useAiQuotes.getState().jobs[ep.id];
          if (cur) {
            useAiQuotes.setState((st) => ({
              jobs: { ...st.jobs, [ep.id]: { ...cur, doneSlices: done, totalSlices: slices.length } },
            }));
          }
          return list;
        } catch (err) {
          if (ctl.signal.aborted) throw err;
          lastSliceErr = err;
          done++;
          const cur = useAiQuotes.getState().jobs[ep.id];
          if (cur) {
            useAiQuotes.setState((st) => ({
              jobs: { ...st.jobs, [ep.id]: { ...cur, doneSlices: done, totalSlices: slices.length } },
            }));
          }
          return [];
        }
      }));
      const candidates = normalizeAiQuotes(sliceResults.flat(), maxDur || undefined);
      if (!candidates.length) {
        if (lastSliceErr) throw lastSliceErr;
        throw new Error(t("模型没有返回有效金句"));
      }
      const curJob = useAiQuotes.getState().jobs[ep.id];
      if (curJob) {
        useAiQuotes.setState((st) => ({
          jobs: { ...st.jobs, [ep.id]: { ...curJob, phase: "curating", candidates: candidates.length } },
        }));
      }
      rawItems = await curateFinalQuotes(provider, {
        title: ep.title,
        show,
        contextBlock,
        duration: maxDur || undefined,
        isZhEpisode,
        targetCount: opts?.more ? 10 : 20,
        candidates,
        exclude,
        signal: ctl.signal,
        onDelta: (buf) => {
          const partial = parsePartialQuotes(buf, maxDur || undefined);
          const cur = useAiQuotes.getState().jobs[ep.id];
          if (!cur || (partial.length === cur.found && cur.partial.length === partial.length)) return;
          useAiQuotes.setState((st) => ({
            jobs: { ...st.jobs, [ep.id]: { ...cur, found: partial.length, partial } },
          }));
        },
      });
    } else {
      const targetRange = opts?.more ? "8 到 12" : maxDur >= 1500 ? "15 到 20" : "10 到 16"; // i18n-ignore (prompt range)
      rawItems = await generateAiQuotes(provider, {
        title: ep.title,
        show,
        contextBlock,
        duration: maxDur || undefined,
        isZhEpisode,
        targetRange,
        transcript: fullText,
        exclude,
        signal: ctl.signal,
        onDelta: (buf) => {
          const partial = parsePartialQuotes(buf, maxDur || undefined);
          const cur = useAiQuotes.getState().jobs[ep.id];
          if (!cur || (partial.length === cur.found && cur.partial.length === partial.length)) return;
          useAiQuotes.setState((st) => ({
            jobs: { ...st.jobs, [ep.id]: { ...cur, found: partial.length, partial } },
          }));
        },
      });
    }

    const snapped = segments.length ? snapQuoteTimestamps(rawItems, segments, translation) : rawItems;
    if (!snapped.length) throw new Error(t("模型没有返回有效金句"));

    let finalItems = snapped;
    if (opts?.more && existing.length) {
      const merged = [...existing];
      let added = 0;
      for (const q of snapped) {
        if (merged.some((m) => Math.abs(m.start - q.start) < 12 || m.zh === q.zh)) continue;
        merged.push({ ...q, featured: false });
        added++;
      }
      finalItems = merged.sort((a, b) => a.start - b.start);
      useAiQuotes.setState((st) => ({ byId: { ...st.byId, [ep.id]: finalItems } }));
      await api.setBlob(ep.id, "ai-quotes", JSON.stringify(finalItems));
      scheduleAutoSync();
      selectionFeedback();
      s.notify(added > 0 ? t("又挖出 {n} 条新金句", { n: added }) : t("这集精华已基本挖完"));
      return finalItems;
    }

    useAiQuotes.setState((st) => ({ byId: { ...st.byId, [ep.id]: finalItems } }));
    await api.setBlob(ep.id, "ai-quotes", JSON.stringify(finalItems));
    scheduleAutoSync();
    selectionFeedback();
    s.notify(t("已提炼 {n} 条金句", { n: finalItems.length }));
    return finalItems;
  } catch (err) {
    if (ctl.signal.aborted) {
      const partial = useAiQuotes.getState().jobs[ep.id]?.partial ?? [];
      const donePartial = segments.length ? snapQuoteTimestamps(partial, segments, translation) : partial;
      if (donePartial.length >= 2 && !opts?.more) {
        useAiQuotes.setState((st) => ({ byId: { ...st.byId, [ep.id]: donePartial } }));
        void api.setBlob(ep.id, "ai-quotes", JSON.stringify(donePartial));
        scheduleAutoSync();
        s.notify(t("已停止，保留已提炼的 {n} 条金句", { n: donePartial.length }));
      } else {
        s.notify(t("已停止提炼金句"));
      }
      return donePartial;
    }
    const message = errorText(err);
    const needsSetup = /设置|API Key/.test(String(err));
    useAiQuotes.setState((st) => ({ errors: { ...st.errors, [ep.id]: { message, needsSetup } } }));
    s.notify(message);
    return [];
  } finally {
    quoteAborts.delete(ep.id);
    useAiQuotes.setState((st) => ({ jobs: { ...st.jobs, [ep.id]: undefined } }));
  }
}
