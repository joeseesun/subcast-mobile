// Cross-device sync settings: E2EE Cloud Sync, iCloud Drive (iOS/macOS), and WebDAV.
import { useEffect, useId, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { Check, ChevronDown, Cloud, Copy, Eye, EyeOff, FolderOpen, Globe, Laptop, Loader2, QrCode, RefreshCw, ScanLine, ShieldCheck, Trash2 } from "lucide-react";
import { DesktopAppCard } from "./DesktopAppCard";
import { api, errorText, type BackendSyncSummary, type CloudPairingInfo, type ICloudStatus } from "../lib/api";
import { ask } from "../lib/confirm";
import { IS_ANDROID, IS_MAC, t, tr } from "../lib/i18n";
import { DEFAULT_SYNC, type SyncSettings as SyncCfg } from "../lib/settings";
import { useSyncState } from "../lib/sync";
import { useStore } from "../store";
import { KeyRow, NO_AUTO, SettingGroup, SettingsSwitch } from "./SettingRows";
import { QrScanner } from "./QrScanner";

const WEBDAV_ACCOUNT = "sync.webdav";

const WEBDAV_PRESETS: { id: string; label: string; url: string }[] = [
  { id: "jianguoyun", label: "坚果云", url: "https://dav.jianguoyun.com/dav/" }, // i18n-ignore
  { id: "nextcloud", label: "Nextcloud", url: "https://your-server/remote.php/dav/files/username/" },
  { id: "infinicloud", label: "InfiniCLOUD", url: "https://your-host.teracloud.jp/dav/" },
  { id: "alist", label: "Alist / OpenList", url: "http://192.168.1.2:5244/dav/" },
];

function formatSyncTime(ms: number): string {
  const diff = Math.max(0, Date.now() - ms);
  if (diff < 60_000) return t("刚刚");
  if (diff < 3_600_000) return t("{n} 分钟前", { n: Math.floor(diff / 60_000) });
  if (diff < 86_400_000) return t("{n} 小时前", { n: Math.floor(diff / 3_600_000) });
  return new Date(ms).toLocaleDateString();
}

function SyncSummaryLine({ summary }: { summary?: BackendSyncSummary | null }) {
  if (!summary) return null;
  if (summary.error) {
    return <p className="sync-status-line error-text small">{t("上次同步失败：{err}", { err: tr(summary.error) })}</p>;
  }
  const parts: string[] = [];
  if (summary.addedShows > 0) parts.push(t("新增 {n} 个订阅", { n: summary.addedShows }));
  if (summary.removedShows > 0) parts.push(t("移除 {n} 个订阅", { n: summary.removedShows }));
  if (summary.updatedEpisodes > 0) parts.push(t("更新 {n} 集进度", { n: summary.updatedEpisodes }));
  if ((summary.updatedContent ?? 0) > 0) parts.push(t("更新 {n} 集字幕/导读/精读", { n: summary.updatedContent }));
  if ((summary.updatedAi ?? 0) > 0) parts.push(t("更新 {n} 项 AI 配置与密钥", { n: summary.updatedAi ?? 0 }));
  const detail = parts.length ? ` · ${parts.join(" · ")}` : summary.uploaded ? ` · ${t("已上传到云端")}` : "";
  return (
    <p className="sync-status-line muted small">
      <Check size={12} className="ok-text" /> {t("上次同步：{time}", { time: formatSyncTime(summary.syncedAt) })}{detail}
    </p>
  );
}

export function SyncSettings() {
  const { settings, saveSettings, notify } = useStore(useShallow((s) => ({
    settings: s.settings,
    saveSettings: s.saveSettings,
    notify: s.notify,
  })));
  const { busy, status, refreshStatus, run } = useSyncState(useShallow((s) => ({
    busy: s.busy,
    status: s.status,
    refreshStatus: s.refreshStatus,
    run: s.run,
  })));
  const sync: SyncCfg = { ...DEFAULT_SYNC, ...(settings.sync ?? {}) };
  const [showDesktop, setShowDesktop] = useState(false);
  const [tab, setTab] = useState<"cloud" | "icloud" | "webdav">(() => {
    if (sync.cloudEnabled) return "cloud";
    if (sync.webdavEnabled && (!IS_MAC || !sync.icloudEnabled)) return "webdav";
    if (IS_MAC) return "icloud";
    return "webdav";
  });

  useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);

  useEffect(() => {
    if (!IS_MAC && tab === "icloud") setTab("webdav");
  }, [tab]);

  const patchSync = (patch: Partial<SyncCfg>) =>
    saveSettings({ sync: { ...sync, ...patch } });

  const icloud = status?.icloud;
  const cloudPaired = !!status?.cloudPaired;
  const cloudBadge = sync.cloudEnabled
    ? t("已开启")
    : cloudPaired
      ? t("已配对")
      : t("未开启");
  const icloudBadge = !icloud
    ? ""
    : !icloud.available
      ? t("不可用")
      : sync.icloudEnabled
        ? t("已开启")
        : t("未开启");
  const webdavBadge = sync.webdavEnabled ? t("已开启") : t("未开启");

  return (
    <div id="sync-settings-section">
      <SettingGroup
        title={t("跨设备同步（与桌面版互通）")}
        footer={t("在手机与电脑之间同步订阅列表、自定义节目名、播放进度、字幕、导读精读问答以及 AI 配置与 API Key。")}
      >
        <div className="sync-panel-wrap">
          <button
            type="button"
            className="link-btn small sync-get-desktop"
            aria-expanded={showDesktop}
            onClick={() => setShowDesktop((v) => !v)}
          >
            <Laptop size={14} />
            <span>{t("电脑上还没装声渡？")}</span>
            <ChevronDown size={14} className={showDesktop ? "rot" : ""} />
          </button>
          {showDesktop && (
            <DesktopAppCard hint={t("把链接发到电脑浏览器打开安装桌面版，再回来扫码配对或开启 iCloud 同步")} />
          )}
          <div className={`engine-switch sync-cards ${IS_MAC ? "three" : ""}`}>
            {IS_MAC && (
              <button
                type="button"
                className={`engine ${tab === "icloud" ? "on" : ""}`}
                onClick={() => setTab("icloud")}
              >
                <Cloud size={18} />
                <div>
                  <p className="sync-card-title">
                    <span>{t("iCloud 云盘")}</span>
                    {icloudBadge && <span className={`sync-badge ${sync.icloudEnabled && icloud?.available ? "on" : ""}`}>{icloudBadge}</span>}
                  </p>
                  <p className="muted small">{t("适合 Mac 与 iPhone / iPad")}</p>
                </div>
              </button>
            )}
            <button
              type="button"
              className={`engine ${tab === "webdav" ? "on" : ""}`}
              onClick={() => setTab("webdav")}
            >
              <Globe size={18} />
              <div>
                <p className="sync-card-title">
                  <span>WebDAV</span>
                  <span className={`sync-badge ${sync.webdavEnabled ? "on" : ""}`}>{webdavBadge}</span>
                </p>
                <p className="muted small">{t("坚果云、Nextcloud 等，全平台互通")}</p>
              </div>
            </button>
            <button
              type="button"
              className={`engine ${tab === "cloud" ? "on" : ""}`}
              onClick={() => setTab("cloud")}
            >
              <QrCode size={18} />
              <div>
                <p className="sync-card-title">
                  <span>{t("云同步")}</span>
                  <span className={`sync-badge ${sync.cloudEnabled ? "on" : ""}`}>{cloudBadge}</span>
                </p>
                <p className="muted small">{t("免注册 · 端到端加密 · 口令/扫码互通")}</p>
              </div>
            </button>
          </div>
        </div>

        {tab === "cloud" ? (
          <CloudSyncPanel
            sync={sync}
            paired={cloudPaired}
            lastSummary={status?.lastCloud}
            busy={busy != null}
            onPatch={patchSync}
            onRefreshStatus={refreshStatus}
            onSync={() => void run("cloud")}
            onNotify={notify}
          />
        ) : tab === "icloud" && IS_MAC ? (
          <ICloudPanel
            sync={sync}
            icloud={icloud}
            lastSummary={status?.lastIcloud}
            busy={busy != null}
            onPatch={patchSync}
            onRefreshStatus={refreshStatus}
            onSync={() => void run("icloud")}
            onNotify={notify}
          />
        ) : (
          <WebdavPanel
            sync={sync}
            lastSummary={status?.lastWebdav}
            busy={busy != null}
            onPatch={patchSync}
            onSync={() => void run("webdav")}
          />
        )}
      </SettingGroup>

      <SettingGroup footer={t("关闭「同时同步当前选用的模型」后，各端可独立选择不同模型（如电脑用本地或大模型、手机用快模型），仍共享服务商、提示词与 API Key；API Key 在云同步下端到端加密，在 iCloud、WebDAV 里以明文存放。")}>
        <SettingsSwitch
          label={t("同时同步播放进度与已看状态")}
          value={sync.syncProgress}
          onChange={(syncProgress) => void patchSync({ syncProgress })}
        />
        <SettingsSwitch
          label={t("同时同步字幕、导读、精读与问答")}
          value={sync.syncContent}
          onChange={(syncContent) => void patchSync({ syncContent })}
        />
        <SettingsSwitch
          label={t("同时同步 AI 配置与 API Key")}
          value={sync.syncAi}
          onChange={(syncAi) => void patchSync({ syncAi })}
        />
        {sync.syncAi && (
          <SettingsSwitch
            label={t("同时同步当前选用的模型")}
            value={!!sync.syncAiModels}
            onChange={(syncAiModels) => void patchSync({ syncAiModels })}
          />
        )}
        <SettingsSwitch
          label={t("启动、切回前台或内容变更时自动同步")}
          value={sync.autoSync}
          onChange={(autoSync) => void patchSync({ autoSync })}
        />
      </SettingGroup>
    </div>
  );
}

