/**
 * [INPUT]: depends on api (transcribe, blobs, translateTexts, sharedTranscript, shareTranslation);
 *          ai.ts (batches, batchShape, makeEpisodeContext, PROMPT_VERSION, stripLeadingSpeakerDash, translateBatch);
 *          showGlossary.ts, translationMemory.ts, translationCheck.ts, translateQueue.ts, subtitlePolish.ts, proofreadJob.ts;
 *          ../store for player state, current episode, and settings
 * [OUTPUT]: exports useJobs, startJobListeners, loadTranscript, generateTranscript, loadTranslation, needsTranslation,
 *           llmReady, concurrency, RATE_LIMIT, FATAL, episodeContext, polishTranscript, stopPolish, translateEpisode,
 *           retranslateLine, autoTranslate, switchYoutubeTrack, stopTranslation
 * [POS]: long-running episode transcription and translation jobs in src/lib.
 * [PROTOCOL]: Update this header on change, then check CLAUDE.md
 */
import { create } from "zustand";
import { listen } from "@tauri-apps/api/event";
import { api, rawErrorText, type AsrEvent, type Episode, type Provider, type Segment, type Transcript } from "./api";
import { batches, batchShape, makeEpisodeContext, PROMPT_VERSION, stripLeadingSpeakerDash, translateBatch, type Batch, type EpisodeContext } from "./ai";
import { applyShowGlossary, knownTermsFor, loadShowGlossary, recordShowGlossary } from "./showGlossary";
import { isChinese } from "./format";
import { lang, t, targetZh } from "./i18n";
import { isUntranslated } from "./translationCheck";
import { nearestBatch, Playhead, splitAtPlayhead } from "./translateQueue";
import { configureMemory, fillFromMemory, flush as flushMemory, importItems, put as remember, putMany as rememberMany } from "./translationMemory";
import { beginLive, feedLive, finishLive, stopLive } from "./liveTranslate";
import { startPlaceholders } from "./machinePlaceholder";
import { asrLog } from "./playbackLog";
import { refreshSaved } from "./offline";
import { resolveAsr } from "./transcription";
import { providerFor, useStore } from "../store";

// Messages and errors are kept as the backend wrote them (so they can be matched) and translated with tr() where shown.
export interface AsrJob { stage: "download" | "transcribe" | "done" | "error"; progress: number; message?: string; live: Segment[] }
/** youtube: the publisher's own Chinese subtitles, paired with the original lines by the backend. */
export type TranslateEngine = "llm" | "google" | "youtube" | "shared";
export interface TranslationJob { items: (string | null)[]; running: boolean; error?: string; failed: number; engine?: TranslateEngine; retrying?: number[] }

interface Jobs {
  transcripts: Record<string, Transcript | null | undefined>;
  officialChecked: Record<string, "searching" | "none" | "error" | "found">;
  officialError: Record<string, string>;
  asr: Record<string, AsrJob>;
  translations: Record<string, TranslationJob>;
  polishing: Record<string, { progress: number } | undefined>;
  transcriptUpdatedAt: Record<string, number>;
}

export const useJobs = create<Jobs>(() => ({
  transcripts: {},
  officialChecked: {},
  officialError: {},
  asr: {},
  translations: {},
  polishing: {},
  transcriptUpdatedAt: {},
}));
const patch = <K extends keyof Jobs>(key: K, id: string, value: Jobs[K][string]) => useJobs.setState((s) => ({ [key]: { ...s[key], [id]: value } }) as Partial<Jobs>);

