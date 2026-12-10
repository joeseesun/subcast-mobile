//! YouTube captions and streams: full mobile builds share the WebView session and web player proof
//! (with InnerTube mobile client fallback); store and desktop builds use InnerTube mobile clients.
use crate::model::Segment;
use crate::net;
use crate::transcript;
use anyhow::{anyhow, Result};
use futures_util::StreamExt;
use regex::Regex;
use serde_json::{json, Value};

/// Overrides from the remote config (`youtubeClients`), so a YouTube change can be answered without a release.
static REMOTE_CLIENTS: std::sync::RwLock<Vec<(String, String, Option<u32>)>> = std::sync::RwLock::new(Vec::new());

/// `[{"name": "ANDROID", "version": "20.10.38", "sdk": 34}, …]`; ignored when empty or malformed.
pub fn set_clients(v: &Value) {
    let list: Vec<(String, String, Option<u32>)> = v.as_array().into_iter().flatten().filter_map(|c| {
        Some((c["name"].as_str()?.to_string(), c["version"].as_str()?.to_string(), c["sdk"].as_u64().map(|n| n as u32)))
    }).collect();
    if !list.is_empty() { *REMOTE_CLIENTS.write().unwrap() = list; }
}

fn clients() -> Vec<(String, String, Option<u32>)> {
    let remote = REMOTE_CLIENTS.read().unwrap().clone();
    if !remote.is_empty() { return remote; }
    CLIENTS.iter().map(|(n, v, s)| (n.to_string(), v.to_string(), *s)).collect()
}

const CLIENTS: &[(&str, &str, Option<u32>)] = &[
    ("ANDROID", "20.10.38", Some(34)),
    ("IOS", "20.10.3", None),
    ("ANDROID_VR", "1.60.19", Some(32)),
];

pub async fn lookup<T>(future: impl std::future::Future<Output = Result<T>>, seconds: u64) -> Result<T> {
    #[cfg(all(any(target_os = "ios", target_os = "android"), not(feature = "store")))]
    {
        let _ = seconds;
        future.await
    }
    #[cfg(not(all(any(target_os = "ios", target_os = "android"), not(feature = "store"))))]
    {
        tokio::time::timeout(std::time::Duration::from_secs(seconds), future).await
            .map_err(|_| anyhow!("YouTube 访问超时，请检查网络或代理"))?
    }
}

fn client_headers(name: &str, version: &str) -> Option<(&'static str, String)> {
    match name {
        "ANDROID" => Some(("3", format!("com.google.android.youtube/{version} (Linux; U; Android 14) gzip"))),
        "IOS" => Some(("5", format!("com.google.ios.youtube/{version} (iPhone16,2; U; CPU iOS 17_5_1 like Mac OS X;)"))),
        "ANDROID_VR" => Some(("28", format!("com.google.android.apps.youtube.vr.oculus/{version} (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip"))),
        _ => None,
    }
}

#[derive(Clone, Debug)]
pub struct Track {
    pub base_url: String,
    video_id: String,
    client_name: String,
    agent: String,
    pub language: String,
    pub auto: bool,
}

pub struct VideoInfo {
    pub title: String,
    pub author: String,
    pub duration: Option<f64>,
    pub description: String,
    pub tracks: Vec<Track>,
    /// The spoken language, when YouTube marks one audio track as the original (videos with dubbed audio).
    pub original_language: Option<String>,
    pub channel_id: Option<String>,
    /// Channel/uploader URL (e.g. from oEmbed `author_url`), used to resolve channel RSS when `channel_id` is absent.
    pub author_url: Option<String>,
}

#[derive(serde::Deserialize)]
pub struct VideoAuthor {
    pub title: String,
    pub author_name: String,
    pub author_url: String,
}

pub async fn video_author(video_id: &str) -> Result<VideoAuthor> {
    let metadata = net::client().get("https://www.youtube.com/oembed")
        .query(&[("url", format!("https://www.youtube.com/watch?v={video_id}")), ("format", "json".into())])
        .timeout(std::time::Duration::from_secs(8)).send().await?.error_for_status()?;
    Ok(metadata.json().await?)
}

fn original_language(player: &Value) -> Option<String> {
    let mut found = std::collections::BTreeSet::new();
    for key in ["formats", "adaptiveFormats"] {
        for f in player["streamingData"][key].as_array().into_iter().flatten() {
            let a = &f["audioTrack"];
            if a["displayName"].as_str().is_some_and(|n| n.to_lowercase().contains("original")) {
                if let Some(id) = a["id"].as_str() { found.insert(base(id.split('.').next().unwrap_or(id))); }
            }
        }
    }
    (found.len() == 1).then(|| found.into_iter().next().unwrap())
}

fn base(lang: &str) -> String { lang.split(['-', '_']).next().unwrap_or(lang).to_lowercase() }

fn tracks_of(player: &Value, video_id: &str, client_name: &str, agent: &str) -> Vec<Track> {
    player["captions"]["playerCaptionsTracklistRenderer"]["captionTracks"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|t| {
            let url = t["baseUrl"].as_str()?;
            // Token-gated tracks need the web player's proof; skip them unless fetched via WEB_SESSION.
            if url.contains("exp=xpe") && client_name != "WEB_SESSION" { return None; }
            Some(Track { video_id: video_id.into(), client_name: client_name.into(), agent: agent.into(), base_url: url.to_string(), language: t["languageCode"].as_str().unwrap_or("und").to_string(), auto: t["kind"].as_str() == Some("asr") })
        })
        .collect()
}

