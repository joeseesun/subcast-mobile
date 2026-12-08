import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { shareText } from "../lib/share";
import { ExternalLink, Loader2, RefreshCw } from "lucide-react";
import { api, errorText, rawErrorText } from "../lib/api";
import { t, useLang } from "../lib/i18n";
import { NO_AUTO, SettingGroup } from "./SettingRows";

type AccessStatus = { connected: boolean; importedAt: string | null };
type AccessCheck = { title: string; captions: number; audioAvailable: boolean };
type Operation = "status" | "safari" | "signIn" | "import" | "disconnect" | "check" | "diagnostics";

const IS_IOS = /iPad|iPhone|iPod/.test(navigator.userAgent);

function videoIdFrom(input: string): string | null {
  const value = input.trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(value)) return value;
  const link = /^(?:https?:\/\/)?(?:(?:www|m|music)\.)?(youtube\.com|youtu\.be)\/(\S*)$/i.exec(value);
  if (!link) return null;
  const url = new URL(`https://${link[1].toLowerCase()}/${link[2]}`);
  const candidate = url.hostname === "youtu.be"
    ? /^\/([A-Za-z0-9_-]{11})\/?$/.exec(url.pathname)?.[1]
    : url.pathname === "/watch"
      ? url.searchParams.get("v")
      : /^\/(?:shorts|embed|live|v)\/([A-Za-z0-9_-]{11})\/?$/.exec(url.pathname)?.[1];
  return candidate && /^[A-Za-z0-9_-]{11}$/.test(candidate) ? candidate : null;
}

