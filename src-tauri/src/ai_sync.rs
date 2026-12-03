//! [INPUT]: depends on serde and serde_json only (no IO, no app state)
//! [OUTPUT]: provides the AI-config sync object `AiConfig`, `SecretEntry`, `shared_settings`, `merge`,
//!           `apply_settings`, `same_content`, `is_local_only_provider`, `is_synced_key_account`
//! [POS]: the cross-device AI-config protocol (docs/SYNC.md "AI config"). The same file lives in two repos:
//!        subcast `crates/subcast-core/src/ai_sync.rs` and subcast-mobile `src-tauri/src/ai_sync.rs`.
//!        Keep them byte-identical. Each repo's sync.rs does the IO (storage, keychain, key ledger).
//! [PROTOCOL]: Update this header on change, then check CLAUDE.md

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::BTreeMap;

/// File name in the iCloud / WebDAV / local sync folder, beside `subcast-sync.json`.
pub const FILE_NAME: &str = "ai-config.json";
/// Object name in the E2EE Cloud Sync space (stored in the episodes slot: no server change).
pub const CLOUD_SLOT: &str = "_ai_config";
pub const VERSION: u32 = 1;
/// A deleted key stays as a tombstone this long, so a device that was offline does not bring it back.
pub const TOMBSTONE_TTL_MS: i64 = 90 * 24 * 3600 * 1000;

// ---- What is shared -------------------------------------------------------------------------------------

/// Settings both apps understand and that mean the same on both. Engine and voice choices (asrEngine,
/// ttsEngine, ttsVoice, ttsRate, ttsResource, asrLanguage) stay per device: what runs depends on the device.
/// A device applies only the names it knows; names it does not know pass through (`merge` keeps them).
pub const SHARED_KEYS: &[&str] = &[
    "providers",
    "defaultProvider",
    "defaultModel",
    "chatProvider",
    "chatModel",
    "articleProvider",
    "articleModel",
    "guideProvider",
    "guideModel",
    "chaptersProvider",
    "chaptersModel",
    "translateProvider",
    "translateModel",
    "translateMode",
    "translateQuality",
    "thinkingMode",
    "refine",
    "refineThinking",
    "refineModel",
    "reviewModel",
    "modelChosen",
    "chatPrompt",
    "chatPromptOn",
    "quickPrompts",
    "cloudAsr",
    "ttsServices",
];

/// Providers, prompts, and speech services shared regardless of whether per-device model selection is synced.
pub const SHARED_ASSET_KEYS: &[&str] = &[
    "providers",
    "chatPrompt",
    "chatPromptOn",
    "quickPrompts",
    "cloudAsr",
    "ttsServices",
];

/// Task slots: a provider id and the model picked for it.
const SLOTS: &[(&str, &str)] = &[
    ("defaultProvider", "defaultModel"),
    ("chatProvider", "chatModel"),
    ("articleProvider", "articleModel"),
    ("guideProvider", "guideModel"),
    ("chaptersProvider", "chaptersModel"),
    ("translateProvider", "translateModel"),
];

/// A provider that only works on the device that set it up: a local CLI agent, or a server on loopback.
pub fn is_local_only_provider(id: &str, def: Option<&Value>) -> bool {
    if id.starts_with("agent:") || id.starts_with("cli-") {
        return true;
    }
    let Some(obj) = def.and_then(Value::as_object) else { return false };
    if obj.get("protocol").and_then(Value::as_str) == Some("cli") || obj.get("group").and_then(Value::as_str) == Some("local") {
        return true;
    }
    let url = obj.get("baseUrl").and_then(Value::as_str).unwrap_or("").to_ascii_lowercase();
    ["://localhost", "://127.0.0.1", "://0.0.0.0", "://[::1]"].iter().any(|h| url.contains(h))
}

/// Keychain accounts that travel: provider keys, `asr.<id>`, `tts.<id>`. Never the sync credentials.
pub fn is_synced_key_account(account: &str) -> bool {
    let a = account.trim();
    !a.is_empty() && !a.starts_with("sync.") && a != "opencode-session"
}

