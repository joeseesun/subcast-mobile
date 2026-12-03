// Pure Markdown -> HTML converter mirroring Markdown.tsx so AI 精读 can feed markSentences() and PDF export.

const INLINE = /(\*\*[^*]+\*\*|`[^`]+`|\[\d{1,2}:\d{2}(?::\d{2})?\](?:\s*[-–~至]\s*\[\d{1,2}:\d{2}(?::\d{2})?\])?)/g;

function escapeHtml(text: string): string {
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

function inlineHtml(text: string, stampTitle: string): string {
  const escapedTitle = escapeHtml(stampTitle);
  return text.split(INLINE).map((part) => {
    if (part.startsWith("**") && part.endsWith("**")) return `<strong>${escapeHtml(part.slice(2, -2))}</strong>`;
    if (part.startsWith("`") && part.endsWith("`")) return `<code>${escapeHtml(part.slice(1, -1))}</code>`;
    const stamp = part.match(/^\[(\d{1,2}:\d{2}(?::\d{2})?)\]/);
    if (stamp && validClock(stamp[1])) {
      return `<button type="button" class="stamp" data-t="${stamp[1]}" title="${escapedTitle}"><span class="stamp-play" aria-hidden="true">▶</span>${stamp[1]}</button>`;
    }
    return escapeHtml(part);
  }).join("");
}

/** Converts Markdown into safe HTML (escaped text, headings, lists, tables, blockquotes, and clickable timestamps). */
export function markdownToHtml(text: string, stampTitle = ""): string {
  const blocks: string[] = [];
  let list: string[] = [];
  let ordered = false;
  let timeline = true;
  let rows: string[][] = [];

  const flushTable = () => {
    if (!rows.length) return;
    const [head, ...body] = rows;
    const ths = head.map((c) => `<th>${inlineHtml(c, stampTitle)}</th>`).join("");
    const trs = body.map((r) => `<tr>${r.map((c) => `<td>${inlineHtml(c, stampTitle)}</td>`).join("")}</tr>`).join("");
    blocks.push(`<div class="md-table"><table><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table></div>`);
    rows = [];
  };

  const flush = () => {
    flushTable();
    if (list.length) {
      const tag = ordered ? "ol" : "ul";
      const cls = timeline ? ' class="timeline"' : "";
      blocks.push(`<${tag}${cls}>${list.join("")}</${tag}>`);
    }
    list = [];
    timeline = true;
  };

  for (const raw of text.split("\n")) {
    const line = raw.trimEnd();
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
      list.push(`<li${stamped ? ' class="ts-item"' : ""}>${inlineHtml(bullet[2], stampTitle)}</li>`);
      continue;
    }
    if (line.trim().startsWith(">")) {
      flush();
      blocks.push(`<blockquote>${inlineHtml(line.trim().replace(/^>\s*/, ""), stampTitle)}</blockquote>`);
      continue;
    }
    flush();
    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    if (heading) {
      const tag = heading[1].length <= 2 ? "h3" : "h4";
      blocks.push(`<${tag}>${inlineHtml(heading[2], stampTitle)}</${tag}>`);
    } else if (line.trim() === "---") {
      blocks.push("<hr>");
    } else if (line.trim()) {
      blocks.push(`<p>${inlineHtml(line, stampTitle)}</p>`);
    }
  }
  flush();
  return blocks.join("");
}
