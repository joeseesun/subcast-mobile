import type { Episode } from "./api";
import { t } from "./i18n";

export interface PlatformLink {
  kind: "xiaoyuzhou" | "youtube" | "web";
  url: string;
  label: string;
  sub: string;
}

const XYZ_EP_RE = /xiaoyuzhoufm\.com\/episode\/([0-9a-f]{24})/i;
const HEX_24_RE = /^(?:upstream:)?([0-9a-f]{24})(?:\.html)?$/i;
const YT_RE = /(?:youtube\.com\/watch\?(?:.*&)?v=|youtu\.be\/)([A-Za-z0-9_-]{11})/;

/** Builds direct links back to original podcast platforms (Xiaoyuzhou, YouTube, or source web page)
 *  so listeners can jump straight into community comments from any episode's `...` menu. */
export function episodePlatformLinks(ep: Episode): PlatformLink[] {
  const out: PlatformLink[] = [];
  const seen = new Set<string>();
  const push = (item: PlatformLink) => {
    if (seen.has(item.url)) return;
    seen.add(item.url);
    out.push(item);
  };

  let xyzId = ep.link?.match(XYZ_EP_RE)?.[1];
  if (!xyzId) {
    const m = ep.guid.trim().match(HEX_24_RE);
    const looksXyz =
      ep.audioUrl?.includes("xyzcdn.net") ||
      ep.cover?.includes("xyzcdn.net") ||
      ep.link?.includes(".qiaomu.ai");
    if (m && looksXyz) xyzId = m[1];
  }
  if (xyzId) {
    push({
      kind: "xiaoyuzhou",
      url: `https://www.xiaoyuzhoufm.com/episode/${xyzId}`,
      label: t("在小宇宙查看评论"),
      sub: t("跳转原节目评论区"),
    });
  }

  const ytId = ep.videoId || ep.link?.match(YT_RE)?.[1];
  if (ytId) {
    push({
      kind: "youtube",
      url: `https://www.youtube.com/watch?v=${ytId}`,
      label: t("在 YouTube 查看评论"),
      sub: t("跳转原视频评论区"),
    });
  }

  if (ep.link && /^https?:\/\//i.test(ep.link)) {
    const isAlreadyXyzOrYt =
      XYZ_EP_RE.test(ep.link) ||
      (!!ytId && YT_RE.test(ep.link));
    if (!isAlreadyXyzOrYt && !seen.has(ep.link)) {
      let host = "";
      try { host = new URL(ep.link).hostname.replace(/^www\./, ""); } catch { host = ""; }
      push({
        kind: "web",
        url: ep.link,
        label: t("在原网页打开"),
        sub: host || ep.link,
      });
    }
  }

  return out;
}
