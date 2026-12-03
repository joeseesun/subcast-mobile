// 收藏的句子: lines saved while listening (press and hold a subtitle line), after Snipd's one-tap snips. Each keeps the line as heard (original and
// Chinese), where it is in the episode and which episode, so the notes page can play it again or export it all as
// Markdown. Stored in the library database (blob "_app"/"notes") like favorites.
import { create } from "zustand";
import { api, type Episode } from "./api";
import { summarizeSnip } from "./ai";
import { llmReady, useJobs } from "./jobs";
import { clock } from "./format";
import { showName } from "./picks";
import { selectionFeedback } from "./feedback";
import { t } from "./i18n";
import { providerFor, useStore } from "../store";

export interface Note {
  id: string;
  episodeId: string;
  episodeTitle: string;
  showTitle?: string;
  cover?: string;
  /** Where the line/snip starts, in seconds. */
  time: number;
  /** Where a captured multi-sentence context snip ends, in seconds. */
  end?: number;
  /** Optional 1-line AI insight title synthesized for context snips. */
  summary?: string;
  orig: string;
  zh?: string;
  at: number;
}

export const useNotes = create<{ notes: Note[] }>(() => ({ notes: [] }));
const KEY = ["_app", "notes"] as const;
const save = (notes: Note[]) => { useNotes.setState({ notes }); void api.setBlob(...KEY, JSON.stringify(notes)); };

export async function loadNotes() {
  try {
    const raw = await api.getBlob(...KEY);
    if (!raw) return;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return;
    const notes = parsed
      .filter((item): item is Record<string, unknown> =>
        Boolean(item && typeof item === "object" && typeof (item as Record<string, unknown>).id === "string" && (item as Record<string, unknown>).id && typeof (item as Record<string, unknown>).episodeId === "string" && (item as Record<string, unknown>).episodeId))
      .map((n) => ({
        ...(n as unknown as Note),
        time: typeof n.time === "number" && Number.isFinite(n.time) ? n.time : 0,
        at: typeof n.at === "number" && Number.isFinite(n.at) ? n.at : 0,
      }));
    useNotes.setState({ notes });
  } catch { /* none yet */ }
}

/** The line playing at `time` (same rule as the transcript's highlight). */
function lineAt(segments: { start: number }[], time: number): number {
  let lo = 0, hi = segments.length - 1, found = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (segments[mid].start <= time + 0.15) { found = mid; lo = mid + 1; } else hi = mid - 1; }
  return found;
}

const keyOf = (time: number) => Math.round(time * 10);

/** Line `i` of the episode's transcript: its start, text and translation. */
function lineInfo(ep: Episode, i: number) {
  const transcript = useJobs.getState().transcripts[ep.id];
  const items = useJobs.getState().translations[ep.id]?.items;
  const seg = i >= 0 ? transcript?.segments[i] : undefined;
  return seg ? { start: seg.start, orig: seg.text.trim(), zh: items?.[i]?.trim() || undefined } : null;
}

/** The line playing now in `ep` (null text when there are no subtitles yet). */
function lineNow(ep: Episode) {
  const { time } = useStore.getState();
  const transcript = useJobs.getState().transcripts[ep.id];
  const i = transcript ? lineAt(transcript.segments, time) : -1;
  return lineInfo(ep, i) ?? { start: Math.max(0, time - 5), orig: "", zh: undefined };
}

const noteAt = (ep: Episode, start: number) => useNotes.getState().notes.find((n) => n.episodeId === ep.id && Math.abs(n.time - start) < 1);

function addNote(ep: Episode, line: { start: number; end?: number; orig: string; zh?: string }): Note {
  const note: Note = {
    id: `${ep.id}-${keyOf(line.start)}`, episodeId: ep.id, episodeTitle: ep.title, showTitle: ep.showTitle,
    cover: ep.cover, time: line.start, ...(line.end != null ? { end: line.end } : {}), orig: line.orig, zh: line.zh, at: Date.now(),
  };
  save([note, ...useNotes.getState().notes]);
  return note;
}

function updateNote(id: string, patch: Partial<Note>) {
  save(useNotes.getState().notes.map((n) => (n.id === id ? { ...n, ...patch } : n)));
}