let listening = false;
export function startJobListeners() {
  if (listening) return;
  listening = true;
  startPlaceholders();
  listen<AsrEvent>("asr", ({ payload: p }) => {
    const job = useJobs.getState().asr[p.episodeId] ?? { stage: "download", progress: 0, live: [] };
    // Cloud chunks run in parallel and finish in any order: deduplicate and keep live lines sorted by start time.
    if (p.stage === "segment" && p.segment) {
      const seg = p.segment;
      if (job.live.some((x) => x.start === seg.start && x.end === seg.end && x.text === seg.text)) return;
      const live = job.live.length && job.live[job.live.length - 1].start > seg.start
        ? [...job.live, seg].sort((a, b) => a.start - b.start)
        : [...job.live, seg];
      patch("asr", p.episodeId, { ...job, live });
      feedLive(p.episodeId, live);
      asrLog.line(p.episodeId);
    } else {
      patch("asr", p.episodeId, { ...job, stage: p.stage as AsrJob["stage"], progress: p.progress, message: p.message ?? undefined });
    }
  });
  window.addEventListener("subcast-sync-applied", () => {
    const state = useJobs.getState();
    const ids = Object.keys(state.transcripts);
    for (const id of ids) {
      const asr = state.asr[id];
      const trRunning = state.translations[id]?.running;
      if (trRunning || (asr && (asr.stage === "download" || asr.stage === "transcribe"))) continue;
      void api.loadTranscript(id).then(async (fresh) => {
        if (!fresh) return;
        const cur = useJobs.getState().transcripts[id];
        const segChanged = !cur
          || cur.source !== fresh.source
          || cur.segments.length !== fresh.segments.length
          || cur.segments[0]?.text !== fresh.segments[0]?.text;
        if (segChanged) {
          patch("transcripts", id, fresh);
          patch("officialChecked", id, "found");
          patch("transcriptUpdatedAt", id, Date.now());
        }
        await loadTranslation(id, fresh.segments.length, true);
      }).catch(() => {});
    }
    const curEp = useStore.getState().current;
    if (curEp && !state.transcripts[curEp.id]) {
      void api.loadTranscript(curEp.id).then(async (fresh) => {
        if (!fresh) return;
        patch("transcripts", curEp.id, fresh);
        patch("officialChecked", curEp.id, "found");
        patch("transcriptUpdatedAt", curEp.id, Date.now());
        await loadTranslation(curEp.id, fresh.segments.length, true);
      }).catch(() => {});
    }
  });
}

/** Cached transcript, else the shared library (which may already carry someone else's Chinese translation),
 *  else the publisher's official subtitles: so bilingual shared transcripts load immediately without re-translating. */
export async function loadTranscript(ep: Episode) {
  const s = useJobs.getState();
  if (s.transcripts[ep.id] || s.officialChecked[ep.id] === "searching") return;
  patch("officialChecked", ep.id, "searching");
  const cached = await api.loadTranscript(ep.id).catch(() => null);
  // Before 0.2.1 a Chinese video that also had English subtitles opened in English: fetch those again.
  const stale = cached?.source.startsWith("youtube") && /[\u4e00-\u9fff].*[\u4e00-\u9fff]/.test(ep.title) && !/[\u3040-\u30ff]/.test(ep.title) && !cached.language.toLowerCase().startsWith("zh");
  if (cached && (!stale || (await api.getBlob(ep.id, "track-picked")))) { patch("transcripts", ep.id, cached); patch("officialChecked", ep.id, "found"); return; }
  const sharePromise = api.sharedTranscript(ep.id, lang()).catch(() => null);
  const applyShared = async () => {
    const sh = await sharePromise;
    if (sh) {
      sharedTranslationChecked.add(ep.id);
      patch("transcripts", ep.id, sh);
      patch("officialChecked", ep.id, "found");
      return true;
    }
    return false;
  };
  if (await applyShared()) return;
  if (!ep.videoId && !ep.transcriptUrl && ep.transcriptType !== "qiaomu") { patch("officialChecked", ep.id, "none"); return; }
  try {
    const t = await api.fetchOfficialTranscript(ep.id, lang());
    if (t) {
      patch("transcripts", ep.id, t); patch("officialChecked", ep.id, "found");
      // Still not Chinese (a Chinese title over an English video): settled, don't check again on every open.
      if (stale && !t.language.toLowerCase().startsWith("zh")) void api.setBlob(ep.id, "track-picked", "auto");
    } else if (cached) { patch("transcripts", ep.id, cached); patch("officialChecked", ep.id, "found"); }
    else patch("officialChecked", ep.id, "none");
  } catch (e) {
    if (cached) { patch("transcripts", ep.id, cached); patch("officialChecked", ep.id, "found"); return; }
    patch("officialError", ep.id, rawErrorText(e));
    patch("officialChecked", ep.id, "error");
  }
}

export async function generateTranscript(ep: Episode, model: string, language: string) {
  const running = useJobs.getState().asr[ep.id];
  if (running && (running.stage === "download" || running.stage === "transcribe")) return;
  patch("asr", ep.id, { stage: "download", progress: 0, live: [] });
  beginLive(ep, language);
  asrLog.start(ep.id, ep.title);
  try {
    const { settings } = useStore.getState();
    const resolved = settings.asrEngine !== "local" ? await resolveAsr(settings) : { service: undefined, ready: true };
    const cloud = resolved.service;
    let t = await api.transcribe(ep.id, model, language, cloud);
    void refreshSaved();
    asrLog.done(ep.id, `${t.source}${cloud ? "" : `:${model}`}`);
    const sentencedLive = await finishLive(ep.id, t).catch(() => null);
    if (sentencedLive) t = await adoptLiveSentencing(ep, t, sentencedLive);
    stopTranslation(ep.id);
    useJobs.setState((s) => {
      const translations = { ...s.translations };
      delete translations[ep.id];
      return {
        translations,
        transcripts: { ...s.transcripts, [ep.id]: t },
        transcriptUpdatedAt: { ...s.transcriptUpdatedAt, [ep.id]: Date.now() },
      };
    });
    void useStore.getState().reloadShows();
    autoTranslate(ep);
  } catch (e) {
    void refreshSaved();
    const job = useJobs.getState().asr[ep.id];
    stopLive(ep.id);
    asrLog.fail(ep.id, rawErrorText(e));
    patch("asr", ep.id, { ...(job ?? { live: [], progress: 0 }), stage: "error", message: rawErrorText(e) });
  }
}