fn video_info_from_player(player: &Value, video_id: &str, client_name: &str, agent: &str) -> VideoInfo {
    let d = &player["videoDetails"];
    VideoInfo {
        title: d["title"].as_str().unwrap_or("").to_string(),
        author: d["author"].as_str().unwrap_or("").to_string(),
        duration: d["lengthSeconds"].as_str().and_then(|s| s.parse().ok()),
        description: d["shortDescription"].as_str().unwrap_or("").to_string(),
        tracks: tracks_of(player, video_id, client_name, agent),
        original_language: original_language(player),
        channel_id: d["channelId"].as_str().filter(|id| crate::feeds::is_youtube_channel_id(id)).map(String::from),
        author_url: None,
    }
}

pub fn playability_error(player: &Value) -> Option<anyhow::Error> {
    let ps = &player["playabilityStatus"];
    let status = ps["status"].as_str().unwrap_or("");
    let reason = ps["reason"].as_str().unwrap_or("").trim();
    if status == "OK" || (status.is_empty() && reason.is_empty()) {
        return None;
    }
    let rl = reason.to_lowercase();
    if status == "LOGIN_REQUIRED" || rl.contains("sign in") || (rl.contains("confirm") && rl.contains("bot")) {
        return Some(anyhow!("YouTube 要求验证登录（当前代理节点可能受限，请切换节点后重试）"));
    }
    if status == "ERROR" || rl.contains("unavailable") || rl.contains("private") || rl.contains("removed") || rl.contains("terminated") {
        return Some(anyhow!("该视频不可用、已删除或设为私密"));
    }
    if !reason.is_empty() {
        return Some(anyhow!("YouTube 无法访问该视频：{reason}"));
    }
    None
}

fn extract_json_object_after<'a>(html: &'a str, marker: &str) -> Option<&'a str> {
    let pos = html.find(marker)?;
    let rest = &html[pos + marker.len()..];
    let start = rest.find('{')?;
    let bytes = rest.as_bytes();
    let mut depth = 0usize;
    let mut in_str = false;
    let mut escape = false;
    for (idx, &b) in bytes.iter().enumerate().skip(start) {
        if in_str {
            if escape {
                escape = false;
            } else if b == b'\\' {
                escape = true;
            } else if b == b'"' {
                in_str = false;
            }
            continue;
        }
        match b {
            b'"' => in_str = true,
            b'{' => depth += 1,
            b'}' => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return rest.get(start..=idx);
                }
            }
            _ => {}
        }
    }
    None
}

fn parse_iso_duration(s: &str) -> Option<f64> {
    let c = Regex::new(r"^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$").ok()?.captures(s.trim())?;
    let h: f64 = c.get(1).and_then(|m| m.as_str().parse().ok()).unwrap_or(0.0);
    let m: f64 = c.get(2).and_then(|m| m.as_str().parse().ok()).unwrap_or(0.0);
    let sec: f64 = c.get(3).and_then(|m| m.as_str().parse().ok()).unwrap_or(0.0);
    let total = h * 3600.0 + m * 60.0 + sec;
    (total > 0.0).then_some(total)
}

