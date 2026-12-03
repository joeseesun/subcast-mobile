/**
 * [INPUT]: depends on invoke from @tauri-apps/api/core; CAN_EXPORT_PDF from ./platform; api, ChatMessage, Episode from ./api;
 *          loadAiChapters, parseChapters from ./chapters; loadAiQuotes from ./quotes; useNotes from ./notes;
 *          useJobs from ./jobs; clock, date, duration from ./format; showName from ./picks; t from ./i18n; useStore from ../store
 * [OUTPUT]: provides escapeHtml, markdownToPrintHtml, cleanArticleHtmlForPrint, buildPdfHtml, savePdfDocument,
 *           exportSubtitlePdf, exportEpisodePdf, exportChatPdf
 * [POS]: sole PDF HTML builder and mobile (iOS & Android) native A4 PDF export/share pipeline in src/lib
 * [PROTOCOL]: Update this header on change, then check CLAUDE.md
 */
import { invoke } from "@tauri-apps/api/core";
import type { AiQuote } from "./ai";
import { api, type ChatMessage, type Episode } from "./api";
import { loadAiChapters, parseChapters, type Chapter } from "./chapters";
import { clock, date, duration } from "./format";
import { t } from "./i18n";
import { useJobs } from "./jobs";
import { useNotes } from "./notes";
import { showName } from "./picks";
import { CAN_EXPORT_PDF } from "./platform";
import { loadAiQuotes } from "./quotes";
import { useStore } from "../store";

export type PdfFont = "sans" | "serif" | "kai";

export function pdfFontFromSettings(): PdfFont {
  const f = useStore.getState().settings.readFont;
  if (f === "kai") return "kai";
  if (f === "serif" || f === "song") return "serif";
  return "sans";
}