async function adoptLiveSentencing(ep: Episode, tr: Transcript, segments: Segment[]): Promise<Transcript> {
  try {
    const meta = await api.getBlob(ep.id, "asr-meta");
    const saved = await api.saveTranscript(ep.id, tr.source, tr.language, segments);
    if (meta) await api.setBlob(ep.id, "asr-meta", meta);
    sentenced.add(ep.id);
    return saved;
  } catch {
    return tr;
  }
}

const polishControllers = new Map<string, AbortController>();

export function stopPolish(id: string) {
  polishControllers.get(id)?.abort();
  polishControllers.delete(id);
  patch("polishing", id, undefined);
}

/** Episodes whose sentencing has started this session: auto-sentencing runs once, so a failed or still
 *  unpunctuated result never loops back into another attempt. */
const sentenced = new Set<string>();

/** Raw auto captions (no punctuation, all lowercase, lines cut mid-phrase) are sentenced before their first
 *  translation, so the translator gets whole sentences. Only when nothing is translated yet. */
async function sentenceFirst(ep: Episode, tr: Transcript, job: TranslationJob): Promise<boolean> {
  if (useJobs.getState().polishing[ep.id]) return true;
  if (sentenced.has(ep.id) || tr.source === "youtube-auto-polished" || job.engine || job.items.some((x) => x != null)) return false;
  const { needsSentencing } = await import("./sentencing");
  if (!needsSentencing(tr.segments) || !(await llmReady("translate"))) return false;
  await polishTranscript(ep, tr);
  return true;
}

/** Sentencing: the model punctuates and picks line breaks; text and times are rebuilt from the source (sentencing.ts). */
export async function polishTranscript(ep: Episode, tr: Transcript, translateAfter = false) {
  if (useJobs.getState().polishing[ep.id]) return;
  sentenced.add(ep.id);
  const controller = new AbortController();
  polishControllers.set(ep.id, controller);
  patch("polishing", ep.id, { progress: 0.05 });
  try {
    const { polishTranscriptPunctuation } = await import("./subtitlePolish");
    const next = await polishTranscriptPunctuation(
      ep,
      tr,
      (p) => patch("polishing", ep.id, { progress: p }),
      controller.signal,
    );
    stopTranslation(ep.id);
    useJobs.setState((s) => {
      const translations = { ...s.translations };
      delete translations[ep.id];
      return {
        translations,
        transcripts: { ...s.transcripts, [ep.id]: next },
        transcriptUpdatedAt: { ...s.transcriptUpdatedAt, [ep.id]: Date.now() },
      };
    });
    if (translateAfter) void translateEpisode(ep, next).catch(() => {});
    else autoTranslate(ep);
    useStore.getState().notify(t("已补全标点并重新断句"));
  } catch (e) {
    if (!controller.signal.aborted) {
      useStore.getState().notify(rawErrorText(e));
    }
  } finally {
    polishControllers.delete(ep.id);
    patch("polishing", ep.id, undefined);
  }
}

/** Episodes being proofread this session (proofreadJob.ts marks finished texts, so a later session skips them). */
const proofreading = new Set<string>();

/** Resolves once the episode's translation run has wound down (at most 10 s). */
function translationStopped(id: string): Promise<void> {
  if (!useJobs.getState().translations[id]?.running) return Promise.resolve();
  return new Promise((done) => {
    const timer = window.setTimeout(finish, 10_000);
    const off = useJobs.subscribe((s) => { if (!s.translations[id]?.running) finish(); });
    function finish() { window.clearTimeout(timer); off(); done(); }
  });
}

/** ASR proofreading runs beside the translation. When it corrected lines, the corrected transcript replaces the shown
 *  one and translation restarts: unchanged lines come back from the translation memory (keyed by source text), so
 *  only the corrected lines are translated again. Best effort: a failure leaves the original lines. */
