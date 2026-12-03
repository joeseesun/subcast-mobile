/**
 * [INPUT]: depends on react, lucide-react, @tauri-apps/plugin-opener; MobileSheet from ./MobileSheet; BrandGlyph from ./BrandGlyph;
 *          copyText / toClipboard from ./ChatActions;
 *          errorText from ../lib/api; selectionFeedback from ../lib/feedback; t from ../lib/i18n; CAN_EXPORT_PDF from ../lib/platform; useStore from ../store
 * [OUTPUT]: exports ArticleMoreMenu overflow trigger + MobileSheet for DeepRead, AI Article, and AI Summary headers
 * [POS]: folds the three copy variants, PDF export, Markdown export, external link opening, and regenerate/rewrite
 *        into a single `···` button on narrow screens. The headers keep no separate copy button.
 * [PROTOCOL]: Update this header on change, then check CLAUDE.md
 */
import { useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Copy, ExternalLink, FileDown, Loader2, RefreshCw, Share } from "lucide-react";
import { errorText, type Episode } from "../lib/api";
import { selectionFeedback } from "../lib/feedback";
import { t } from "../lib/i18n";
import { CAN_EXPORT_PDF } from "../lib/platform";
import { useStore } from "../store";
import { BrandGlyph } from "./BrandGlyph";
import { copyText, toClipboard, type CopyKind } from "./ChatActions";
import { MobileSheet } from "./MobileSheet";

export function ArticleMoreMenu({
  title,
  copy,
  onExportPdf,
  onExportMd,
  externalUrl,
  onRewrite,
  rewriteLabel,
}: {
  title?: string;
  /** Markdown to copy and its episode; adds the three copy rows at the top of the sheet. */
  copy?: { text: string; ep: Episode };
  onExportPdf?: () => Promise<void>;
  onExportMd?: () => Promise<void> | void;
  externalUrl?: string;
  onRewrite?: () => void;
  rewriteLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const hasPdf = CAN_EXPORT_PDF && Boolean(onExportPdf);
  if (!copy?.text && !hasPdf && !onExportMd && !externalUrl && !onRewrite) return null;

  const runCopy = (kind: CopyKind) => {
    if (!copy) return;
    setOpen(false);
    selectionFeedback();
    void toClipboard(copyText(copy.text, kind, copy.ep));
  };

  const runPdf = async () => {
    if (!onExportPdf || busy) return;
    setOpen(false);
    selectionFeedback();
    setBusy(true);
    try {
      await onExportPdf();
    } catch (err) {
      useStore.getState().notify(t("导出 PDF 失败：{error}", { error: errorText(err) }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button
        type="button"
        className="icon-btn"
        aria-label={t("更多")}
        aria-haspopup="dialog"
        aria-busy={busy}
        disabled={busy}
        onClick={() => { selectionFeedback(); setOpen(true); }}
      >
        {busy ? <Loader2 size={16} className="spin" /> : <BrandGlyph name="more" size={20} />}
      </button>
      {open && (
        <MobileSheet title={title ?? t("更多")} onClose={() => setOpen(false)}>
          {copy?.text && <>
            <button type="button" onClick={() => runCopy("stamps")}><Copy size={18} /><span>{t("复制，保留时间戳")}</span></button>
            <button type="button" onClick={() => runCopy("plain")}><Copy size={18} /><span>{t("复制，去掉时间戳")}</span></button>
            <button type="button" onClick={() => runCopy("markdown")}><Copy size={18} /><span>{copy.ep.videoId ? t("复制为 Markdown，时间戳链到 YouTube") : t("复制为 Markdown，附出处")}</span></button>
          </>}
          {hasPdf && (
            <button type="button" onClick={() => void runPdf()}>
              <FileDown size={18} />
              <span>{t("导出 PDF")}</span>
            </button>
          )}
          {onExportMd && (
            <button type="button" onClick={() => { setOpen(false); selectionFeedback(); void onExportMd(); }}>
              <Share size={18} />
              <span>{t("导出 Markdown")}</span>
            </button>
          )}
          {externalUrl && (
            <button type="button" onClick={() => { setOpen(false); void openUrl(externalUrl); }}>
              <ExternalLink size={18} />
              <span>{t("在原平台查看")}</span>
            </button>
          )}
          {onRewrite && (
            <button type="button" onClick={() => { setOpen(false); selectionFeedback(); onRewrite(); }}>
              <RefreshCw size={18} />
              <span>{rewriteLabel ?? t("重新生成")}</span>
            </button>
          )}
        </MobileSheet>
      )}
    </>
  );
}