const INLINE = /(\*\*[^*]+\*\*|\*(?!\s)[^*]+(?<!\s)\*|`[^`]+`|\[[^\]]+\]\(https?:\/\/[^)\s]+\)|\[E\d+(?:\s*@\s*\d{1,2}:\d{2}(?::\d{2})?)?\]|\[\d{1,2}:\d{2}(?::\d{2})?(?:\s*[-–~至]\s*\d{1,2}:\d{2}(?::\d{2})?)?\](?:\s*[-–~至]\s*\[\d{1,2}:\d{2}(?::\d{2})?\])?)/g;

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => (
    ch === "&" ? "&amp;"
      : ch === "<" ? "&lt;"
        : ch === ">" ? "&gt;"
          : ch === '"' ? "&quot;"
            : "&#39;"
  ));
}

function validClock(text: string): boolean {
  const parts = text.split(":").map(Number);
  return parts.length >= 2 && parts.length <= 3 && parts.every((p) => Number.isFinite(p));
}

function formatInlineHtml(text: string): string {
  return text.split(INLINE).map((part) => {
    if (part.startsWith("**") && part.endsWith("**")) return `<strong>${escapeHtml(part.slice(2, -2))}</strong>`;
    if (part.startsWith("*") && part.endsWith("*") && part.length > 2) return `<em>${escapeHtml(part.slice(1, -1))}</em>`;
    if (part.startsWith("`") && part.endsWith("`")) return `<code>${escapeHtml(part.slice(1, -1))}</code>`;
    const linkMatch = part.match(/^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/);
    if (linkMatch) {
      return `<a href="${escapeHtml(linkMatch[2])}">${escapeHtml(linkMatch[1])}</a>`;
    }
    if (part.startsWith("[")) {
      const stamps = [...part.matchAll(/\b(\d{1,2}:\d{2}(?::\d{2})?)\b/g)]
        .map((m) => m[1])
        .filter(validClock);
      if (stamps.length >= 2) {
        return `<span class="ts-range"><span class="ts">${stamps[0]}</span><span class="ts-dash">–</span><span class="ts">${stamps[1]}</span></span>`;
      }
      if (stamps.length === 1) {
        return `<span class="ts">${stamps[0]}</span>`;
      }
    }
    return escapeHtml(part);
  }).join("");
}

/** Converts Markdown into safe print HTML matching Markdown.tsx structure with non-interactive timestamp badges. */
export function markdownToPrintHtml(
  md: string,
  opts: { editorial?: boolean; stripFirstH1?: boolean } = {},
): string {
  const { editorial = false, stripFirstH1 = false } = opts;
  const blocks: string[] = [];
  let list: string[] = [];
  let ordered = false;
  let timeline = true;
  let rows: string[][] = [];
  let quoteLines: string[] = [];
  let sawTitle = false;
  let deckUsed = false;
  let strippedH1 = false;
  let inCode = false;
  let codeLines: string[] = [];

  const flushCode = () => {
    if (!codeLines.length && !inCode) return;
    blocks.push(`<pre><code>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
    codeLines = [];
  };

  const flushQuote = () => {
    if (!quoteLines.length) return;
    const isDeck = editorial && sawTitle && !deckUsed;
    if (isDeck) deckUsed = true;
    const body: string[] = [];
    let by: string | null = null;
    for (let j = 0; j < quoteLines.length; j++) {
      const q = quoteLines[j].trim();
      if (!q) continue;
      if (j === quoteLines.length - 1 && quoteLines.length > 1 && /^(?:——|—|--)\s*\S/.test(q)) {
        by = q.replace(/^(?:——|—|--)\s*/, "");
      } else {
        body.push(q);
      }
    }
    if (body.length || by) {
      const cls = isDeck ? ' class="ed-deck"' : "";
      const ps = body.map((q) => `<p>${formatInlineHtml(q)}</p>`).join("");
      const foot = by ? `<footer class="ed-quote-by">— ${formatInlineHtml(by)}</footer>` : "";
      blocks.push(`<blockquote${cls}>${ps}${foot}</blockquote>`);
    }
    quoteLines = [];
  };

  const flushTable = () => {
    if (!rows.length) return;
    const [head, ...body] = rows;
    const ths = head.map((c) => `<th>${formatInlineHtml(c)}</th>`).join("");
    const trs = body.map((r) => `<tr>${r.map((c) => `<td>${formatInlineHtml(c)}</td>`).join("")}</tr>`).join("");
    blocks.push(`<table><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table>`);
    rows = [];
  };

  const flush = () => {
    flushTable();
    flushQuote();
    if (list.length) {
      const tag = ordered ? "ol" : "ul";
      const cls = timeline ? ' class="timeline"' : "";
      blocks.push(`<${tag}${cls}>${list.join("")}</${tag}>`);
    }
    list = [];
    timeline = true;
  };

  for (const raw of md.split("\n")) {
    const line = raw.trimEnd();
    if (line.trim().startsWith("```")) {
      if (inCode) {
        flushCode();
        inCode = false;
      } else {
        flush();
        inCode = true;
      }
      continue;
    }
    if (inCode) {
      codeLines.push(raw);
      continue;
    }
    if (line.trim().startsWith(">")) {
      flushTable();
      if (list.length) flush();
      quoteLines.push(line.trim().replace(/^>\s?/, ""));
      continue;
    }
    flushQuote();

    const cells = line.trim().match(/^\|(.*)\|$/);
    if (cells) {
      if (list.length) flush();
      if (!/^[\s|:-]+$/.test(cells[1])) rows.push(cells[1].split("|").map((c) => c.trim()));
      continue;
    }
    flushTable();

    const bullet = line.match(/^\s*(?:[-*•]|(\d+)[.)、])\s+(.*)$/);
    if (bullet) {
      const isOrdered = Boolean(bullet[1]);
      if (list.length && isOrdered !== ordered) flush();
      ordered = isOrdered;
      const stamped = /^\[\d{1,2}:\d{2}/.test(bullet[2]);
      timeline &&= stamped;
      list.push(`<li${stamped ? ' class="ts-item"' : ""}>${formatInlineHtml(bullet[2])}</li>`);
      continue;
    }

    flush();
    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    if (heading) {
      const level = heading[1].length;
      if (level === 1 && stripFirstH1 && !strippedH1) {
        sawTitle = true;
        strippedH1 = true;
        continue;
      }
      const content = formatInlineHtml(heading[2]);
      if (level === 1) {
        sawTitle = true;
        blocks.push(`<h2 class="ed-section-h1">${content}</h2>`);
      } else {
        if (editorial) deckUsed = true;
        const tag = level === 2 ? "h2" : level === 3 ? "h3" : "h4";
        blocks.push(`<${tag}>${content}</${tag}>`);
      }
    } else if (line.trim() === "---") {
      blocks.push("<hr>");
    } else if (line.trim()) {
      if (editorial && sawTitle) deckUsed = true;
      blocks.push(`<p>${formatInlineHtml(line)}</p>`);
    }
  }
  if (inCode) flushCode();
  flush();
  return blocks.join("\n");
}

