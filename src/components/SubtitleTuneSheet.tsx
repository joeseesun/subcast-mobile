/**
 * [INPUT]: depends on reading.ts (scales, fonts, setters), cueTrack.ts (the episode's lines), the store (settings, time)
 * [OUTPUT]: exports openSubtitleTune / closeSubtitleTune, SubtitleTuneHost (the Aa half-sheet), SubSizeSliders
 * [POS]: the one place subtitle style is tuned. A pinned live preview shows the line being played, drawn with the
 *        transcript list's own classes, so every slider and font tap is seen at once while the sheet covers the list.
 * [PROTOCOL]: Update this header on change, then check CLAUDE.md
 */
import { createPortal } from "react-dom";
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { RotateCcw, X } from "lucide-react";
import { useEffect, useLayoutEffect, useState } from "react";
import { selectionFeedback } from "../lib/feedback";
import { t, useLang } from "../lib/i18n";
import { POSTER_FONTS } from "../lib/poster";
import {
  LIFT_MAX,
  LIFT_MIN,
  SCALE_MAX,
  SCALE_MIN,
  SUB_FONTS,
  origScale,
  resetSubtitleTuning,
  setOrigScale,
  setSubLift,
  setSubScale,
  subLift,
  subScale,
} from "../lib/reading";
import type { Settings } from "../lib/settings";
import type { Episode } from "../lib/api";
import { activeIndex, useCueTrack } from "../lib/cueTrack";
import { useStore } from "../store";

const useTuneSheet = create<{ open: boolean; isVideo: boolean }>(() => ({ open: false, isVideo: false }));

/** Opens the live subtitle tuning half-sheet without covering or hiding the top video player. */
export function openSubtitleTune(isVideo = false) {
  useTuneSheet.setState({ open: true, isVideo });
}

export function closeSubtitleTune() {
  useTuneSheet.setState({ open: false });
}

function RangeSlider({
  label,
  value,
  min,
  max,
  step,
  display,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  display: string;
  onChange: (value: number) => void;
}) {
  return (
    <label className="sub-size-row">
      <span className="sub-size-label">{label}</span>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        aria-label={label}
        onChange={(e) => onChange(Number(e.target.value))}
      />
      <span className="sub-size-val">{display}</span>
    </label>
  );
}

/** Dual independent Chinese / Original font-size sliders, shared by Settings › 阅读与字幕 and the Aa quick sheet. */
export function SubSizeSliders({ showReset = true, zhOn = true, origOn = true }: { showReset?: boolean; zhOn?: boolean; origOn?: boolean }) {
  const settings = useStore((s) => s.settings);
  useLang((s) => s.lang);
  const zh = subScale(settings);
  const orig = origScale(settings);
  const customized =
    settings.subtitleScale !== undefined ||
    settings.subtitleOrigScale !== undefined ||
    (settings.subtitleSize ?? "m") !== "m";

  return (
    <div className="sub-size-sliders">
      {zhOn && <RangeSlider
        label={origOn ? t("中文字号") : t("字号")}
        value={zh}
        min={SCALE_MIN}
        max={SCALE_MAX}
        step={0.05}
        display={`${Math.round(zh * 100)}%`}
        onChange={setSubScale}
      />}
      {origOn && <RangeSlider
        label={zhOn ? t("原文字号") : t("字号")}
        value={orig}
        min={SCALE_MIN}
        max={SCALE_MAX}
        step={0.05}
        display={`${Math.round(orig * 100)}%`}
        onChange={setOrigScale}
      />}
      {showReset && customized && (
        <div className="sub-size-foot">
          <button
            type="button"
            className="btn ghost sm"
            onClick={() => {
              selectionFeedback();
              void useStore.getState().saveSettings({
                subtitleScale: undefined,
                subtitleOrigScale: undefined,
                subtitleSize: "m",
              });
            }}
          >
            <RotateCcw size={13} aria-hidden />
            {t("重置大小")}
          </button>
        </div>
      )}
    </div>
  );
}

/** Mount once on episode views so the Aa sheet can be opened from the toolbar, actions sheet, or theater mode. */
export function SubtitleTuneHost({ ep }: { ep: Episode }) {
  const { open, isVideo } = useTuneSheet(useShallow((s) => ({ open: s.open, isVideo: s.isVideo })));
  if (!open) return null;
  return <SubtitleTuneSheet ep={ep} isVideo={isVideo} onClose={closeSubtitleTune} />;
}

