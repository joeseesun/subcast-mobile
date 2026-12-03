// Chapters from an episode's show notes: YouTube descriptions and many podcasts list them as
// "00:00 Intro" / "(12:34) Topic" / "1:02:03 – Title". Only a real list counts: at least three
// entries, the first within ten minutes, all in order and inside the episode.
import { create } from "zustand";
import { api, errorText, type Episode } from "./api";
import { generateAiChapters } from "./ai";
import { buildAiTranscript, formatEpisodeContextBlock, resolveEpisodeAiContext } from "./episodeContext";
import { selectionFeedback } from "./feedback";
import { clock, notesText } from "./format";
import { lang, t } from "./i18n";
import { useJobs } from "./jobs";
import { showName } from "./picks";
import { scheduleAutoSync } from "./sync";
import { providerFor, useStore } from "../store";

export interface Chapter { start: number; title: string }

export interface ChapterJobProgress {
  phase: "reading" | "streaming";
  found: number;
  startedAt: number;
}

interface AiChapterStore {
  byId: Record<string, Chapter[] | undefined>;
  progress: Record<string, ChapterJobProgress | undefined>;
  errors: Record<string, string | undefined>;
}
export const useAiChapters = create<AiChapterStore>(() => ({ byId: {}, progress: {}, errors: {} }));
const chapterAborts = new Map<string, AbortController>();

function countStreamingChapters(raw: string): number {
  return (raw.match(/"start"\s*:\s*\d+/g) ?? []).length;
}

export function stopAiChapters(episodeId: string) {
  chapterAborts.get(episodeId)?.abort();
}

export async function loadAiChapters(episodeId: string): Promise<Chapter[]> {
  const existing = useAiChapters.getState().byId[episodeId];
  if (existing) return existing;
  try {
    const raw = await api.getBlob(episodeId, "ai-chapters");
    if (raw) {
      const parsed = JSON.parse(raw) as Chapter[];
      if (Array.isArray(parsed) && parsed.length) {
        useAiChapters.setState((s) => ({ byId: { ...s.byId, [episodeId]: parsed } }));
        return parsed;
      }
    }
    const shared = await api.sharedChapters(episodeId, lang()).catch(() => null);
    if (Array.isArray(shared) && shared.length) {
      useAiChapters.setState((s) => ({ byId: { ...s.byId, [episodeId]: shared } }));
      return shared;
    }
  } catch { /* ignore */ }
  return [];
}

export async function generateChaptersForEpisode(ep: Episode): Promise<Chapter[]> {
  if (useAiChapters.getState().progress[ep.id]) return [];
  const transcript = useJobs.getState().transcripts[ep.id];
  const epCtx = await resolveEpisodeAiContext(ep);
  if (!transcript?.segments.length && !epCtx.officialDoc) {
    useStore.getState().notify(t("需要先有字幕才能生成章节"));
    return [];
  }
  const s = useStore.getState();
  const provider = providerFor(s.settings, "chat");
  if (!provider?.model) {
    s.notify(t("请先在设置里选择模型"));
    s.openSettings("model");
    return [];
  }
  if (provider.needsKey && !(await api.hasApiKey(provider.id))) {
    s.notify(t("请先在设置里填写「{name}」的 API Key", { name: t(provider.name) }));
    s.openSettings("model");
    return [];
  }
  const ctl = new AbortController();
  chapterAborts.set(ep.id, ctl);
  selectionFeedback();
  useAiChapters.setState((st) => ({
    errors: { ...st.errors, [ep.id]: undefined },
    progress: { ...st.progress, [ep.id]: { phase: "reading", found: 0, startedAt: Date.now() } },
  }));
  s.notify(t("开始生成 AI 章节…"));
  try {
    const translation = useJobs.getState().translations[ep.id]?.items;
    const built = buildAiTranscript({
      officialDoc: epCtx.officialDoc,
      segments: transcript?.segments,
      translation,
      limitChars: 300_000,
    });
    const chapters = await generateAiChapters(provider, {
      title: ep.title,
      show: epCtx.showName || (ep.showTitle ? showName(ep.showTitle) : ""),
      contextBlock: formatEpisodeContextBlock(ep, epCtx),
      duration: transcript?.segments[transcript.segments.length - 1]?.end ?? ep.duration,
      transcript: built.text,
      signal: ctl.signal,
      onDelta: (buf) => {
        const found = countStreamingChapters(buf);
        const cur = useAiChapters.getState().progress[ep.id];
        if (!cur || (cur.found === found && cur.phase === (found > 0 ? "streaming" : "reading"))) return;
        useAiChapters.setState((st) => ({
          progress: { ...st.progress, [ep.id]: { ...cur, phase: found > 0 ? "streaming" : "reading", found } },
        }));
      },
    });
    if (!chapters.length) throw new Error(t("模型没有返回有效章节"));
    useAiChapters.setState((st) => ({ byId: { ...st.byId, [ep.id]: chapters } }));
    await api.setBlob(ep.id, "ai-chapters", JSON.stringify(chapters));
    void api.shareChapters(ep.id, chapters, `${provider.name} · ${provider.model}`, lang()).catch(() => {});
    scheduleAutoSync();
    selectionFeedback();
    s.notify(t("已生成 {n} 个 AI 章节", { n: chapters.length }));
    return chapters;
  } catch (err) {
    if (ctl.signal.aborted) {
      s.notify(t("已取消 AI 分章"));
    } else {
      const msg = errorText(err);
      useAiChapters.setState((st) => ({ errors: { ...st.errors, [ep.id]: msg } }));
      s.notify(msg);
    }
    return [];
  } finally {
    chapterAborts.delete(ep.id);
    useAiChapters.setState((st) => ({ progress: { ...st.progress, [ep.id]: undefined } }));
  }
}