async function proofreadInBackground(ep: Episode, tr: Transcript, retranslateOnFinish = false) {
  if (proofreading.has(ep.id) || useJobs.getState().polishing[ep.id] || !(await llmReady("translate"))) return;
  proofreading.add(ep.id);
  try {
    const { runProofread } = await import("./proofreadJob");
    const res = await runProofread(ep, tr);
    if (!res || useJobs.getState().transcripts[ep.id] !== tr) return;
    const wasRunning = !!useJobs.getState().translations[ep.id]?.running;
    if (wasRunning) {
      stopTranslation(ep.id);
      await translationStopped(ep.id);
    }
    if (useJobs.getState().transcripts[ep.id] !== tr) return;
    window.clearTimeout(saveTimers.get(ep.id));
    const prev = useJobs.getState().translations[ep.id];
    const changed = new Set(res.changed);
    const items = res.transcript.segments.map((_, i) => (changed.has(i) ? null : prev?.items[i] ?? null));
    useJobs.setState((s) => ({
      translations: prev ? { ...s.translations, [ep.id]: { items, running: false, failed: 0, engine: prev.engine } } : s.translations,
      transcripts: { ...s.transcripts, [ep.id]: res.transcript },
      transcriptUpdatedAt: { ...s.transcriptUpdatedAt, [ep.id]: Date.now() },
    }));
    if (items.some((x) => x != null)) await api.setBlob(ep.id, "zh", JSON.stringify(items));
    if (prev?.engine) await api.setBlob(ep.id, "zh-engine", prev.engine);
    if ((wasRunning || retranslateOnFinish) && needsTranslation(res.transcript)) {
      void translateEpisode(ep, res.transcript).catch(() => {});
    }
    useStore.getState().notify(t("已改正 {n} 处识别错误", { n: res.changed.length }));
  } catch { /* the original lines stay */ } finally {
    proofreading.delete(ep.id);
  }
}

const controllers = new Map<string, AbortController>();
const saveTimers = new Map<string, number>();
const sharedTranslationChecked = new Set<string>();

// The translation memory lives in its own blob row ("tm:<episode>", kind = target language): saving a new
// transcript deletes the episode's own blobs ("zh" included), and the memory must outlive exactly that.
configureMemory({
  load: (epId, language) => api.getBlob(`tm:${epId}`, language),
  save: (epId, language, data) => api.setBlob(`tm:${epId}`, language, data),
  lang: targetZh,
});

export async function loadTranslation(id: string, total: number, force = false) {
  if (!force && useJobs.getState().translations[id]) return;
  const raw = await api.getBlob(id, "zh");
  let items: (string | null)[] = [];
  try { items = raw ? JSON.parse(raw) : []; } catch { items = []; }
  if (items.length !== total) items = Array.from({ length: total }, (_, i) => items[i] ?? null);
  const engine = ((await api.getBlob(id, "zh-engine")) as TranslateEngine | null) ?? undefined;
  const tier = await api.getBlob(id, "zh-tier");
  const promptV = await api.getBlob(id, "zh-prompt-v");
  patch("translations", id, { items, running: false, failed: 0, engine });
  // Lines translated before the memory existed join it now, while items[] still matches the transcript.
  const segs = useJobs.getState().transcripts[id]?.segments;
  if (segs?.length === total && items.some((x) => x)) {
    const cleanItems = items.map((x, i) => (isUntranslated(segs[i].text, x) ? null : x));
    if (engine === "shared" && tier === "refined") {
      void importItems(id, segs, cleanItems, { e: "llm", q: "refined", v: promptV || String(PROMPT_VERSION) });
    } else {
      void importItems(id, segs, cleanItems, { e: engine ?? "unknown" });
    }
  }
}

export function needsTranslation(t: Transcript) {
  return !isChinese(t.language, t.segments.slice(0, 5).map((s) => s.text).join(""));
}

/** Whether the user's own model is ready for translation/chat; otherwise free Google translation is used. */
export async function llmReady(use: "chat" | "translate"): Promise<boolean> {
  const settings = useStore.getState().settings;
  if (use === "translate" && settings.translateMode === "google") return false;
  const p = providerFor(settings, use);
  // A local agent picks its own model when none is set.
  if (p?.protocol === "cli") return true;
  return Boolean(p?.model && p.baseUrl !== "" && (!p.needsKey || (await api.hasApiKey(p.id))));
}

