import { useState } from "react";
import { FileDown, Loader2 } from "lucide-react";
import { errorText } from "../lib/api";
import { cleanArticleHtmlForPrint, savePdfDocument } from "../lib/exportPdf";
import { t } from "../lib/i18n";
import { CAN_EXPORT_PDF } from "../lib/platform";
import { useStore } from "../store";

export function ExportArticlePDF({ title, content, compact }: {
  title: string;
  content: () => string;
  compact?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  if (!CAN_EXPORT_PDF) return null;
  const exportPDF = async () => {
    setBusy(true);
    try {
      await savePdfDocument({
        title,
        bodyHtml: cleanArticleHtmlForPrint(content()),
      });
    } catch (error) {
      useStore.getState().notify(t("导出 PDF 失败：{error}", { error: errorText(error) }));
    } finally {
      setBusy(false);
    }
  };
  const label = t("导出 PDF");
  const Icon = busy ? Loader2 : FileDown;
  return (
    <button
      className={compact ? "icon-btn" : "btn ghost sm"}
      aria-label={label}
      title={label}
      disabled={busy}
      aria-busy={busy}
      onClick={() => void exportPDF()}
    >
      <Icon size={compact ? 16 : 13} className={busy ? "spin" : undefined} aria-hidden />
      {!compact && label}
    </button>
  );
}
