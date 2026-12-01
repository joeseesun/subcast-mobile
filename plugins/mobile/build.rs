const COMMANDS: &[&str] = &["share", "now_playing", "clear_now_playing", "insets", "selection_feedback", "podcast_audio", "youtube_session", "update_glass_dock", "present_settings_index", "pick_text_file", "save_photo", "register_listener", "remove_listener"];

fn main() {
    tauri_plugin::Builder::new(COMMANDS).android_path("android").ios_path("ios").build();
}
