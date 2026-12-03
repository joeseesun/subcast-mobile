# Agent notes for SubCast Mobile

The iOS / Android build of SubCast (desktop: `../subcast`). Read README.md first. Reply to the owner in Chinese.

- **Checks before a PR**: `npx tsc --noEmit -p .`, `npm run i18n -- --strict`, `cd src-tauri && cargo test --lib`.
  Interface text goes through `t("中文")` with translations in `src/locales/{en,ja,zh-TW}.ts`.
- **Git**: short branch → PR → merge commit; never push to `main`.
- **Shipping** is a store build (TestFlight / Play or a signed APK). There is no updater and no interface hot update.
  TestFlight: `scripts/testflight.sh <build-number> [whats-new-zh] [whats-new-en]` (bump the build number every upload; **NEVER bump `CFBundleShortVersionString` for TestFlight** — keep it pinned to the open, already-approved `1.0.2` train (`1.0.0` is live on the App Store and closed) so external `公开测试` avoids Apple Beta App Review, while Android keeps bumping `version` for self-updates; key and IDs live in `~/.appstoreconnect/`, never in the repo). Default behavior distributes to BOTH the internal
  group `内部测试` (automatic) and the external group `公开测试` via `scripts/testflight-external.mjs` (pass
  `SKIP_EXTERNAL=1` only when explicitly skipping external testing).
- **Phones have no local ASR, no yt-dlp, no local AI agents.** Transcription is cloud only (`cloud.rs`); YouTube
  audio and streams come from InnerTube (`youtube.rs::streams`, chunked `download_stream`).
- **Tauri commands**: Rust function + `invoke_handler` + `src-tauri/build.rs` COMMANDS + `capabilities/default.json`.
  Native plugin commands (`plugins/mobile`): `build.rs` COMMANDS + `permissions/default.toml`. `addPluginListener`
  needs `register_listener` / `remove_listener` allowed there, or events silently never arrive.
- **Android**: the WebView has no `env(safe-area-inset-*)`; insets come from the plugin as `--safe-top/--safe-bottom`.
  Release serves the UI from `http://localhost:14327`, so cleartext stays allowed.
- **Android updates**: sideload builds update themselves from `subcast.qiaomu.ai/download/mobile.json`, which `scripts/release-android.sh --publish` writes (`src/lib/appUpdate.ts`, plugin `AppUpdater.kt`). The APK must be signed with the same release keystore, and the version must rise, or Android refuses the update. The Play edition (`--store`) drops `REQUEST_INSTALL_PACKAGES` and never checks.
- **Driving the simulator** (agent device access off): during `npm run ios`, write `public/__nav.json`
  (see `src/lib/devnav.ts`); WebView console lines land in `/tmp/subcast-webview.log`. Android: `adb shell input tap`
  uses the screen's real pixels, not the downscaled screenshot.
- **Auto-install to owner's iPhone**: After completing iOS or UI changes, automatically build (`VITE_STORE=1 npx tauri ios build --archive-only --export-method debugging --features store`), install `src-tauri/gen/apple/build/subcast-mobile_iOS.xcarchive/Products/Applications/SubCast.app` onto the connected physical iPhone (`xcrun devicectl list devices` → `available (paired)`, e.g. `向阳乔木`), and launch `ai.qiaomu.subcast.mobile` unless the user asks otherwise.
- **Full screen on iOS**: a full-screen AVPlayerViewController takes the WebView out of the window, so
  `requestAnimationFrame` stops and anything the page measures or pushes freezes. Native full screen gets its
  subtitles as a cue timeline (`video-cues`, `buildCues`); the web `<video>` fallback gets a WebVTT track.
- **WebView traps**: no `window.confirm/alert/prompt` (use `ask()` from `src/lib/confirm.ts`); select store slices with
  `useShallow`; never define components inside components.
- **Secrets**: never in the repo, logs or prompts (API keys, signing keys, Apple credentials).
- **Design**: no vertical side-stripe accents (border-left bars); prefer `lucide-react` icons over hand-drawn SVGs.
- **Reasoning / thinking models**: Reasoning models share `max_tokens` between hidden thinking and visible output, so reading a 3–5 hour transcript easily exhausts small caps with 0 visible text. Never pass small `maxTokens` (such as 160, 2500, 3600, or 8000) to `llmChat`: use `>= 32768` for full-episode/cross-podcast tasks (`>= 300_000` transcript chars for 5h+ episodes) and `>= 8192` for short utility calls. Always respect `settings.thinkingMode` (`"off" | "auto" | "high"`, default `"off"`) and preserve `llm.rs::chat`'s automatic thinking-disable hints, HTTP 400 budget step-down, and thinking-exhaustion retry.
