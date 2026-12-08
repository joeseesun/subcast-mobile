import Innertube, { Constants, Log, Platform } from "youtubei.js/web";
import { BotGuardClient, getChallenge } from "bgutils-js/botguard";
import { WebPoMinter } from "bgutils-js/webpo";
import { buildURL, getHeaders } from "bgutils-js/utils";
import { SabrStream } from "googlevideo/sabr-stream";
import { base64ToU8, buildSabrFormat, EnabledTrackTypes, Logger, LogLevel } from "googlevideo/utils";

const requests = new Map();
const writes = new Map();
let sequence = 0;
let activeCookie;
let youtube;
let minter;
let minterExpires = 0;
let rawPlayer;
let phase = "session";
const cache = new Map();
const agent = navigator.userAgent;
const playerClient = "MWEB";
const requestKey = "O43z0dpjhgX20SCx4KAo";
Log.setLevel(Log.Level.NONE);
Logger.getInstance().setLogLevels(LogLevel.NONE);

function post(message) {
  const payload = { ...message, nonce: window.__subcastNonce };
  if (window.webkit?.messageHandlers?.subcastYouTube) {
    window.webkit.messageHandlers.subcastYouTube.postMessage(payload);
  } else if (window.subcastYouTubeAndroid) {
    window.subcastYouTubeAndroid.postMessage(JSON.stringify(payload));
  }
}

window.__subcastHTTP = (response) => {
  const pending = requests.get(response.id);
  if (!pending) return;
  requests.delete(response.id);
  clearTimeout(pending.timer);
  if (response.error) return pending.reject(new Error(response.error));
  const bytes = Uint8Array.from(atob(response.body), (character) => character.charCodeAt(0));
  pending.resolve(new Response(response.status === 204 ? null : bytes, {
    status: response.status, headers: response.headers,
  }));
};

window.__subcastSaved = (response) => {
  const pending = writes.get(response.id);
  if (!pending) return;
  writes.delete(response.id);
  if (response.error) pending.reject(new Error("YouTube 音频写入失败"));
  else pending.resolve();
};

async function saveAudio(bytes) {
  const id = ++sequence;
  await new Promise((resolve, reject) => {
    writes.set(id, { resolve, reject });
    post({ kind: "audioChunk", id, body: base64(bytes) });
  });
}

function base64(bytes) {
  let text = "";
  for (let offset = 0; offset < bytes.length; offset += 16384) {
    text += String.fromCharCode(...bytes.subarray(offset, offset + 16384));
  }
  return btoa(text);
}

async function nativeFetch(input, init) {
  const request = new Request(input, init);
  const id = ++sequence;
  const body = request.body ? base64(new Uint8Array(await request.arrayBuffer())) : "";
  const response = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      requests.delete(id);
      post({ kind: "cancel", id });
      reject(new Error("网络请求超时"));
    }, 25000);
    requests.set(id, { resolve, reject, timer });
    post({ kind: "fetch", id, url: request.url, method: request.method,
      headers: { ...Object.fromEntries(request.headers), "User-Agent": agent }, body });
  });
  if (new URL(request.url).pathname.endsWith("/player") && response.ok) {
    rawPlayer = await response.clone().json();
    const formats = rawPlayer.streamingData?.adaptiveFormats ?? [];
    const audios = formats.filter((format) => format.mimeType?.startsWith("audio/"));
    post({
      kind: "diagnostic", phase: "player", status: rawPlayer.playabilityStatus?.status ?? "UNKNOWN",
      client: playerClient,
      loggedIn: youtube?.session.logged_in ?? false,
      tracks: rawPlayer.captions?.playerCaptionsTracklistRenderer?.captionTracks?.length ?? 0,
      formats: formats.length, audioFormats: audios.length,
      directAudio: audios.filter((format) => typeof format.url === "string").length,
      cipherAudio: audios.filter((format) => format.signatureCipher || format.cipher).length,
      sabr: Boolean(rawPlayer.streamingData?.serverAbrStreamingUrl),
    });
  }
  return response;
}

Platform.shim.eval = async (data) => new Function(data.output)();
Platform.shim.fetch = nativeFetch;

