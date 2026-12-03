/**
 * [INPUT]: depends on jsQR (pure-JS QR decoding), getUserMedia (wry turns the camera request into Android's runtime
 *          permission; AndroidManifest declares CAMERA), t from ../lib/i18n
 * [OUTPUT]: exports QrScanner, a full-screen camera layer that reports the first sync pairing code it sees
 * [POS]: the Android way into Cloud Sync pairing (SyncSettings CloudPanel). iOS needs none: its camera opens the
 *        desktop's subcast://sync link in the app (App.tsx). Decoding runs in JS, so phones without Google Play
 *        services scan too.
 * [PROTOCOL]: Update this header on change, then check CLAUDE.md
 */
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import jsQR from "jsqr";
import { X } from "lucide-react";
import { t } from "../lib/i18n";

/** What the desktop shows: a pairing link, or the bare sync code. Any other QR code is ignored. */
const isPairing = (s: string) => /^subcast:\/\/sync\?/i.test(s) || /^SC1-/i.test(s);
/** Frames are scaled to this width before decoding: enough for a QR code on a screen, cheap on a phone. */
const DECODE_WIDTH = 640;
const EVERY_MS = 150;

export function QrScanner({ onResult, onClose }: { onResult: (code: string) => void; onClose: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const report = useRef(onResult);
  report.current = onResult;
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let stream: MediaStream | null = null;
    let timer = 0;
    let dead = false;
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    const tick = () => {
      if (dead) return;
      const v = video.current;
      if (v && ctx && v.readyState >= 2 && v.videoWidth > 0) {
        const scale = Math.min(1, DECODE_WIDTH / v.videoWidth);
        const w = Math.round(v.videoWidth * scale);
        const h = Math.round(v.videoHeight * scale);
        canvas.width = w;
        canvas.height = h;
        ctx.drawImage(v, 0, 0, w, h);
        const code = jsQR(ctx.getImageData(0, 0, w, h).data, w, h, { inversionAttempts: "dontInvert" });
        const text = code?.data?.trim();
        if (text && isPairing(text)) {
          report.current(text);
          return;
        }
      }
      timer = window.setTimeout(tick, EVERY_MS);
    };
    if (!navigator.mediaDevices?.getUserMedia) {
      setError(t("这台设备不能打开相机，请粘贴同步口令"));
      return;
    }
    navigator.mediaDevices
      .getUserMedia({ video: { facingMode: "environment" }, audio: false })
      .then((s) => {
        if (dead) { s.getTracks().forEach((tr) => tr.stop()); return; }
        stream = s;
        const v = video.current;
        if (!v) return;
        v.srcObject = s;
        void v.play().catch(() => {});
        tick();
      })
      .catch(() => setError(t("没能打开相机。请在系统设置里允许 SubCast 使用相机，或粘贴同步口令")));
    return () => {
      dead = true;
      window.clearTimeout(timer);
      stream?.getTracks().forEach((tr) => tr.stop());
    };
  }, []);

  return createPortal(
    <div className="qr-scan" role="dialog" aria-modal="true" aria-label={t("扫码加入云同步")}>
      <video ref={video} className="qr-scan-video" playsInline muted />
      <div className="qr-scan-frame" aria-hidden="true" />
      <p className="qr-scan-hint">{error ?? t("对准电脑上「云同步」里的二维码")}</p>
      <button type="button" className="qr-scan-close" aria-label={t("关闭")} onClick={onClose}>
        <X size={22} />
      </button>
    </div>,
    document.body,
  );
}