/** How many requests at once, by provider. Adaptive: halved on a rate limit, grown back after a run of successes. */
export function concurrency(p?: Provider | null): { start: number; max: number } {
  if (!p) return { start: 3, max: 6 };
  if (p.group === "local" && p.id !== "magpie") return { start: 1, max: 2 };
  if (p.protocol === "cli") return { start: 2, max: 2 };
  if (p.protocol === "anthropic") return { start: 3, max: 6 };
  if (
    p.id === "magpie"
    || /deepseek|siliconflow|openrouter|openai|generativelanguage|tokendance/i.test(p.id + p.baseUrl)
  ) {
    return { start: 4, max: 8 };
  }
  return { start: 3, max: 6 };
}

export const RATE_LIMIT = /太频繁|429|rate.?limit|overload|繁忙|busy/i;
export const FATAL = /API Key|权限|不存在|连不上|网络|余额|insufficient/i;
const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((res) => { const t = window.setTimeout(res, ms); signal?.addEventListener("abort", () => { window.clearTimeout(t); res(); }); });

/** The episode's summary and glossary for translation (blob "ctx"), made once per model, notes and prompt version;
 *  the user's own terms are kept when it is remade. Known show terms (blob "show-ctx") go in as hints and into the
 *  result, and the result goes back into the show glossary. Null when it can't be made: translation goes on without it. */
export async function episodeContext(ep: Episode, t: Transcript, provider: Provider, signal?: AbortSignal): Promise<EpisodeContext | null> {
  const { settings, shows } = useStore.getState();
  const show = ep.showId && ep.showId !== "single" ? shows.find((s) => s.id === ep.showId) : undefined;
  const epNotes = settings.useShowNotes ? ((await api.fullNotes(ep.id).catch(() => null)) ?? ep.notes ?? "") : "";
  const showMeta = settings.useShowNotes
    ? [show?.author ? `主播：${show.author}` : "", show?.description ? `播客简介：${show.description.slice(0, 500)}` : ""].filter(Boolean).join("\n") // i18n-ignore (prompt metadata)
    : "";
  const notes = [epNotes, showMeta].filter(Boolean).join("\n\n");
  const showNameStr = show?.title || ep.showTitle || "";
  const basis = `${provider.model}|${showNameStr}|${ep.title}|${notes.length}|${t.segments.length}|${targetZh()}|p${PROMPT_VERSION}`;
  let old: EpisodeContext | null = null;
  try { const raw = await api.getBlob(ep.id, "ctx"); old = raw ? JSON.parse(raw) : null; } catch { old = null; }
  if (old?.basis === basis) return old;
  try {
    const showGloss = await loadShowGlossary(ep.showId);
    const said = `${t.segments.map((s) => s.text).join("\n")}\n${notes}`;
    const knownTerms = knownTermsFor(showGloss, said);
    const made = await makeEpisodeContext(provider, { title: ep.title, show: showNameStr, notes, segments: t.segments, knownTerms, signal });
    if (!made) return old;
    const mine = (old?.terms ?? []).filter((x) => x.user);
    made.terms = [...mine, ...made.terms.filter((x) => !mine.some((m) => m.src.toLowerCase() === x.src.toLowerCase()))];
    const ctx: EpisodeContext = { ...applyShowGlossary(made, knownTerms, showGloss, said), basis };
    await api.setBlob(ep.id, "ctx", JSON.stringify(ctx));
    void recordShowGlossary(ep.showId, ep.id, ctx);
    return ctx;
  } catch { return old; }
}

type TranslationResetListener = (epId: string, tr: Transcript, full: boolean) => void | Promise<void>;
const translationResetListeners = new Set<TranslationResetListener>();

/** Notifies subscribers (e.g. background refine) when an episode's translation is reset or targeted for retry. */
export function onTranslationReset(fn: TranslationResetListener): () => void {
  translationResetListeners.add(fn);
  return () => { translationResetListeners.delete(fn); };
}

async function notifyTranslationReset(epId: string, tr: Transcript, full: boolean) {
  await Promise.all([...translationResetListeners].map((fn) => fn(epId, tr, full)));
}

