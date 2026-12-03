import { useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  Check,
  ChevronRight,
  Compass,
  ExternalLink,
  Info,
  KeyRound,
  Laptop,
  Loader2,
  RefreshCw,
  Rss,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import { type Episode } from "../lib/api";
import { STORE, youtubeOnly } from "../lib/edition";
import { selectionFeedback } from "../lib/feedback";
import { t, tk } from "../lib/i18n";
import { loadTranscript, useJobs } from "../lib/jobs";
import { useStore } from "../store";
import { AskArt, BookArt, PageArt, PlugArt, TrayArt, WaveToTextArt } from "./Illustrations";

export type AiFeature = "chat" | "summary" | "article" | "quotes" | "research";

const FEATURE_META: Record<AiFeature, { title: string; name: string; sub: string }> = {
  chat: {
    title: tk("开启 AI 问答"),
    name: tk("AI 问答"),
    sub: tk("基于本集完整文字稿随时提问，回答附可点击时间戳，点一下直达原声。"),
  },
  summary: {
    title: tk("开启 AI 导读"),
    name: tk("AI 导读"),
    sub: tk("通读全集内容，快速提炼核心观点、结构脉络与带时间戳的关键原话。"),
  },
  article: {
    title: tk("开启 AI 精读"),
    name: tk("AI 精读"),
    sub: tk("将整期访谈整理为流畅好读的中文长文，每节附时间戳可点回原处播放。"),
  },
  quotes: {
    title: tk("开启 AI 金句"),
    name: tk("AI 金句"),
    sub: tk("分段精读全集，精选最多 20 条值得反复回味的金句，一键生成分享海报。"),
  },
  research: {
    title: tk("开启跨播客研究"),
    name: tk("跨播客研究"),
    sub: tk("横跨你听过的所有播客字幕、精读与金句，综合检索并输出带来源的研报。"),
  },
};

function openModelSetup() {
  selectionFeedback();
  const s = useStore.getState();
  void s.saveSettings({ chatProvider: s.settings.chatProvider || "deepseek" });
  s.openSettings("model");
}

/** Unified empty-state guide when no LLM provider/key is configured yet. */
export function AiConnectCard({ feature }: { feature: AiFeature }) {
  const meta = FEATURE_META[feature];
  return (
    <div className="ai-guide-card">
      <div className="ai-guide-halo" aria-hidden><PlugArt /></div>
      <h3 className="ai-guide-title">{t(meta.title)}</h3>
      <p className="ai-guide-sub">{t(meta.sub)}</p>
      <div className="ai-guide-meta">
        <div className="ai-guide-meta-row">
          <Sparkles size={15} aria-hidden />
          <span>{t("支持 DeepSeek、豆包、OpenAI 等主流模型")}</span>
        </div>
        <div className="ai-guide-meta-row">
          <KeyRound size={15} aria-hidden />
          <span>{t("配置一次 Key，导读、精读、金句、问答与研究通用")}</span>
        </div>
        <div className="ai-guide-meta-row">
          <ShieldCheck size={15} aria-hidden />
          <span>{t("API Key 仅保存在本机，不经过第三方服务器")}</span>
        </div>
      </div>
      <button type="button" className="btn primary ai-guide-cta" onClick={openModelSetup}>
        <span>{t("配置 AI 模型")}</span>
      </button>
    </div>
  );
}

/** Explains Store-edition YouTube audio restrictions and offers re-check / external link actions. */
export function StoreYoutubeNoTranscriptCard({ ep, feature }: { ep: Episode; feature?: Exclude<AiFeature, "research"> }) {
  const [checking, setChecking] = useState(false);

  const recheck = async () => {
    if (checking) return;
    selectionFeedback();
    setChecking(true);
    try {
      await loadTranscript(ep);
      if (!useJobs.getState().transcripts[ep.id]) {
        useStore.getState().notify(t("暂未查到官方或社区字幕"));
      }
    } finally {
      setChecking(false);
    }
  };

  return (
    <div className="ai-guide-card">
      <div className="ai-guide-halo" aria-hidden><TrayArt /></div>
      <h3 className="ai-guide-title">{feature ? t("当前视频暂无可用字幕") : t("这个视频还没有字幕")}</h3>
      <p className="ai-guide-sub">
        {feature
          ? t("本视频没有官方字幕，社区也暂未同步，暂无法生成{what}。", { what: t(FEATURE_META[feature].name) })
          : t("视频作者没有提供字幕，社区里也还没有人分享。")}
      </p>
      <div className="ai-guide-hint-box">
        <div className="ai-guide-hint-head">
          <Info size={14} aria-hidden />
          <span>{t("为什么这里没有转写按钮？")}</span>
        </div>
        <p className="ai-guide-hint-desc">
          {t("受 iOS 应用商店规则限制，iPhone 版不支持直接提取 YouTube 音频进行转写。")}
        </p>
        <div className="ai-guide-hint-list">
          <div>
            <Rss size={14} aria-hidden />
            <span>{t("订阅播客 RSS 节目不受影响，可直接在手机上云端转写")}</span>
          </div>
          <div>
            <Laptop size={14} aria-hidden />
            <span>{t("使用 Mac / Windows 桌面版转写后，字幕会自动共享到社区")}</span>
          </div>
        </div>
      </div>
      <div className="ai-guide-actions">
        <button type="button" className="btn primary ai-guide-btn" disabled={checking} onClick={() => void recheck()}>
          {checking ? <Loader2 size={15} className="spin" aria-hidden /> : <RefreshCw size={15} aria-hidden />}
          <span>{checking ? t("正在检查…") : t("重新检查字幕")}</span>
        </button>
        {ep.videoId && (
          <button
            type="button"
            className="btn ghost ai-guide-btn"
            onClick={() => {
              selectionFeedback();
              void openUrl(`https://www.youtube.com/watch?v=${ep.videoId}`);
            }}
          >
            <ExternalLink size={15} aria-hidden />
            <span>{t("在 YouTube 打开")}</span>
          </button>
        )}
      </div>
    </div>
  );
}

/** Pre-flight checklist card when an AI tab lacks transcript content (and checks model readiness). */
export function NeedTranscriptCard({
  ep,
  feature,
  connected,
  onSubtitles,
}: {
  ep: Episode;
  feature: Exclude<AiFeature, "research">;
  connected: boolean | null;
  onSubtitles: () => void;
}) {
  if (STORE && youtubeOnly(ep)) {
    return <StoreYoutubeNoTranscriptCard ep={ep} feature={feature} />;
  }

  const art = feature === "chat"
    ? <AskArt />
    : feature === "quotes"
      ? <WaveToTextArt />
      : <PageArt />;

  return (
    <div className="ai-guide-card">
      <div className="ai-guide-halo" aria-hidden>{art}</div>
      <h3 className="ai-guide-title">{t("先准备本集字幕")}</h3>
      <p className="ai-guide-sub">
        {t("有了本集文字稿，即可一键生成{what}并点击时间戳跳回原声。", { what: t(FEATURE_META[feature].name) })}
      </p>
      <div className="ai-guide-checklist">
        <div className="ai-guide-check-row">
          <span>{t("1. 本集字幕")}</span>
          <span className="ai-guide-tag is-wait">{t("待获取")}</span>
        </div>
        {connected !== null && (
          connected ? (
            <div className="ai-guide-check-row">
              <span>{t("2. AI 模型")}</span>
              <span className="ai-guide-tag is-ok">
                <Check size={12} strokeWidth={2.6} aria-hidden />
                {t("已就绪")}
              </span>
            </div>
          ) : (
            <button type="button" className="ai-guide-check-row is-btn" onClick={openModelSetup}>
              <span>{t("2. AI 模型")}</span>
              <span className="ai-guide-tag is-warn">
                {t("去配置")}
                <ChevronRight size={13} aria-hidden />
              </span>
            </button>
          )
        )}
      </div>
      <button
        type="button"
        className="btn primary ai-guide-cta"
        onClick={() => {
          selectionFeedback();
          onSubtitles();
        }}
      >
        <span>{t("前往字幕页准备")}</span>
      </button>
    </div>
  );
}

/** Key configuration hint banner shown inside TranscriptPanel when the selected cloud ASR needs an API key. */
export function AsrKeyGuide({ cloudName, isDeepSeek }: { cloudName?: string; isDeepSeek?: boolean }) {
  return (
    <div className="asr-key-guide">
      <KeyRound size={14} aria-hidden />
      <span>
        {isDeepSeek
          ? t("推荐 DeepSeek，与 AI 问答共用同一个 Key，密钥仅存本机")
          : t("填写「{name}」API Key 后即可一键转写，密钥仅存本机", { name: cloudName || t("云端识别") })}
      </span>
    </div>
  );
}

/** Empty-library guide shown on Cross-Podcast Research before any episode has transcripts/guides/quotes. */
export function ResearchEmptyLibraryCard() {
  return (
    <div className="ai-guide-card">
      <div className="ai-guide-halo" aria-hidden><BookArt /></div>
      <h3 className="ai-guide-title">{t("播客知识库还是空的")}</h3>
      <p className="ai-guide-sub">
        {t("打开任意一集获取字幕、导读或乔木精读后，这里会自动汇成可跨节目检索的知识库。")}
      </p>
      <button
        type="button"
        className="btn primary ai-guide-cta"
        onClick={() => {
          selectionFeedback();
          useStore.getState().go({ kind: "discover" });
        }}
      >
        <Compass size={16} aria-hidden />
        <span>{t("去发现精选节目")}</span>
      </button>
    </div>
  );
}