function QrMatrix({ value }: { value: string }) {
  const [svg, setSvg] = useState<{ count: number; path: string } | null>(null);
  useEffect(() => {
    let alive = true;
    void import("qrcode-generator").then(({ default: qrcode }) => {
      if (!alive || !value) return;
      const qr = qrcode(0, "M");
      qr.addData(value);
      qr.make();
      const n = qr.getModuleCount();
      let d = "";
      for (let r = 0; r < n; r++) {
        for (let c = 0; c < n; c++) {
          if (qr.isDark(r, c)) d += `M${c} ${r}h1v1h-1z`;
        }
      }
      setSvg({ count: n, path: d });
    }).catch(() => {});
    return () => { alive = false; };
  }, [value]);

  if (!svg) return <div className="sync-qr sync-qr-empty" aria-hidden />;
  const pad = 2;
  const size = svg.count + pad * 2;
  return (
    <svg
      className="sync-qr"
      viewBox={`${-pad} ${-pad} ${size} ${size}`}
      shapeRendering="crispEdges"
      role="img"
      aria-label={t("跨设备同步配对二维码")}
    >
      <rect x={-pad} y={-pad} width={size} height={size} fill="#ffffff" />
      <path d={svg.path} fill="#111111" />
    </svg>
  );
}

function maskSyncCode(code: string): string {
  const parts = code.split("-");
  if (parts.length <= 3) return code;
  return `${parts[0]}-${parts[1]}-••••-••••-••••-••••-••••-${parts[parts.length - 1]}`;
}