export async function translateEpisode(
  ep: Episode,
  tr: Transcript,
  force?: TranslateEngine,
  options?: { reset?: boolean; ids?: number[] },
) {
  const { settings } = useStore.getState();
  const provider = providerFor(settings, "translate");
  const engine: TranslateEngine = force ?? ((await llmReady("translate")) ? "llm" : "google");
  await loadTranslation(ep.id, tr.segments.length);
  const job = useJobs.getState().translations[ep.id];
  if (job.running) return;
  const targeted = options?.ids && options.ids.length > 0 ? new Set(options.ids) : null;
  if (!targeted && !options?.reset && engine === "llm" && !force) {
    if (await sentenceFirst(ep, tr, job)) {
      const latest = useJobs.getState().transcripts[ep.id];
      if (latest && latest !== tr) {
        tr = latest;
      }
    }
  }
  const currentJob = useJobs.getState().translations[ep.id] ?? job;
  const controller = new AbortController();
  controllers.set(ep.id, controller);
  const signal = controller.signal;
  // Switching engine retranslates everything so one episode never mixes two translators. The publisher's own
  // Chinese and shared translations are the exception: they stay, and only the gaps are machine-translated.
  const keep = !options?.reset && !targeted && (currentJob.engine === "youtube" || currentJob.engine === "shared") && force == null;
  const fullReset = !targeted && Boolean(options?.reset || (currentJob.engine && currentJob.engine !== engine && !keep));
  let items = targeted
    ? [...currentJob.items]
    : fullReset
      ? tr.segments.map(() => null)
      : [...currentJob.items];
  const label: TranslateEngine = targeted ? (force ?? currentJob.engine ?? engine) : keep ? currentJob.engine! : engine;
  if (fullReset) await notifyTranslationReset(ep.id, tr, true);
  else if (targeted) await notifyTranslationReset(ep.id, tr, false);
  patch("translations", ep.id, { items, running: true, failed: 0, engine: label, retrying: [] });
  if (!targeted || force) void api.setBlob(ep.id, "zh-engine", label);
  // Gaps whose text this engine (or the kept one) already translated, under any segmentation, are filled from
  // the translation memory instead of being asked again. An explicit retranslation (reset, ids) skips it.
  let recalled = 0;
  if (!targeted && !options?.reset) {
    const known = await fillFromMemory(ep.id, tr.segments, (m) => m.e === engine || m.e === label);
    items = items.map((x, i) => {
      const k = known[i], text = tr.segments[i].text;
      if (k == null || !isUntranslated(text, x) || isUntranslated(text, k)) return x;
      recalled++;
      return k;
    });
    if (recalled) patch("translations", ep.id, { ...useJobs.getState().translations[ep.id], items });
  }
  const save = () => {
    window.clearTimeout(saveTimers.get(ep.id));
    saveTimers.set(ep.id, window.setTimeout(() => void api.setBlob(ep.id, "zh", JSON.stringify(useJobs.getState().translations[ep.id].items)), 800));
  };
  /** Streamed partial lines are shown but only finished lines (`final`) enter the translation memory. */
  const merge = (result: Map<number, string>, final = true) => {
    items = [...useJobs.getState().translations[ep.id].items];
    for (const [i, text] of result) items[i] = text;
    patch("translations", ep.id, { ...useJobs.getState().translations[ep.id], items });
    save();
    if (final) void rememberMany(ep.id, [...result].map(([i, text]) => [tr.segments[i].text, text]), { e: engine, q: "fast" });
  };
  if (recalled) save();
  if (engine === "llm") void proofreadInBackground(ep, tr, true);

  // The glossary takes a model call. Don't stall concurrency longer than 1.8s:
  // first screen runs a 12-line micro-batch at once, and full parallelism opens when ctx resolves or 1.8s elapses.
  const ctxReady = engine === "llm" && provider ? episodeContext(ep, tr, provider, signal) : Promise.resolve(null);
  let ctx: EpisodeContext | null = null, ctxDone = engine !== "llm";
  const ctxTimer = engine === "llm"
    ? window.setTimeout(() => { if (!ctxDone) { ctxDone = true; pumpNow(); } }, 1800)
    : 0;
  void ctxReady.then((c) => {
    window.clearTimeout(ctxTimer);
    ctx = c;
    ctxDone = true;
    pumpNow();
  });
  const useRefine = settings.translateMode !== "google" && (settings.refine ?? settings.translateQuality === "best");
  const opts = () => ({ title: ep.title, show: ep.showTitle ?? "", ctx, signal, polish: settings.translateQuality === "best" && !useRefine });
  const doneMask = targeted
    ? tr.segments.map((_, i) => (targeted.has(i) ? null : ""))
    : items.map((x, i) => (isUntranslated(tr.segments[i].text, x) ? null : x));
  const queue = batches(tr.segments, doneMask, engine === "llm" ? batchShape(provider) : undefined);

  const playheadNow = () => { const s = useStore.getState(); return s.current?.id === ep.id ? s.time : 0; };
  const playhead = new Playhead(playheadNow(), (at) => {
    if (!signal.aborted && !firstMicroBatch) { firstMicroBatch = splitAtPlayhead(queue, tr.segments, at); pumpNow(); }
  });
  const unwatch = useStore.subscribe((s, prev) => {
    if (s.current?.id === ep.id && (s.time !== prev.time || s.current !== prev.current)) playhead.observe(s.time, performance.now(), s.settings.playbackRate);
  });
  let firstMicroBatch: Batch | null = targeted ? null : splitAtPlayhead(queue, tr.segments, playhead.settled);

  const tries = new Map<number, number>();
  const next = (): Batch | undefined => {
    if (firstMicroBatch) {
      const b = firstMicroBatch;
      firstMicroBatch = null;
      return b;
    }
    const best = nearestBatch(queue, tr.segments, playhead.settled);
    return best < 0 ? undefined : queue.splice(best, 1)[0];
  };
  const limits = engine === "google" ? { start: 3, max: 3 } : concurrency(provider);
  let limit = limits.start, active = 0, streak = 0, limited = 0;
  let failed = 0, lastError = "";
  const one = async (b: Batch) => {
    try {
      if (engine === "google") {
        const zh = targetZh();
        const out = await api.translateTexts(b.ids.map((i) => tr.segments[i].text), zh);
        const valid = new Map<number, string>();
        const bad: number[] = [];
        b.ids.forEach((id, j) => {
          const text = stripLeadingSpeakerDash(out[j] ?? "").trim();
          if (!isUntranslated(tr.segments[id].text, text)) valid.set(id, text);
          else bad.push(id);
        });
        if (valid.size) merge(valid);
        const retry = bad.filter((id) => (tries.set(id, (tries.get(id) ?? 0) + 1).get(id) ?? 0) < 3);
        for (let i = 0; i < retry.length; i += 6) queue.push({ ids: retry.slice(i, i + 6) });
        failed += bad.filter((id) => (tries.get(id) ?? 0) >= 3).length;
      } else {
        const raw = await translateBatch(provider!, tr.segments, b, {
          ...opts(),
          onPartial: (partial) => {
            const live = new Map<number, string>();
            for (const [id, text] of partial) {
              if (!isUntranslated(tr.segments[id].text, text)) live.set(id, text);
            }
            if (live.size) merge(live, false);
          },
        });
        const got = new Map<number, string>();
        for (const [id, text] of raw) {
          if (!isUntranslated(tr.segments[id].text, text)) got.set(id, text);
        }
        if (got.size) merge(got);
        const missing = b.ids.filter((id) => !got.has(id) && (tries.set(id, (tries.get(id) ?? 0) + 1).get(id) ?? 0) < 3);
        for (let i = 0; i < missing.length; i += 6) queue.push({ ids: missing.slice(i, i + 6) });
        failed += b.ids.filter((id) => !got.has(id) && (tries.get(id) ?? 0) >= 3).length;
      }
      limited = 0;
      if (++streak >= 10 && limit < limits.max) { limit++; streak = 0; }
    } catch (err) {
      if (signal.aborted) return;
      lastError = rawErrorText(err);
      if (RATE_LIMIT.test(lastError) && limited < 6) {
        limited++; streak = 0; limit = Math.max(1, Math.floor(limit / 2));
        queue.unshift(b);
        await sleep(1000 * 2 ** limited + Math.random() * 1000, signal);
        return;
      }
      if (FATAL.test(lastError) || RATE_LIMIT.test(lastError)) { controller.abort(); return; }
      if (b.ids.length >= 4) { const h = Math.ceil(b.ids.length / 2); queue.push({ ids: b.ids.slice(0, h) }, { ids: b.ids.slice(h) }); }
      else failed += b.ids.length;
    }
  };
  let pumpNow = () => {};
  let started = 0;
  await new Promise<void>((done) => {
    const pump = () => {
      if (signal.aborted && active === 0) return done();
      while (!signal.aborted && active < (ctxDone ? limit : 1) && (firstMicroBatch || queue.length) && (ctxDone || started === 0)) {
        started++;
        const b = next()!;
        active++;
        void one(b).finally(() => { active--; pump(); });
      }
      if (active === 0 && !firstMicroBatch && (!queue.length || signal.aborted) && ctxDone) done();
      if (active === 0 && signal.aborted) done();
    };
    pumpNow = pump;
    pump();
  });
  window.clearTimeout(ctxTimer);
  unwatch();
  playhead.dispose();
  controllers.delete(ep.id);
  const final = useJobs.getState().translations[ep.id];
  await api.setBlob(ep.id, "zh", JSON.stringify(final.items));
  void flushMemory(ep.id);
  patch("translations", ep.id, { ...final, running: false, failed, error: failed || signal.aborted ? lastError || undefined : undefined });
  if (!signal.aborted && (engine === "llm" || engine === "google") && !keep && !targeted && final.items.every((x, i) => !isUntranslated(tr.segments[i].text, x))) {
    void api.shareTranslation(
      ep.id,
      engine,
      engine === "llm" ? provider?.model ?? "" : "",
      targetZh(),
      engine === "google" ? "google" : "fast",
      PROMPT_VERSION,
    ).catch(() => {});
  }
}