export const formatChapterStamp = clock;

const STAMP = /^\s*[-–—•*·]?\s*[([]?((?:\d{1,2}:)?\d{1,2}:\d{2})[)\]]?\s*(?:[-–—:|·.]\s*)?(.+?)\s*$/;
const TRAILING = /^(.+?)\s*[-–—|(（[]?\s*((?:\d{1,2}:)?\d{1,2}:\d{2})\s*[)）\]]?\s*$/;

function seconds(stamp: string): number {
  return stamp.split(":").map(Number).reduce((acc, n) => acc * 60 + n, 0);
}

export function parseChapters(notes?: string, duration?: number): Chapter[] {
  if (!notes || !/\d:\d\d/.test(notes)) return [];
  const lines = notesText(notes).split(/\n+/);
  const found: Chapter[] = [];
  for (const line of lines) {
    if (line.length > 160) continue;
    let m = STAMP.exec(line);
    let stamp = m?.[1], title = m?.[2];
    if (!m) { const t = TRAILING.exec(line); stamp = t?.[2]; title = t?.[1]; }
    if (!stamp || !title) continue;
    title = title.replace(/^[-–—:|·.\s]+/, "").trim();
    if (!title || /^\d+:\d\d/.test(title)) continue;
    found.push({ start: seconds(stamp), title });
  }
  // Some feeds run the outline together on one line: "OUTLINE: 00:00:34 第一章 黑暗 00:47:55 第二章 角落 …".
  if (found.length < 3) found.splice(0, found.length, ...inline(lines.join("\n")));
  if (found.length < 3 || found[0].start > 600) return [];
  for (let i = 1; i < found.length; i++) if (found[i].start <= found[i - 1].start) return [];
  if (duration && found[found.length - 1].start >= duration) return [];
  if (found[0].start > 0) found.unshift({ start: 0, title: "" });
  return found;
}

export function chapterAt(chapters: Chapter[], time: number): number {
  let i = 0;
  while (i + 1 < chapters.length && chapters[i + 1].start <= time + 0.5) i++;
  return i;
}

function inline(text: string): Chapter[] {
  const marks = [...text.matchAll(/(?<![\d:])((?:\d{1,2}:)?\d{1,2}:\d{2})(?![\d:])/g)];
  return marks.map((m, i) => {
    const from = m.index! + m[0].length;
    const to = i + 1 < marks.length ? marks[i + 1].index! : text.length;
    let title = text.slice(from, to).split(/\n|\s{2,}|\s(?=[A-Z]{3,})/)[0];
    title = title.replace(/^[\s\-–—:|·.)\]]+/, "").replace(/[\s\-–—|(（[]+$/, "").trim().slice(0, 80);
    return { start: seconds(m[1]), title };
  }).filter((c) => c.title);
}