/** Sanitizes rendered DeepRead HTML for clean A4 printing (strips controls, unwraps read-along spans). */
export function cleanArticleHtmlForPrint(rawHtml: string): string {
  const doc = new DOMParser().parseFromString(`<div>${rawHtml}</div>`, "text/html");
  const root = doc.body.firstElementChild;
  if (!root) return "";

  for (const el of Array.from(root.querySelectorAll("script, style, iframe, form, input, svg, button.stamp-clip"))) {
    el.remove();
  }
  for (const span of Array.from(root.querySelectorAll(".ra-s"))) {
    span.replaceWith(...Array.from(span.childNodes));
  }
  for (const stamp of Array.from(root.querySelectorAll("button.stamp, [data-t]"))) {
    const label = (stamp.getAttribute("data-t") || stamp.textContent || "").replace(/^▶\s*/, "").trim();
    if (/^H[2-4]$/.test(stamp.tagName)) {
      stamp.removeAttribute("data-t");
      continue;
    }
    const span = doc.createElement("span");
    span.className = "ts";
    span.textContent = label;
    stamp.replaceWith(span);
  }
  return root.innerHTML;
}

function fontStackFor(font: PdfFont = "sans"): string {
  if (font === "kai") {
    return '"LXGW WenKai", "PingFang SC", "Hiragino Sans GB", sans-serif';
  }
  if (font === "serif") {
    return '"Noto Serif SC", "Source Han Serif SC", "PingFang SC", "Hiragino Sans GB", serif';
  }
  return '"Noto Sans SC", -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", sans-serif';
}

