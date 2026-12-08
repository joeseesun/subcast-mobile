const COMMANDS: &[&str] = &[
    "youtube_access_status", "youtube_disconnect", "youtube_import_session", "youtube_sign_in", "youtube_check_access", "youtube_safari_settings", "youtube_diagnostics",
    "add_subscription", "youtube_channel_feed", "refresh_show", "refresh_all", "list_shows", "mark_show_seen", "list_episodes", "recent_episodes", "get_episode", "remove_show", "set_progress", "set_watched", "mark_show_watched", "search_podcasts", "search_show", "search_library", "library_stats", "load_transcript", "fetch_official_transcript", "official_transcript_doc", "transcribe", "save_transcript", "cancel_job", "get_blob", "set_blob", "get_settings", "set_settings", "set_api_key", "has_api_key", "llm_chat", "translate_texts", "shared_transcript", "shared_exists", "shared_guide", "share_guide", "shared_article", "share_article", "shared_chapters", "share_chapters", "log_listen", "listening_stats", "export_opml", "share_translation", "ui_ready", "refresh_config", "youtube_stream", "audio_stream", "prepare_youtube", "youtube_tracks", "use_youtube_track", "qiaomu_detail", "preview_show", "list_models", "tts_speak", "tts_synthesize", "clear_tts_cache", "cached_show", "save_image", "download_episode", "list_downloads", "delete_download", "clear_downloads", "storage_info", "clear_temp", "full_notes", "sync_status", "sync_icloud_pick_folder", "sync_icloud_clear_folder", "sync_webdav_test", "sync_run", "sync_cloud_info", "sync_cloud_create", "sync_cloud_join", "sync_cloud_leave", "take_pending_urls",
];

fn main() {
    println!("cargo:rerun-if-changed=../scripts/youtube-session.js");
    println!("cargo:rerun-if-changed=../scripts/bundle-youtube.mjs");
    println!("cargo:rerun-if-changed=../package-lock.json");
    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let is_store = std::env::var_os("CARGO_FEATURE_STORE").is_some();
    if !is_store && matches!(target_os.as_str(), "ios" | "android") {
        let output = std::path::PathBuf::from(std::env::var_os("OUT_DIR").expect("OUT_DIR missing")).join("youtube-session.js");
        let result = std::process::Command::new("node").arg("../scripts/bundle-youtube.mjs").arg(output)
            .status().expect("无法启动 YouTube 浏览器模块构建");
        assert!(result.success(), "YouTube 浏览器模块构建失败");
    }
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(COMMANDS))).expect("failed to run tauri-build");
}