/** Retranslates a single subtitle segment and persists it on success; leaves the existing array intact on failure. */
export async function retranslateLine(ep: Episode, tr: Transcript, index: number): Promise<boolean> {
  await loadTranslation(ep.id, tr.segments.length);
  const seg = tr.segments[index];
  if (!seg) return false;
  const cur = useJobs.getState().translations[ep.id];
  if (!cur || cur.running || cur.retrying?.includes(index)) return false;
  patch("translations", ep.id, { ...cur, retrying: [...(cur.retrying ?? []), index] });

  const { settings } = useStore.getState();
  const provider = providerFor(settings, "translate");
  const engine: TranslateEngine = (await llmReady("translate")) ? "llm" : "google";
  let result: string | null = null;
  try {
    if (engine === "llm" && provider) {
      let ctx: EpisodeContext | null = null;
      try { const raw = await api.getBlob(ep.id, "ctx"); ctx = raw ? JSON.parse(raw) : null; } catch { ctx = null; }
      const useRefine = settings.translateMode !== "google" && (settings.refine ?? settings.translateQuality === "best");
      const polish = settings.translateQuality === "best" && !useRefine;
      const got = await translateBatch(provider, tr.segments, { ids: [index] }, { title: ep.title, show: ep.showTitle ?? "", ctx, polish });
      let text = got.get(index) ?? null;
      if ((text == null || isUntranslated(seg.text, text)) && polish) {
        const retryGot = await translateBatch(provider, tr.segments, { ids: [index] }, { title: ep.title, show: ep.showTitle ?? "", ctx, polish: false });
        text = retryGot.get(index) ?? null;
      }
      if (text != null && !isUntranslated(seg.text, text)) result = text;
    } else {
      const out = await api.translateTexts([seg.text], targetZh());
      const text = stripLeadingSpeakerDash(out[0] ?? "").trim() || null;
      if (text != null && !isUntranslated(seg.text, text)) result = text;
    }
  } catch {
    result = null;
  }

  const latest = useJobs.getState().translations[ep.id];
  const retrying = (latest?.retrying ?? []).filter((id) => id !== index);
  if (result != null) {
    const items = [...(latest?.items ?? [])];
    items[index] = result;
    patch("translations", ep.id, { ...latest, items, retrying });
    await api.setBlob(ep.id, "zh", JSON.stringify(items));
    void remember(ep.id, seg.text, result, { e: engine, q: "fast" });
    useStore.getState().notify(t("已重新翻译这句"));
    return true;
  }
  patch("translations", ep.id, { ...latest, retrying });
  useStore.getState().notify(
    engine === "google"
      ? t("谷歌翻译没有返回中文，可以在设置里配模型再试")
      : t("这句暂时没能译成中文，可以换个模型再试"),
  );
  return false;
}