fn local_slot(settings: &Map<String, Value>, slot: &str) -> bool {
    let id = settings.get(slot).and_then(Value::as_str).unwrap_or("");
    !id.is_empty() && is_local_only_provider(id, settings.get("providers").and_then(|p| p.get(id)))
}

/// The shared part of an app's settings object. When `include_models` is false, active task model slots
/// stay per device while providers, prompts, and speech service configs still sync.
pub fn shared_settings_with_models(settings: &Value, include_models: bool) -> BTreeMap<String, Value> {
    let mut out = BTreeMap::new();
    let Some(obj) = settings.as_object() else { return out };
    let keys = if include_models { SHARED_KEYS } else { SHARED_ASSET_KEYS };
    for &key in keys {
        let Some(v) = obj.get(key).filter(|v| !v.is_null()) else { continue };
        if key == "providers" {
            let kept: Map<String, Value> = v
                .as_object()
                .map(|m| m.iter().filter(|(id, def)| !is_local_only_provider(id, Some(def))).map(|(k, v)| (k.clone(), v.clone())).collect())
                .unwrap_or_default();
            out.insert(key.to_string(), Value::Object(kept));
        } else {
            out.insert(key.to_string(), v.clone());
        }
    }
    if include_models {
        for &(slot, model) in SLOTS {
            if local_slot(obj, slot) {
                out.remove(slot);
                out.remove(model);
            }
        }
    }
    out
}

/// The shared part of an app's settings object. Local-only providers are left out, and so is any slot that
/// points at one (with its model): the other device could not run it.
pub fn shared_settings(settings: &Value) -> BTreeMap<String, Value> {
    shared_settings_with_models(settings, true)
}

// ---- The object -----------------------------------------------------------------------------------------

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SecretEntry {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    pub updated_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deleted_at: Option<i64>,
}

