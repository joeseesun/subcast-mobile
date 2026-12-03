/**
 * [INPUT]: depends on react, lucide-react, @tauri-apps/plugin-opener; selectionFeedback from ../lib/feedback; t from ../lib/i18n; useStore from ../store
 * [OUTPUT]: exports DESKTOP_APP_URL and DesktopAppCard component
 * [POS]: Settings › About and SyncSettings entry guiding mobile users to install the SubCast desktop app (subcast.qiaomu.ai)
 * [PROTOCOL]: Update this header on change, then check CLAUDE.md
 */
import { useEffect, useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Check, Copy, ExternalLink, Laptop } from "lucide-react";
import { selectionFeedback } from "../lib/feedback";
import { t } from "../lib/i18n";
import { useStore } from "../store";

export const DESKTOP_APP_URL = "https://subcast.qiaomu.ai";

export function DesktopAppCard({ hint }: { hint?: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);
  useEffect(() => () => { if (timer.current != null) window.clearTimeout(timer.current); }, []);

  const copy = () => {
    selectionFeedback();
    void navigator.clipboard.writeText(DESKTOP_APP_URL).then(() => {
      setCopied(true);
      if (timer.current != null) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 1600);
      useStore.getState().notify(t("已复制桌面版下载链接，发到电脑浏览器打开即可"));
    }).catch(() => useStore.getState().notify(t("复制失败，请重试")));
  };

  return (
    <div className="desktop-app-card">
      <div className="desktop-app-head">
        <span className="desktop-app-icon" aria-hidden><Laptop size={18} /></span>
        <div className="desktop-app-info">
          <p className="desktop-app-title">{t("声渡桌面版（macOS / Windows）")}</p>
          <p className="muted small">{hint ?? t("支持本地离线转写、大屏精读、视频切片与 Anki 导出，与手机端实时同步")}</p>
        </div>
      </div>
      <div className="desktop-app-actions">
        <span className="desktop-app-url">subcast.qiaomu.ai</span>
        <span className="spacer" />
        <button type="button" className="btn sm" onClick={copy}>
          {copied ? <Check size={13} className="copy-check-svg" /> : <Copy size={13} />}
          <span>{copied ? t("已复制") : t("复制链接")}</span>
        </button>
        <button type="button" className="btn sm primary" onClick={() => void openUrl(DESKTOP_APP_URL)}>
          <span>{t("打开官网")}</span>
          <ExternalLink size={12} />
        </button>
      </div>
    </div>
  );
}
