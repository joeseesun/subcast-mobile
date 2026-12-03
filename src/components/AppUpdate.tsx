/**
 * [INPUT]: depends on useAppUpdate / checkAppUpdate / installAppUpdate / UPDATES_ENABLED from ../lib/appUpdate,
 *          SettingGroup from ./SettingRows, t from ../lib/i18n.
 * [OUTPUT]: exports UpdateGroup (the update row in Settings > About) and UpdatePill (download progress shown over
 *           any screen, so a download started from the launch prompt stays visible).
 * [POS]: the view of the Android sideload update flow; all state and native calls live in lib/appUpdate.ts.
 *        Both render nothing on iOS.
 * [PROTOCOL]: Update this header on change, then check CLAUDE.md
 */
import { useShallow } from "zustand/react/shallow";
import { Download, Loader2, RefreshCw } from "lucide-react";
import { checkAppUpdate, installAppUpdate, UPDATES_ENABLED, useAppUpdate } from "../lib/appUpdate";
import { t } from "../lib/i18n";
import { SettingGroup } from "./SettingRows";

const percent = (p: number) => `${Math.round(p * 100)}%`;

export function UpdateGroup() {
  const { latest, phase, progress } = useAppUpdate(useShallow((s) => ({ latest: s.latest, phase: s.phase, progress: s.progress })));
  if (!UPDATES_ENABLED) return null;
  const busy = phase === "checking" || phase === "downloading" || phase === "installing";
  const status =
    phase === "checking" ? t("正在检查…")
    : phase === "current" ? t("已是最新版本")
    : phase === "downloading" ? t("正在下载 {percent}", { percent: percent(progress) })
    : phase === "error" ? t("检查失败，请稍后重试")
    : "";
  const footer = phase === "available" && latest?.notes ? latest.notes : undefined;
  return (
    <SettingGroup footer={footer}>
      {phase === "available" && latest ? (
        <button className="ios-setting-action update-action" onClick={() => void installAppUpdate()}>
          <Download size={20} /><span>{t("更新到 {version}", { version: latest.version })}</span>
        </button>
      ) : (
        <button className="ios-setting-action update-action" disabled={busy} onClick={() => void checkAppUpdate()}>
          {busy ? <Loader2 size={20} className="spin" /> : <RefreshCw size={20} />}
          <span>{t("检查更新")}</span>
          {status && <span className="muted small update-status">{status}</span>}
        </button>
      )}
    </SettingGroup>
  );
}

export function UpdatePill() {
  const { phase, progress } = useAppUpdate(useShallow((s) => ({ phase: s.phase, progress: s.progress })));
  if (!UPDATES_ENABLED || phase !== "downloading") return null;
  return (
    <div className="update-pill" role="status" aria-live="polite">
      <Loader2 size={15} className="spin" />
      {t("正在下载更新 {percent}", { percent: percent(progress) })}
      <span className="update-pill-bar" style={{ transform: `scaleX(${progress})` }} aria-hidden="true" />
    </div>
  );
}