/** The line being played (or the first one), in the transcript list's own markup: `.lines .line-text .zh/.orig`
 *  read --sub-scale, --sub-orig-scale and --sub-font, so the preview changes exactly as the list behind does. */
function TunePreview({ ep, mode, origFirst }: { ep: Episode; mode: string; origFirst: boolean }) {
  const track = useCueTrack(ep.id);
  const time = useStore((s) => (s.current?.id === ep.id ? s.time : ep.progress ?? 0));
  const segs = track?.segs ?? [];
  const i = segs.length ? Math.max(0, activeIndex(segs, time)) : -1;
  const orig = i >= 0 ? segs[i].text : t("示例字幕：这里会显示正在播放的那一句。");
  const zh = i >= 0 ? track?.items[i] ?? null : null;
  const zhEl = zh && mode !== "original" ? <p className="zh">{zh}</p> : null;
  const origEl = mode !== "translation" || !zh ? <p className="orig">{orig}</p> : null;
  return (
    <div className="sub-tune-preview lines" aria-hidden>
      <div className="line active">
        <div className="line-text">{origFirst ? <>{origEl}{zhEl}</> : <>{zhEl}{origEl}</>}</div>
      </div>
    </div>
  );
}

function SubtitleTuneSheet({ ep, isVideo, onClose }: { ep: Episode; isVideo: boolean; onClose: () => void }) {
  const { settings, saveSettings } = useStore(
    useShallow((s) => ({ settings: s.settings, saveSettings: s.saveSettings }))
  );
  useLang((s) => s.lang);
  const [maxHeight, setMaxHeight] = useState<number | null>(null);

  useLayoutEffect(() => {
    if (!isVideo) {
      setMaxHeight(null);
      return;
    }
    const measure = () => {
      if (document.querySelector(".video.theater")) {
        setMaxHeight(null);
        return;
      }
      const videoEl = document.querySelector<HTMLElement>(
        ".video-dock.docked:not(.theater-host) .video, .m-ep-top .video-slot"
      );
      if (!videoEl) {
        setMaxHeight(null);
        return;
      }
      const rect = videoEl.getBoundingClientRect();
      if (rect.height < 80) {
        setMaxHeight(null);
        return;
      }
      const vh = window.visualViewport?.height ?? window.innerHeight;
      setMaxHeight(Math.max(220, Math.floor(vh - Math.ceil(rect.bottom) - 12)));
    };
    measure();
    const dock = document.querySelector<HTMLElement>(".video-dock.docked, .m-ep-top .video-slot");
    const ro = dock ? new ResizeObserver(measure) : null;
    if (dock && ro) ro.observe(dock);
    window.addEventListener("resize", measure);
    window.visualViewport?.addEventListener("resize", measure);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", measure);
      window.visualViewport?.removeEventListener("resize", measure);
    };
  }, [isVideo]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const save = (patch: Partial<Settings>) => void saveSettings(patch);
  const lift = subLift(settings);
  const videoCaptions = settings.videoCaptions !== false;
  const customized =
    settings.subtitleScale !== undefined ||
    settings.subtitleOrigScale !== undefined ||
    (settings.subtitleSize ?? "m") !== "m" ||
    lift !== 0;

  const track = useCueTrack(ep.id);
  const hasZh = !!track?.items.some(Boolean);
  const mode = settings.subtitleMode ?? "bilingual";
  // Only the sliders that change something on screen: a Chinese show with no translation has one line, one size.
  const zhOn = !track || (hasZh && mode !== "original");
  const origOn = !track || mode !== "translation" || !hasZh;

  const fontName = (id: keyof typeof SUB_FONTS) =>
    id === "system" ? t("系统字体") : t(POSTER_FONTS.find((f) => f.id === SUB_FONTS[id])?.name ?? "");

  return createPortal(
    <div
      className="sub-tune-layer"
      role="dialog"
      aria-modal="true"
      aria-label={t("字幕样式")}
      data-keep-video="true"
      data-no-swipe
    >
      <div className="sub-tune-backdrop" onClick={onClose} />
      <div className="sub-tune-sheet" style={maxHeight ? { maxHeight: `${maxHeight}px` } : undefined}>
        <div className="sheet-grabber" aria-hidden />
        <div className="sub-tune-head">
          <div className="sub-tune-title-wrap">
            <h2>{t("字幕样式")}</h2>
            {customized && (
              <button
                type="button"
                className="sub-tune-reset"
                onClick={() => {
                  selectionFeedback();
                  resetSubtitleTuning();
                }}
              >
                <RotateCcw size={13} aria-hidden />
                <span>{t("恢复默认")}</span>
              </button>
            )}
          </div>
          <button type="button" className="sheet-close" aria-label={t("关闭")} onClick={onClose}>
            <X size={15} aria-hidden />
          </button>
        </div>

        <TunePreview ep={ep} mode={mode} origFirst={settings.subtitleOrder === "orig-first"} />

        <div className="sub-tune-body">
          {isVideo && (
            <label className="sub-tune-switch">
              <span>{t("视频画面字幕")}</span>
              <input
                type="checkbox"
                role="switch"
                checked={videoCaptions}
                onChange={(e) => {
                  selectionFeedback();
                  save({ videoCaptions: e.target.checked });
                }}
              />
            </label>
          )}

          <div className="sub-tune-row">
            <span className="sub-tune-label">{t("显示")}</span>
            <div className="seg-control" role="radiogroup" aria-label={t("显示")}>
              {(
                [
                  ["bilingual", t("双语")],
                  ["translation", t("中文")],
                  ["original", t("原文")],
                ] as const
              ).map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  role="radio"
                  aria-checked={settings.subtitleMode === k}
                  className={settings.subtitleMode === k ? "on" : ""}
                  onClick={() => {
                    selectionFeedback();
                    save({ subtitleMode: k });
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {settings.subtitleMode === "bilingual" && (
            <div className="sub-tune-row">
              <span className="sub-tune-label">{t("顺序")}</span>
              <div className="seg-control" role="radiogroup" aria-label={t("顺序")}>
                {(
                  [
                    ["zh-first", t("中文在上")],
                    ["orig-first", t("原文在上")],
                  ] as const
                ).map(([k, label]) => (
                  <button
                    key={k}
                    type="button"
                    role="radio"
                    aria-checked={(settings.subtitleOrder ?? "zh-first") === k}
                    className={(settings.subtitleOrder ?? "zh-first") === k ? "on" : ""}
                    onClick={() => {
                      selectionFeedback();
                      save({ subtitleOrder: k });
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="sub-tune-block">
            <SubSizeSliders showReset={false} zhOn={zhOn} origOn={origOn} />
          </div>

          <div className="sub-tune-block">
            <span className="sub-tune-label">{t("字体")}</span>
            <div className="sub-font-grid" role="radiogroup" aria-label={t("字体")}>
              {(Object.keys(SUB_FONTS) as (keyof typeof SUB_FONTS)[]).map((id) => {
                const active = (settings.subtitleFont ?? "sans") === id;
                const pf = POSTER_FONTS.find((f) => f.id === SUB_FONTS[id]);
                return (
                  <button
                    key={id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    className={`sub-font-chip ${active ? "on" : ""}`}
                    style={pf ? { fontFamily: `${pf.family}, var(--font, system-ui)` } : undefined}
                    onClick={() => {
                      selectionFeedback();
                      save({ subtitleFont: id });
                    }}
                  >
                    {fontName(id)}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="sub-tune-row">
            <span className="sub-tune-label">{t("背景")}</span>
            <div className="seg-control" role="radiogroup" aria-label={t("背景")}>
              {(
                [
                  ["outline", t("描边无底")],
                  ["box", t("半透明底")],
                ] as const
              ).map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  role="radio"
                  aria-checked={(settings.subtitleLook ?? "outline") === k}
                  className={(settings.subtitleLook ?? "outline") === k ? "on" : ""}
                  onClick={() => {
                    selectionFeedback();
                    save({ subtitleLook: k });
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {isVideo && videoCaptions && (
            <div className="sub-tune-block">
              <RangeSlider
                label={t("垂直位置")}
                value={lift}
                min={LIFT_MIN}
                max={LIFT_MAX}
                step={1}
                display={`${lift}%`}
                onChange={setSubLift}
              />
              <p className="sub-tune-hint">{t("也可在视频画面上直接上下拖动字幕，双击复原")}</p>
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}