fn meta_content(html: &str, attr: &str, name: &str) -> Option<String> {
    let pat = format!(r#"<(?:meta|link)\b[^>]*\b{attr}=["']{name}["'][^>]*\bcontent=["']([^"']+)["']"#, name = regex::escape(name));
    let rev = format!(r#"<(?:meta|link)\b[^>]*\bcontent=["']([^"']+)["'][^>]*\b{attr}=["']{name}["']"#, name = regex::escape(name));
    Regex::new(&pat).ok()?.captures(html)
        .or_else(|| Regex::new(&rev).ok()?.captures(html))
        .map(|c| transcript::decode_entities(&c[1]).trim().to_string())
        .filter(|s| !s.is_empty())
}

const WEB_UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

pub fn parse_watch_html(html: &str, video_id: &str) -> Option<VideoInfo> {
    if let Some(json_str) = extract_json_object_after(html, "ytInitialPlayerResponse") {
        if let Ok(player) = serde_json::from_str::<Value>(json_str) {
            let info = video_info_from_player(&player, video_id, "WEB", WEB_UA);
            if !info.title.trim().is_empty() {
                return Some(info);
            }
        }
    }
    let title = meta_content(html, "name", "title")
        .or_else(|| meta_content(html, "property", "og:title"))?;
    let channel_id = meta_content(html, "itemprop", "channelId")
        .or_else(|| {
            Regex::new(r#""channelId"\s*:\s*"(UC[A-Za-z0-9_-]{22})""#)
                .ok()?
                .captures(html)
                .map(|c| c[1].to_string())
        });
    let author = meta_content(html, "itemprop", "name").unwrap_or_default();
    let duration = meta_content(html, "itemprop", "duration").and_then(|d| parse_iso_duration(&d));
    let description = meta_content(html, "name", "description").unwrap_or_default();
    Some(VideoInfo {
        title,
        author,
        duration,
        description,
        tracks: vec![],
        original_language: None,
        channel_id,
        author_url: None,
    })
}

pub fn parse_oembed(v: &Value) -> Option<VideoInfo> {
    let title = v["title"].as_str()?.trim().to_string();
    if title.is_empty() {
        return None;
    }
    let author = v["author_name"].as_str().unwrap_or("").trim().to_string();
    let author_url = v["author_url"].as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    Some(VideoInfo {
        title,
        author,
        duration: None,
        description: String::new(),
        tracks: vec![],
        original_language: None,
        channel_id: None,
        author_url,
    })
}

pub async fn video_info(video_id: &str) -> Result<VideoInfo> {
    #[cfg(all(any(target_os = "ios", target_os = "android"), not(feature = "store")))]
    {
        match crate::youtube_session::info(video_id).await {
            Ok(response) => {
                let info = video_info_from_player(&response["player"], video_id, "WEB_SESSION", response["agent"].as_str().unwrap_or(net::UA));
                if !info.tracks.is_empty() || !info.title.is_empty() {
                    return Ok(info);
                }
            }
            Err(session_err) => {
                let mut list = clients();
                list.sort_by_key(|(name, _, _)| name != "IOS");
                if let Ok(info) = video_info_from(video_id, list, true).await {
                    return Ok(info);
                }
                return Err(session_err);
            }
        }
    }
    let mut list = clients();
    list.sort_by_key(|(name, _, _)| name != "IOS");
    video_info_from(video_id, list, true).await
}

async fn video_info_from(video_id: &str, list: Vec<(String, String, Option<u32>)>, with_web_fallback: bool) -> Result<VideoInfo> {
    let mut last_err = anyhow!("YouTube 没有返回视频信息");
    let mut playability_err: Option<anyhow::Error> = None;
    let mut fallback: Option<VideoInfo> = None;
    for (name, version, sdk) in list {
        let mut client = json!({ "clientName": name, "clientVersion": version, "hl": "en" });
        if let Some(sdk) = sdk { client["androidSdkVersion"] = json!(sdk); }
        let agent = ua_for(&name, &version, sdk);
        if name == "IOS" { client["deviceModel"] = json!("iPhone16,2"); }
        let body = json!({ "context": { "client": client }, "videoId": video_id, "contentCheckOk": true, "racyCheckOk": true });
        let mut req = net::client().post("https://www.youtube.com/youtubei/v1/player?prettyPrint=false");
        if let Some((cid, ua)) = client_headers(&name, &version) {
            req = req
                .header("X-YouTube-Client-Name", cid)
                .header("X-YouTube-Client-Version", &version)
                .header("User-Agent", ua);
        } else {
            req = req.header("User-Agent", &agent);
        }
        let res = req.timeout(std::time::Duration::from_secs(8)).json(&body).send().await;
        let player: Value = match res {
            Ok(r) if r.status().is_success() => match r.json().await { Ok(v) => v, Err(e) => { last_err = e.into(); continue; } },
            Ok(r) => { last_err = anyhow!("YouTube {}", r.status()); continue; }
            Err(e) => { last_err = anyhow!("连不上 YouTube（国内需要设置代理）：{e}"); continue; }
        };
        if playability_err.is_none() {
            playability_err = playability_error(&player);
        }
        let info = video_info_from_player(&player, video_id, &name, &agent);
        if !info.tracks.is_empty() { return Ok(info); }
        if fallback.is_none() && !info.title.is_empty() { fallback = Some(info); }
        if player["videoDetails"]["isLive"].as_bool() == Some(true) { break; }
    }
    if with_web_fallback {
        if fallback.as_ref().is_none_or(|f| f.tracks.is_empty()) {
            if let Ok(r) = net::client()
                .get(format!("https://www.youtube.com/watch?v={video_id}&hl=en"))
                .header("User-Agent", WEB_UA)
                .timeout(std::time::Duration::from_secs(8))
                .send()
                .await
            {
                if r.status().is_success() {
                    if let Ok(html) = r.text().await {
                        if let Some(info) = parse_watch_html(&html, video_id) {
                            if !info.tracks.is_empty() {
                                return Ok(info);
                            }
                            if fallback.is_none() {
                                fallback = Some(info);
                            }
                        }
                    }
                }
            }
        }
        if let Some(info) = fallback {
            return Ok(info);
        }
        if let Ok(r) = net::client()
            .get(format!("https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v={video_id}&format=json"))
            .timeout(std::time::Duration::from_secs(8))
            .send()
            .await
        {
            if r.status().is_success() {
                if let Ok(v) = r.json::<Value>().await {
                    if let Some(info) = parse_oembed(&v) {
                        return Ok(info);
                    }
                }
            }
        }
    }
    fallback.ok_or_else(|| playability_err.unwrap_or(last_err))
}

/// Direct media addresses from InnerTube, for phones (no yt-dlp): an HLS manifest (iOS client), a muxed MP4 and the
/// best audio-only stream. `ua` is the client the addresses were issued to; googlevideo wants the same User-Agent.
#[derive(Default, Clone, Debug)]
pub struct Streams { pub hls: Option<String>, pub mp4: Option<String>, pub audio: Option<String>, pub ua: String }

fn ua_for(name: &str, version: &str, sdk: Option<u32>) -> String {
    match name {
        "IOS" => format!("com.google.ios.youtube/{version} (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)"),
        "ANDROID_VR" => format!("com.google.android.apps.youtube.vr.oculus/{version} (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip"),
        _ => format!("com.google.android.youtube/{version} (Linux; U; Android 14; en_US; sdk {}) gzip", sdk.unwrap_or(34)),
    }
}

#[derive(Clone, Copy)]
pub enum StreamUse { Audio, Video, Hls, Mp4 }

impl StreamUse {
    fn accepts(self, streams: &Streams) -> bool {
        match self {
            Self::Audio => streams.audio.is_some(),
            Self::Video => streams.hls.is_some() || streams.mp4.is_some(),
            Self::Hls => streams.hls.is_some(),
            Self::Mp4 => streams.mp4.is_some(),
        }
    }
}

/// Verifies that an audio URL serves full/open-range playback rather than YouTube's 1 MiB PO-token wall
/// (which returns 206 for tiny prefix probes like `bytes=0-1`, but 403 for `HEAD`, full `GET`, or `Range: bytes=0-`).
pub async fn audio_url_playable(url: &str, ua: &str) -> bool {
    let apply = |mut req: reqwest::RequestBuilder| {
        req = req.header("Accept-Encoding", "identity");
        if !ua.trim().is_empty() {
            req = req.header("User-Agent", ua);
        }
        req
    };
    let is_media = |r: &reqwest::Response| {
        let ct = r
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();
        !ct.starts_with("text/")
    };
    let wait = std::time::Duration::from_secs(6);
    match tokio::time::timeout(wait, apply(net::client().head(url)).send()).await {
        Ok(Ok(r)) if r.status().is_success() => return is_media(&r),
        Ok(Ok(r)) if matches!(r.status().as_u16(), 405 | 501) => {}
        _ => return false,
    }
    matches!(
        tokio::time::timeout(wait, apply(net::client().get(url).header("Range", "bytes=0-")).send()).await,
        Ok(Ok(r)) if r.status().is_success() && is_media(&r)
    )
}

pub async fn streams(video_id: &str, purpose: StreamUse) -> Result<Streams> {
    #[cfg(all(any(target_os = "ios", target_os = "android"), not(feature = "store")))]
    {
        if !matches!(purpose, StreamUse::Hls) {
            if let Ok(resolved) = crate::youtube_session::resolve(video_id).await {
                let ua = resolved["agent"].as_str().unwrap_or(net::UA).to_string();
                let mp4 = resolved["mp4Url"].as_str().map(str::to_string);
                let mut audio = resolved["audioUrl"].as_str().map(str::to_string);
                if matches!(purpose, StreamUse::Audio) {
                    if let Some(ref a) = audio {
                        if !audio_url_playable(a, &ua).await {
                            audio = None;
                        }
                    }
                    if audio.is_none() {
                        if let Some(ref m) = mp4 {
                            if audio_url_playable(m, &ua).await {
                                audio = Some(m.clone());
                            }
                        }
                    }
                }
                let out = Streams { hls: None, mp4, audio, ua };
                if purpose.accepts(&out) {
                    return Ok(out);
                }
            }
        }
    }
    use futures_util::{stream, StreamExt};
    let mut list = clients();
    if matches!(purpose, StreamUse::Mp4) {
        list.sort_by_key(|(name, _, _)| name != "ANDROID");
    } else {
        list.sort_by_key(|(name, _, _)| name != "IOS");
    }
    // Give the HLS client a head start. A slow or audio-only response must not block the muxed client.
    let requests = stream::iter(list.into_iter().enumerate()).map(|(index, (name, version, sdk))| async move {
        if index == 1 && !matches!(purpose, StreamUse::Audio) {
            tokio::time::sleep(std::time::Duration::from_millis(180)).await;
        }
        resolve_stream(video_id, purpose, name, version, sdk).await
    });
    let mut results = requests.buffer_unordered(if matches!(purpose, StreamUse::Audio) { 1 } else { 2 });
    let mut last_err = anyhow!("YouTube 没有返回可播放的地址");
    while let Some(result) = results.next().await {
        match result { Ok(streams) => return Ok(streams), Err(err) => last_err = err }
    }
    Err(last_err)
}

async fn resolve_stream(video_id: &str, purpose: StreamUse, name: String, version: String, sdk: Option<u32>) -> Result<Streams> {
    let mut client = json!({ "clientName": name, "clientVersion": version, "hl": "en" });
    if let Some(sdk) = sdk { client["androidSdkVersion"] = json!(sdk); }
    if name == "IOS" { client["deviceModel"] = json!("iPhone16,2"); }
    let ua = ua_for(&name, &version, sdk);
    let body = json!({ "context": { "client": client }, "videoId": video_id, "contentCheckOk": true, "racyCheckOk": true });
    let mut req = net::client().post("https://www.youtube.com/youtubei/v1/player?prettyPrint=false")
        .header("User-Agent", &ua);
    if let Some((cid, _)) = client_headers(&name, &version) {
        req = req.header("X-YouTube-Client-Name", cid).header("X-YouTube-Client-Version", &version);
    }
    let response = req.json(&body).send().await
        .map_err(net::describe)?.error_for_status()?;
    let player: Value = response.json().await?;
    let status = player["playabilityStatus"]["status"].as_str().unwrap_or("");
    if status != "OK" {
        return Err(anyhow!("YouTube 不让播放这个视频（{}）", player["playabilityStatus"]["reason"].as_str().unwrap_or(status)));
    }
    if matches!(purpose, StreamUse::Audio) && player["videoDetails"]["isLive"].as_bool() == Some(true) {
        return Err(anyhow!("直播视频暂不支持下载音频转写"));
    }
    let sd = &player["streamingData"];
    let url_of = |f: &Value| f["url"].as_str().map(str::to_string);
    let mp4 = sd["formats"].as_array().into_iter().flatten()
        .filter(|f| f["mimeType"].as_str().is_some_and(|m| m.starts_with("video/mp4")) && f["url"].is_string())
        .max_by_key(|f| f["height"].as_u64().unwrap_or(0)).and_then(url_of);
    let audios: Vec<&Value> = sd["adaptiveFormats"].as_array().into_iter().flatten()
        .filter(|f| f["mimeType"].as_str().is_some_and(|m| m.starts_with("audio/mp4")) && f["url"].is_string()).collect();
    // The original-language track when the video has dubs; the highest bitrate otherwise.
    let original = audios.iter().filter(|f| f["audioTrack"]["displayName"].as_str().is_some_and(|n| n.to_lowercase().contains("original"))).max_by_key(|f| f["bitrate"].as_u64().unwrap_or(0));
    let mut audio = original.or_else(|| audios.iter().filter(|f| f["audioTrack"].is_null() || f["audioTrack"]["audioIsDefault"].as_bool() == Some(true)).max_by_key(|f| f["bitrate"].as_u64().unwrap_or(0)))
        .or_else(|| audios.iter().max_by_key(|f| f["bitrate"].as_u64().unwrap_or(0))).and_then(|f| url_of(f));
    if matches!(purpose, StreamUse::Audio) {
        if let Some(ref a) = audio {
            if !audio_url_playable(a, &ua).await {
                audio = None;
            }
        }
        if audio.is_none() {
            if let Some(ref m) = mp4 {
                if audio_url_playable(m, &ua).await {
                    audio = Some(m.clone());
                }
            }
        }
    }
    let out = Streams { hls: sd["hlsManifestUrl"].as_str().map(str::to_string), mp4, audio, ua };
    if purpose.accepts(&out) { return Ok(out); }
    Err(anyhow!("YouTube 没有给出可直接播放的地址"))
}

#[cfg_attr(not(all(any(target_os = "ios", target_os = "android"), not(feature = "store"))), allow(unused_mut))]
pub async fn download_audio(
    video_id: &str,
    dest: &std::path::Path,
    cancel: &std::sync::atomic::AtomicBool,
    mut progress: impl FnMut(u64, Option<u64>),
) -> Result<()> {
    #[cfg(all(any(target_os = "ios", target_os = "android"), not(feature = "store")))]
    {
        match crate::youtube_session::download_audio(video_id, dest, cancel, &mut progress).await {
            Ok(()) => return Ok(()),
            Err(err) if cancel.load(std::sync::atomic::Ordering::Relaxed) => return Err(err),
            Err(session_err) => {
                if let Ok(s) = streams(video_id, StreamUse::Audio).await {
                    if let Some(url) = s.audio {
                        if download_stream(&url, &s.ua, dest, cancel, &mut progress).await.is_ok() {
                            return Ok(());
                        }
                    }
                }
                return Err(session_err);
            }
        }
    }
    #[cfg(not(all(any(target_os = "ios", target_os = "android"), not(feature = "store"))))]
    {
        let s = streams(video_id, StreamUse::Audio).await?;
        let url = s.audio.ok_or_else(|| anyhow!("YouTube 没有给出这个视频的音频地址"))?;
        download_stream(&url, &s.ua, dest, cancel, progress).await
    }
}

/// Downloads a googlevideo stream in 8 MB ranges (a single request is throttled to real-time speed).
pub async fn download_stream(url: &str, ua: &str, dest: &std::path::Path, cancel: &std::sync::atomic::AtomicBool, mut progress: impl FnMut(u64, Option<u64>)) -> Result<()> {
    use tokio::io::AsyncWriteExt;
    const STEP: u64 = 8 * 1024 * 1024;
    let total: Option<u64> = url.split_once("clen=").and_then(|(_, t)| t.split('&').next()?.parse().ok());
    let mut file = tokio::fs::File::create(dest).await?;
    let mut got = 0u64;
    loop {
        if cancel.load(std::sync::atomic::Ordering::Relaxed) { return Err(anyhow!("已取消")); }
        let end = got + STEP - 1;
        let r = net::client().get(format!("{url}&range={got}-{end}")).header("User-Agent", ua).send().await?;
        if !r.status().is_success() { return Err(anyhow!("下载 YouTube 音频失败（{}）", r.status().as_u16())); }
        let bytes = r.bytes().await?;
        if bytes.is_empty() { break; }
        file.write_all(&bytes).await?;
        got += bytes.len() as u64;
        progress(got, total);
        if (bytes.len() as u64) < STEP || total.is_some_and(|t| got >= t) { break; }
    }
    file.flush().await?;
    if got == 0 { return Err(anyhow!("YouTube 音频是空的")); }
    Ok(())
}

fn is_zh_hans(lang: &str) -> bool {
    matches!(lang.to_ascii_lowercase().replace('_', "-").as_str(), "zh-hans" | "zh-cn" | "zh-sg" | "zh")
}

fn is_zh_hant(lang: &str) -> bool {
    matches!(lang.to_ascii_lowercase().replace('_', "-").as_str(), "zh-hant" | "zh-tw" | "zh-hk" | "zh-mo")
}

fn matches_zh_pref(lang: &str, preferred_zh: &str) -> bool {
    if preferred_zh == "zh-TW" {
        is_zh_hant(lang)
    } else {
        is_zh_hans(lang)
    }
}

/// The track to show: a human-made one in the spoken language, else the auto track in that language.
/// Videos with dubbed audio carry one auto track per dub, so the spoken language comes from the audio track
/// YouTube marks "original"; with a single auto track, that track's language is the spoken one.
/// With no audio-track or single-auto-track evidence, the spoken language is guessed from `hint` (the title's
/// script, see `script_hint`): a Chinese show that also uploads English subtitles must not open in English.
pub fn choose<'a>(tracks: &'a [Track], original: Option<&str>, hint: Option<&str>, preferred_zh: &str) -> Option<&'a Track> {
    let autos: Vec<&Track> = tracks.iter().filter(|t| t.auto).collect();
    let spoken = original.map(base).or_else(|| (autos.len() == 1).then(|| base(&autos[0].language))).or_else(|| hint.map(base));
    if let Some(sp) = &spoken {
        if sp == "zh" {
            if let Some(t) = tracks.iter().find(|t| !t.auto && matches_zh_pref(&t.language, preferred_zh)) { return Some(t); }
        }
        if let Some(t) = tracks.iter().find(|t| !t.auto && &base(&t.language) == sp) { return Some(t); }
        if sp == "zh" {
            if let Some(t) = autos.iter().find(|t| matches_zh_pref(&t.language, preferred_zh)) { return Some(t); }
        }
        if let Some(t) = autos.iter().find(|t| &base(&t.language) == sp) { return Some(t); }
    }
    tracks.iter().find(|t| !t.auto && base(&t.language) == "en")
        .or_else(|| autos.iter().copied().find(|t| base(&t.language) == "en"))
        .or_else(|| tracks.iter().find(|t| !t.auto))
        .or_else(|| tracks.first())
}

/// The language a title is most likely spoken in, from its script: kana means Japanese, hangul Korean, and
/// Han characters (without kana) Chinese. None for Latin and other scripts, which say little on their own.
pub fn script_hint(title: &str) -> Option<&'static str> {
    let has = |lo: char, hi: char| title.chars().any(|c| (lo..=hi).contains(&c));
    if has('\u{3040}', '\u{30ff}') { Some("ja") }
    else if has('\u{ac00}', '\u{d7af}') { Some("ko") }
    else if title.chars().filter(|c| ('\u{4e00}'..='\u{9fff}').contains(c)).count() >= 2 { Some("zh") }
    else { None }
}

