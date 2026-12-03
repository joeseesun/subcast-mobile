import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { FileDown, Loader2 } from "lucide-react";
import { errorText } from "../lib/api";
import { t } from "../lib/i18n";
import { IS_IOS } from "../lib/platform";
import { useStore } from "../store";

export function ExportArticlePDF({ title, content, compact }: {
  title: string;
  content: () => string;
  compact?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  if (!IS_IOS) return null;
  const exportPDF = async () => {
    setBusy(true);
    try {
      const documentTitle = document.createElement("h1");
      documentTitle.textContent = title;
      const article = document.createElement("article");
      article.innerHTML = content();
      for (const stamp of article.querySelectorAll("button.stamp")) {
        const time = document.createElement("span");
        time.textContent = stamp.textContent?.replace(/^▶/, "") ?? "";
        stamp.replaceWith(time);
      }
      const html = `<!doctype html><html><head><meta charset="utf-8">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
        <style>
          html { color: #171717; background: white; font: 12pt/1.65 -apple-system, sans-serif; -webkit-text-size-adjust: 100%; }
          body { margin: 0; overflow-wrap: anywhere; }
          h1 { font-size: 22pt; } h2 { font-size: 17pt; } h3 { font-size: 15pt; } h4 { font-size: 13pt; }
          h1, h2, h3, h4 { line-height: 1.35; break-after: avoid; }
          p { orphans: 2; widows: 2; }
          blockquote { margin: 1em 1.5em; color: #444; }
          table { width: 100%; border-collapse: collapse; table-layout: fixed; }
          thead { display: table-header-group; } tr { break-inside: avoid; }
          th, td { border: 1px solid #aaa; padding: 5pt; text-align: start; vertical-align: top; }
          pre { white-space: pre-wrap; } a { color: #154c8d; }
        </style></head><body>${documentTitle.outerHTML}${article.outerHTML}</body></html>`;
      await invoke("plugin:mobile|export_pdf", { title, html });
    } catch (error) {
      useStore.getState().notify(t("导出 PDF 失败：{error}", { error: errorText(error) }));
    } finally {
      setBusy(false);
    }
  };
  const label = t("导出 PDF");
  const Icon = busy ? Loader2 : FileDown;
  return <button className={compact ? "icon-btn" : "btn ghost sm"} aria-label={label} title={label}
    disabled={busy} aria-busy={busy} onClick={() => void exportPDF()}>
    <Icon size={compact ? 16 : 13} className={busy ? "spin" : undefined} aria-hidden />
    {!compact && label}
  </button>;
}
