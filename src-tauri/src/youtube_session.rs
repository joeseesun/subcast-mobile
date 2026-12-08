use anyhow::{anyhow, bail, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::Write;
use tauri::Manager;

const KEY: &str = "youtube-session";
static LOG_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

pub(crate) fn record(event: &str, details: Value) -> Result<()> {
    let app = APP.get().ok_or_else(|| anyhow!("YouTube 访问模块尚未初始化"))?;
    let directory = app.path().app_data_dir()?;
    let path = directory.join("youtube-diagnostics.jsonl");
    let _guard = LOG_LOCK.lock().unwrap();
    if path.exists() && std::fs::metadata(&path)?.len() > 1024 * 1024 {
        std::fs::rename(&path, directory.join("youtube-diagnostics.previous.jsonl"))?;
    }
    let mut file = std::fs::OpenOptions::new().create(true).append(true).open(path)?;
    serde_json::to_writer(&mut file, &json!({
        "time": chrono::Utc::now().to_rfc3339(), "event": event, "details": details,
    }))?;
    file.write_all(b"\n")?;
    Ok(())
}

pub fn diagnostics() -> Result<String> {
    let app = APP.get().ok_or_else(|| anyhow!("YouTube 访问模块尚未初始化"))?;
    let path = app.path().app_data_dir()?.join("youtube-diagnostics.jsonl");
    if !path.exists() { return Ok(String::new()); }
    Ok(std::fs::read_to_string(path)?)
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Session {
    cookie_header: String,
    imported_at: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    connected: bool,
    imported_at: Option<String>,
}

fn session() -> Result<Option<Session>> {
    #[cfg(target_os = "ios")]
    let stored = {
        let entry = keyring::Entry::new("ai.qiaomu.subcast", KEY)?;
        match entry.get_password() {
            Ok(value) => Some(value),
            Err(keyring::Error::NoEntry) => None,
            Err(_) => {
                record("keychain_read_failed", json!({ "account": KEY }))?;
                bail!("无法读取 YouTube 登录会话，请检查钥匙串权限");
            }
        }
    };
    #[cfg(not(target_os = "ios"))]
    let stored = crate::llm::get_key(KEY);
    stored.map(|value| serde_json::from_str(&value).map_err(|_| anyhow!("YouTube 会话无效，请重新连接 YouTube 会话"))).transpose()
}

#[allow(dead_code)]
pub fn has_session() -> bool {
    session().ok().flatten().is_some()
}

pub fn status() -> Result<Status> {
    let saved = session()?;
    record("connection_status", json!({ "connected": saved.is_some(), "importedAt": saved.as_ref().map(|value| &value.imported_at) }))?;
    Ok(Status { connected: saved.is_some(), imported_at: saved.map(|value| value.imported_at) })
}

pub async fn disconnect() -> Result<()> {
    crate::llm::set_key(KEY, "")?;
    request(json!({ "action": "clear" })).await?;
    Ok(())
}

fn cookie_domain(domain: &str) -> bool {
    matches!(domain.trim_start_matches('.'), "youtube.com" | "www.youtube.com")
}

fn validate_cookie(name: &str, value: &str) -> Result<()> {
    if name.is_empty() || name.bytes().any(|byte| !byte.is_ascii_alphanumeric() && !b"_-".contains(&byte))
        || value.is_empty() || value.bytes().any(|byte| byte <= 32 || byte >= 127 || byte == b';') {
        bail!("Cookie 文件包含无效的名称或内容");
    }
    Ok(())
}

static APP: std::sync::OnceLock<tauri::AppHandle> = std::sync::OnceLock::new();
static REQUEST: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub fn init(app: tauri::AppHandle) {
    APP.set(app).unwrap_or_else(|_| panic!("YouTube 访问模块重复初始化"));
}

pub async fn keep_awake(identifier: &str, active: bool) -> Result<()> {
    #[cfg(any(target_os = "ios", target_os = "android"))]
    {
        let app = APP.get().ok_or_else(|| anyhow!("YouTube 访问模块尚未初始化"))?;
        let _ = tauri_plugin_mobile::youtube_session(app, json!({
            "action": if active { "workBegin" } else { "workEnd" },
            "requestId": format!("transcription:{identifier}"), "cookieHeader": "", "proxy": "", "script": "",
        })).await;
    }
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    let _ = (identifier, active);
    Ok(())
}

async fn request(command: Value) -> Result<Value> {
    let _guard = REQUEST.lock().await;
    let app = APP.get().ok_or_else(|| anyhow!("YouTube 访问模块尚未初始化"))?;
    let saved = session()?;
    let mut command = command;
    let names: Vec<&str> = saved.as_ref().map(|value| value.cookie_header.split(';')
        .filter_map(|pair| pair.trim().split_once('=').map(|(name, _)| name)).collect()).unwrap_or_default();
    record("request_started", json!({
        "action": command["action"], "videoId": command["videoId"], "connected": saved.is_some(),
        "importedAt": saved.as_ref().map(|value| &value.imported_at),
        "cookieCount": names.len(), "hasSID": names.contains(&"SID"), "hasSAPISID": names.contains(&"SAPISID"),
        "has3PAPISID": names.contains(&"__Secure-3PAPISID"), "has1PAPISID": names.contains(&"__Secure-1PAPISID"),
        "proxyConfigured": !crate::net::proxy().is_empty(),
    }))?;
    command["cookieHeader"] = json!(saved.map(|value| value.cookie_header).unwrap_or_default());
    command["proxy"] = json!(crate::net::proxy());
    #[cfg(all(any(target_os = "ios", target_os = "android"), not(feature = "store")))]
    {
        command["script"] = json!(include_str!(concat!(env!("OUT_DIR"), "/youtube-session.js")));
    }
    #[cfg(not(all(any(target_os = "ios", target_os = "android"), not(feature = "store"))))]
    {
        command["script"] = json!("");
    }
    let action = command["action"].clone();
    let seconds = if action == "download" { 910 } else { 85 };
    let outcome = tokio::time::timeout(std::time::Duration::from_secs(seconds),
        tauri_plugin_mobile::youtube_session(app, command)).await;
    let response = match outcome {
        Ok(Ok(value)) => value,
        Ok(Err(error)) => {
            record("native_bridge_failed", json!({ "action": action }))?;
            bail!("{error}");
        }
        Err(_) => {
            record("native_timeout", json!({ "action": action }))?;
            bail!("YouTube 访问超时，请检查网络或代理");
        }
    };
    record("native_response", json!({
        "action": action, "failed": response["_error"].is_string(),
        "stages": response["_diagnostics"],
    }))?;
    if let Some(error) = response["_error"].as_str() { bail!("{error}"); }
    Ok(response)
}

pub async fn resolve(video_id: &str) -> Result<Value> {
    if cfg!(feature = "store") { bail!("这个版本只用 YouTube 官方播放器播放视频"); }
    if !crate::feeds::is_youtube_video_id(video_id) { bail!("YouTube 视频链接无效"); }
    request(json!({ "action": "resolve", "videoId": video_id })).await
}

#[allow(dead_code)]
pub async fn info(video_id: &str) -> Result<Value> {
    if cfg!(feature = "store") { bail!("这个版本只用 YouTube 官方播放器播放视频"); }
    if !crate::feeds::is_youtube_video_id(video_id) { bail!("YouTube 视频链接无效"); }
    request(json!({ "action": "info", "videoId": video_id })).await
}

pub async fn download_audio(
    video_id: &str, destination: &std::path::Path,
    cancel: &std::sync::atomic::AtomicBool, mut progress: impl FnMut(u64, Option<u64>),
) -> Result<()> {
    if cfg!(feature = "store") { bail!("这个版本只用 YouTube 官方播放器播放视频"); }
    if !crate::feeds::is_youtube_video_id(video_id) { bail!("YouTube 视频链接无效"); }
    tokio::fs::create_dir_all(destination.parent().ok_or_else(|| anyhow!("音频地址无效"))?).await?;
    let request_id = uuid::Uuid::new_v4().to_string();
    let operation = request(json!({ "action": "download", "videoId": video_id, "destination": destination, "requestId": request_id }));
    tokio::pin!(operation);
    loop {
        tokio::select! {
            result = &mut operation => {
                let result = result?;
                let bytes = tokio::fs::metadata(destination).await?.len();
                if bytes == 0 || result["writtenBytes"].as_u64() != Some(bytes) { bail!("YouTube 音频下载不完整"); }
                record("sabr_audio_saved", json!({
                    "bytes": bytes, "durationMs": result["durationMs"], "expectedMs": result["expectedMs"],
                }))?;
                progress(bytes, Some(bytes));
                return Ok(());
            }
            _ = tokio::time::sleep(std::time::Duration::from_millis(500)) => {
                if cancel.load(std::sync::atomic::Ordering::Relaxed) {
                    let app = APP.get().ok_or_else(|| anyhow!("YouTube 访问模块尚未初始化"))?;
                    tauri_plugin_mobile::youtube_session(app, json!({
                        "action": "cancel", "cookieHeader": "", "proxy": "", "script": "", "requestId": request_id,
                    })).await.map_err(|error| anyhow!(error))?;
                    bail!("已取消");
                }
                let bytes = if destination.exists() { std::fs::metadata(destination)?.len() } else { 0 };
                progress(bytes, None);
            }
        }
    }
}

pub async fn safari_settings() -> Result<()> {
    request(json!({ "action": "settings" })).await?;
    Ok(())
}

pub async fn sign_in() -> Result<Status> {
    if cfg!(feature = "store") { bail!("这个版本只用 YouTube 官方播放器播放视频"); }
    let app = APP.get().ok_or_else(|| anyhow!("YouTube 访问模块尚未初始化"))?;
    let response = tauri_plugin_mobile::youtube_session(app, json!({
        "action": "signIn", "cookieHeader": "", "proxy": crate::net::proxy(), "script": "",
    })).await.map_err(anyhow::Error::msg)?;
    if let Some(error) = response["_error"].as_str() { bail!("{error}"); }
    let header = response["cookieHeader"].as_str().unwrap_or("").trim();
    if header.is_empty() { bail!("未检测到 YouTube 登录会话，请先完成登录后再点连接"); }
    import_cookie_header(header)
}

pub fn import_cookie_header(header: &str) -> Result<Status> {
    let mut pairs = std::collections::BTreeMap::new();
    for pair in header.split(';') {
        let Some((name, value)) = pair.trim().split_once('=') else { continue };
        let (name, value) = (name.trim(), value.trim());
        if validate_cookie(name, value).is_ok() {
            pairs.insert(name.to_string(), value.to_string());
        }
    }
    if !["SID", "__Secure-1PSID", "__Secure-3PSID"].iter().any(|name| pairs.contains_key(*name)) {
        bail!("未检测到有效的 YouTube 登录会话，请先完成登录");
    }
    let cookie_header = pairs.into_iter().map(|(name, value)| format!("{name}={value}")).collect::<Vec<_>>().join("; ");
    if cookie_header.len() > 64 * 1024 { bail!("YouTube 会话过大"); }
    let saved = Session { cookie_header, imported_at: chrono::Utc::now().to_rfc3339() };
    crate::llm::set_key(KEY, &serde_json::to_string(&saved)?)?;
    status()
}

pub async fn caption(url: &str) -> Result<String> {
    let origin = reqwest::Url::parse("https://www.youtube.com/")?;
    let mut url = origin.join(url).map_err(|_| anyhow!("YouTube 字幕地址无效"))?;
    if url.scheme() != "https" || url.path() != "/api/timedtext"
        || !matches!(url.host_str(), Some("www.youtube.com" | "youtube.com" | "m.youtube.com"))
        || !url.username().is_empty() || url.password().is_some() || url.port().is_some() {
        bail!("YouTube 字幕地址无效");
    }
    url.set_host(origin.host_str()).map_err(|_| anyhow!("YouTube 字幕地址无效"))?;
    let query = url.query().unwrap_or_default().split('&')
        .filter(|parameter| !parameter.is_empty() && parameter.split('=').next() != Some("fmt"))
        .chain(std::iter::once("fmt=json3")).collect::<Vec<_>>().join("&");
    url.set_query(Some(&query));
    let response = request(json!({ "action": "caption", "url": url.as_str() })).await?;
    response["body"].as_str().map(str::to_string).ok_or_else(|| anyhow!("YouTube 字幕响应格式无效"))
}

pub async fn check(video_id: &str) -> Result<Value> {
    record("check_started", json!({ "videoId": video_id }))?;
    let result = check_media(video_id).await;
    match &result {
        Ok(value) => record("check_succeeded", value.clone())?,
        Err(error) => record("check_failed", json!({
            "loginRequired": error.to_string().contains("要求登录验证") || error.to_string().contains("LOGIN_REQUIRED"),
            "timeout": error.to_string().contains("超时"),
            "captionFailure": error.to_string().contains("字幕"),
            "mediaFailure": error.to_string().contains("音频"),
        }))?,
    }
    result
}

async fn check_media(video_id: &str) -> Result<Value> {
    let resolved = resolve(video_id).await?;
    let player = &resolved["player"];
    let mut captions = 0;
    if let Some(track) = player["captions"]["playerCaptionsTracklistRenderer"]["captionTracks"].as_array().and_then(|tracks| tracks.first()) {
        let url = track["baseUrl"].as_str().ok_or_else(|| anyhow!("YouTube 字幕地址缺失"))?;
        let body = caption(url).await?;
        captions = crate::transcript::parse_youtube(&body).len();
        record("caption_parsed", json!({ "segments": captions, "bytes": body.len() }))?;
        if captions == 0 { bail!("YouTube 字幕为空或登录会话已过期，请检查 YouTube 访问"); }
    }
    let mut audio_available = false;
    if resolved["sabrAvailable"].as_bool() == Some(true) {
        let app = APP.get().ok_or_else(|| anyhow!("YouTube 访问模块尚未初始化"))?;
        let destination = app.path().app_data_dir()?.join("youtube-check.m4a");
        let cancel = std::sync::atomic::AtomicBool::new(false);
        download_audio(video_id, &destination, &cancel, |_, _| {}).await?;
        let decoded = tokio::task::spawn_blocking(move || crate::asr::decode_prefix_16k_mono(&destination, 30)).await??;
        if decoded.is_empty() { bail!("YouTube 音频是空的"); }
        record("sabr_audio_decode_valid", json!({ "samples": decoded.len(), "sampleRate": 16000 }))?;
        audio_available = true;
    } else if let Some(audio) = resolved["audioUrl"].as_str() {
        let mut url = reqwest::Url::parse(audio)?;
        if url.scheme() != "https" || !url.host_str().is_some_and(|host| host.ends_with(".googlevideo.com")) {
            bail!("YouTube 音频地址无效");
        }
        url.query_pairs_mut().append_pair("range", "0-65535");
        let response = crate::net::client().get(url)
            .header("User-Agent", resolved["agent"].as_str().unwrap_or(crate::net::UA))
            .header("Origin", "https://www.youtube.com")
            .header("Referer", "https://www.youtube.com/")
            .timeout(std::time::Duration::from_secs(25)).send().await.map_err(crate::net::describe)?;
        record("media_probe_http", json!({ "statusCode": response.status().as_u16() }))?;
        let response = response.error_for_status().map_err(crate::net::describe)?;
        let mime = response.headers().get("content-type").and_then(|value| value.to_str().ok()).unwrap_or("");
        if !mime.starts_with("audio/") && !mime.starts_with("video/") && mime != "application/octet-stream" {
            bail!("YouTube 没有返回有效的音频数据");
        }
        if response.bytes().await?.is_empty() { bail!("YouTube 音频是空的"); }
        audio_available = true;
    }
    Ok(json!({
        "title": player["videoDetails"]["title"].as_str().unwrap_or("YouTube"),
        "captions": captions,
        "audioAvailable": audio_available
    }))
}

#[derive(Deserialize)]
struct ExportedCookie {
    domain: String,
    name: String,
    value: String,
    #[serde(default)]
    path: Option<String>,
    #[serde(default, rename = "expirationDate")]
    expiration: Option<f64>,
}

pub fn import(content: &str) -> Result<Status> {
    if content.len() > 256 * 1024 { bail!("Cookie 文件过大"); }
    let now = chrono::Utc::now().timestamp() as f64;
    let mut pairs = std::collections::BTreeMap::new();
    let mut add = |domain: &str, path: &str, expires: f64, name: &str, value: &str| -> Result<()> {
        if !cookie_domain(domain) || path != "/" || (expires > 0.0 && expires <= now) { return Ok(()); }
        validate_cookie(name, value)?;
        pairs.insert(name.to_string(), value.to_string());
        Ok(())
    };
    if content.trim_start().starts_with('[') {
        let cookies: Vec<ExportedCookie> = serde_json::from_str(content).map_err(|_| anyhow!("Cookie JSON 文件格式无效"))?;
        for cookie in cookies {
            add(&cookie.domain, cookie.path.as_deref().unwrap_or("/"), cookie.expiration.unwrap_or(0.0), &cookie.name, &cookie.value)?;
        }
    } else {
        for row in content.lines() {
            let row = row.strip_prefix("#HttpOnly_").unwrap_or(row);
            if row.trim().is_empty() || row.starts_with('#') { continue; }
            let columns: Vec<_> = row.split('\t').collect();
            if columns.len() != 7 { bail!("请选择 Netscape 或 JSON 格式的 Cookie 文件"); }
            let expires: f64 = columns[4].parse().map_err(|_| anyhow!("Cookie 有效期无效"))?;
            add(columns[0], columns[2], expires, columns[5], columns[6])?;
        }
    }
    if !["SID", "__Secure-1PSID", "__Secure-3PSID"].iter().any(|name| pairs.contains_key(*name)) {
        bail!("文件中没有有效的 YouTube 登录会话，请先在浏览器登录");
    }
    let cookie_header = pairs.into_iter().map(|(name, value)| format!("{name}={value}")).collect::<Vec<_>>().join("; ");
    if cookie_header.len() > 64 * 1024 { bail!("YouTube 会话过大"); }
    let saved = Session { cookie_header, imported_at: chrono::Utc::now().to_rfc3339() };
    crate::llm::set_key(KEY, &serde_json::to_string(&saved)?)?;
    status()
}