impl SecretEntry {
    fn ts(&self) -> i64 {
        self.updated_at.max(self.deleted_at.unwrap_or(0))
    }
    pub fn is_deleted(&self) -> bool {
        self.deleted_at.is_some_and(|d| d >= self.updated_at)
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiConfig {
    pub version: u32,
    pub updated_at: i64,
    pub device_id: String,
    /// Last-writer-wins as a whole on `settings_updated_at`; names only the loser has are kept.
    #[serde(default)]
    pub settings: BTreeMap<String, Value>,
    #[serde(default)]
    pub settings_updated_at: i64,
    /// Per account, last-writer-wins with tombstones. Only devices that turned on key sync write them; on iCloud
    /// Drive and WebDAV they sit in the file as plain text (the user chose that), on Cloud Sync encrypted.
    #[serde(default)]
    pub keys: BTreeMap<String, SecretEntry>,
}

fn newer_key(a: &SecretEntry, b: &SecretEntry) -> SecretEntry {
    match a.ts().cmp(&b.ts()) {
        std::cmp::Ordering::Greater => a.clone(),
        std::cmp::Ordering::Less => b.clone(),
        // Same moment: a live key beats a deletion, a value beats an empty one.
        std::cmp::Ordering::Equal => match (a.is_deleted(), b.is_deleted()) {
            (true, false) => b.clone(),
            (false, false) if a.value.as_deref().unwrap_or("").is_empty() => b.clone(),
            _ => a.clone(),
        },
    }
}

/// Merges this device's object with the stored one. A missing account is not a deletion (a device with key sync
/// off sends none): only a tombstone deletes. Keys other devices wrote are kept either way.
pub fn merge(local: &AiConfig, remote: Option<&AiConfig>, now_ms: i64) -> AiConfig {
    let winner_remote = remote.filter(|r| !r.settings.is_empty() && (r.settings_updated_at > local.settings_updated_at || local.settings.is_empty()));
    let (mut settings, settings_updated_at, loser) = match winner_remote {
        Some(r) => (r.settings.clone(), r.settings_updated_at.max(1), Some(&local.settings)),
        None => (local.settings.clone(), local.settings_updated_at, remote.map(|r| &r.settings)),
    };
    // Names the winner does not have (a setting the other app lacks, a slot it left out) stay.
    for (k, v) in loser.into_iter().flatten() {
        settings.entry(k.clone()).or_insert_with(|| v.clone());
    }

    let mut keys: BTreeMap<String, SecretEntry> = local.keys.iter().filter(|(a, _)| is_synced_key_account(a)).map(|(a, e)| (a.clone(), e.clone())).collect();
    for (acc, entry) in remote.map(|r| &r.keys).into_iter().flatten() {
        if !is_synced_key_account(acc) {
            continue;
        }
        keys.entry(acc.clone()).and_modify(|cur| *cur = newer_key(cur, entry)).or_insert_with(|| entry.clone());
    }
    let cutoff = now_ms - TOMBSTONE_TTL_MS;
    keys.retain(|_, e| !(e.is_deleted() && e.deleted_at.unwrap_or(0) < cutoff));

    AiConfig { version: VERSION, updated_at: now_ms, device_id: local.device_id.clone(), settings, settings_updated_at, keys }
}

/// The same content (ignores who wrote it and when): nothing to upload.
pub fn same_content(a: &AiConfig, b: &AiConfig) -> bool {
    a.settings == b.settings && a.settings_updated_at == b.settings_updated_at && a.keys == b.keys
}

/// Preserves the remote device's per-provider `model` fields inside `merged` when uploading from a device
/// whose per-device model sync is disabled, so changing a model on phone does not clobber desktop defaults.
pub fn preserve_remote_provider_models(merged: &mut AiConfig, remote: Option<&AiConfig>) {
    let Some(remote_providers) = remote.and_then(|r| r.settings.get("providers")).and_then(Value::as_object) else {
        return;
    };
    let Some(merged_providers) = merged.settings.get_mut("providers").and_then(Value::as_object_mut) else {
        return;
    };
    for (id, def) in merged_providers.iter_mut() {
        let Some(rem_model) = remote_providers.get(id).and_then(|d| d.get("model")).and_then(Value::as_str).filter(|s| !s.is_empty()) else {
            continue;
        };
        if let Some(obj) = def.as_object_mut() {
            obj.insert("model".to_string(), Value::String(rem_model.to_string()));
        }
    }
}

/// Writes shared settings into this device's settings object. When `sync_models` is false, only providers/prompts/speech
/// assets apply and this device's active task slots + per-provider chosen models stay untouched.
pub fn apply_settings_with_mode(
    stored: &mut Map<String, Value>,
    shared: &BTreeMap<String, Value>,
    known: &[&str],
    sync_models: bool,
) -> bool {
    let before = stored.clone();
    let mut skip: Vec<&str> = Vec::new();
    for &(slot, model) in SLOTS {
        if local_slot(stored, slot) {
            skip.push(slot);
            skip.push(model);
        }
    }
    for (k, v) in shared {
        if !known.contains(&k.as_str()) || skip.contains(&k.as_str()) {
            continue;
        }
        if !sync_models && !SHARED_ASSET_KEYS.contains(&k.as_str()) {
            continue;
        }
        if k == "providers" {
            let local_providers = stored.get("providers").and_then(Value::as_object);
            let mut next: Map<String, Value> = local_providers
                .map(|m| m.iter().filter(|(id, def)| is_local_only_provider(id, Some(def))).map(|(k, v)| (k.clone(), v.clone())).collect())
                .unwrap_or_default();
            for (id, def) in v.as_object().into_iter().flatten() {
                if !is_local_only_provider(id, Some(def)) {
                    let mut entry = def.clone();
                    if !sync_models {
                        if let Some(local_model) = local_providers
                            .and_then(|m| m.get(id))
                            .and_then(|d| d.get("model"))
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                        {
                            if let Some(obj) = entry.as_object_mut() {
                                obj.insert("model".to_string(), Value::String(local_model.to_string()));
                            }
                        }
                    }
                    next.insert(id.clone(), entry);
                }
            }
            stored.insert(k.clone(), Value::Object(next));
        } else {
            stored.insert(k.clone(), v.clone());
        }
    }
    *stored != before
}

/// Writes shared settings into this device's settings object. `known` is the list of names this app uses.
/// This device's local-only providers stay, and a slot set to one of them is not replaced.
/// Returns whether anything changed.
pub fn apply_settings(stored: &mut Map<String, Value>, shared: &BTreeMap<String, Value>, known: &[&str]) -> bool {
    apply_settings_with_mode(stored, shared, known, true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn cfg(settings: Value, ts: i64, keys: &[(&str, SecretEntry)]) -> AiConfig {
        AiConfig {
            version: VERSION,
            updated_at: ts,
            device_id: "d".into(),
            settings: settings.as_object().unwrap().iter().map(|(k, v)| (k.clone(), v.clone())).collect(),
            settings_updated_at: ts,
            keys: keys.iter().map(|(a, e)| (a.to_string(), e.clone())).collect(),
        }
    }
    fn live(v: &str, ts: i64) -> SecretEntry {
        SecretEntry { value: Some(v.into()), updated_at: ts, deleted_at: None }
    }

    #[test]
    fn local_only_providers_and_their_slots_stay_home() {
        let s = json!({
            "providers": { "agent:claude": {}, "ollama": { "baseUrl": "http://localhost:11434" }, "deepseek": { "model": "v4" } },
            "chatProvider": "agent:claude", "chatModel": "x", "translateProvider": "deepseek", "asrEngine": "local",
        });
        let out = shared_settings(&s);
        assert_eq!(out["providers"], json!({ "deepseek": { "model": "v4" } }));
        assert!(!out.contains_key("chatProvider") && !out.contains_key("chatModel"));
        assert_eq!(out["translateProvider"], "deepseek");
        assert!(!out.contains_key("asrEngine"), "engine choices are per device");
    }

    #[test]
    fn newer_settings_win_but_names_only_the_loser_has_survive() {
        let desktop = cfg(json!({ "chatProvider": "openai", "defaultProvider": "deepseek" }), 100, &[]);
        let mobile = cfg(json!({ "chatProvider": "anthropic" }), 200, &[]);
        let m = merge(&desktop, Some(&mobile), 300);
        assert_eq!(m.settings["chatProvider"], "anthropic");
        assert_eq!(m.settings["defaultProvider"], "deepseek", "mobile does not know defaultProvider: it stays");
        assert_eq!(m.settings_updated_at, 200);
        let back = merge(&mobile, Some(&desktop), 300);
        assert_eq!(back.settings["chatProvider"], "anthropic");
        assert_eq!(back.settings["defaultProvider"], "deepseek");
    }

    #[test]
    fn keys_merge_per_account_with_tombstones() {
        let gone = SecretEntry { value: None, updated_at: 50, deleted_at: Some(150) };
        let a = cfg(json!({}), 1, &[("deepseek", live("old", 100)), ("openai", gone.clone()), ("sync.cloud", live("no", 999))]);
        let b = cfg(json!({}), 1, &[("deepseek", live("new", 200)), ("openai", live("k", 120))]);
        let m = merge(&a, Some(&b), 1000);
        assert_eq!(m.keys["deepseek"].value.as_deref(), Some("new"));
        assert!(m.keys["openai"].is_deleted(), "a deletion after the last edit wins");
        assert!(!m.keys.contains_key("sync.cloud"));
        let late = merge(&a, Some(&b), 150 + TOMBSTONE_TTL_MS + 1);
        assert!(!late.keys.contains_key("openai"), "old tombstones are dropped");
    }

    #[test]
    fn a_device_without_key_sync_keeps_the_others_keys() {
        let others = cfg(json!({}), 1, &[("openai", live("sk", 5))]);
        let mine = cfg(json!({ "chatProvider": "openai" }), 9, &[]);
        let m = merge(&mine, Some(&others), 10);
        assert_eq!(m.keys["openai"].value.as_deref(), Some("sk"));
    }

    #[test]
    fn apply_keeps_this_devices_local_choices() {
        let mut stored = json!({
            "providers": { "agent:claude": { "protocol": "cli" }, "openai": { "model": "a" } },
            "chatProvider": "agent:claude", "chatModel": "sonnet", "translateProvider": "openai",
        })
        .as_object()
        .unwrap()
        .clone();
        let shared: BTreeMap<String, Value> = [
            ("providers".to_string(), json!({ "deepseek": { "model": "v4" } })),
            ("chatProvider".to_string(), json!("deepseek")),
            ("translateProvider".to_string(), json!("deepseek")),
            ("defaultProvider".to_string(), json!("deepseek")),
        ]
        .into_iter()
        .collect();
        let known = ["providers", "chatProvider", "chatModel", "translateProvider"];
        assert!(apply_settings(&mut stored, &shared, &known));
        assert_eq!(stored["chatProvider"], "agent:claude");
        assert_eq!(stored["translateProvider"], "deepseek");
        assert_eq!(stored["providers"], json!({ "agent:claude": { "protocol": "cli" }, "deepseek": { "model": "v4" } }));
        assert!(!stored.contains_key("defaultProvider"), "a name this app does not know is not written");
        assert!(!apply_settings(&mut stored, &shared, &known), "applying twice changes nothing");
    }

    #[test]
    fn independent_model_mode_shares_providers_without_overwriting_device_models() {
        let mut stored = json!({
            "providers": {
                "deepseek": { "protocol": "openai", "baseUrl": "https://api.deepseek.com/v1", "model": "deepseek-flash" }
            },
            "chatProvider": "deepseek",
            "chatModel": "",
            "translateProvider": "google-gemini"
        })
        .as_object()
        .unwrap()
        .clone();
        let remote = cfg(
            json!({
                "providers": {
                    "deepseek": { "protocol": "openai", "baseUrl": "https://api.deepseek.com/v1", "model": "deepseek-v4-pro" },
                    "anthropic": { "protocol": "anthropic", "baseUrl": "https://api.anthropic.com", "model": "claude-opus-5-5" }
                },
                "chatProvider": "anthropic",
                "chatModel": "claude-opus-5-5",
                "translateProvider": "anthropic",
                "chatPrompt": "concise"
            }),
            200,
            &[],
        );
        let local_assets = shared_settings_with_models(&Value::Object(stored.clone()), false);
        assert!(!local_assets.contains_key("chatProvider"));
        assert!(local_assets.contains_key("providers"));

        let mut merged = merge(
            &AiConfig {
                version: VERSION,
                updated_at: 250,
                device_id: "mobile".into(),
                settings: local_assets,
                settings_updated_at: 250,
                keys: BTreeMap::new(),
            },
            Some(&remote),
            250,
        );
        preserve_remote_provider_models(&mut merged, Some(&remote));
        assert_eq!(merged.settings["providers"]["deepseek"]["model"], "deepseek-v4-pro");
        assert_eq!(merged.settings["chatProvider"], "anthropic");

        let known = ["providers", "chatProvider", "chatModel", "translateProvider", "chatPrompt"];
        assert!(apply_settings_with_mode(&mut stored, &merged.settings, &known, false));
        assert_eq!(stored["chatProvider"], "deepseek", "mobile keeps its own active slot");
        assert_eq!(stored["translateProvider"], "google-gemini");
        assert_eq!(stored["providers"]["deepseek"]["model"], "deepseek-flash", "mobile keeps its own provider model");
        assert_eq!(stored["chatPrompt"], "concise", "prompts still sync");
    }
}