/// The publisher's own Chinese subtitles matching `preferred_zh` ("zh-CN" or "zh-TW"), when the video is in
/// another language and has them: better than machine translation, so they become the Chinese line of the
/// bilingual view. Never cross-matches Simplified and Traditional tracks.
pub fn official_chinese<'a>(tracks: &'a [Track], spoken: &str, preferred_zh: &str) -> Option<&'a Track> {
    if base(spoken) == "zh" { return None; }
    let zh: Vec<&Track> = tracks.iter().filter(|t| !t.auto && base(&t.language) == "zh").collect();
    if preferred_zh == "zh-TW" {
        zh.into_iter().find(|t| is_zh_hant(&t.language))
    } else {
        zh.into_iter().find(|t| is_zh_hans(&t.language))
    }
}

/// Puts each line of another track under the original segment its midpoint falls in. None for segments
/// nothing lands in; the caller decides whether the coverage is good enough to use.
pub fn align(orig: &[Segment], other: &[Segment]) -> Vec<Option<String>> {
    let mut out: Vec<Option<String>> = vec![None; orig.len()];
    for s in other {
        let mid = (s.start + s.end) / 2.0;
        let i = orig.partition_point(|o| o.start <= mid).saturating_sub(1);
        if orig.is_empty() || mid > orig[i].end + 2.0 { continue; }
        let text = s.text.trim();
        if text.is_empty() { continue; }
        match &mut out[i] { Some(prev) => prev.push_str(text), slot => *slot = Some(text.to_string()) }
    }
    out
}

