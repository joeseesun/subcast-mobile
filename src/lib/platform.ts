import { IS_ANDROID } from "./i18n";

export const IS_IOS = typeof navigator !== "undefined"
  && (/iPhone|iPad|iPod/.test(navigator.userAgent)
    || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1));

export const CAN_EXPORT_PDF = IS_IOS || IS_ANDROID;