async function proof() {
  const challenge = await getChallenge({ fetchFunction: nativeFetch, requestKey });
  const interpreter = challenge.interpreterJavascript?.privateDoNotAccessOrElseSafeScriptWrappedValue;
  if (!interpreter) throw new Error("YouTube 验证脚本缺失");
  new Function(interpreter)();
  const botguard = await BotGuardClient.create({
    program: challenge.program, globalName: challenge.globalName, globalObject: globalThis,
  });
  const signals = [];
  const response = await botguard.snapshot({ webPoSignalOutput: signals });
  const integrity = await nativeFetch(buildURL("GenerateIT", true), {
    method: "POST", headers: getHeaders(), body: JSON.stringify([requestKey, response]),
  });
  if (!integrity.ok) throw new Error(`YouTube 来源验证失败（HTTP ${integrity.status}）`);
  const [integrityToken, estimatedTtlSecs, mintRefreshThreshold, websafeFallbackToken] = await integrity.json();
  minterExpires = Date.now() + Math.max(1, estimatedTtlSecs - 300) * 1000;
  return WebPoMinter.create({ integrityToken, estimatedTtlSecs, mintRefreshThreshold, websafeFallbackToken }, signals);
}

async function resolve(videoId, cookieHeader, includeMedia = true) {
  const cached = cache.get(videoId);
  if (cached && cached.expires > Date.now() && (!includeMedia || cached.mediaReady)) return cached.value;
  if (!youtube) {
    phase = "session";
    post({ kind: "diagnostic", phase });
    youtube = await Innertube.create({
      fetch: nativeFetch, cookie: cookieHeader || undefined,
      generate_session_locally: false, user_agent: agent,
    });
  }
  phase = "player";
  rawPlayer = undefined;
  let info;
  if (cached?.expires > Date.now()) {
    info = cached.info;
  } else {
    phase = "attestation";
    post({ kind: "diagnostic", phase });
    if (!minter || Date.now() >= minterExpires) minter = await proof();
    const token = await minter.mintAsWebsafeString(videoId);
    phase = "player";
    info = await youtube.getBasicInfo(videoId, { client: playerClient, po_token: token });
  }
  if (info.playability_status?.status !== "OK") {
    const status = info.playability_status?.status;
    if (status === "LOGIN_REQUIRED") {
      throw new Error(cookieHeader
        ? "YouTube 仍要求登录验证，请重新连接 YouTube 登录会话；若网页也无法播放，请更换代理出口"
        : "YouTube 要求登录验证，请在设置 → 通用 → YouTube 访问中连接 YouTube 登录会话");
    }
    throw new Error(`YouTube 视频不可播放（${status ?? "UNKNOWN"}）`);
  }
  const player = cached?.expires > Date.now() ? cached.value.player : rawPlayer;
  if (!player?.videoDetails) throw new Error("YouTube 视频响应不完整");
  const value = {
    player, agent, audioUrl: null, mp4Url: null,
    sabrAvailable: Boolean(info.streaming_data?.server_abr_streaming_url),
    duration: info.basic_info.duration ?? 0,
  };
  const entry = { value, info, mediaReady: false, expires: Date.now() + 120000 };
  cache.set(videoId, entry);
  if (!includeMedia) return value;
  const audios = (info.streaming_data?.adaptive_formats ?? [])
    .filter((format) => format.mime_type?.startsWith("audio/mp4") && (format.url || format.signature_cipher || format.cipher))
    .sort((first, second) => second.bitrate - first.bitrate);
  const audio = audios.find((format) => format.audio_track?.display_name?.toLowerCase().includes("original"))
    ?? audios.find((format) => !format.audio_track || format.audio_track.audio_is_default) ?? audios[0];
  const video = (info.streaming_data?.formats ?? [])
    .filter((format) => format.mime_type?.startsWith("video/mp4") && format.has_audio && (format.url || format.signature_cipher || format.cipher))
    .sort((first, second) => second.height - first.height)[0];
  const decipher = async (format) => {
    if (!format) return null;
    if (!minter || Date.now() >= minterExpires) minter = await proof();
    const token = await minter.mintAsWebsafeString(videoId);
    const url = new URL(await format.decipher(youtube.session.player));
    url.searchParams.set("pot", token);
    return url.toString();
  };
  phase = "media";
  post({ kind: "diagnostic", phase });
  value.audioUrl = await decipher(audio);
  value.mp4Url = await decipher(video);
  entry.mediaReady = true;
  return value;
}