pub async fn fetch_track(track: &Track) -> Result<Vec<Segment>> {
    if let Ok(lines) = read_track(track).await { return Ok(lines); }
    // Listing a language does not guarantee its body is available from that client.
    // Ask for a fresh published track, retaining the language and manual/automatic choice.
    for client in clients().into_iter().filter(|(name, _, _)| name != &track.client_name) {
        if let Ok(info) = video_info_from(&track.video_id, vec![client], false).await {
            if let Some(other) = info.tracks.iter().find(|t| t.language == track.language && t.auto == track.auto) {
                if let Ok(lines) = read_track(other).await { return Ok(lines); }
            }
        }
    }
    Err(anyhow!("字幕下载失败"))
}

fn parse_hls_vtt_playlist(playlist_url: &str, body: &str) -> Vec<(f64, String)> {
    let base = reqwest::Url::parse(playlist_url).ok();
    let mut cum_start = 0.0f64;
    let mut pending_dur: Option<f64> = None;
    let mut out = Vec::new();
    for raw in body.lines() {
        let line = raw.trim();
        if line.is_empty() { continue; }
        if let Some(rest) = line.strip_prefix("#EXTINF:") {
            let num = rest.split(',').next().unwrap_or("").trim();
            pending_dur = num.parse::<f64>().ok().filter(|&d| d > 0.0);
            continue;
        }
        if line.starts_with('#') { continue; }
        let dur = pending_dur.take().unwrap_or(5.0);
        let url = if line.starts_with("http://") || line.starts_with("https://") {
            line.to_string()
        } else if let Some(joined) = base.as_ref().and_then(|b| b.join(line).ok()) {
            joined.to_string()
        } else {
            continue;
        };
        out.push((cum_start, url));
        cum_start += dur;
    }
    out
}

