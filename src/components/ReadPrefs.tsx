/**
 * [INPUT]: depends on the store (settings), reading.ts READ_SIZE / CHAT_SIZE / chatTextSize, poster.ts fonts, MobileSheet
 * [OUTPUT]: exports ReadPrefsButton (精读 Aa + 阅读设置 sheet), ChatPrefsButton (问答 Aa + 问答文字 sheet),
 *           StampsToggle (one-tap 精读 timestamp switch for the article head)
 * [POS]: the two long-text surfaces keep separate settings: 精读 (readFont/readSize/readLeading/readPaper/readStamps)
 *        and 问答 (chatFont/chatTextSize/chatStamps). Both sheets cover the text, so their top holds a live preview:
 *        a real paragraph copied from the page when the sheet opens, drawn with the same CSS variables.
 * [PROTOCOL]: Update this header on change, then check CLAUDE.md
 */
import { useState, type MouseEvent } from "react";
import { useShallow } from "zustand/react/shallow";
import { Clock } from "lucide-react";
import { useStore } from "../store";
import { t, tk } from "../lib/i18n";
import { POSTER_FONTS } from "../lib/poster";
import { CHAT_SIZE, READ_SIZE, chatTextSize } from "../lib/reading";
import { selectionFeedback } from "../lib/feedback";
import type { Settings } from "../lib/settings";
import { MobileSheet } from "./MobileSheet";

/** The classic glyph for judging a Chinese typeface. */
const SAMPLE = "永"; // i18n-ignore

type FontId = NonNullable<Settings["chatFont"]>;
const FONTS: { id: FontId; name: string; family: string }[] = [
  { id: "system", name: tk("系统黑体"), family: "var(--font, system-ui)" },
  ...POSTER_FONTS.map((f) => ({ id: f.id as FontId, name: f.name, family: f.family })),
];

// ---------------------------------------------------------------- preview sample

/** The first real paragraph (≥ 40 chars when there is one) under `scope`, as the page drew it: its HTML keeps the
 *  timestamps, so the preview shows them hidden or shown like the text behind. Our own Markdown output, escaped. */
function sampleFrom(scope: Element | null | undefined, selector: string, fallback: string): string {
  const ps = scope ? Array.from(scope.querySelectorAll<HTMLElement>(selector)) : [];
  const hit = ps.find((p) => (p.textContent?.trim().length ?? 0) >= 40) ?? ps.find((p) => p.textContent?.trim());
  return hit ? hit.innerHTML : escapeText(fallback);
}
const escapeText = (s: string) => s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!);

// ---------------------------------------------------------------- shared rows

function SizeRow({ value, min, max, onChange }: { value: number; min: number; max: number; onChange: (v: number) => void }) {
  return <div className="rp-row">
    <span className="rp-label">{t("字号")}</span>
    <label className="rp-slider">
      <span className="rp-a small" aria-hidden>A</span>
      <input type="range" min={min} max={max} step={1} value={value} aria-label={t("字号")}
        onChange={(e) => { const v = Number(e.target.value); if (v !== value) onChange(v); }} />
      <span className="rp-a big" aria-hidden>A</span>
      <output aria-live="polite">{value}</output>
    </label>
  </div>;
}

function FontGrid({ value, onChange }: { value: string; onChange: (id: FontId) => void }) {
  return <div className="rp-block">
    <span className="rp-label">{t("字体")}</span>
    <div className="rp-fonts" role="radiogroup" aria-label={t("字体")}>
      {FONTS.map((f) => <button key={f.id} role="radio" aria-checked={value === f.id} onClick={() => onChange(f.id)} style={{ fontFamily: f.family }}>
        <span className="rp-font-sample" aria-hidden>{SAMPLE}</span><span>{t(f.name)}</span>
      </button>)}
    </div>
    <p className="rp-note">{t("思源宋体、霞鹜文楷、京华老宋体第一次使用时需要联网下载字体。")}</p>
  </div>;
}

function StampsRow({ shown, onChange }: { shown: boolean; onChange: (show: boolean) => void }) {
  return <div className="rp-row">
    <span className="rp-label">{t("文中时间戳")}</span>
    <div className="rp-seg" role="radiogroup" aria-label={t("文中时间戳")}>
      <button role="radio" aria-checked={shown} onClick={() => onChange(true)}>{t("显示")}</button>
      <button role="radio" aria-checked={!shown} onClick={() => onChange(false)}>{t("隐藏")}</button>
    </div>
  </div>;
}

function useSave() {
  const { settings, saveSettings } = useStore(useShallow((s) => ({ settings: s.settings, saveSettings: s.saveSettings })));
  return { settings, save: (p: Partial<Settings>) => { selectionFeedback(); void saveSettings(p); } };
}

// ---------------------------------------------------------------- 精读

