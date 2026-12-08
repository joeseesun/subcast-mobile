const COMMANDS: &[&str] = &["share", "export_pdf", "render_speech", "now_playing", "clear_now_playing", "insets", "selection_feedback", "podcast_audio", "youtube_session", "update_glass_dock", "present_settings_index", "pick_text_file", "save_photo", "set_appearance", "read_text_file", "detect_clipboard_url", "read_clipboard_text", "take_pending_urls", "check_update", "install_update", "register_listener", "remove_listener"];

fn main() {
    tauri_plugin::Builder::new(COMMANDS).android_path("android").ios_path("ios").build();
}
