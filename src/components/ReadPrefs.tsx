/**
 * [INPUT]: depends on the store (settings), reading.ts READ_SIZE, poster.ts fonts, MobileSheet
 * [OUTPUT]: exports ReadPrefsButton (the Aa button and its 阅读设置 sheet) for 乔木精读 (DeepRead) and AI 精读 (AiPanels)
 * [POS]: 精读 typeface, size, line spacing, paper. The sheet covers the article, so its top holds a live preview:
 *        the article's first paragraph, read from the page when the sheet opens, drawn with the same CSS variables.
 * [PROTOCOL]: Update this header on change, then check CLAUDE.md
 */
import { useState, type MouseEvent } from "react";
import { useShallow } from "zustand/react/shallow";
import { useStore } from "../store";
import { t, tk } from "../lib/i18n";
import { POSTER_FONTS } from "../lib/poster";
import { READ_SIZE } from "../lib/reading";
import { selectionFeedback } from "../lib/feedback";
import type { Settings } from "../lib/settings";
import { MobileSheet } from "./MobileSheet";

/** The classic glyph for judging a Chinese typeface. */
const SAMPLE = "永"; // i18n-ignore

const FONTS: { id: NonNullable<Settings["readFont"]>; name: string; family: string }[] = [
  { id: "system", name: tk("系统黑体"), family: "var(--font, system-ui)" },
  ...POSTER_FONTS.map((f) => ({ id: f.id as NonNullable<Settings["readFont"]>, name: f.name, family: f.family })),
];

/** The article's first real paragraph (not a heading or a timestamp line), long enough to show wrapping. */
function sampleFrom(button: HTMLElement): string {
  const body = button.closest(".deep-read")?.querySelector(".deep-body");
  const ps = body ? Array.from(body.querySelectorAll("p")).map((p) => p.textContent?.trim() ?? "") : [];
  return ps.find((x) => x.length >= 40) ?? ps.find(Boolean) ?? t("示例段落：这里会用你选的字体、字号和行距显示精读正文。");
}

export function ReadPrefsButton() {
  const [sample, setSample] = useState<string | null>(null);
  const open = (e: MouseEvent<HTMLButtonElement>) => setSample(sampleFrom(e.currentTarget));
  return <>
    <button className="aa-btn" aria-label={t("阅读设置")} aria-haspopup="dialog" onClick={open}><span aria-hidden>Aa</span></button>
    {sample != null && <ReadPrefsSheet sample={sample} onClose={() => setSample(null)} />}
  </>;
}

function ReadPrefsSheet({ sample, onClose }: { sample: string; onClose: () => void }) {
  const { settings, saveSettings } = useStore(useShallow((s) => ({ settings: s.settings, saveSettings: s.saveSettings })));
  const save = (p: Partial<Settings>) => { selectionFeedback(); void saveSettings(p); };
  const size = settings.readSize ?? READ_SIZE.base;
  const font = settings.readFont ?? "system";
  const leading = settings.readLeading ?? "normal";
  const paper = settings.readPaper ?? "plain";
  const stamps = settings.readStamps ?? "show";
  return <MobileSheet title={t("阅读设置")} doneLabel={t("完成")} onClose={onClose} className="read-sheet">
    <div className="read-prefs">
      <p className="rp-preview" aria-hidden>{sample}</p>
      <div className="rp-row">
        <span className="rp-label">{t("字号")}</span>
        <label className="rp-slider">
          <span className="rp-a small" aria-hidden>A</span>
          <input type="range" min={READ_SIZE.min} max={READ_SIZE.max} step={1} value={size} aria-label={t("字号")}
            onChange={(e) => { const v = Number(e.target.value); if (v !== size) save({ readSize: v }); }} />
          <span className="rp-a big" aria-hidden>A</span>
          <output aria-live="polite">{size}</output>
        </label>
      </div>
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
      <div className="rp-row">
        <span className="rp-label">{t("文中时间戳")}</span>
        <div className="rp-seg" role="radiogroup" aria-label={t("文中时间戳")}>
          <button role="radio" aria-checked={stamps !== "hide"} onClick={() => save({ readStamps: "show" })}>{t("显示")}</button>
          <button role="radio" aria-checked={stamps === "hide"} onClick={() => save({ readStamps: "hide" })}>{t("隐藏")}</button>
        </div>
      </div>
      <div className="rp-block">
        <span className="rp-label">{t("字体")}</span>
        <div className="rp-fonts" role="radiogroup" aria-label={t("字体")}>
          {FONTS.map((f) => <button key={f.id} role="radio" aria-checked={font === f.id} onClick={() => save({ readFont: f.id })} style={{ fontFamily: f.family }}>
            <span className="rp-font-sample" aria-hidden>{SAMPLE}</span><span>{t(f.name)}</span>
          </button>)}
        </div>
        <p className="rp-note">{t("思源宋体、霞鹜文楷、京华老宋体第一次使用时需要联网下载字体。")}</p>
      </div>
    </div>
  </MobileSheet>;
}