async function downloadAudio(videoId, cookieHeader) {
  await resolve(videoId, cookieHeader, false);
  const { info } = cache.get(videoId);
  const config = info.player_config?.media_common_config.media_ustreamer_request_config?.video_playback_ustreamer_config;
  const address = info.streaming_data?.server_abr_streaming_url;
  if (!address || !config) throw new Error("YouTube 没有提供可下载的 SABR 音频");
  phase = "sabr";
  post({ kind: "diagnostic", phase });
  const stream = new SabrStream({
    videoId, fetchFunction: nativeFetch,
    serverAbrStreamingUrl: await youtube.session.player.decipher(address),
    videoPlaybackUstreamerConfig: config,
    formats: info.streaming_data.adaptive_formats.map(buildSabrFormat),
    clientInfo: { clientName: 2, clientVersion: Constants.CLIENTS.MWEB.VERSION },
    callbacks: {
      onMintPoToken: async () => {
        if (!minter || Date.now() >= minterExpires) minter = await proof();
        return base64ToU8(await minter.mintAsWebsafeString(videoId));
      },
    },
  });
  const audios = info.streaming_data.adaptive_formats
    .filter((format) => format.mime_type?.startsWith("audio/mp4"))
    .sort((first, second) => second.bitrate - first.bitrate);
  const original = audios.find((format) => format.audio_track?.display_name?.toLowerCase().includes("original"))
    ?? audios.find((format) => !format.audio_track || format.audio_track.audio_is_default) ?? audios[0];
  if (!original) throw new Error("YouTube 没有提供 AAC 音频");
  const { audioStream, selectedFormats } = stream.start({
    enabledTrackTypes: EnabledTrackTypes.AUDIO_ONLY,
    audioFormat: buildSabrFormat(original),
    audioPreferences: { container: "mp4", preferredAudioCodec: "aac", dynamicRangeCompression: false },
    isPostLiveDvr: Boolean(info.basic_info.is_post_live_dvr),
    maxRetries: 0,
    stallDetectionMs: 30000,
  });
  let bytes = 0;
  await audioStream.pipeTo(new WritableStream({
    async write(chunk) {
      const data = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      await saveAudio(data);
      bytes += data.byteLength;
    },
  }));
  const expectedMs = Number(info.basic_info.duration ?? 0) * 1000;
  if (bytes === 0 || (expectedMs > 0 && stream.audioEndTimeMs + 2500 < expectedMs)) {
    throw new Error("YouTube 音频下载不完整");
  }
  return { bytes, durationMs: stream.audioEndTimeMs, expectedMs, mimeType: selectedFormats.audioFormat.mimeType };
}

window.__subcastYouTubeRun = async (command) => {
  try {
    if (activeCookie !== command.cookieHeader) {
      activeCookie = command.cookieHeader;
      youtube = undefined;
      minter = undefined;
      cache.clear();
    }
    let value;
    if (command.action === "caption") {
      phase = "caption";
      const response = await nativeFetch(command.url);
      if (!response.ok) throw new Error(`YouTube 字幕读取失败（HTTP ${response.status}）`);
      value = { body: await response.text() };
    } else if (command.action === "download") {
      value = await downloadAudio(command.videoId, command.cookieHeader);
    } else {
      value = await resolve(command.videoId, command.cookieHeader, command.action !== "info");
    }
    post({ kind: "result", value });
  } catch (error) {
    const status = rawPlayer?.playabilityStatus?.status;
    const description = error instanceof Error ? error.message : "";
    const reason = status && status !== "OK" ? "PLAYER_REJECTED"
      : description.includes("No valid URL to decipher") ? "MISSING_MEDIA_URL"
        : description.includes("No n/sig decipher function extracted") ? "MISSING_SIGNATURE_FUNCTION"
          : description.includes("invalid result from player") ? "SIGNATURE_RESULT_INVALID"
            : description.includes("decipher nsig") ? "NSIG_DECIPHER_FAILED"
              : description.startsWith("网络") ? "NETWORK" : "JAVASCRIPT_FAILURE";
    post({ kind: "diagnostic", phase, reason, errorName: error?.name ?? "Error" });
    const message = error instanceof Error && /^YouTube |^网络请求超时/.test(error.message)
      ? error.message : phase === "player" && status && status !== "OK"
        ? `YouTube 视频不可播放（${status}）`
        : `YouTube 访问失败（${phase} / ${error?.name ?? "Error"}），请导出诊断日志`;
    post({ kind: "error", message });
  }
};
