// Settings › 阅读与字幕: how subtitles and answers look, with a live preview using a line from what is playing.
import { useShallow } from "zustand/react/shallow";
import { useStore } from "../store";
import { useJobs } from "../lib/jobs";
import { t, useLang } from "../lib/i18n";
import { LIFT_MAX, LIFT_MIN, SUB_FONTS, setSubLift, subLift } from "../lib/reading";
import { POSTER_FONTS } from "../lib/poster";
import { SettingGroup, SettingSelect, SettingsSwitch } from "./SettingRows";
import { SubSizeSliders } from "./SubtitleTuneSheet";
import type { Settings } from "../lib/settings";

export function Seg<T extends string | number>({ value, options, onChange }: { value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return (
    <div className="seg-control" role="radiogroup">
      {options.map(([k, label]) => <button key={String(k)} role="radio" aria-checked={value === k} className={value === k ? "on" : ""} onClick={() => onChange(k)}>{label}</button>)}
    </div>
  );
}

export function ReadingSettings() {
  const { settings, saveSettings, current } = useStore(useShallow((s) => ({ settings: s.settings, saveSettings: s.saveSettings, current: s.current })));
  useLang((s) => s.lang);
  const save = (p: Partial<Settings>) => void saveSettings(p);
  // A real line when something is playing, else a sample.
  const tr = useJobs((s) => (current ? s.transcripts[current.id] : undefined));
  const items = useJobs((s) => (current ? s.translations[current.id]?.items : undefined));
  const k = tr?.segments.findIndex((_, i) => !!items?.[i]) ?? -1;
  const orig = k >= 0 ? tr!.segments[k].text : "The most important thing is to keep learning faster than the world changes.";
  const zh = k >= 0 ? items![k]! : t("最重要的是，学习的速度要比世界变化的速度更快。");
  const fontName = (id: keyof typeof SUB_FONTS) => id === "system" ? t("系统字体") : t(POSTER_FONTS.find((f) => f.id === SUB_FONTS[id])?.name ?? "");

  const videoCaptions = settings.videoCaptions !== false;
  const lift = subLift(settings);
  const origFirst = settings.subtitleOrder === "orig-first";
  const zhPreview = settings.subtitleMode !== "original" && <p className="sub-zh">{zh}</p>;
  const origPreview = settings.subtitleMode !== "translation" && <p className="sub-orig">{orig}</p>;

  return (
    <div className="reading">
      <div className={`reading-preview look-${settings.subtitleLook ?? "outline"}`} aria-hidden>
        {videoCaptions ? (
          <div className="subtitle-overlay">
            <div className="sub-box">
              {origFirst ? <>{origPreview}{zhPreview}</> : <>{zhPreview}{origPreview}</>}
            </div>
          </div>
        ) : (
          <p className="reading-preview-off">{t("视频画面字幕已隐藏")}</p>
        )}
      </div>

      <SettingGroup title={t("字幕")}>
        <SettingSelect label={t("字幕显示")} value={settings.subtitleMode} options={[["bilingual", t("双语")], ["translation", t("中文")], ["original", t("原文")]]} onChange={(subtitleMode) => save({ subtitleMode })} />
        <SettingSelect label={t("双语顺序")} value={settings.subtitleOrder ?? "zh-first"} options={[["zh-first", t("中文在上")], ["orig-first", t("原文在上")]]} onChange={(subtitleOrder) => save({ subtitleOrder })} />
        <div className="ios-setting-pad">
          <SubSizeSliders />
        </div>
        <SettingSelect label={t("字体")} value={settings.subtitleFont ?? "sans"} options={(Object.keys(SUB_FONTS) as (keyof typeof SUB_FONTS)[]).map((id) => [id, fontName(id)])} onChange={(subtitleFont) => save({ subtitleFont })} />
        <SettingSelect label={t("视频字幕背景")} value={settings.subtitleLook ?? "outline"} options={[["box", t("半透明底")], ["outline", t("描边，无底")]]} onChange={(subtitleLook) => save({ subtitleLook })} />
        <SettingsSwitch label={t("视频画面显示字幕")} value={videoCaptions} onChange={(v) => save({ videoCaptions: v })} />
        {videoCaptions && (
          <label className="ios-setting-pad sub-size-row">
            <span className="sub-size-label">{t("视频字幕位置")}</span>
            <input
              type="range"
              min={LIFT_MIN}
              max={LIFT_MAX}
              step={1}
              value={lift}
              aria-label={t("视频字幕位置")}
              onChange={(e) => setSubLift(Number(e.target.value))}
            />
            <span className="sub-size-val">{lift}%</span>
          </label>
        )}
        <SettingsSwitch label={t("音频播客显示逐句字幕")} value={settings.audioCaptions !== false} onChange={(audioCaptions) => save({ audioCaptions })} />
        {settings.audioCaptions !== false && (
          <SettingsSwitch label={t("音频节目提前显示下一句")} value={settings.audioNextLine === true} onChange={(audioNextLine) => save({ audioNextLine })} />
        )}
      </SettingGroup>
      <SettingGroup title={t("AI 问答与导读")}>
        <SettingsSwitch label={t("精读与导读显示时间戳")} value={(settings.readStamps ?? "show") !== "hide"} onChange={(v) => save({ readStamps: v ? "show" : "hide" })} />
        <SettingsSwitch label={t("问答显示时间戳")} value={(settings.chatStamps ?? "show") !== "hide"} onChange={(v) => save({ chatStamps: v ? "show" : "hide" })} />
        <p className="muted small">{t("问答的字体和字号在问答输入框的 Aa 里调，精读的在文章顶部的 Aa 里调。")}</p>
      </SettingGroup>
      <SettingGroup title={t("播放增强")}>
        <SettingsSwitch label={t("人声清晰增强")} value={settings.voiceBoost === true} onChange={(voiceBoost) => save({ voiceBoost })} />
        <SettingsSwitch label={t("听完自动清理离线缓存")} value={settings.autoCacheClean === true} onChange={(autoCacheClean) => save({ autoCacheClean })} />
      </SettingGroup>
    </div>
  );
}