function CloudSyncPanel({
  sync,
  paired,
  lastSummary,
  busy,
  onPatch,
  onRefreshStatus,
  onSync,
  onNotify,
}: {
  sync: SyncCfg;
  paired: boolean;
  lastSummary?: BackendSyncSummary | null;
  busy: boolean;
  onPatch: (patch: Partial<SyncCfg>) => Promise<void>;
  onRefreshStatus: () => Promise<unknown>;
  onSync: () => void;
  onNotify: (msg: string) => void;
}) {
  const [info, setInfo] = useState<CloudPairingInfo | null>(null);
  const [joinInput, setJoinInput] = useState("");
  const [scanning, setScanning] = useState(false);
  const [working, setWorking] = useState<"create" | "join" | "leave" | null>(null);
  const [showCode, setShowCode] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let alive = true;
    void api.syncCloudInfo(sync.cloudUrl).then((res) => {
      if (alive) setInfo(res);
    }).catch(() => {
      if (alive) setInfo(null);
    });
    return () => { alive = false; };
  }, [paired, sync.cloudUrl]);

  const handleCreate = async () => {
    setWorking("create");
    try {
      const created = await api.syncCloudCreate(sync.cloudUrl);
      setInfo(created);
      await onPatch({ cloudEnabled: true });
      await onRefreshStatus();
      onSync();
    } catch (e) {
      onNotify(errorText(e));
    } finally {
      setWorking(null);
    }
  };

  /** `code`: a scanned pairing link; otherwise what was pasted. */
  const handleJoin = async (code?: string) => {
    const raw = (code ?? joinInput).trim();
    if (!raw) return;
    setWorking("join");
    try {
      const joined = await api.syncCloudJoin(raw, sync.cloudUrl);
      setInfo(joined);
      setJoinInput("");
      await onPatch({
        cloudEnabled: true,
        ...(joined.cloudUrl ? { cloudUrl: joined.cloudUrl } : {}),
      });
      await onRefreshStatus();
      onSync();
    } catch (e) {
      onNotify(errorText(e));
    } finally {
      setWorking(null);
    }
  };

  const handleLeave = async (deleteRemote: boolean) => {
    const ok = await ask({
      title: deleteRemote ? t("清空云端同步数据？") : t("退出此设备的云同步？"),
      message: deleteRemote
        ? t("将删除云端保存的加密同步数据，并清除本机的配对口令，其他已配对设备也将无法继续同步。本机已有的节目与笔记不会被删除。")
        : t("仅从本机移除配对口令，云端和其他设备的数据保持不变。之后可通过扫码或重新输入口令恢复。"),
      ok: deleteRemote ? t("清空并退出") : t("退出"),
      danger: deleteRemote,
    });
    if (!ok) return;
    setWorking("leave");
    try {
      await api.syncCloudLeave(deleteRemote, sync.cloudUrl);
      setInfo(null);
      await onPatch({ cloudEnabled: false });
      await onRefreshStatus();
      onNotify(deleteRemote ? t("已清空云端数据并退出") : t("已退出此设备的云同步"));
    } catch (e) {
      onNotify(errorText(e));
    } finally {
      setWorking(null);
    }
  };

  const copyCode = async () => {
    if (!info) return;
    try {
      await navigator.clipboard.writeText(info.syncCode);
      setCopied(true);
      onNotify(t("同步口令已复制，请妥善保管"));
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      onNotify(t("复制失败"));
    }
  };

  if (!info && !paired) {
    return (
      <div className="sync-panel-wrap">
        <p className="muted small">
          <ShieldCheck size={13} className="inline-ico" /> {t("无需注册账号。开启后会生成一把只保存在你设备里的加密口令，Windows、Mac 与手机扫码或输入口令即可共享同一同步空间，服务器只存密文。")}
        </p>
        <div className="row-actions">
          <button
            type="button"
            className="btn sm primary"
            disabled={busy || working != null}
            onClick={() => void handleCreate()}
          >
            {working === "create" ? <Loader2 size={13} className="spin" /> : <QrCode size={13} />} {t("开启云同步（生成配对码）")}
          </button>
        </div>
        <div className="sync-join-box">
          <p className="small">{t("电脑上已开启云同步？用手机相机扫电脑上的二维码即可加入，也可以粘贴同步口令")}</p>
          <div className="sync-join-row">
            <input
              {...NO_AUTO}
              value={joinInput}
              onChange={(e) => setJoinInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") void handleJoin(); }}
              placeholder={t("粘贴 SC1-... 同步口令或配对链接")}
            />
            <button
              type="button"
              className="btn sm"
              disabled={!joinInput.trim() || busy || working != null}
              onClick={() => void handleJoin()}
            >
              {working === "join" ? <Loader2 size={13} className="spin" /> : null} {t("加入并同步")}
            </button>
            {IS_ANDROID && (
              <button type="button" className="btn sm" disabled={busy || working != null} onClick={() => setScanning(true)}>
                <ScanLine size={13} /> {t("扫码加入")}
              </button>
            )}
          </div>
          {scanning && (
            <QrScanner
              onClose={() => setScanning(false)}
              onResult={(code) => { setScanning(false); void handleJoin(code); }}
            />
          )}
        </div>
        <SyncSummaryLine summary={lastSummary} />
      </div>
    );
  }

  return (
    <>
      <SettingsSwitch
        label={t("开启端到端加密云同步")}
        value={sync.cloudEnabled}
        onChange={async (cloudEnabled) => {
          await onPatch({ cloudEnabled });
          if (cloudEnabled) onSync();
        }}
      />
      <div className="sync-panel-wrap">
        {info && (
          <div className="sync-cloud-pair">
            <div className="sync-qr-wrap">
              <QrMatrix value={info.qrUri} />
              <span className="small muted">{t("扫码加入")}</span>
            </div>
            <div className="sync-code-box">
              <p className="small">{t("同步口令（相当于你的加密同步密码）")}</p>
              <code className="sync-code-val num">{showCode ? info.syncCode : maskSyncCode(info.syncCode)}</code>
              <div className="row-actions">
                <button type="button" className="btn sm ghost" onClick={() => setShowCode((v) => !v)}>
                  {showCode ? <EyeOff size={13} /> : <Eye size={13} />} {showCode ? t("隐藏") : t("显示")}
                </button>
                <button type="button" className="btn sm" onClick={() => void copyCode()}>
                  {copied ? <Check size={13} /> : <Copy size={13} />} {copied ? t("已复制") : t("复制口令")}
                </button>
              </div>
              <p className="muted small">{t("可在 Windows、Mac 或手机端扫码或粘贴此口令互通；丢失后无法找回旧云端密文，请妥善保存。")}</p>
            </div>
          </div>
        )}
        <SyncSummaryLine summary={lastSummary} />
        <div className="row-actions">
          <button
            type="button"
            className="btn sm primary"
            disabled={busy || working != null}
            onClick={onSync}
          >
            {busy ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />} {t("立即同步")}
          </button>
          <button
            type="button"
            className="btn sm ghost"
            disabled={busy || working != null}
            onClick={() => void handleLeave(false)}
          >
            {t("退出此设备")}
          </button>
          <button
            type="button"
            className="btn sm ghost"
            disabled={busy || working != null}
            onClick={() => void handleLeave(true)}
          >
            <Trash2 size={13} /> {t("清空云端数据")}
          </button>
        </div>
      </div>
    </>
  );
}

