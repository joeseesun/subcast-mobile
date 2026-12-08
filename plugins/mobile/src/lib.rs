//! SubCast's phone glue. The page calls these commands; they run in the native plugin (ios/, android/):
//! - `share`: the system share sheet for text or a file the app saved.
//! - `now_playing`: what plays, for the lock screen / Control Center (iOS) and the media notification (Android,
//!   which also keeps a foreground service alive so audio continues with the screen off).
//! - `clear_now_playing`: playback ended or stopped.
//! Remote buttons (play, pause, skip, seek) come back as the plugin event `remote`: {action, position?}.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{plugin::{Builder, TauriPlugin}, Manager, Runtime};

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_mobile);

pub struct Mobile<R: Runtime>(#[allow(dead_code)] Option<tauri::plugin::PluginHandle<R>>);

pub async fn youtube_session<R: Runtime>(app: &tauri::AppHandle<R>, command: Value) -> Result<Value, String> {
    #[cfg(any(target_os = "ios", target_os = "android"))]
    {
        let handle = app.state::<Mobile<R>>().0.clone().ok_or("YouTube 原生模块不可用")?;
        handle.run_mobile_plugin_async("youtubeSession", command).await.map_err(|error| error.to_string())
    }
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    {
        let _ = (app, command);
        Err("YouTube 原生会话仅支持移动端".into())
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareArgs { text: Option<String>, path: Option<String>, mime: Option<String>, title: Option<String> }

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NowPlaying {
    episode_id: Option<String>,
    title: String,
    artist: Option<String>,
    artwork: Option<String>,
    duration: Option<f64>,
    position: Option<f64>,
    rate: Option<f64>,
    playing: bool,
    skip_forward: Option<f64>,
    skip_backward: Option<f64>,
}

fn run<R: Runtime>(app: &tauri::AppHandle<R>, method: &str, args: impl Serialize) -> Result<(), String> {
    #[cfg(any(target_os = "ios", target_os = "android"))]
    {
        let Some(handle) = app.state::<Mobile<R>>().0.clone() else { return Err("no native plugin".into()) };
        return handle.run_mobile_plugin::<Value>(method, args).map(|_| ()).map_err(|e| e.to_string());
    }
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    { let _ = (app, method, serde_json::to_value(args)); Err("only on phones".into()) }
}

#[tauri::command]
async fn share<R: Runtime>(app: tauri::AppHandle<R>, text: Option<String>, path: Option<String>, mime: Option<String>, title: Option<String>) -> Result<(), String> {
    run(&app, "share", ShareArgs { text, path, mime, title })
}

async fn run_ios<R: Runtime, T: serde::de::DeserializeOwned>(
    app: &tauri::AppHandle<R>, method: &str, args: Value,
) -> Result<T, String> {
    #[cfg(target_os = "ios")]
    {
        let handle = app.state::<Mobile<R>>().0.clone().ok_or("no native plugin")?;
        handle.run_mobile_plugin_async(method, args).await.map_err(|error| error.to_string())
    }
    #[cfg(not(target_os = "ios"))]
    { let _ = (app, method, args); Err("only on iOS".into()) }
}

#[tauri::command]
async fn export_pdf<R: Runtime>(app: tauri::AppHandle<R>, title: String, html: String) -> Result<Value, String> {
    #[cfg(any(target_os = "ios", target_os = "android"))]
    {
        let handle = app.state::<Mobile<R>>().0.clone().ok_or("no native plugin")?;
        handle
            .run_mobile_plugin_async("exportPdf", serde_json::json!({ "title": title, "html": html }))
            .await
            .map_err(|error| error.to_string())
    }
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    {
        let _ = (app, title, html);
        Err("only on phones".into())
    }
}

#[tauri::command]
async fn render_speech<R: Runtime>(app: tauri::AppHandle<R>, text: String, voice: Option<String>, language: String) -> Result<String, String> {
    run_ios(&app, "renderSpeech", serde_json::json!({ "text": text, "voice": voice, "language": language })).await
}

#[tauri::command]
async fn now_playing<R: Runtime>(app: tauri::AppHandle<R>, info: NowPlaying) -> Result<(), String> { run(&app, "nowPlaying", info) }

#[tauri::command]
async fn clear_now_playing<R: Runtime>(app: tauri::AppHandle<R>) -> Result<(), String> { run(&app, "clearNowPlaying", Value::Null) }

#[tauri::command]
async fn podcast_audio<R: Runtime>(app: tauri::AppHandle<R>, command: Value) -> Result<Value, String> {
    #[cfg(any(target_os = "ios", target_os = "android"))]
    {
        let Some(handle) = app.state::<Mobile<R>>().0.clone() else { return Err("no native plugin".into()) };
        handle.run_mobile_plugin_async("podcastAudio", command).await.map_err(|error| error.to_string())
    }
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    { let _ = (app, command); Err("only on phones".into()) }
}

#[tauri::command]
async fn selection_feedback<R: Runtime>(app: tauri::AppHandle<R>) -> Result<(), String> {
    #[cfg(any(target_os = "ios", target_os = "android"))]
    { run(&app, "selectionFeedback", Value::Null) }
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    { let _ = app; Ok(()) }
}

#[tauri::command]
async fn update_glass_dock<R: Runtime>(app: tauri::AppHandle<R>, state: Value) -> Result<bool, String> {
    #[cfg(target_os = "ios")]
    {
        let Some(handle) = app.state::<Mobile<R>>().0.clone() else { return Ok(false) };
        handle.run_mobile_plugin("updateGlassDock", state).map_err(|error| error.to_string())
    }
    #[cfg(not(target_os = "ios"))]
    { let _ = (app, state); Ok(false) }
}

#[tauri::command]
async fn present_settings_index<R: Runtime>(app: tauri::AppHandle<R>, state: Value) -> Result<Option<String>, String> {
    #[cfg(target_os = "ios")]
    {
        let Some(handle) = app.state::<Mobile<R>>().0.clone() else { return Ok(None) };
        handle.run_mobile_plugin_async("presentSettingsIndex", state).await.map_err(|error| error.to_string())
    }
    #[cfg(not(target_os = "ios"))]
    { let _ = (app, state); Ok(None) }
}

/// Android only: the status / gesture bar heights in CSS pixels (iOS uses env(safe-area-inset-*)).
#[tauri::command]
async fn insets<R: Runtime>(app: tauri::AppHandle<R>) -> Result<Value, String> {
    #[cfg(target_os = "android")]
    {
        let Some(handle) = app.state::<Mobile<R>>().0.clone() else { return Err("no native plugin".into()) };
        return handle.run_mobile_plugin::<Value>("insets", Value::Null).map_err(|e| e.to_string());
    }
    #[cfg(not(target_os = "android"))]
    { let _ = app; Ok(Value::Null) }
}

pub async fn icloud_status<R: Runtime>(app: &tauri::AppHandle<R>) -> Result<Value, String> {
    #[cfg(target_os = "ios")]
    {
        let Some(handle) = app.state::<Mobile<R>>().0.clone() else {
            return Ok(serde_json::json!({ "available": false, "configured": false, "mode": "unsupported", "path": "", "hasFile": false }));
        };
        handle.run_mobile_plugin_async("icloudStatus", Value::Null).await.map_err(|e| e.to_string())
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = app;
        Ok(serde_json::json!({ "available": false, "configured": false, "mode": "unsupported", "path": "", "hasFile": false }))
    }
}

pub async fn icloud_pick_folder<R: Runtime>(app: &tauri::AppHandle<R>) -> Result<Option<Value>, String> {
    #[cfg(target_os = "ios")]
    {
        let Some(handle) = app.state::<Mobile<R>>().0.clone() else {
            return Err("当前设备不支持 iCloud 云盘".into());
        };
        handle.run_mobile_plugin_async("icloudPickFolder", Value::Null).await.map_err(|e| e.to_string())
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = app;
        Err("当前设备不支持 iCloud 云盘".into())
    }
}

pub async fn icloud_clear_folder<R: Runtime>(app: &tauri::AppHandle<R>) -> Result<Value, String> {
    #[cfg(target_os = "ios")]
    {
        let Some(handle) = app.state::<Mobile<R>>().0.clone() else {
            return Err("当前设备不支持 iCloud 云盘".into());
        };
        handle.run_mobile_plugin_async("icloudClearFolder", Value::Null).await.map_err(|e| e.to_string())
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = app;
        Err("当前设备不支持 iCloud 云盘".into())
    }
}

pub async fn icloud_read<R: Runtime>(app: &tauri::AppHandle<R>, rel_path: &str) -> Result<Option<String>, String> {
    #[cfg(target_os = "ios")]
    {
        let Some(handle) = app.state::<Mobile<R>>().0.clone() else {
            return Err("当前设备不支持 iCloud 云盘".into());
        };
        let v: Value = handle
            .run_mobile_plugin_async("icloudRead", serde_json::json!({ "relPath": rel_path }))
            .await
            .map_err(|e| e.to_string())?;
        Ok(v["content"].as_str().map(str::to_string))
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (app, rel_path);
        Err("当前设备不支持 iCloud 云盘".into())
    }
}

pub async fn icloud_write<R: Runtime>(app: &tauri::AppHandle<R>, rel_path: &str, content: &str) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        let Some(handle) = app.state::<Mobile<R>>().0.clone() else {
            return Err("当前设备不支持 iCloud 云盘".into());
        };
        handle
            .run_mobile_plugin_async::<Value>("icloudWrite", serde_json::json!({ "relPath": rel_path, "content": content }))
            .await
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (app, rel_path, content);
        Err("当前设备不支持 iCloud 云盘".into())
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PickedTextFile {
    pub name: String,
    pub content: String,
}

#[tauri::command]
async fn pick_text_file<R: Runtime>(app: tauri::AppHandle<R>) -> Result<Option<PickedTextFile>, String> {
    #[cfg(any(target_os = "ios", target_os = "android"))]
    {
        let Some(handle) = app.state::<Mobile<R>>().0.clone() else {
            return Err("no native plugin".into());
        };
        handle
            .run_mobile_plugin_async::<Option<PickedTextFile>>("pickTextFile", Value::Null)
            .await
            .map_err(|e| e.to_string())
    }
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    {
        let _ = app;
        Err("only on phones".into())
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavePhotoArgs {
    pub path: String,
    pub title: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavePhotoResult {
    pub saved: bool,
}

#[tauri::command]
async fn save_photo<R: Runtime>(app: tauri::AppHandle<R>, path: String, title: Option<String>) -> Result<SavePhotoResult, String> {
    #[cfg(any(target_os = "ios", target_os = "android"))]
    {
        let Some(handle) = app.state::<Mobile<R>>().0.clone() else {
            return Ok(SavePhotoResult { saved: false });
        };
        handle
            .run_mobile_plugin_async::<SavePhotoResult>("savePhoto", SavePhotoArgs { path, title })
            .await
            .map_err(|e| e.to_string())
    }
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    {
        let _ = (app, path, title);
        Ok(SavePhotoResult { saved: false })
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppearanceArgs {
    mode: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadTextFileArgs {
    url: String,
}

#[tauri::command]
async fn read_text_file<R: Runtime>(app: tauri::AppHandle<R>, url: String) -> Result<Option<PickedTextFile>, String> {
    #[cfg(any(target_os = "ios", target_os = "android"))]
    {
        let Some(handle) = app.state::<Mobile<R>>().0.clone() else {
            return Err("no native plugin".into());
        };
        handle
            .run_mobile_plugin_async::<Option<PickedTextFile>>("readTextFile", ReadTextFileArgs { url })
            .await
            .map_err(|e| e.to_string())
    }
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    {
        let _ = (app, url);
        Err("only on phones".into())
    }
}

#[cfg(target_os = "android")]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DetectClipboardPayload {
    has_url: bool,
}

#[cfg(target_os = "android")]
#[derive(Deserialize)]
struct ClipboardTextPayload {
    text: Option<String>,
}

#[tauri::command]
async fn detect_clipboard_url<R: Runtime>(app: tauri::AppHandle<R>) -> Result<bool, String> {
    #[cfg(target_os = "ios")]
    {
        let Some(handle) = app.state::<Mobile<R>>().0.clone() else {
            return Ok(false);
        };
        handle
            .run_mobile_plugin_async::<bool>("detectClipboardUrl", Value::Null)
            .await
            .map_err(|e| e.to_string())
    }
    #[cfg(target_os = "android")]
    {
        let Some(handle) = app.state::<Mobile<R>>().0.clone() else {
            return Ok(false);
        };
        let res = handle
            .run_mobile_plugin_async::<DetectClipboardPayload>("detectClipboardUrl", Value::Null)
            .await
            .map_err(|e| e.to_string())?;
        Ok(res.has_url)
    }
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    {
        let _ = app;
        Ok(false)
    }
}

#[tauri::command]
async fn read_clipboard_text<R: Runtime>(app: tauri::AppHandle<R>) -> Result<Option<String>, String> {
    #[cfg(target_os = "ios")]
    {
        let Some(handle) = app.state::<Mobile<R>>().0.clone() else {
            return Ok(None);
        };
        handle
            .run_mobile_plugin_async::<Option<String>>("readClipboardText", Value::Null)
            .await
            .map_err(|e| e.to_string())
    }
    #[cfg(target_os = "android")]
    {
        let Some(handle) = app.state::<Mobile<R>>().0.clone() else {
            return Ok(None);
        };
        let res = handle
            .run_mobile_plugin_async::<ClipboardTextPayload>("readClipboardText", Value::Null)
            .await
            .map_err(|e| e.to_string())?;
        Ok(res.text)
    }
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    {
        let _ = app;
        Ok(None)
    }
}

#[tauri::command]
async fn set_appearance<R: Runtime>(app: tauri::AppHandle<R>, mode: String) -> Result<(), String> {
    #[cfg(any(target_os = "ios", target_os = "android"))]
    {
        run(&app, "setAppearance", AppearanceArgs { mode })
    }
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    {
        let _ = (app, mode);
        Ok(())
    }
}

#[cfg(target_os = "android")]
#[derive(Deserialize)]
struct PendingUrlsPayload {
    urls: Vec<String>,
}

#[tauri::command]
async fn take_pending_urls<R: Runtime>(app: tauri::AppHandle<R>) -> Result<Vec<String>, String> {
    #[cfg(target_os = "android")]
    {
        let Some(handle) = app.state::<Mobile<R>>().0.clone() else {
            return Ok(vec![]);
        };
        let res = handle
            .run_mobile_plugin_async::<PendingUrlsPayload>("takePendingUrls", Value::Null)
            .await
            .map_err(|e| e.to_string())?;
        Ok(res.urls)
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Ok(vec![])
    }
}

/// Android sideload updates. Both commands read the fixed manifest `subcast.qiaomu.ai/download/mobile.json`
/// natively (it sends no CORS headers), so the page can never point the installer at another APK.
/// `check_update` returns {version, notes, size}; `install_update` downloads the APK, checks its sha256 and opens the
/// system installer, sending `update-progress` {received, total} while it downloads.
async fn android_only<R: Runtime>(app: tauri::AppHandle<R>, method: &str) -> Result<Value, String> {
    #[cfg(target_os = "android")]
    {
        let Some(handle) = app.state::<Mobile<R>>().0.clone() else { return Err("no native plugin".into()) };
        handle.run_mobile_plugin_async::<Value>(method, Value::Null).await.map_err(|e| e.to_string())
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, method);
        Err("only on Android".into())
    }
}

#[tauri::command]
async fn check_update<R: Runtime>(app: tauri::AppHandle<R>) -> Result<Value, String> {
    android_only(app, "checkUpdate").await
}

#[tauri::command]
async fn install_update<R: Runtime>(app: tauri::AppHandle<R>) -> Result<Value, String> {
    android_only(app, "installUpdate").await
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("mobile")
        .invoke_handler(tauri::generate_handler![share, export_pdf, render_speech, now_playing, clear_now_playing, insets, selection_feedback, podcast_audio, update_glass_dock, present_settings_index, pick_text_file, save_photo, set_appearance, read_text_file, detect_clipboard_url, read_clipboard_text, take_pending_urls, check_update, install_update])
        .setup(|app, api| {
            #[cfg(target_os = "android")]
            let handle = Some(api.register_android_plugin("ai.qiaomu.subcast.mobileplugin", "MobilePlugin")?);
            #[cfg(target_os = "ios")]
            let handle = Some(api.register_ios_plugin(init_plugin_mobile)?);
            #[cfg(not(any(target_os = "ios", target_os = "android")))]
            let handle = { let _ = api; None };
            app.manage(Mobile::<R>(handle));
            Ok(())
        })
        .build()
}