/** Captures a semantic multi-sentence context window (back ~28s to complete current point) at `atTime`. */
export function snipContextAt(ep: Episode, atTime: number): { start: number; end: number; orig: string; zh?: string } {
  const transcript = useJobs.getState().transcripts[ep.id];
  const items = useJobs.getState().translations[ep.id]?.items;
  if (!transcript?.segments.length) {
    return { start: Math.max(0, atTime - 10), end: atTime, orig: "", zh: undefined };
  }
  const segs = transcript.segments;
  const idx = Math.max(0, lineAt(segs, atTime));
  let first = idx;
  const curEnd = segs[idx].end;
  // Walk back up to ~28s (max 5 segments), stopping on a sentence boundary once we have >= 12s.
  while (first > 0 && idx - first < 5 && curEnd - segs[first - 1].start <= 28) {
    const covered = curEnd - segs[first].start;
    if (covered >= 12 && /[。！？.!?]["”')）]*$/.test(segs[first - 1].text.trim())) break;
    first--;
  }
  let last = idx;
  if (last + 1 < segs.length && !/[。！？.!?]["”')）]*$/.test(segs[last].text.trim()) && segs[last + 1].end - segs[first].start <= 36) {
    last++;
  }
  const slice = segs.slice(first, last + 1);
  const orig = slice.map((s) => s.text.trim()).filter(Boolean).join(" ");
  const zhParts = items ? slice.map((_, k) => items[first + k]?.trim()).filter(Boolean) as string[] : [];
  const zh = zhParts.length ? zhParts.join(" ") : undefined;
  return { start: segs[first].start, end: segs[last].end, orig, zh };
}

/** Snipd-style 1-tap AI context highlight ("抓金句"): captures semantic context immediately and enriches with a 1-line AI insight. */
export async function snipNow(ep: Episode, atTime?: number): Promise<Note | null> {
  const state = useStore.getState();
  const time = atTime ?? (state.current?.id === ep.id ? state.time : ep.progress);
  const ctx = snipContextAt(ep, time);
  const existing = useNotes.getState().notes.find((n) => n.episodeId === ep.id && Math.abs(n.time - ctx.start) < 6);
  if (existing) {
    selectionFeedback();
    state.notify(t("这段刚已收藏过 · {time}", { time: clock(existing.time) }));
    return existing;
  }
  const note = addNote(ep, ctx);
  selectionFeedback();
  state.notify(t("已抓金句 · {time}", { time: clock(note.time) }));
  const contentLen = (note.zh ?? note.orig).length;
  if (contentLen >= 18) {
    void llmReady("chat").then(async (ok) => {
      if (!ok) return;
      const provider = providerFor(useStore.getState().settings, "chat");
      if (!provider?.model) return;
      try {
        const headline = await summarizeSnip(provider, { title: ep.title, show: ep.showTitle ? showName(ep.showTitle) : "", orig: note.orig, zh: note.zh });
        if (headline) updateNote(note.id, { summary: headline });
      } catch { /* silent background enrichment */ }
    });
  }
  return note;
}

/** The note on the line playing now, if it has one. */
export function noteOnLineNow(ep: Episode): Note | undefined {
  return noteAt(ep, lineNow(ep).start);
}

/** Saves the line playing now, or takes it off when it is already there. Returns the note added, or null. */
export function toggleNoteOnLineNow(ep: Episode): Note | null {
  const existing = noteOnLineNow(ep);
  if (existing) { removeNote(existing.id); return null; }
  return addNote(ep, lineNow(ep));
}

/** Saves or removes an AI quote into the user's personal notes collection. Returns true if saved. */
export function toggleQuoteNote(ep: Episode, q: { start: number; zh: string; orig?: string; note?: string }): boolean {
  const existing = useNotes.getState().notes.find((n) => n.episodeId === ep.id && Math.abs(n.time - q.start) < 4);
  if (existing) {
    removeNote(existing.id);
    return false;
  }
  const note: Note = {
    id: `${ep.id}-${keyOf(q.start)}`,
    episodeId: ep.id,
    episodeTitle: ep.title,
    showTitle: ep.showTitle,
    cover: ep.cover,
    time: q.start,
    orig: q.orig || q.zh,
    ...(q.orig ? { zh: q.zh } : {}),
    ...(q.note ? { summary: q.note } : {}),
    at: Date.now(),
  };
  save([note, ...useNotes.getState().notes]);
  return true;
}

/** Line `i` of the transcript as text, with its start time, for the line actions. */
export function lineText(ep: Episode, i: number) { return lineInfo(ep, i); }

/** Whether line `i` is saved. */
export function lineSaved(ep: Episode, i: number): boolean {
  const line = lineInfo(ep, i);
  return !!line && !!noteAt(ep, line.start);
}

/** Saves line `i`, or takes it off when it is already there. Returns the note added, or null. */
export function toggleNoteOnLine(ep: Episode, i: number): Note | null {
  const line = lineInfo(ep, i);
  if (!line) return null;
  const existing = noteAt(ep, line.start);
  if (existing) { removeNote(existing.id); return null; }
  return addNote(ep, line);
}

/** Start times (×10, rounded) of the lines with 划线 in an episode, as a stable string for selectors. */
export const notedKeys = (episodeId: string) => (s: { notes: Note[] }) =>
  s.notes.filter((n) => n.episodeId === episodeId).map((n) => keyOf(n.time)).join(",");
export const isNoted = (keys: string, time: number) => !!keys && keys.split(",").includes(String(keyOf(time)));

export function removeNote(id: string) {
  save(useNotes.getState().notes.filter((n) => n.id !== id));
}

export function restoreNote(note: Note) {
  const list = useNotes.getState().notes;
  if (list.some((n) => n.id === note.id)) return;
  save([note, ...list].sort((a, b) => b.at - a.at));
}

/** All notes as Obsidian/Notion-ready Markdown, grouped by episode, newest episode first. */
export function notesMarkdown(notes: Note[]): string {
  const groups = new Map<string, Note[]>();
  for (const n of notes) groups.set(n.episodeId, [...(groups.get(n.episodeId) ?? []), n]);
  const out: string[] = ["---", "tags: [subcast, podcast-notes]", `exported: ${new Date().toISOString().slice(0, 10)}`, "---", "", `# ${t("声渡笔记")}`, ""];
  for (const list of groups.values()) {
    const first = list[0];
    out.push(`## ${first.episodeTitle}`);
    if (first.showTitle) out.push(`*${showName(first.showTitle)}*`);
    out.push("");
    for (const n of [...list].sort((a, b) => a.time - b.time)) {
      if (n.summary) out.push(`**${n.summary}**`);
      const lines = [n.zh, n.orig].filter(Boolean) as string[];
      out.push(lines.length ? `> ${lines.join("\n> ")}` : `> ${t("书签")}`);
      const span = n.end && n.end > n.time + 1 ? `${clock(n.time)}–${clock(n.end)}` : clock(n.time);
      out.push(`> — ${span}`, "");
    }
  }
  return out.join("\n").trim() + "\n";
}
