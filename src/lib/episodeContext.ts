// Unified episode context for AI features (Q&A, Guide, DeepRead, Quotes, Chapters):
// 1. Aggregates Podcast Show Name, Author, Show Description, and full Shownotes so LLMs fix ASR typos and know speakers.
// 2. Uses official proofread transcripts (e.g. nexttoken.tv/weekly/NNN/transcript.md) when available,
//    aligning timestamps from timed subtitles onto official turns via monotonic sliding-window matching.
import { api, type Episode, type Segment } from "./api";
import { transcriptForModel } from "./ai";
import { clock, notesText } from "./format";
import { showName as formatShowName } from "./picks";
import { useStore } from "../store";

export interface EpisodeAiContext {
  showName: string;
  showAuthor?: string;
  showDescription?: string;
  notes?: string;
  officialDoc?: string | null;
}

const ctxCache = new Map<string, Promise<EpisodeAiContext>>();

export function resolveEpisodeAiContext(ep: Episode): Promise<EpisodeAiContext> {
  const key = `${ep.id}:${ep.notes?.length ?? 0}`;
  const hit = ctxCache.get(key);
  if (hit) return hit;
  const work = (async (): Promise<EpisodeAiContext> => {
    const show = ep.showId && ep.showId !== "single"
      ? useStore.getState().shows.find((s) => s.id === ep.showId)
      : undefined;
    const rawShow = show?.title ?? ep.showTitle ?? "";
    const showName = rawShow && ep.showId !== "single" ? formatShowName(rawShow) : "";
    const showAuthor = show?.author?.trim() || undefined;
    const showDescription = show?.description ? notesText(show.description).slice(0, 800) : undefined;

    let full = ep.notes ?? "";
    if (notesText(full).length < 800 && (ep.videoId || ep.link?.includes("xiaoyuzhoufm.com/episode/"))) {
      const fetched = await api.fullNotes(ep.id).catch(() => null);
      if (fetched && notesText(fetched).length > notesText(full).length) full = fetched;
    }
    const notes = full ? notesText(full).slice(0, 2600) : undefined;
    const officialDoc = await api.officialTranscriptDoc(ep.id).catch(() => null);
    return { showName, showAuthor, showDescription, notes, officialDoc };
  })().catch(() => ({
    showName: ep.showTitle && ep.showId !== "single" ? formatShowName(ep.showTitle) : "",
    notes: ep.notes ? notesText(ep.notes).slice(0, 2600) : undefined,
    officialDoc: null,
  }));
  ctxCache.set(key, work);
  return work;
}

// i18n-ignore-start (prompt metadata fields sent to the model)
export function formatEpisodeContextBlock(ep: Episode, ctx: EpisodeAiContext): string {
  const lines: string[] = [];
  if (ctx.showName) lines.push(`播客名称：${ctx.showName}`);
  if (ctx.showAuthor) lines.push(`主播/作者：${ctx.showAuthor}`);
  if (ctx.showDescription) lines.push(`播客简介：${ctx.showDescription}`);
  lines.push(`单集标题：${ep.title}`);
  if (ctx.notes) lines.push(`本集 Shownotes / 简介：\n${ctx.notes}`);
  return `<episode_context>\n${lines.join("\n")}\n</episode_context>`;
}
// i18n-ignore-end

function tokensOf(text: string): string[] {
  const out: string[] = [];
  const ascii = text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? [];
  for (const w of ascii) if (!out.includes(w)) out.push(w);
  const runs = text.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
  for (const r of runs) {
    for (let i = 0; i < r.length - 1; i++) {
      const bi = r.slice(i, i + 2);
      if (!out.includes(bi)) out.push(bi);
    }
  }
  return out;
}

function cleanOfficialMarkdown(raw: string): string {
  return raw
    .replace(/^\uFEFF/, "")
    .replace(/^\[阅读网页版\]\([^)]+\)\s*$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Attaches `[mm:ss]` timestamps from timed ASR/YouTube segments onto official proofread Markdown turns. */
export function alignOfficialDocWithSubtitles(
  officialMd: string,
  segments?: Segment[],
  translation?: (string | null)[],
): string {
  const cleaned = cleanOfficialMarkdown(officialMd);
  if (!segments?.length) return cleaned;

  // Group into headings and speaker-turn / paragraph blocks so timestamps land on natural conversational turns.
  const rawBlocks = cleaned.split(/\n{2,}/).map((b) => b.trim()).filter(Boolean);
  const blocks: { heading: boolean; text: string }[] = [];
  for (let i = 0; i < rawBlocks.length; i++) {
    const b = rawBlocks[i];
    if (/^#{1,4}\s/.test(b)) {
      blocks.push({ heading: true, text: b });
    } else if (/^\*\*[^*\n]{1,24}[：:]\*\*$/.test(b) && i + 1 < rawBlocks.length && !/^#{1,4}\s/.test(rawBlocks[i + 1])) {
      blocks.push({ heading: false, text: `${b} ${rawBlocks[i + 1]}` });
      i++;
    } else {
      blocks.push({ heading: false, text: b });
    }
  }

  let cursor = 0;
  const aligned: string[] = [];
  for (const blk of blocks) {
    if (blk.heading) {
      aligned.push(blk.text);
      continue;
    }
    const plain = blk.text.replace(/\*\*[^*\n]{1,24}[：:]\*\*/g, "").trim();
    const toks = tokensOf(plain.slice(0, 120));
    if (toks.length >= 2) {
      const findBest = (from: number, to: number) => {
        let best = { idx: -1, hits: 0, ratio: 0 };
        const hi = Math.min(segments.length, to);
        for (let i = Math.max(0, from); i < hi; i++) {
          const hay = `${segments[i].text} ${translation?.[i] ?? ""}`.toLowerCase();
          let hits = 0;
          for (const t of toks) if (hay.includes(t)) hits++;
          const ratio = hits / toks.length;
          if (hits > best.hits || (hits === best.hits && ratio > best.ratio)) {
            best = { idx: i, hits, ratio };
          }
        }
        return best;
      };
      let match = findBest(cursor, cursor + 180);
      if (match.hits < 2 || match.ratio < 0.25) {
        const wider = findBest(Math.max(0, cursor - 15), cursor + 480);
        if (wider.hits > match.hits || (wider.hits === match.hits && wider.ratio > match.ratio)) match = wider;
      }
      if (match.idx >= 0 && (match.hits >= 2 || match.ratio >= 0.35)) {
        cursor = match.idx;
        aligned.push(`[${clock(segments[match.idx].start)}] ${blk.text}`);
        continue;
      }
    }
    aligned.push(blk.text);
  }
  return aligned.join("\n\n");
}

export function buildAiTranscript(opts: {
  officialDoc?: string | null;
  segments?: Segment[];
  translation?: (string | null)[];
  limitChars?: number;
}): { text: string; isOfficial: boolean } {
  const cap = opts.limitChars ?? 300_000;
  if (opts.officialDoc?.trim()) {
    const aligned = alignOfficialDocWithSubtitles(opts.officialDoc, opts.segments, opts.translation);
    return { text: aligned.slice(0, cap), isOfficial: true };
  }
  if (opts.segments?.length) {
    return { text: transcriptForModel(opts.segments, opts.translation, cap), isOfficial: false };
  }
  return { text: "", isOfficial: false };
}