export function ReadPrefsButton() {
  const [sample, setSample] = useState<string | null>(null);
  const open = (e: MouseEvent<HTMLButtonElement>) =>
    setSample(sampleFrom(e.currentTarget.closest(".deep-read")?.querySelector(".deep-body"), "p", t("示例段落：这里会用你选的字体、字号和行距显示精读正文。")));
  return <>
    <button className="aa-btn" aria-label={t("阅读设置")} aria-haspopup="dialog" onClick={open}><span aria-hidden>Aa</span></button>
    {sample != null && <ReadPrefsSheet sample={sample} onClose={() => setSample(null)} />}
  </>;
}

/** Timestamps help when you go back to the audio and get in the way when you only read: one tap in the article
 *  head, its state always in sight (accent = shown). */
export function StampsToggle() {
  const { settings, save } = useSave();
  const shown = settings.readStamps !== "hide";
  return <button className={`stamps-btn ${shown ? "on" : ""}`} aria-pressed={shown}
    aria-label={shown ? t("隐藏文中时间戳") : t("显示文中时间戳")} title={shown ? t("隐藏文中时间戳") : t("显示文中时间戳")}
    onClick={() => save({ readStamps: shown ? "hide" : "show" })}>
    <Clock size={16} aria-hidden />
  </button>;
}

function ReadPrefsSheet({ sample, onClose }: { sample: string; onClose: () => void }) {
  const { settings, save } = useSave();
  const leading = settings.readLeading ?? "normal";
  const paper = settings.readPaper ?? "plain";
  return <MobileSheet title={t("阅读设置")} doneLabel={t("完成")} onClose={onClose} className="read-sheet">
    <div className="read-prefs">
      <p className="rp-preview read" aria-hidden dangerouslySetInnerHTML={{ __html: sample }} />
      <SizeRow value={settings.readSize ?? READ_SIZE.base} min={READ_SIZE.min} max={READ_SIZE.max} onChange={(readSize) => save({ readSize })} />
      <div className="rp-row">
        <span className="rp-label">{t("行距")}</span>
        <div className="rp-seg" role="radiogroup" aria-label={t("行距")}>
          {([["tight", t("紧凑")], ["normal", t("标准")], ["loose", t("宽松")]] as const).map(([id, label]) =>
            <button key={id} role="radio" aria-checked={leading === id} onClick={() => save({ readLeading: id })}>
              <span className={`rp-lines ${id}`} aria-hidden><i /><i /><i /></span>{label}
            </button>)}
        </div>
      </div>
      <div className="rp-row">
        <span className="rp-label">{t("背景")}</span>
        <div className="rp-seg" role="radiogroup" aria-label={t("背景")}>
          <button role="radio" aria-checked={paper === "plain"} onClick={() => save({ readPaper: "plain" })}><span className="rp-swatch plain" aria-hidden />{t("默认")}</button>
          <button role="radio" aria-checked={paper === "paper"} onClick={() => save({ readPaper: "paper" })}><span className="rp-swatch paper" aria-hidden />{t("纸张")}</button>
        </div>
      </div>
      <StampsRow shown={settings.readStamps !== "hide"} onChange={(v) => save({ readStamps: v ? "show" : "hide" })} />
      <FontGrid value={settings.readFont === "sys" ? "serif" : settings.readFont ?? "system"} onChange={(readFont) => save({ readFont })} />
    </div>
  </MobileSheet>;
}

// ---------------------------------------------------------------- 问答

export function ChatPrefsButton({ className = "capsule-icon-btn" }: { className?: string }) {
  const [sample, setSample] = useState<string | null>(null);
  const open = (e: MouseEvent<HTMLButtonElement>) => {
    const answers = e.currentTarget.closest(".chat")?.querySelectorAll(".msg.assistant .markdown");
    setSample(sampleFrom(answers?.[answers.length - 1], "p, li", t("示例回答：这里会用你选的字体和字号显示 AI 的回答。")));
  };
  return <>
    <button type="button" className={`${className} aa-text`} aria-label={t("问答文字设置")} aria-haspopup="dialog" onClick={open}><span aria-hidden>Aa</span></button>
    {sample != null && <ChatPrefsSheet sample={sample} onClose={() => setSample(null)} />}
  </>;
}

function ChatPrefsSheet({ sample, onClose }: { sample: string; onClose: () => void }) {
  const { settings, save } = useSave();
  return <MobileSheet title={t("问答文字")} doneLabel={t("完成")} onClose={onClose} className="read-sheet">
    <div className="read-prefs">
      <p className="rp-preview chat" aria-hidden dangerouslySetInnerHTML={{ __html: sample }} />
      <SizeRow value={chatTextSize(settings)} min={CHAT_SIZE.min} max={CHAT_SIZE.max} onChange={(chatTextSize) => save({ chatTextSize })} />
      <StampsRow shown={settings.chatStamps !== "hide"} onChange={(v) => save({ chatStamps: v ? "show" : "hide" })} />
      <FontGrid value={settings.chatFont ?? "system"} onChange={(chatFont) => save({ chatFont })} />
    </div>
  </MobileSheet>;
}