/** Builds a self-contained, CSP-locked HTML document formatted for A4 PDF export. */
export function buildPdfHtml(opts: {
  title: string;
  meta?: string[];
  sourceUrl?: string;
  bodyHtml: string;
  font?: PdfFont;
  hideStamps?: boolean;
}): string {
  const { title, meta = [], sourceUrl, bodyHtml, font = "sans", hideStamps = false } = opts;
  const cleanMeta = meta.map((m) => m.trim()).filter(Boolean);
  const metaHtml = cleanMeta.length
    ? `<div class="pdf-meta">${cleanMeta.map((m) => `<span>${escapeHtml(m)}</span>`).join("")}</div>`
    : "";
  const footSource = sourceUrl
    ? `<div class="pdf-foot"><span>SubCast</span><span class="pdf-foot-url">${escapeHtml(sourceUrl)}</span></div>`
    : `<div class="pdf-foot"><span>SubCast</span></div>`;

  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
  <title>${escapeHtml(title)}</title>
  <style>
    @page { size: A4; margin: 15.5mm; }
    * { box-sizing: border-box; }
    html {
      color: #18181b;
      background: #ffffff;
      font: 10.6pt/1.72 ${fontStackFor(font)};
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
      -webkit-text-size-adjust: 100%;
    }
    body {
      margin: 0;
      overflow-wrap: anywhere;
      word-break: break-word;
    }
    .pdf-head {
      padding-bottom: 12pt;
      margin-bottom: 16pt;
      border-bottom: 0.75pt solid #e4e4e7;
    }
    .pdf-head h1 {
      margin: 0 0 6pt;
      font-size: 19pt;
      font-weight: 700;
      line-height: 1.32;
      letter-spacing: -0.01em;
      color: #111827;
    }
    .pdf-meta {
      display: flex;
      flex-wrap: wrap;
      gap: 4pt 10pt;
      font-size: 9pt;
      color: #71717a;
      font-variant-numeric: tabular-nums;
    }
    .pdf-meta > span + span::before {
      content: "·";
      margin-right: 10pt;
      color: #d4d4d8;
    }
    h2, h3, h4 {
      color: #111827;
      line-height: 1.38;
      break-after: avoid;
      page-break-after: avoid;
      margin: 15pt 0 6pt;
    }
    h2 { font-size: 13.5pt; font-weight: 700; }
    h3 { font-size: 11.8pt; font-weight: 650; }
    h4 { font-size: 10.8pt; font-weight: 650; }
    p {
      margin: 0 0 8.5pt;
      orphans: 2;
      widows: 2;
    }
    blockquote {
      margin: 10pt 0;
      padding: 8.5pt 12pt;
      border-radius: 6pt;
      background: #f6f5f2;
      color: #3f3f46;
      break-inside: avoid;
    }
    blockquote p:last-child { margin-bottom: 0; }
    blockquote.ed-deck {
      background: #f8f7f4;
      color: #27272a;
      font-size: 11pt;
    }
    .ed-quote-by {
      margin-top: 5pt;
      font-size: 9.2pt;
      color: #71717a;
      text-align: right;
    }
    ul, ol {
      margin: 6pt 0 10pt;
      padding-left: 16pt;
    }
    li { margin: 3pt 0; }
    ul.timeline, ol.timeline {
      list-style: none;
      padding-left: 0;
    }
    li.ts-item {
      margin: 5pt 0;
      break-inside: avoid;
    }
    .ts {
      display: inline-block;
      padding: 0.5pt 4.5pt;
      margin: 0 2pt;
      border-radius: 3pt;
      background: #f4ece7;
      color: #9a4a2b;
      font-size: 8.5pt;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
      vertical-align: baseline;
    }
    .ts-range { display: inline-flex; align-items: center; gap: 1pt; }
    .ts-dash { color: #a1a1aa; font-size: 8.5pt; }
    ${hideStamps ? ".ts, .ts-range { display: none; }" : ""}
    code {
      padding: 1pt 4pt;
      border-radius: 3pt;
      background: #f4f4f5;
      font-size: 9.2pt;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }
    pre {
      margin: 8pt 0 10pt;
      padding: 8pt 10pt;
      border-radius: 5pt;
      background: #f4f4f5;
      white-space: pre-wrap;
      break-inside: avoid;
      font-size: 9pt;
      line-height: 1.5;
    }
    pre code { padding: 0; background: none; font-size: inherit; }
    hr {
      border: 0;
      border-top: 0.75pt solid #e4e4e7;
      margin: 14pt 0;
    }
    a {
      color: #1d4ed8;
      text-decoration: none;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      table-layout: fixed;
      margin: 10pt 0;
      font-size: 9.4pt;
    }
    thead { display: table-header-group; }
    tr { break-inside: avoid; }
    th, td {
      border: 0.75pt solid #d4d4d8;
      padding: 5pt 6pt;
      text-align: left;
      vertical-align: top;
    }
    th {
      background: #f4f4f5;
      font-weight: 600;
    }
    .sub-block {
      display: flex;
      gap: 10pt;
      align-items: flex-start;
      padding: 0 0 7pt;
      margin: 0 0 7pt;
      border-bottom: 0.5pt solid #efefef;
      break-inside: avoid;
    }
    .sub-t {
      flex: none;
      width: 44pt;
      padding-top: 1.5pt;
      font-size: 8.5pt;
      font-weight: 600;
      color: #71717a;
      font-variant-numeric: tabular-nums;
    }
    .sub-lines { flex: 1; min-width: 0; }
    .sub-primary {
      font-size: 10.4pt;
      line-height: 1.62;
      color: #18181b;
    }
    .sub-secondary {
      margin-top: 2pt;
      font-size: 9.4pt;
      line-height: 1.55;
      color: #52525b;
    }
    .chat-turn {
      margin: 0 0 12pt;
      break-inside: avoid-page;
    }
    .chat-q {
      padding: 7pt 10pt;
      border-radius: 6pt;
      background: #f4f4f5;
      font-weight: 600;
      color: #18181b;
      margin-bottom: 6pt;
      break-after: avoid;
    }
    .chat-a { padding-left: 2pt; }
    .pdf-section-rule {
      margin-top: 18pt;
      padding-top: 6pt;
      border-top: 0.75pt solid #e4e4e7;
    }
    .pdf-foot {
      display: flex;
      justify-content: space-between;
      gap: 12pt;
      margin-top: 22pt;
      padding-top: 8pt;
      border-top: 0.75pt solid #e4e4e7;
      font-size: 8pt;
      color: #a1a1aa;
    }
    .pdf-foot-url {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      max-width: 75%;
    }
  </style>
</head>
<body>
  <header class="pdf-head">
    <h1>${escapeHtml(title)}</h1>
    ${metaHtml}
  </header>
  <main>${bodyHtml}</main>
  ${footSource}
</body>
</html>`;
}

/** Renders an A4 HTML document into a native PDF on iOS (share sheet) or Android (system print/save PDF). */
export async function savePdfDocument(opts: {
  title: string;
  meta?: string[];
  sourceUrl?: string;
  bodyHtml: string;
}): Promise<boolean> {
  if (!CAN_EXPORT_PDF) return false;
  const { settings } = useStore.getState();
  const html = buildPdfHtml({
    title: opts.title,
    meta: opts.meta,
    sourceUrl: opts.sourceUrl,
    bodyHtml: opts.bodyHtml,
    font: pdfFontFromSettings(),
    hideStamps: settings.readStamps === "hide",
  });
  await invoke("plugin:mobile|export_pdf", { title: opts.title, html });
  return true;
}

/** Exports an episode's bilingual/single-language transcript as an A4 PDF on iOS. */
export async function exportSubtitlePdf(ep: Episode): Promise<boolean> {
  const tr = useJobs.getState().transcripts[ep.id];
  if (!tr?.segments.length) return false;
  const items = useJobs.getState().translations[ep.id]?.items;
  const { subtitleMode, subtitleOrder } = useStore.getState().settings;
  const origFirst = subtitleOrder === "orig-first";
  const rows = tr.segments.map((seg, i) => {
    const orig = seg.text.replace(/\s+/g, " ").trim();
    const zh = items?.[i]?.trim() || "";
    let lines: string[];
    if (subtitleMode === "original") lines = [orig];
    else if (subtitleMode === "translation") lines = zh ? [zh] : [orig];
    else if (!zh) lines = [orig];
    else lines = origFirst ? [orig, zh] : [zh, orig];
    return `<div class="sub-block">
      <div class="sub-t">${clock(seg.start)}</div>
      <div class="sub-lines">
        <div class="sub-primary">${escapeHtml(lines[0] ?? orig)}</div>
        ${lines[1] ? `<div class="sub-secondary">${escapeHtml(lines[1])}</div>` : ""}
      </div>
    </div>`;
  }).join("\n");

  const showLabel = ep.showTitle && ep.showId !== "single" ? showName(ep.showTitle) : "";
  const sourceUrl = ep.videoId ? `https://www.youtube.com/watch?v=${ep.videoId}` : (ep.link || "");
  return savePdfDocument({
    title: `${ep.title} · ${t("字幕")}`,
    meta: [showLabel, ep.published ? date(ep.published) : "", ep.duration ? duration(ep.duration) : ""].filter(Boolean),
    sourceUrl,
    bodyHtml: rows,
  });
}

/** Collects episode guide, chapters, saved notes, AI quotes, deep read, and transcript into one A4 PDF. */
export async function exportEpisodePdf(ep: Episode): Promise<boolean> {
  const [summary, deepRead, article, aiQuotes, aiChapters] = await Promise.all([
    api.getBlob(ep.id, "summary").catch(() => null),
    api.getBlob(ep.id, "deep-read").catch(() => null),
    api.getBlob(ep.id, "article").catch(() => null),
    loadAiQuotes(ep.id).catch((): AiQuote[] => []),
    loadAiChapters(ep.id).catch((): Chapter[] | null => null),
  ]);

  const notes = useNotes.getState().notes.filter((n) => n.episodeId === ep.id);
  const officialChapters: Chapter[] = parseChapters(ep.notes);
  const chapters: Chapter[] = officialChapters.length ? officialChapters : (aiChapters ?? []);
  const segments = useJobs.getState().transcripts[ep.id]?.segments;
  const translation = useJobs.getState().translations[ep.id]?.items;

  const sections: string[] = [];

  if (summary?.trim()) {
    sections.push(`<h2>${escapeHtml(t("AI 导读"))}</h2>\n${markdownToPrintHtml(summary.trim())}`);
  }

  if (chapters.length) {
    const items = chapters
      .map((ch) => `<li class="ts-item"><span class="ts">${clock(ch.start)}</span> ${escapeHtml(ch.title || t("开场"))}</li>`)
      .join("");
    sections.push(`<h2>${escapeHtml(t("章节"))}</h2>\n<ul class="timeline">${items}</ul>`);
  }

  if (notes.length) {
    const cards = notes.map((n) => {
      const ts = typeof n.time === "number" ? `<span class="ts">${clock(n.time)}</span> ` : "";
      const primary = escapeHtml(n.zh || n.orig);
      const orig = n.orig && n.zh && n.orig !== n.zh ? `<p>${escapeHtml(n.orig)}</p>` : "";
      const memo = n.summary ? `<footer class="ed-quote-by">${escapeHtml(n.summary)}</footer>` : "";
      return `<blockquote><p>${ts}${primary}</p>${orig}${memo}</blockquote>`;
    }).join("\n");
    sections.push(`<h2>${escapeHtml(t("收藏的句子"))}</h2>\n${cards}`);
  }

  if (aiQuotes.length) {
    const cards = aiQuotes.map((q) => {
      const ts = typeof q.start === "number" ? `<span class="ts">${clock(q.start)}</span> ` : "";
      const primary = escapeHtml(q.zh || q.orig || "");
      const orig = q.orig && q.zh && q.orig !== q.zh ? `<p>${escapeHtml(q.orig)}</p>` : "";
      const memo = q.note ? `<footer class="ed-quote-by">— ${escapeHtml(q.note)}</footer>` : "";
      return `<blockquote><p>${ts}${primary}</p>${orig}${memo}</blockquote>`;
    }).join("\n");
    sections.push(`<h2>${escapeHtml(t("精选金句"))}</h2>\n${cards}`);
  }

  if (article?.trim()) {
    sections.push(`<div class="pdf-section-rule"><h2>${escapeHtml(t("AI 精读"))}</h2>\n${markdownToPrintHtml(article.trim(), { editorial: true })}</div>`);
  } else if (deepRead?.trim()) {
    const clean = cleanArticleHtmlForPrint(deepRead);
    if (clean.trim()) {
      sections.push(`<div class="pdf-section-rule"><h2>${escapeHtml(t("乔木精读"))}</h2>\n${clean}</div>`);
    }
  }

  if (segments?.length) {
    const origFirst = useStore.getState().settings.subtitleOrder === "orig-first";
    const rows = segments.map((seg, i) => {
      const orig = seg.text.replace(/\s+/g, " ").trim();
      const zh = translation?.[i]?.trim() || "";
      const lines = (origFirst ? [orig, zh] : [zh, orig]).filter(Boolean);
      return `<div class="sub-block">
        <div class="sub-t">${clock(seg.start)}</div>
        <div class="sub-lines">
          <div class="sub-primary">${escapeHtml(lines[0] ?? orig)}</div>
          ${lines[1] ? `<div class="sub-secondary">${escapeHtml(lines[1])}</div>` : ""}
        </div>
      </div>`;
    }).join("\n");
    sections.push(`<div class="pdf-section-rule"><h2>${escapeHtml(t("双语文稿"))}</h2>\n${rows}</div>`);
  }

  if (!sections.length) {
    throw new Error(t("这一集还没有可导出的内容"));
  }

  const showLabel = ep.showTitle && ep.showId !== "single" ? showName(ep.showTitle) : "";
  const sourceUrl = ep.videoId ? `https://www.youtube.com/watch?v=${ep.videoId}` : (ep.link || "");
  return savePdfDocument({
    title: ep.title,
    meta: [showLabel, ep.published ? date(ep.published) : "", ep.duration ? duration(ep.duration) : ""].filter(Boolean),
    sourceUrl,
    bodyHtml: sections.join("\n"),
  });
}

/** Exports an AI Q&A conversation for an episode as an A4 PDF on iOS. */
export async function exportChatPdf(messages: ChatMessage[], ep: Episode): Promise<boolean> {
  if (!messages.length) return false;
  const turns = messages.map((m) => {
    if (m.role === "user") {
      return `<div class="chat-q">${escapeHtml(t("问"))}：${escapeHtml(m.content.trim())}</div>`;
    }
    return `<div class="chat-a">${markdownToPrintHtml(m.content.trim())}</div>`;
  });

  const showLabel = ep.showTitle && ep.showId !== "single" ? showName(ep.showTitle) : "";
  const sourceUrl = ep.videoId ? `https://www.youtube.com/watch?v=${ep.videoId}` : (ep.link || "");
  return savePdfDocument({
    title: `${ep.title} · ${t("AI 问答")}`,
    meta: [showLabel, t("AI 问答")].filter(Boolean),
    sourceUrl,
    bodyHtml: turns.join("\n"),
  });
}