function ICloudPanel({
  sync,
  icloud,
  lastSummary,
  busy,
  onPatch,
  onRefreshStatus,
  onSync,
  onNotify,
}: {
  sync: SyncCfg;
  icloud?: ICloudStatus;
  lastSummary?: BackendSyncSummary | null;
  busy: boolean;
  onPatch: (patch: Partial<SyncCfg>) => Promise<void>;
  onRefreshStatus: () => Promise<unknown>;
  onSync: () => void;
  onNotify: (msg: string) => void;
}) {
  const [picking, setPicking] = useState(false);

  const pickFolder = async () => {
    setPicking(true);
    try {
      const next = await api.syncIcloudPickFolder();
      if (next) await onRefreshStatus();
    } catch (e) {
      onNotify(errorText(e));
    } finally {
      setPicking(false);
    }
  };

  const clearFolder = async () => {
    try {
      await api.syncIcloudClearFolder();
      await onRefreshStatus();
    } catch (e) {
      onNotify(errorText(e));
    }
  };

  const isContainer = icloud?.mode === "container";
  const canSync = !!icloud?.available && (isContainer || !!icloud?.configured);

  return (
    <>
      <SettingsSwitch
        label={t("开启 iCloud 云盘同步")}
        value={sync.icloudEnabled}
        onChange={async (icloudEnabled) => {
          await onPatch({ icloudEnabled });
          if (icloudEnabled && canSync) onSync();
        }}
      />
      {icloud && !icloud.available ? (
        <div className="sync-panel-wrap">
          <p className="muted small">
            {t("未检测到 iCloud 云盘，请在系统「设置 › Apple 账号 › iCloud › 云盘」开启「同步此 iPhone」。")}
          </p>
        </div>
      ) : isContainer ? (
        <div className="sync-panel-wrap">
          <p className="muted small">
            {icloud?.hasFile
              ? t("已发现云端同步数据，开启开关或点击「立即同步」即可恢复全部订阅与记录。")
              : t("已连接原生 iCloud 容器（SubCast），开启开关即可自动与 Mac 同步。")}
          </p>
          <SyncSummaryLine summary={lastSummary} />
          <div className="row-actions">
            <button
              type="button"
              className="btn sm primary"
              disabled={busy || !canSync}
              onClick={onSync}
            >
              {busy ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />} {t("立即同步")}
            </button>
          </div>
        </div>
      ) : (
        <>
          <button type="button" className="ios-setting-action" disabled={picking || busy} onClick={() => void pickFolder()}>
            <FolderOpen size={18} />
            <span className="sync-folder-label">
              {icloud?.configured
                ? t("同步文件夹：{name}", { name: icloud.path || t("默认 iCloud 目录") })
                : t("选择 iCloud 同步文件夹…")}
            </span>
            {picking && <Loader2 size={15} className="spin" />}
          </button>
          <div className="sync-panel-wrap">
            <p className="muted small">
              {t("请选择 iCloud 云盘里的「SubCast」文件夹（与桌面版同一个文件夹）即可自动互通。")}
            </p>
            <SyncSummaryLine summary={lastSummary} />
            <div className="row-actions">
              <button
                type="button"
                className="btn sm primary"
                disabled={busy || !canSync}
                onClick={onSync}
              >
                {busy ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />} {t("立即同步")}
              </button>
              {icloud?.mode === "folder" && (
                <button type="button" className="btn ghost sm" disabled={busy || picking} onClick={() => void clearFolder()}>
                  {t("重选文件夹")}
                </button>
              )}
            </div>
          </div>
        </>
      )}
    </>
  );
}