fn vtt_local_offset(seg_body: &str) -> Option<f64> {
    static RE: once_cell::sync::Lazy<Regex> = once_cell::sync::Lazy::new(|| {
        Regex::new(r"X-TIMESTAMP-MAP=[^\r\n]*\bLOCAL:([0-9:.]+)").unwrap()
    });
    let caps = RE.captures(seg_body)?;
    let mut total = 0.0;
    for part in caps[1].split(':') {
        total = total * 60.0 + part.parse::<f64>().ok()?;
    }
    Some(total)
}

fn shift_hls_vtt_cues(cum_start: f64, seg_body: &str) -> Vec<Segment> {
    let mut cues = transcript::parse_cues(seg_body);
    if cues.is_empty() { return cues; }
    let has_map = seg_body.contains("X-TIMESTAMP-MAP=");
    let needs_shift = has_map || (cum_start > 5.0 && cues.iter().all(|c| c.start < cum_start - 2.0));
    if needs_shift {
        let local_off = vtt_local_offset(seg_body).unwrap_or(0.0);
        let delta = cum_start - local_off;
        for c in &mut cues {
            c.start = (c.start + delta).max(0.0);
            c.end = (c.end + delta).max(c.start);
        }
    }
    cues
}

async fn fetch_hls_vtt(playlist_url: &str, body: &str, agent: &str) -> Vec<Segment> {
    let entries = parse_hls_vtt_playlist(playlist_url, body);
    if entries.is_empty() { return vec![]; }
    let mut ordered: Vec<(usize, f64, String)> = futures_util::stream::iter(entries.into_iter().enumerate())
        .map(|(idx, (cum_start, seg_url))| async move {
            let text = match tokio::time::timeout(
                std::time::Duration::from_secs(10),
                net::client().get(&seg_url).header("User-Agent", agent).send(),
            ).await {
                Ok(Ok(r)) if r.status().is_success() => r.text().await.unwrap_or_default(),
                _ => String::new(),
            };
            (idx, cum_start, text)
        })
        .buffer_unordered(48)
        .collect()
        .await;
    ordered.sort_by_key(|(idx, _, _)| *idx);
    let mut out: Vec<Segment> = Vec::new();
    for (_, cum_start, seg_body) in ordered {
        if seg_body.trim().is_empty() { continue; }
        for cue in shift_hls_vtt_cues(cum_start, &seg_body) {
            if let Some(prev) = out.last_mut() {
                if prev.text == cue.text && (cue.start - prev.end).abs() < 1.5 {
                    prev.end = prev.end.max(cue.end);
                    continue;
                }
            }
            out.push(cue);
        }
    }
    out
}

