import { useShallow } from "zustand/react/shallow";
import { Check, ChevronDown, ChevronUp, ListMusic, MoonStar, Trash2, X } from "lucide-react";
import { MobileSheet } from "./MobileSheet";
import { BrandGlyph } from "./BrandGlyph";
import { ZhText } from "./Bi";
import { ask } from "../lib/confirm";
import { selectionFeedback } from "../lib/feedback";
import { duration } from "../lib/format";
import { showName, unboxYoutube } from "../lib/picks";
import { clearQueue, moveInQueue, playFromQueue, removeFromQueue, useLibrary } from "../lib/library";
import { formatSleepCountdown, setSleepTimer, useSleepTimer } from "../lib/sleepTimer";
import { t } from "../lib/i18n";
import { useStore } from "../store";

export function QueueSheet() {
  const { queue, queueOpen, setQueueOpen } = useLibrary(useShallow((s) => ({
    queue: s.queue,
    queueOpen: s.queueOpen,
    setQueueOpen: s.setQueueOpen,
  })));
  const { current, playing, time, length, player, settings, saveSettings, openEpisode } = useStore(useShallow((s) => ({
    current: s.current,
    playing: s.playing,
    time: s.time,
    length: s.length,
    player: s.player,
    settings: s.settings,
    saveSettings: s.saveSettings,
    openEpisode: s.openEpisode,
  })));

  if (!queueOpen) return null;

  const pct = length > 0 ? Math.max(0, Math.min(100, (time / length) * 100)) : 0;
  const leftMin = length > time ? Math.max(1, Math.round((length - time) / 60)) : 0;

  const handleClear = async () => {
    if (queue.length > 1 && !(await ask({ title: t("清空播放列表？"), ok: t("清空"), danger: true }))) return;
    selectionFeedback();
    clearQueue();
  };

  return (
    <MobileSheet title={t("播放列表")} onClose={() => setQueueOpen(false)} className="queue-sheet">
      {current && (
        <div className="queue-section">
          <div className="queue-section-head">
            <span>{t("正在播放")}</span>
          </div>
          <div className="queue-now">
            <button type="button" className="queue-now-open" onClick={() => { setQueueOpen(false); openEpisode(current); }}>
              {current.cover ? <img src={unboxYoutube(current.cover)} alt="" /> : <div className="cover-fallback" />}
              <span className="queue-item-meta">
                <strong className="clamp1"><ZhText text={current.title} /></strong>
                <small className="clamp1">
                  {current.showTitle && current.showId !== "single" ? showName(current.showTitle) : t("单集")}
                  {leftMin > 0 ? ` · ${t("剩 {n} 分钟", { n: leftMin })}` : ""}
                </small>
                {pct > 0 && <span className="queue-now-bar" aria-hidden><i style={{ width: `${pct}%` }} /></span>}
              </span>
            </button>
            <button
              type="button"
              className="queue-now-play"
              aria-label={playing ? t("暂停") : t("播放")}
              disabled={!player}
              onClick={() => { selectionFeedback(); player?.toggle(); }}
            >
              <BrandGlyph name={playing ? "pause" : "play"} size={18} />
            </button>
          </div>
        </div>
      )}

      <div className="queue-section">
        <div className="queue-section-head">
          <span>{queue.length ? t("接下来播（{n}）", { n: queue.length }) : t("接下来播")}</span>
          {queue.length > 0 && (
            <button type="button" className="link-btn queue-clear-btn" onClick={() => void handleClear()}>
              <Trash2 size={13} />{t("清空")}
            </button>
          )}
        </div>
        {queue.length === 0 ? (
          <div className="queue-empty">
            <ListMusic size={22} aria-hidden />
            <p>{t("播放列表还是空的")}</p>
            <small>{t("在单集卡片长按或点「···」可以加入下一首或播放列表")}</small>
          </div>
        ) : (
          <div className="queue-list">
            {queue.map((ep, idx) => (
              <div key={ep.id} className="queue-item">
                <button type="button" className="queue-item-open" onClick={() => {
                  selectionFeedback();
                  setQueueOpen(false);
                  playFromQueue(ep.id);
                }}>
                  {ep.cover ? <img src={unboxYoutube(ep.cover)} alt="" loading="lazy" /> : <div className="cover-fallback" />}
                  <span className="queue-item-meta">
                    <strong className="clamp1"><ZhText text={ep.title} /></strong>
                    <small className="clamp1">
                      {[ep.showTitle && ep.showId !== "single" ? showName(ep.showTitle) : "", ep.duration ? duration(ep.duration) : ""].filter(Boolean).join(" · ")}
                    </small>
                  </span>
                </button>
                <div className="queue-item-actions">
                  {idx > 0 && (
                    <button type="button" className="queue-act" aria-label={t("上移")} onClick={() => { selectionFeedback(); moveInQueue(idx, idx - 1); }}>
                      <ChevronUp size={16} />
                    </button>
                  )}
                  {idx < queue.length - 1 && (
                    <button type="button" className="queue-act" aria-label={t("下移")} onClick={() => { selectionFeedback(); moveInQueue(idx, idx + 1); }}>
                      <ChevronDown size={16} />
                    </button>
                  )}
                  <button type="button" className="queue-act" aria-label={t("移出播放列表")} onClick={() => { selectionFeedback(); removeFromQueue(ep.id); }}>
                    <X size={16} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <button type="button" className="queue-autonext-row" aria-pressed={!!settings.autoNext} onClick={() => {
        selectionFeedback();
        void saveSettings({ autoNext: !settings.autoNext });
      }}>
        <span>
          <strong>{t("自动连播")}</strong>
          <small>{t("列表播完后接着播放同节目下一集")}</small>
        </span>
        {settings.autoNext && <Check size={18} className="row-check" />}
      </button>
    </MobileSheet>
  );
}

export function SleepTimerSheet() {
  const { sheetOpen, setSheetOpen, mode, remainingSec } = useSleepTimer(useShallow((s) => ({
    sheetOpen: s.sheetOpen,
    setSheetOpen: s.setSheetOpen,
    mode: s.mode,
    remainingSec: s.remainingSec,
  })));

  if (!sheetOpen) return null;

  const title = mode === "duration"
    ? `${t("睡眠定时")} · ${formatSleepCountdown(remainingSec)}`
    : mode === "end-of-episode"
      ? `${t("睡眠定时")} · ${t("本集结束")}`
      : t("睡眠定时");

  const durations = [15, 30, 45, 60] as const;

  return (
    <MobileSheet title={title} onClose={() => setSheetOpen(false)}>
      {durations.map((mins) => (
        <button key={mins} type="button" onClick={() => {
          selectionFeedback();
          setSleepTimer(mins);
          setSheetOpen(false);
        }}>
          <MoonStar size={18} strokeWidth={1.85} />
          <span>{t("{n} 分钟后暂停", { n: mins })}</span>
        </button>
      ))}
      <button type="button" aria-pressed={mode === "end-of-episode"} onClick={() => {
        selectionFeedback();
        setSleepTimer("episode");
        setSheetOpen(false);
      }}>
        <MoonStar size={18} strokeWidth={1.85} />
        <span>{t("播完当前这集后暂停")}</span>
        {mode === "end-of-episode" && <Check size={18} className="row-check" />}
      </button>
      {mode !== "off" && (
        <button type="button" className="destructive" onClick={() => {
          selectionFeedback();
          setSleepTimer(null);
          setSheetOpen(false);
        }}>
          <X size={18} />
          <span>{t("关闭定时")}</span>
        </button>
      )}
    </MobileSheet>
  );
}