export function YouTubeAccess() {
  useLang((state) => state.lang);
  const [status, setStatus] = useState<AccessStatus | null>(null);
  const [pending, setPending] = useState<Operation | null>("status");
  const [error, setError] = useState("");
  const [input, setInput] = useState("");
  const [result, setResult] = useState<AccessCheck | null>(null);
  const locked = useRef(false);
  const mounted = useRef(false);

  const run = useCallback(async (operation: Operation, action: () => Promise<void>) => {
    if (locked.current || !mounted.current) return;
    locked.current = true;
    setPending(operation);
    setError("");
    try {
      await action();
    } catch (failure) {
      const raw = rawErrorText(failure);
      if (mounted.current && raw !== "已取消") setError(errorText(failure)); // i18n-ignore (matches backend cancel string)
    } finally {
      locked.current = false;
      if (mounted.current) setPending(null);
    }
  }, []);

  const refresh = useCallback(() => run("status", async () => {
    const current = await api.youtubeAccessStatus();
    if (mounted.current) setStatus(current);
  }), [run]);

  useEffect(() => {
    mounted.current = true;
    void refresh();
    const onReturn = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    window.addEventListener("focus", onReturn);
    document.addEventListener("visibilitychange", onReturn);
    return () => {
      mounted.current = false;
      window.removeEventListener("focus", onReturn);
      document.removeEventListener("visibilitychange", onReturn);
    };
  }, [refresh]);

  const signIn = () => run("signIn", async () => {
    const current = await api.youtubeSignIn();
    if (mounted.current) {
      setStatus(current);
      setResult(null);
    }
  });

  const importSession = () => run("import", async () => {
    const file = await invoke<{ name: string; content: string } | null>("plugin:mobile|pick_text_file");
    if (!file) return;
    const current = await api.youtubeImportSession(file.content);
    if (mounted.current) {
      setStatus(current);
      setResult(null);
    }
  });

  const disconnect = () => run("disconnect", async () => {
    await api.youtubeDisconnect();
    if (mounted.current) {
      setStatus({ connected: false, importedAt: null });
      setResult(null);
    }
  });

  const check = () => {
    const videoId = videoIdFrom(input);
    setResult(null);
    if (!videoId) {
      setError(t("请输入有效的 YouTube 视频链接或 11 位视频 ID。"));
      return;
    }
    void run("check", async () => {
      const checked = await api.youtubeCheckAccess(videoId);
      if (mounted.current) setResult(checked);
    });
  };

  const busy = pending !== null;
  const progress = pending === "status" ? t("正在读取连接状态…")
    : pending === "safari" ? t("正在打开 Safari…")
      : pending === "signIn" ? t("正在连接 YouTube 登录会话…")
        : pending === "import" ? t("正在导入 YouTube 会话…")
          : pending === "disconnect" ? t("正在移除 YouTube 会话…")
            : pending === "check" ? t("正在检查字幕和音频…")
              : pending === "diagnostics" ? t("正在导出诊断日志…") : "";

  const footer = IS_IOS
    ? t("在 Safari 登录 YouTube，从页面菜单打开 SubCast YouTube 并点击「连接 SubCast」。会话仅保存在本机钥匙串，可随时移除。")
    : t("点击「登录 YouTube」完成登录后点右上角「连接 SubCast」，或导入浏览器导出的 Cookie 文件。会话仅保存在本机，可随时移除。");

  return (
    <SettingGroup title={t("YouTube 访问")} footer={footer}>
      <button type="button" className="ios-setting-action" disabled={busy}
        aria-label={t("刷新 YouTube 连接状态")} onClick={() => void refresh()}>
        <span role="status" aria-live="polite">{status ? status.connected ? t("已连接") : t("未连接") : t("连接状态未知")}</span>
        <RefreshCw size={16} aria-hidden />
      </button>
      {IS_IOS ? (
        <>
          <button type="button" className="ios-setting-action" disabled={busy}
            onClick={() => void run("safari", () => api.youtubeSafariSettings())}>
            {t("启用 Safari 扩展")}<ExternalLink size={16} aria-hidden />
          </button>
          <button type="button" className="ios-setting-action" disabled={busy}
            onClick={() => void run("safari", () => openUrl("https://www.youtube.com/"))}>
            {t("打开 YouTube")}<ExternalLink size={16} aria-hidden />
          </button>
        </>
      ) : (
        <button type="button" className="ios-setting-action" disabled={busy} onClick={() => void signIn()}>
          {t("登录 YouTube")}<ExternalLink size={16} aria-hidden />
        </button>
      )}
      <button type="button" className="ios-setting-action" disabled={busy} onClick={() => void importSession()}>
        {t("导入 Cookie 文件")}
      </button>
      <button type="button" className="ios-setting-action" disabled={busy} onClick={() => void disconnect()}>
        {t("移除会话")}
      </button>
      <label className="ios-setting-field">
        <span>{t("YouTube 视频链接或 ID")}</span>
        <input {...NO_AUTO} type="text" inputMode="url" enterKeyHint="go" value={input} disabled={busy}
          placeholder={t("粘贴视频链接或 11 位视频 ID")}
          onChange={(event) => { setInput(event.target.value); setResult(null); setError(""); }}
          onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); check(); } }} />
      </label>
      <button type="button" className="ios-setting-action" disabled={busy || !input.trim()} onClick={check}>
        {t("检查字幕和音频")}
      </button>
      <button type="button" className="ios-setting-action" disabled={busy}
        onClick={() => void run("diagnostics", async () => {
          await shareText(await api.youtubeDiagnostics(), "SubCast-YouTube-diagnostics.jsonl");
        })}>
        {t("导出诊断日志")}
      </button>
      <div role="status" aria-live="polite" aria-atomic="true">
        {progress && <p className="settings-footnote"><Loader2 size={14} className="spin" aria-hidden /> {progress}</p>}
        {result && <div className="ios-setting-field">
          <p>{result.title}</p>
          <p>{t("字幕：{count} 条", { count: result.captions })}</p>
          <p>{result.audioAvailable ? t("音频可用") : t("音频不可用")}</p>
        </div>}
      </div>
      {error && <p role="alert" className="settings-footnote error-text">{error}</p>}
    </SettingGroup>
  );
}
