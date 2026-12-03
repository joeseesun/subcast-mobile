/**
 * [INPUT]: depends on STORE from ./edition; the mobile plugin commands check_update / install_update and its `update-progress` event
 *          (plugins/mobile AppUpdater.kt), getVersion from @tauri-apps/api/app, ask from ./confirm, t from ./i18n.
 * [OUTPUT]: exports UPDATES_ENABLED, useAppUpdate (store: latest, phase, progress, error), checkAppUpdate,
 *           installAppUpdate, checkOnLaunch.
 * [POS]: the Android sideload update flow. App.tsx calls checkOnLaunch; Settings > About shows the state through
 *        components/AppUpdate.tsx. iOS updates through the App Store / TestFlight, so it never runs there.
 * [PROTOCOL]: Update this header on change, then check CLAUDE.md
 */
import { create } from "zustand";
import { addPluginListener, invoke } from "@tauri-apps/api/core";
import { getVersion } from "@tauri-apps/api/app";
import { ask } from "./confirm";
import { IS_ANDROID, t } from "./i18n";
import { STORE } from "./edition";

/** Sideload builds only: the Play edition updates through Play, which forbids self-updates. */
export const UPDATES_ENABLED = IS_ANDROID && !STORE;

const LAST_CHECK = "subcast.update.lastCheck";
const SKIPPED = "subcast.update.skipped";
const CHECK_EVERY_MS = 24 * 3600 * 1000;

export interface Release { version: string; notes: string; size: number }
type Phase = "idle" | "checking" | "current" | "available" | "downloading" | "installing" | "error";

export const useAppUpdate = create<{ current: string; latest: Release | null; phase: Phase; progress: number; error: string }>(
  () => ({ current: "", latest: null, phase: "idle", progress: 0, error: "" }),
);

/** Numeric compare of dotted versions: "1.0.10" > "1.0.9". */
export function isNewer(a: string, b: string): boolean {
  const pa = a.split(".").map((n) => parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d > 0;
  }
  return false;
}

/** Reads the latest release and sets phase to "available" or "current". Returns the release when it is newer. */
export async function checkAppUpdate(): Promise<Release | null> {
  if (!UPDATES_ENABLED) return null;
  useAppUpdate.setState({ phase: "checking", error: "" });
  try {
    const [current, latest] = await Promise.all([getVersion(), invoke<Release>("plugin:mobile|check_update")]);
    localStorage.setItem(LAST_CHECK, String(Date.now()));
    const newer = isNewer(latest.version, current);
    useAppUpdate.setState({ current, latest, phase: newer ? "available" : "current" });
    return newer ? latest : null;
  } catch (e) {
    useAppUpdate.setState({ phase: "error", error: String(e) });
    return null;
  }
}

/** Downloads, verifies and hands the APK to the system installer. The installer asks the user to confirm. */
export async function installAppUpdate(): Promise<void> {
  const { phase } = useAppUpdate.getState();
  if (phase === "downloading" || phase === "installing") return;
  useAppUpdate.setState({ phase: "downloading", progress: 0, error: "" });
  const off = await addPluginListener<{ received: number; total: number }>("mobile", "update-progress", (e) => {
    useAppUpdate.setState({ progress: e.total > 0 ? Math.min(1, e.received / e.total) : 0 });
  });
  try {
    await invoke("plugin:mobile|install_update");
    // The installer is open now; back in the app the user can tap again if they cancelled it.
    useAppUpdate.setState({ phase: "available", progress: 1 });
  } catch (e) {
    useAppUpdate.setState({ phase: "error", error: String(e) });
  } finally {
    void off.unregister();
  }
}

/** At most once a day; asks once per new version. Declining skips that version until the next one. */
export async function checkOnLaunch(): Promise<void> {
  if (!UPDATES_ENABLED) return;
  if (Date.now() - Number(localStorage.getItem(LAST_CHECK) || 0) < CHECK_EVERY_MS) return;
  const latest = await checkAppUpdate();
  if (!latest || localStorage.getItem(SKIPPED) === latest.version) return;
  const yes = await ask({
    title: t("有新版本 {version}", { version: latest.version }),
    message: latest.notes || undefined,
    ok: t("下载并安装"),
  });
  if (yes) void installAppUpdate();
  else localStorage.setItem(SKIPPED, latest.version);
}