async fn read_track(track: &Track) -> Result<Vec<Segment>> {
    #[cfg(all(any(target_os = "ios", target_os = "android"), not(feature = "store")))]
    if track.client_name == "WEB_SESSION" {
        let body = crate::youtube_session::caption(&track.base_url).await?;
        let rows = transcript::parse_youtube(&body);
        if !rows.is_empty() { return Ok(rows); }
        return Err(anyhow!("字幕下载失败"));
    }
    let base = &track.base_url;
    let without_format = Regex::new(r"&fmt=[^&]*").unwrap().replace_all(base, "").to_string();
    let urls = if without_format.contains("hls_playlist") || without_format.contains(".m3u8") || !without_format.contains('?') {
        vec![base.clone()]
    } else {
        vec![format!("{without_format}&fmt=json3"), base.clone()]
    };
    for url in urls {
        let Ok(response) = net::client().get(&url).header("User-Agent", &track.agent)
            .timeout(std::time::Duration::from_secs(10)).send().await else { continue };
        if !response.status().is_success() { continue; }
        let Ok(body) = response.text().await else { continue };
        let rows = if body.trim_start().starts_with("#EXTM3U") {
            fetch_hls_vtt(&url, &body, &track.agent).await
        } else {
            transcript::parse_youtube(&body)
        };
        if !rows.is_empty() { return Ok(rows); }
    }
    Err(anyhow!("字幕下载失败"))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn t(l: &str, auto: bool) -> Track { Track { video_id: String::new(), client_name: String::new(), agent: String::new(), base_url: String::new(), language: l.into(), auto } }
    #[test]
    fn dubbed_video_picks_original() {
        let tracks = vec![t("ar", true), t("en", true), t("en-US", false), t("de", true)];
        assert_eq!(choose(&tracks, Some("en"), None, "zh-CN").unwrap().language, "en-US");
        assert_eq!(choose(&tracks, None, None, "zh-CN").unwrap().language, "en-US");
        let only_auto = vec![t("ar", true), t("en", true)];
        assert_eq!(choose(&only_auto, None, None, "zh-CN").unwrap().language, "en");
        assert_eq!(choose(&[t("ja", true)], None, None, "zh-CN").unwrap().language, "ja");
    }
    #[test]
    fn chinese_show_with_english_subtitles_opens_in_chinese() {
        // 词元之外 #010: uploaded zh-Hans and en, plus auto zh-Hans and en.
        let tracks = vec![t("en", false), t("zh-Hans", false), t("zh-Hans", true), t("en", true)];
        let hint = script_hint("#010 黄仁勋辞职，Fable 杀死比赛，语言即世界");
        assert_eq!(hint, Some("zh"));
        assert_eq!(choose(&tracks, None, hint, "zh-CN").unwrap().language, "zh-Hans");
        assert!(official_chinese(&tracks, "zh-Hans", "zh-CN").is_none());
        assert_eq!(script_hint("Recursive self-improvement has started"), None);
        assert_eq!(script_hint("ChatGPTの使い方"), Some("ja"));

        let both_zh = vec![t("zh-Hant", false), t("zh-Hans", false), t("en", false)];
        assert_eq!(choose(&both_zh, Some("zh"), hint, "zh-CN").unwrap().language, "zh-Hans");
        assert_eq!(choose(&both_zh, Some("zh"), hint, "zh-TW").unwrap().language, "zh-Hant");
    }
    #[test]
    fn english_video_takes_the_publishers_chinese() {
        let tracks = vec![t("en", false), t("zh-TW", false), t("zh-Hans", false), t("en", true)];
        assert_eq!(official_chinese(&tracks, "en", "zh-CN").unwrap().language, "zh-Hans");
        assert_eq!(official_chinese(&tracks, "en", "zh-TW").unwrap().language, "zh-TW");
        let tw_only = vec![t("en", false), t("zh-TW", false), t("zh-Hant", false)];
        assert!(official_chinese(&tw_only, "en", "zh-CN").is_none());
        assert_eq!(official_chinese(&tw_only, "en", "zh-TW").unwrap().language, "zh-TW");
        let seg = |s: f64, e: f64, x: &str| Segment { start: s, end: e, text: x.into(), words: None, speaker: None };
        let orig = vec![seg(0.0, 4.0, "Hello there."), seg(4.0, 9.0, "How are you?"), seg(9.0, 12.0, "Fine.")];
        let zh = vec![seg(0.2, 2.0, "你好"), seg(2.0, 3.8, "呀。"), seg(4.5, 8.0, "你好吗？")];
        assert_eq!(align(&orig, &zh), vec![Some("你好呀。".into()), Some("你好吗？".into()), None]);
    }
    #[test]
    fn parses_hls_vtt_playlist_and_shifts_cues() {
        let m3u8 = "#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:5.0,\nhttps://rr9.googlevideo.com/seg0\n#EXTINF:295.0,\nseg1\n";
        let entries = parse_hls_vtt_playlist("https://manifest.googlevideo.com/api/manifest/hls_playlist/index.m3u8", m3u8);
        assert_eq!(entries.len(), 2);
        assert!((entries[0].0 - 0.0).abs() < 1e-6);
        assert!((entries[1].0 - 5.0).abs() < 1e-6);
        assert_eq!(entries[1].1, "https://manifest.googlevideo.com/api/manifest/hls_playlist/seg1");

        let seg_vtt = "WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00.000,MPEGTS:26999999\nKind: captions\n\n00:00:00.000 --> 00:00:02.887\n第一个基本概念就是关于计算\n\n00:00:04.507 --> 00:00:05.000\n有种说法\n";
        let shifted = shift_hls_vtt_cues(300.0, seg_vtt);
        assert_eq!(shifted.len(), 2);
        assert!((shifted[0].start - 300.0).abs() < 1e-6);
        assert!((shifted[0].end - 302.887).abs() < 1e-6);
        assert_eq!(shifted[0].text, "第一个基本概念就是关于计算");
        assert!((shifted[1].start - 304.507).abs() < 1e-6);
        assert!((shifted[1].end - 305.0).abs() < 1e-6);
    }
    #[test]
    fn parses_watch_html_and_oembed() {
        let html = r#"<html><script>var ytInitialPlayerResponse = {"videoDetails":{"title":"Sample Talk","author":"Host","lengthSeconds":"125","channelId":"UC1234567890123456789012","shortDescription":"Hello \"world\""}};</script></html>"#;
        let info = parse_watch_html(html, "abc").unwrap();
        assert_eq!(info.title, "Sample Talk");
        assert_eq!(info.duration, Some(125.0));
        assert_eq!(info.channel_id.as_deref(), Some("UC1234567890123456789012"));

        let o = parse_oembed(&json!({"title": "OEmbed Title", "author_name": "Chan", "author_url": "https://www.youtube.com/@chan"})).unwrap();
        assert_eq!(o.title, "OEmbed Title");
        assert_eq!(o.author_url.as_deref(), Some("https://www.youtube.com/@chan"));
        assert!(parse_oembed(&json!({"title": ""})).is_none());
    }
}


#[cfg(test)]
mod stream_tests {
    use super::*;

    #[test]
    fn audio_only_response_does_not_end_video_lookup() {
        let audio = Streams { audio: Some("audio".into()), ..Default::default() };
        assert!(StreamUse::Audio.accepts(&audio));
        assert!(!StreamUse::Video.accepts(&audio));
        let hls = Streams { hls: Some("hls".into()), ..Default::default() };
        assert!(StreamUse::Video.accepts(&hls));
        assert!(StreamUse::Hls.accepts(&hls));
        assert!(!StreamUse::Hls.accepts(&audio));
        assert!(!StreamUse::Mp4.accepts(&hls));
    }
}
