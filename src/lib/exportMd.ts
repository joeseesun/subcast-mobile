import { api, type ChatMessage, type Episode } from "./api";
import { loadAiChapters, parseChapters, type Chapter } from "./chapters";
import { loadAiQuotes } from "./quotes";
import { clock, date } from "./format";
import { t } from "./i18n";
import { useNotes } from "./notes";
import { showName } from "./picks";
import { episodePlatformLinks } from "./sourceLinks";

function htmlToMarkdown(html: string): string {
  try {
    const doc = new DOMParser().parseFromString(`<div>${html}</div>`, "text/html");
    const lines: string[] = [];
    const walk = (node: Node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        const text = node.textContent ?? "";
        if (text) lines.push(text);
        return;
      }
      if (!(node instanceof Element)) return;
      const tag = node.tagName;
      if (["SCRIPT", "STYLE", "SVG", "BUTTON"].includes(tag)) return;
      const ts = node.getAttribute("data-t");
      if (/^H[1-4]$/.test(tag)) {
        const lvl = tag === "H1" ? "#" : tag === "H2" ? "##" : "###";
        lines.push(`\n${lvl} ${node.textContent?.trim() ?? ""}${ts ? ` [${ts}]` : ""}\n`);
        return;
      }
      if (tag === "BLOCKQUOTE") {
        lines.push(`\n> ${(node.textContent ?? "").trim().replace(/\n+/g, "\n> ")}\n`);
        return;
      }
      if (tag === "LI") {
        lines.push(`- ${(node.textContent ?? "").trim()}`);
        return;
      }
      if (tag === "P") {
        lines.push("");
        Array.from(node.childNodes).forEach(walk);
        lines.push("");
        return;
      }
      if (tag === "A") {
        const href = node.getAttribute("href");
        const txt = node.textContent?.trim() ?? "";
        lines.push(href ? `[${txt}](${href})` : txt);
        return;
      }
      if (tag === "SPAN" && ts) {
        lines.push(` [${ts}]`);
        return;
      }
      Array.from(node.childNodes).forEach(walk);
      if (tag === "UL" || tag === "OL" || tag === "DIV" || tag === "SECTION" || tag === "ARTICLE") lines.push("");
    };
    Array.from(doc.body.firstElementChild?.childNodes ?? []).forEach(walk);
    return lines.join("").replace(/\n{3,}/g, "\n\n").trim();
  } catch {
    return html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  }
}

/** Builds a clean Obsidian / Notion / Feishu Markdown dossier for an episode:
 *  frontmatter + platform links + chapters + snipped highlights + AI guide + deep-read + Q&A. */
export async function buildEpisodeMarkdown(ep: Episode): Promise<string> {
  const [summary, deepHtml, articleMd, chatRaw, aiCh, aiQuotes] = await Promise.all([
    api.getBlob(ep.id, "summary").catch(() => null),
    api.getBlob(ep.id, "deep-read").catch(() => null),
    api.getBlob(ep.id, "article").catch(() => null),
    api.getBlob(ep.id, "chat").catch(() => null),
    loadAiChapters(ep.id),
    loadAiQuotes(ep.id),
  ]);
  const officialCh = parseChapters(ep.notes, ep.duration);
  const chapters: Chapter[] = officialCh.length ? officialCh : aiCh;
  const epNotes = useNotes.getState().notes.filter((n) => n.episodeId === ep.id).sort((a, b) => a.time - b.time);
  const links = episodePlatformLinks(ep);
  const show = ep.showTitle && ep.showId !== "single" ? showName(ep.showTitle) : "";

  let chat: ChatMessage[] = [];
  if (chatRaw) {
    try {
      const parsed = JSON.parse(chatRaw);
      if (Array.isArray(parsed)) chat = parsed;
    } catch { /* ignore */ }
  }

  const yaml: string[] = [
    "---",
    `title: ${JSON.stringify(ep.title)}`,
    ...(show ? [`show: ${JSON.stringify(show)}`] : []),
    ...(ep.published ? [`published: ${new Date(ep.published).toISOString().slice(0, 10)}`] : []),
    ...(ep.duration ? [`duration: ${JSON.stringify(clock(ep.duration))}`] : []),
    ...links.filter((l) => l.kind !== "web").map((l) => `${l.kind}: ${l.url}`),
    `exported: ${new Date().toISOString().slice(0, 10)}`,
    "tags: [podcast, subcast]",
    "---",
    "",
  ];

  const out: string[] = [...yaml, `# ${ep.title}`, ""];
  const metaParts = [show, ep.published ? date(ep.published) : "", ep.duration ? clock(ep.duration) : ""].filter(Boolean);
  if (metaParts.length) out.push(`*${metaParts.join(" · ")}*`, "");

  if (links.length) {
    out.push(links.map((l) => `[${l.label}](${l.url})`).join(" · "), "");
  }

  if (chapters.length) {
    out.push(`## ${t("章节")}`, "");
    for (const c of chapters) {
      out.push(`- **${clock(c.start)}** ${c.title || t("开场")}`);
    }
    out.push("");
  }

  if (aiQuotes.length) {
    out.push(`## ${t("AI 金句")}`, "");
    for (const q of aiQuotes) {
      if (q.note) out.push(`### ${q.note}`, "");
      const body = [q.zh, q.orig].filter(Boolean) as string[];
      out.push(`> ${body.join("\n> ")}`);
      out.push(`> — ${clock(q.start)}`, "");
    }
  }

  if (epNotes.length) {
    out.push(`## ${t("收藏的句子")}`, "");
    for (const n of epNotes) {
      if (n.summary) out.push(`### ${n.summary}`, "");
      const body = [n.zh, n.orig].filter(Boolean) as string[];
      out.push(body.length ? `> ${body.join("\n> ")}` : `> ${t("书签")}`);
      const span = n.end && n.end > n.time + 1 ? `${clock(n.time)}–${clock(n.end)}` : clock(n.time);
      out.push(`> — ${span}`, "");
    }
  }

  if (summary?.trim()) {
    out.push(`## ${t("AI 导读")}`, "", summary.trim(), "");
  }

  if (articleMd?.trim()) {
    out.push(`## ${t("AI 精读")}`, "", articleMd.trim(), "");
  } else if (deepHtml?.trim()) {
    const md = htmlToMarkdown(deepHtml);
    if (md) out.push(`## ${t("乔木精读")}`, "", md, "");
  }

  if (chat.length) {
    out.push(`## ${t("AI 问答")}`, "");
    for (const m of chat) {
      out.push(`**${m.role === "user" ? "Q" : "A"}:**`, "", m.content.trim(), "");
    }
  }

  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
}