/** Loads cached or shared Chinese translations for a foreign-language episode without auto-starting machine
 *  translation: if no shared translation exists, the listener clicks "翻译双语" to start translating on demand. */
export function autoTranslate(ep: Episode) {
  const tr = useJobs.getState().transcripts[ep.id];
  if (!tr) return;
  if (!needsTranslation(tr)) {
    void proofreadInBackground(ep, tr);
    return;
  }
  void loadTranslation(ep.id, tr.segments.length).then(async () => {
    const job = useJobs.getState().translations[ep.id];
    if (!job || job.running || job.items.every((x, i) => !isUntranslated(tr.segments[i].text, x))) return;
    if (job.engine === "shared" || job.engine === "youtube" || sharedTranslationChecked.has(ep.id)) return;
    sharedTranslationChecked.add(ep.id);
    const sh = await api.sharedTranscript(ep.id, lang()).catch(() => null);
    if (!sh) return;
    patch("transcripts", ep.id, sh);
    await loadTranslation(ep.id, sh.segments.length, true);
  });
}

/** Shows the video's subtitles in another of its YouTube languages. */
export async function switchYoutubeTrack(ep: Episode, language: string, auto: boolean) {
  stopTranslation(ep.id);
  const t = await api.useYoutubeTrack(ep.id, language, auto, lang());
  useJobs.setState((s) => { const translations = { ...s.translations }; delete translations[ep.id]; return { translations, transcripts: { ...s.transcripts, [ep.id]: t } }; });
  await loadTranslation(ep.id, t.segments.length, true);
}

export function stopTranslation(id: string) {
  controllers.get(id)?.abort();
}