function WebdavPanel({
  sync,
  lastSummary,
  busy,
  onPatch,
  onSync,
}: {
  sync: SyncCfg;
  lastSummary?: BackendSyncSummary | null;
  busy: boolean;
  onPatch: (patch: Partial<SyncCfg>) => Promise<void>;
  onSync: () => void;
}) {
  const urlId = useId();
  const pathId = useId();
  const userId = useId();
  const [urlDraft, setUrlDraft] = useState(sync.webdavUrl);
  const [pathDraft, setPathDraft] = useState(sync.webdavPath || "/SubCast");
  const [userDraft, setUserDraft] = useState(sync.webdavUsername);
  const [password, setPassword] = useState("");
  const [hasPass, setHasPass] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testMsg, setTestMsg] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => setUrlDraft(sync.webdavUrl), [sync.webdavUrl]);
  useEffect(() => setPathDraft(sync.webdavPath || "/SubCast"), [sync.webdavPath]);
  useEffect(() => setUserDraft(sync.webdavUsername), [sync.webdavUsername]);

  useEffect(() => {
    const refresh = () => api.hasApiKey(WEBDAV_ACCOUNT).then(setHasPass).catch(() => setHasPass(false));
    void refresh();
    window.addEventListener("subcast-keys-changed", refresh);
    return () => window.removeEventListener("subcast-keys-changed", refresh);
  }, []);

  const savePass = async () => {
    const trimmed = password.trim();
    await api.setApiKey(WEBDAV_ACCOUNT, trimmed);
    setHasPass(!!trimmed);
    setPassword("");
  };

  const flushWebdav = async (extra?: Partial<SyncCfg>) => {
    const webdavUrl = urlDraft.trim();
    const webdavPath = pathDraft.trim() || "/SubCast";
    const webdavUsername = userDraft.trim();
    const patch: Partial<SyncCfg> = { ...(extra ?? {}) };
    if (webdavUrl !== sync.webdavUrl) patch.webdavUrl = webdavUrl;
    if (webdavPath !== sync.webdavPath) patch.webdavPath = webdavPath;
    if (webdavUsername !== sync.webdavUsername) patch.webdavUsername = webdavUsername;
    if (Object.keys(patch).length > 0) await onPatch(patch);
    let passReady = hasPass;
    if (password.trim()) {
      await savePass();
      passReady = true;
    }
    return { webdavUrl, webdavPath, webdavUsername, passReady };
  };

  const testConn = async () => {
    setTesting(true);
    setTestMsg(null);
    try {
      const { webdavUrl, webdavPath, webdavUsername } = await flushWebdav();
      const msg = await api.syncWebdavTest(webdavUrl, webdavPath, webdavUsername);
      setTestMsg({ ok: true, text: tr(msg) });
    } catch (e) {
      setTestMsg({ ok: false, text: errorText(e) });
    } finally {
      setTesting(false);
    }
  };

  const syncNow = async () => {
    setTestMsg(null);
    await flushWebdav();
    onSync();
  };

  const isJianguoyun = urlDraft.toLowerCase().includes("jianguoyun.com");

  return (
    <>
      <SettingsSwitch
        label={t("开启 WebDAV 同步")}
        value={sync.webdavEnabled}
        onChange={async (webdavEnabled) => {
          const { webdavUrl, webdavUsername, passReady } = await flushWebdav({ webdavEnabled });
          if (webdavEnabled && webdavUrl && webdavUsername && passReady) onSync();
        }}
      />
      <div className="sync-panel-wrap">
        <div className="model-chips">
          {WEBDAV_PRESETS.map((p) => {
            const active = urlDraft.trim() === p.url;
            return (
              <button
                key={p.id}
                type="button"
                className={`chip sm ${active ? "on" : ""}`}
                onClick={() => {
                  setTestMsg(null);
                  setUrlDraft(p.url);
                  void onPatch({ webdavUrl: p.url });
                }}
              >
                {p.id === "jianguoyun" ? t("坚果云") : p.label}
              </button>
            );
          })}
        </div>
        {isJianguoyun && (
          <p className="muted small">{t("坚果云请在网页端「账户信息 › 安全选项」生成第三方应用密码，不要填登录密码。")}</p>
        )}
        <p className="muted small">{t("支持公网 HTTPS 及局域网 NAS / Alist 的 HTTP WebDAV 地址。")}</p>
      </div>
      <label className="ios-setting-field" htmlFor={urlId}>
        <span>{t("服务器地址")}</span>
        <input
          id={urlId}
          type="url"
          value={urlDraft}
          placeholder="https://dav.jianguoyun.com/dav/"
          {...NO_AUTO}
          enterKeyHint="done"
          onChange={(e) => { setUrlDraft(e.target.value); setTestMsg(null); }}
          onBlur={() => { if (urlDraft.trim() !== sync.webdavUrl) void onPatch({ webdavUrl: urlDraft.trim() }); }}
          onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }}
        />
      </label>
      <label className="ios-setting-field" htmlFor={pathId}>
        <span>{t("同步目录")}</span>
        <input
          id={pathId}
          type="text"
          value={pathDraft}
          placeholder="/SubCast"
          {...NO_AUTO}
          enterKeyHint="done"
          onChange={(e) => { setPathDraft(e.target.value); setTestMsg(null); }}
          onBlur={() => {
            const next = pathDraft.trim() || "/SubCast";
            if (next !== sync.webdavPath) void onPatch({ webdavPath: next });
          }}
          onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }}
        />
      </label>
      <label className="ios-setting-field" htmlFor={userId}>
        <span>{t("用户名")}</span>
        <input
          id={userId}
          type="text"
          value={userDraft}
          placeholder={t("邮箱或账号")}
          {...NO_AUTO}
          enterKeyHint="done"
          onChange={(e) => { setUserDraft(e.target.value); setTestMsg(null); }}
          onBlur={() => { if (userDraft.trim() !== sync.webdavUsername) void onPatch({ webdavUsername: userDraft.trim() }); }}
          onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }}
        />
      </label>
      <div className="ios-setting-field">
        <span className="small muted">{t("密码")}</span>
        <KeyRow
          has={hasPass}
          value={password}
          onValue={setPassword}
          placeholder={t("输入密码或应用密码")}
          onSave={savePass}
          onDelete={async () => {
            await api.setApiKey(WEBDAV_ACCOUNT, "");
            setHasPass(false);
          }}
        />
      </div>
      <div className="sync-panel-wrap">
        <SyncSummaryLine summary={lastSummary} />
        <div className="row-actions">
          <button type="button" className="btn sm" disabled={testing || busy} onClick={() => void testConn()}>
            {testing && <Loader2 size={13} className="spin" />} {t("测试连接")}
          </button>
          <button type="button" className="btn sm primary" disabled={busy || testing} onClick={() => void syncNow()}>
            {busy ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />} {t("立即同步")}
          </button>
          {testMsg && <span className={testMsg.ok ? "ok-text small" : "error-text small"}>{testMsg.text}</span>}
        </div>
      </div>
    </>
  );
}
