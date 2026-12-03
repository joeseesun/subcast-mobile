//! Cross-device synchronization over iCloud Drive (via native iOS security-scoped folder bookmark),
//! WebDAV, and zero-registration E2EE Cloud Sync (`subcast-sync.json` v2 + `episodes/<episode_id>.json`).
use crate::{db, llm, model::*, net, AppState, Fetched};
use anyhow::{anyhow, Result};
use once_cell::sync::Lazy;
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio::sync::Mutex as AsyncMutex;
use crate::ai_sync;

pub const SYNC_FILE_NAME: &str = "subcast-sync.json";
pub const SYNC_SCHEMA_VERSION: u32 = 2;
pub const WEBDAV_KEY_ACCOUNT: &str = "sync.webdav";
pub const CLOUD_KEY_ACCOUNT: &str = "sync.cloud";
pub const DEFAULT_CLOUD_SYNC_URL: &str = "https://subcast.qiaomu.ai";
const CLOUD_WIRE_VERSION: u8 = 1;
const SYNC_KEY_LEN: usize = 20;
const BASE32_ALPHABET: &[u8; 32] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const TOMBSTONE_TTL_MS: i64 = 90 * 24 * 3600 * 1000;
const MAX_SYNC_EPISODES: usize = 5000;

/// The shared AI settings (ai_sync::SHARED_KEYS) this app has. The rest pass through untouched.
const KNOWN_AI_KEYS: &[&str] = &[
    "providers",
    "chatProvider",
    "chatModel",
    "translateProvider",
    "translateMode",
    "translateQuality",
    "refine",
    "refineThinking",
    "refineModel",
    "reviewModel",
    "modelChosen",
    "thinkingMode",
    "chatPrompt",
    "chatPromptOn",
    "quickPrompts",
    "cloudAsr",
    "ttsServices",
];

const BUILTIN_PROVIDER_IDS: &[&str] = &[
    "deepseek",
    "siliconflow",
    "tokendance",
    "openrouter",
    "opencode-go",
    "anthropic",
    "openai",
    "google-gemini",
    "moonshot",
    "zhipu",
    "qwen-cn",
    "doubao",
    "minimax-cn",
    "stepfun",
    "qianfan",
    "hunyuan",
    "mimo",
    "mimo-token-plan",
    "xai",
    "mistral",
    "groq",
    "perplexity",
    "nvidia",
    "together",
    "fireworks",
    "cerebras",
    "custom",
];

const BUILTIN_ASR_ACCOUNTS: &[&str] = &[
    "asr.doubao",
    "asr.deepseek",
    "asr.siliconflow",
    "asr.groq",
    "asr.openai",
    "asr.glm",
    "asr.stepfun",
];

const BUILTIN_TTS_ACCOUNTS: &[&str] = &[
    "tts.doubao",
    "tts.elevenlabs",
    "tts.custom",
    "tts.qwen",
    "tts.minimax",
    "tts.openai",
    "tts.siliconflow",
    "tts.mimo",
    "tts.mimo-token-plan",
    "tts.deepseek",
];

static SYNC_LOCK: Lazy<AsyncMutex<()>> = Lazy::new(|| AsyncMutex::new(()));

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct SyncConfig {
    #[serde(default)]
    pub cloud_enabled: bool,
    #[serde(default)]
    pub cloud_url: String,
    #[serde(default)]
    pub icloud_enabled: bool,
    #[serde(default)]
    pub icloud_dir: String,
    #[serde(default)]
    pub webdav_enabled: bool,
    #[serde(default)]
    pub webdav_url: String,
    #[serde(default = "default_webdav_path")]
    pub webdav_path: String,
    #[serde(default)]
    pub webdav_username: String,
    #[serde(default = "default_true")]
    pub auto_sync: bool,
    #[serde(default = "default_true")]
    pub sync_progress: bool,
    #[serde(default = "default_true")]
    pub sync_content: bool,
    #[serde(default = "default_true")]
    pub sync_ai: bool,
    /// Sync active task model slots & per-provider selected models (off by default so each device can pick its own models).
    #[serde(default)]
    pub sync_ai_models: bool,
}

fn default_webdav_path() -> String {
    "/SubCast".to_string()
}

fn default_true() -> bool {
    true
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SyncSubscription {
    pub feed_url: String,
    #[serde(default = "default_kind")]
    pub kind: String,
    #[serde(default)]
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cover: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alias: Option<String>,
    pub updated_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deleted_at: Option<i64>,
}

fn default_kind() -> String {
    "podcast".to_string()
}

impl SyncSubscription {
    fn effective_ts(&self) -> i64 {
        self.updated_at.max(self.deleted_at.unwrap_or(0))
    }

    fn is_deleted(&self) -> bool {
        self.deleted_at.is_some_and(|d| d >= self.updated_at)
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SyncEpisodeState {
    pub progress: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub watched: Option<String>,
    pub updated_at: i64,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SyncBlobEntry {
    pub data: String,
    pub updated_at: i64,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ContentIndexEntry {
    pub updated_at: i64,
    pub hash: String,
    #[serde(default)]
    pub kinds: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EpisodeSyncBundle {
    pub episode_id: String,
    #[serde(default)]
    pub blobs: BTreeMap<String, SyncBlobEntry>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SyncSnapshot {
    pub version: u32,
    pub updated_at: i64,
    pub device_id: String,
    #[serde(default)]
    pub subscriptions: Vec<SyncSubscription>,
    #[serde(default)]
    pub episodes: BTreeMap<String, SyncEpisodeState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub favorites: Option<SyncBlobEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notes: Option<SyncBlobEntry>,
    #[serde(default)]
    pub content_index: BTreeMap<String, ContentIndexEntry>,
}

/// The AI-config object and its key entries: the cross-device protocol in ai_sync.rs.
pub use crate::ai_sync::{AiConfig as SyncAiConfig, SecretEntry as SyncSecretEntry};

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct ICloudStatus {
    pub available: bool,
    #[serde(default)]
    pub configured: bool,
    #[serde(default)]
    pub mode: String,
    pub path: String,
    pub has_file: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BackendSyncSummary {
    pub backend: String,
    pub synced_at: i64,
    pub added_shows: usize,
    pub removed_shows: usize,
    pub updated_episodes: usize,
    #[serde(default)]
    pub updated_content: usize,
    #[serde(default)]
    pub updated_ai: usize,
    pub uploaded: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CloudPairingInfo {
    pub sync_code: String,
    pub qr_uri: String,
    pub space_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cloud_url: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
struct StoredSyncStatus {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    cloud: Option<BackendSyncSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    icloud: Option<BackendSyncSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    webdav: Option<BackendSyncSummary>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SyncStatus {
    pub icloud: ICloudStatus,
    #[serde(default)]
    pub cloud_paired: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_cloud: Option<BackendSyncSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_icloud: Option<BackendSyncSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_webdav: Option<BackendSyncSummary>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct SyncReport {
    pub results: Vec<BackendSyncSummary>,
    pub shows_changed: bool,
    pub settings_changed: bool,
    #[serde(default)]
    pub blobs_changed: bool,
}

pub fn canonical_feed_key(url: &str) -> String {
    let trimmed = url.trim();
    if let Some(cid) = crate::feeds::youtube_channel_id_from_feed(trimmed) {
        return crate::feeds::channel_feed(&cid);
    }
    if let Some(rest) = trimmed.split("xiaoyuzhoufm.com/podcast/").nth(1) {
        let pid: String = rest.chars().take_while(|c| c.is_ascii_hexdigit()).collect();
        if pid.len() == 24 {
            return format!("https://www.xiaoyuzhoufm.com/podcast/{}", pid.to_ascii_lowercase());
        }
    }
    if trimmed.contains('?') || trimmed.contains('#') {
        trimmed.to_string()
    } else {
        trimmed.trim_end_matches('/').to_string()
    }
}

fn is_safe_ep_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 80
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn non_empty_opt(s: Option<&str>) -> Option<String> {
    s.map(str::trim).filter(|v| !v.is_empty()).map(str::to_string)
}

fn merge_sub_pair(a: &SyncSubscription, b: &SyncSubscription) -> SyncSubscription {
    let (winner, loser) = if a.effective_ts() > b.effective_ts() {
        (a, b)
    } else if b.effective_ts() > a.effective_ts() {
        (b, a)
    } else if !a.is_deleted() && b.is_deleted() {
        (a, b)
    } else if a.is_deleted() && !b.is_deleted() {
        (b, a)
    } else {
        (a, b)
    };
    let mut out = winner.clone();
    if !out.is_deleted() {
        if out.title.trim().is_empty() && !loser.title.trim().is_empty() {
            out.title = loser.title.clone();
        }
        if out.kind.trim().is_empty() && !loser.kind.trim().is_empty() {
            out.kind = loser.kind.clone();
        }
        if out.author.is_none() {
            out.author = loser.author.clone();
        }
        if out.cover.is_none() {
            out.cover = loser.cover.clone();
        }
        if out.link.is_none() {
            out.link = loser.link.clone();
        }
        if out.alias.is_none() {
            out.alias = loser.alias.clone();
        }
    }
    out
}

fn merge_ep_pair(a: &SyncEpisodeState, b: &SyncEpisodeState) -> SyncEpisodeState {
    if a.updated_at > b.updated_at {
        return a.clone();
    }
    if b.updated_at > a.updated_at {
        return b.clone();
    }
    let progress = a.progress.max(b.progress);
    let watched = match (a.watched.as_deref(), b.watched.as_deref()) {
        (Some("done"), _) | (_, Some("done")) => Some("done".to_string()),
        (Some(x), _) => Some(x.to_string()),
        (_, Some(y)) => Some(y.to_string()),
        _ => None,
    };
    SyncEpisodeState {
        progress,
        watched,
        updated_at: a.updated_at,
    }
}

fn merge_chat_archive(a: &SyncBlobEntry, b: &SyncBlobEntry) -> Option<SyncBlobEntry> {
    let arr_a = serde_json::from_str::<Vec<Value>>(&a.data).ok()?;
    let arr_b = serde_json::from_str::<Vec<Value>>(&b.data).ok()?;
    let mut by_id: HashMap<String, (Value, i64)> = HashMap::new();
    for (arr, ts) in [(arr_a, a.updated_at), (arr_b, b.updated_at)] {
        for item in arr {
            let key = item
                .get("id")
                .and_then(|v| v.as_str())
                .map(str::to_string)
                .unwrap_or_else(|| item.to_string());
            by_id
                .entry(key)
                .and_modify(|cur| {
                    if ts > cur.1 {
                        *cur = (item.clone(), ts);
                    }
                })
                .or_insert((item, ts));
        }
    }
    let mut items: Vec<Value> = by_id.into_values().map(|(v, _)| v).collect();
    items.sort_by(|x, y| {
        let ax = x.get("at").and_then(|v| v.as_i64()).unwrap_or(0);
        let ay = y.get("at").and_then(|v| v.as_i64()).unwrap_or(0);
        ay.cmp(&ax)
    });
    Some(SyncBlobEntry {
        data: serde_json::to_string(&items).ok()?,
        updated_at: a.updated_at.max(b.updated_at),
    })
}

const TRANSCRIPT_SYNC_KIND: &str = "transcript-sync";
const MAX_TRANSCRIPT_SYNC_BYTES: usize = 2_000_000;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct SyncTranscriptSegment {
    start: f64,
    end: f64,
    text: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct SyncTranscriptPayload {
    v: u32,
    source: String,
    language: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    asr_model: Option<String>,
    segments: Vec<SyncTranscriptSegment>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    zh: Option<Vec<Option<String>>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    zh_engine: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    zh_tier: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    zh_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    zh_prompt_v: Option<String>,
}

fn transcript_source_score(source: &str, asr_model: Option<&str>) -> u32 {
    let s = source.trim().to_ascii_lowercase();
    if matches!(s.as_str(), "qiaomu" | "official" | "podcast-transcript" | "rss") {
        return 40;
    }
    if s.starts_with("shared:") {
        let inner = s.trim_start_matches("shared:");
        if inner.contains("qwen3") || inner.contains("whisper") || inner.contains("cloud") {
            return 28;
        }
        return 22;
    }
    if matches!(s.as_str(), "qwen3" | "whisper" | "cloud" | "youtube-manual" | "youtube-auto-polished")
        || asr_model.is_some_and(|m| !m.trim().is_empty())
    {
        return 32;
    }
    if s == "youtube-auto" {
        return 10;
    }
    15
}

fn translation_quality_score(p: &SyncTranscriptPayload) -> u32 {
    let Some(items) = p.zh.as_ref() else { return 0 };
    if items.len() != p.segments.len() || items.is_empty() {
        return 0;
    }
    let filled = items
        .iter()
        .filter(|x| x.as_deref().is_some_and(|s| !s.trim().is_empty()))
        .count();
    if filled == 0 {
        return 0;
    }
    let tier = p.zh_tier.as_deref().unwrap_or("");
    let eng = p.zh_engine.as_deref().unwrap_or("");
    let base = match (tier, eng) {
        ("refined", _) => 40,
        ("best", _) => 30,
        ("fast", _) | (_, "llm") => 20,
        (_, "shared") | (_, "youtube") => 14,
        ("google", _) | (_, "google") => 5,
        _ => 12,
    };
    ((base * filled as u64) / items.len() as u64).max(1) as u32
}

fn segments_signature(segs: &[SyncTranscriptSegment]) -> (usize, String) {
    let mut h = Sha256::new();
    for s in segs {
        h.update(s.text.trim().as_bytes());
        h.update(b"\n");
    }
    (segs.len(), hex::encode(h.finalize()))
}

fn merge_transcript_sync(a: &SyncBlobEntry, b: &SyncBlobEntry) -> Option<SyncBlobEntry> {
    let pa: SyncTranscriptPayload = serde_json::from_str(&a.data).ok()?;
    let pb: SyncTranscriptPayload = serde_json::from_str(&b.data).ok()?;
    let same_segs = segments_signature(&pa.segments) == segments_signature(&pb.segments);
    let score_a = if same_segs {
        translation_quality_score(&pa)
    } else {
        transcript_source_score(&pa.source, pa.asr_model.as_deref()) + translation_quality_score(&pa)
    };
    let score_b = if same_segs {
        translation_quality_score(&pb)
    } else {
        transcript_source_score(&pb.source, pb.asr_model.as_deref()) + translation_quality_score(&pb)
    };
    if score_a > score_b {
        return Some(a.clone());
    }
    if score_b > score_a {
        return Some(b.clone());
    }
    if b.updated_at > a.updated_at {
        Some(b.clone())
    } else {
        Some(a.clone())
    }
}

pub fn merge_blob_entry(kind: &str, a: &SyncBlobEntry, b: &SyncBlobEntry) -> SyncBlobEntry {
    if kind == TRANSCRIPT_SYNC_KIND {
        if let Some(merged) = merge_transcript_sync(a, b) {
            return merged;
        }
    }
    if kind == "chat-archive" {
        if let Some(merged) = merge_chat_archive(a, b) {
            return merged;
        }
    }
    if a.updated_at > b.updated_at {
        return a.clone();
    }
    if b.updated_at > a.updated_at {
        return b.clone();
    }
    if kind == "chat" {
        let len_a = serde_json::from_str::<Vec<Value>>(&a.data).map(|v| v.len()).unwrap_or(0);
        let len_b = serde_json::from_str::<Vec<Value>>(&b.data).map(|v| v.len()).unwrap_or(0);
        if len_b > len_a {
            return b.clone();
        }
        if len_a > len_b {
            return a.clone();
        }
    }
    if a.data.is_empty() && !b.data.is_empty() {
        return b.clone();
    }
    if b.data.len() > a.data.len() {
        return b.clone();
    }
    a.clone()
}

fn merge_opt_blob(kind: &str, a: Option<&SyncBlobEntry>, b: Option<&SyncBlobEntry>) -> Option<SyncBlobEntry> {
    match (a, b) {
        (Some(x), Some(y)) => Some(merge_blob_entry(kind, x, y)),
        (Some(x), None) => Some(x.clone()),
        (None, Some(y)) => Some(y.clone()),
        (None, None) => None,
    }
}

pub fn bundle_hash(blobs: &BTreeMap<String, SyncBlobEntry>) -> String {
    let canonical: BTreeMap<&String, &String> = blobs.iter().map(|(k, v)| (k, &v.data)).collect();
    let json = serde_json::to_string(&canonical).unwrap_or_default();
    short_hash(&json, 16)
}

pub fn index_entry_for(bundle: &EpisodeSyncBundle) -> ContentIndexEntry {
    let updated_at = bundle.blobs.values().map(|b| b.updated_at).max().unwrap_or(0);
    let kinds = bundle.blobs.keys().cloned().collect();
    ContentIndexEntry {
        updated_at,
        hash: bundle_hash(&bundle.blobs),
        kinds,
    }
}

pub fn merge_episode_bundles(local: &EpisodeSyncBundle, remote: &EpisodeSyncBundle) -> EpisodeSyncBundle {
    let mut blobs = BTreeMap::new();
    let keys: BTreeSet<&String> = local.blobs.keys().chain(remote.blobs.keys()).collect();
    for k in keys {
        if let Some(merged) = merge_opt_blob(k, local.blobs.get(k), remote.blobs.get(k)) {
            blobs.insert(k.clone(), merged);
        }
    }
    EpisodeSyncBundle {
        episode_id: local.episode_id.clone(),
        blobs,
    }
}

pub fn merge_snapshots(
    local: &SyncSnapshot,
    remote: Option<&SyncSnapshot>,
    sync_progress: bool,
    sync_content: bool,
    now_ms: i64,
) -> SyncSnapshot {
    let mut by_key: BTreeMap<String, SyncSubscription> = BTreeMap::new();
    for s in &local.subscriptions {
        let key = canonical_feed_key(&s.feed_url);
        if key.is_empty() {
            continue;
        }
        by_key
            .entry(key)
            .and_modify(|cur| *cur = merge_sub_pair(cur, s))
            .or_insert_with(|| s.clone());
    }
    if let Some(rem) = remote {
        for s in &rem.subscriptions {
            let key = canonical_feed_key(&s.feed_url);
            if key.is_empty() {
                continue;
            }
            by_key
                .entry(key)
                .and_modify(|cur| *cur = merge_sub_pair(cur, s))
                .or_insert_with(|| s.clone());
        }
    }
    let cutoff = now_ms - TOMBSTONE_TTL_MS;
    let subscriptions: Vec<SyncSubscription> = by_key
        .into_values()
        .filter(|s| !(s.is_deleted() && s.deleted_at.unwrap_or(0) < cutoff))
        .collect();

    let mut episodes: BTreeMap<String, SyncEpisodeState> = BTreeMap::new();
    if sync_progress {
        for (id, st) in &local.episodes {
            episodes.insert(id.clone(), st.clone());
        }
        if let Some(rem) = remote {
            for (id, st) in &rem.episodes {
                episodes
                    .entry(id.clone())
                    .and_modify(|cur| *cur = merge_ep_pair(cur, st))
                    .or_insert_with(|| st.clone());
            }
        }
        if episodes.len() > MAX_SYNC_EPISODES {
            let mut items: Vec<(String, SyncEpisodeState)> = episodes.into_iter().collect();
            items.sort_by(|a, b| b.1.updated_at.cmp(&a.1.updated_at).then_with(|| a.0.cmp(&b.0)));
            items.truncate(MAX_SYNC_EPISODES);
            episodes = items.into_iter().collect();
        }
    } else if let Some(rem) = remote {
        episodes = rem.episodes.clone();
    }

    let (favorites, notes) = if sync_content {
        (
            merge_opt_blob("favorites", local.favorites.as_ref(), remote.and_then(|r| r.favorites.as_ref())),
            merge_opt_blob("notes", local.notes.as_ref(), remote.and_then(|r| r.notes.as_ref())),
        )
    } else {
        (
            remote.and_then(|r| r.favorites.clone()),
            remote.and_then(|r| r.notes.clone()),
        )
    };

    let content_index = if sync_content {
        BTreeMap::new()
    } else {
        remote.map(|r| r.content_index.clone()).unwrap_or_default()
    };

    SyncSnapshot {
        version: SYNC_SCHEMA_VERSION,
        updated_at: now_ms,
        device_id: local.device_id.clone(),
        subscriptions,
        episodes,
        favorites,
        notes,
        content_index,
    }
}

pub fn snapshots_content_equal(a: &SyncSnapshot, b: &SyncSnapshot) -> bool {
    if a.version != b.version
        || a.subscriptions.len() != b.subscriptions.len()
        || a.episodes.len() != b.episodes.len()
        || a.favorites != b.favorites
        || a.notes != b.notes
        || a.content_index != b.content_index
    {
        return false;
    }
    let mut sa: Vec<(&String, &SyncSubscription)> = a.subscriptions.iter().map(|s| (&s.feed_url, s)).collect();
    let mut sb: Vec<(&String, &SyncSubscription)> = b.subscriptions.iter().map(|s| (&s.feed_url, s)).collect();
    sa.sort_by(|x, y| canonical_feed_key(x.0).cmp(&canonical_feed_key(y.0)));
    sb.sort_by(|x, y| canonical_feed_key(x.0).cmp(&canonical_feed_key(y.0)));
    sa.into_iter().zip(sb).all(|((_, x), (_, y))| x == y) && a.episodes == b.episodes
}

fn parse_snapshot(raw: &str) -> Result<SyncSnapshot> {
    let snap: SyncSnapshot = serde_json::from_str(raw).map_err(|_| anyhow!("同步文件格式无效"))?;
    if snap.version > SYNC_SCHEMA_VERSION {
        return Err(anyhow!("同步文件版本过新，请先升级 SubCast"));
    }
    Ok(snap)
}

// ---- WebDAV transport -----------------------------------------------------------------------------

pub fn webdav_urls(base_url: &str, remote_path: &str) -> Result<(Vec<String>, String, String)> {
    let base = base_url.trim().trim_end_matches('/');
    if !(base.starts_with("http://") || base.starts_with("https://")) {
        return Err(anyhow!("请填写有效的 WebDAV 服务器地址（以 https:// 开头）"));
    }
    let mut segs: Vec<String> = remote_path
        .split('/')
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "." && *s != "..")
        .map(|s| urlencoding::encode(s).into_owned())
        .collect();
    if segs.is_empty() {
        segs.push("SubCast".to_string());
    }
    let mut dirs = Vec::with_capacity(segs.len());
    let mut cur = base.to_string();
    for s in &segs {
        cur = format!("{cur}/{s}");
        dirs.push(cur.clone());
    }
    let dir = dirs.last().unwrap();
    let file_url = format!("{dir}/{SYNC_FILE_NAME}");
    let tmp_url = format!("{dir}/{SYNC_FILE_NAME}.tmp");
    Ok((dirs, file_url, tmp_url))
}

fn webdav_episode_urls(dir_url: &str, ep_id: &str) -> (String, String, String) {
    let ep_dir = format!("{dir_url}/episodes");
    let file_url = format!("{ep_dir}/{ep_id}.json");
    let tmp_url = format!("{ep_dir}/{ep_id}.json.tmp");
    (ep_dir, file_url, tmp_url)
}

fn resolve_webdav_creds(username: &str, password_override: Option<&str>) -> Result<(String, String)> {
    let user = username.trim().to_string();
    if user.is_empty() {
        return Err(anyhow!("请先填写 WebDAV 用户名"));
    }
    let pass = password_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| llm::get_key(WEBDAV_KEY_ACCOUNT))
        .ok_or_else(|| anyhow!("请先填写 WebDAV 密码"))?;
    Ok((user, pass))
}

async fn send_retry<F, Fut>(mut make: F) -> Result<reqwest::Response>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = std::result::Result<reqwest::Response, reqwest::Error>>,
{
    let mut last: Option<anyhow::Error> = None;
    for attempt in 0..3u64 {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_millis(attempt * attempt * 500)).await;
        }
        match make().await {
            Ok(res) if res.status().is_server_error() || res.status().as_u16() == 429 => {
                last = Some(anyhow!("WebDAV 请求失败（HTTP {}）", res.status().as_u16()));
            }
            Ok(res) => return Ok(res),
            Err(e) if e.is_connect() || e.is_timeout() || e.is_request() => {
                last = Some(net::describe(e));
            }
            Err(e) => return Err(net::describe(e)),
        }
    }
    Err(last.unwrap_or_else(|| anyhow!("WebDAV 请求失败")))
}

fn auth_err() -> anyhow::Error {
    anyhow!("WebDAV 账号或密码错误（坚果云请使用应用密码）")
}

fn dir_collection_url(url: &str) -> String {
    let trimmed = url.trim().trim_end_matches('/');
    format!("{trimmed}/")
}

async fn webdav_dir_exists(dir_url: &str, user: &str, pass: &str) -> Result<bool> {
    let propfind = Method::from_bytes(b"PROPFIND")?;
    let target = dir_collection_url(dir_url);
    let res = send_retry(|| {
        net::client()
            .request(propfind.clone(), &target)
            .basic_auth(user, Some(pass))
            .header("Depth", "0")
            .send()
    })
    .await?;
    let code = res.status().as_u16();
    if code == 401 || code == 403 {
        return Err(auth_err());
    }
    Ok(res.status().is_success() || code == 207)
}

async fn webdav_ensure_dirs(dirs: &[String], user: &str, pass: &str) -> Result<()> {
    let mkcol = Method::from_bytes(b"MKCOL")?;
    for dir in dirs {
        let target = dir_collection_url(dir);
        let res = send_retry(|| {
            net::client()
                .request(mkcol.clone(), &target)
                .basic_auth(user, Some(pass))
                .send()
        })
        .await?;
        let code = res.status().as_u16();
        match code {
            200 | 201 | 204 | 405 => {}
            401 | 403 => return Err(auth_err()),
            301 | 302 | 409 => {
                if !webdav_dir_exists(&target, user, pass).await? {
                    return Err(anyhow!("无法创建 WebDAV 目录（HTTP {code}）"));
                }
            }
            _ => return Err(anyhow!("无法创建 WebDAV 目录（HTTP {code}）")),
        }
    }
    Ok(())
}

pub async fn test_webdav(
    base_url: &str,
    remote_path: &str,
    username: &str,
    password_override: Option<&str>,
) -> Result<String> {
    let (dirs, _, _) = webdav_urls(base_url, remote_path)?;
    let (user, pass) = resolve_webdav_creds(username, password_override)?;
    let base = dir_collection_url(base_url);
    let propfind = Method::from_bytes(b"PROPFIND")?;
    let res = send_retry(|| {
        net::client()
            .request(propfind.clone(), &base)
            .basic_auth(&user, Some(&pass))
            .header("Depth", "0")
            .send()
    })
    .await?;
    let code = res.status().as_u16();
    if code == 401 || code == 403 {
        return Err(auth_err());
    }
    if code == 404 {
        return Err(anyhow!("WebDAV 地址不存在，请检查服务器地址"));
    }
    if code == 405 {
        let opt = send_retry(|| {
            net::client()
                .request(Method::OPTIONS, &base)
                .basic_auth(&user, Some(&pass))
                .send()
        })
        .await?;
        if matches!(opt.status().as_u16(), 401 | 403) {
            return Err(auth_err());
        }
        if !opt.status().is_success() {
            return Err(anyhow!("WebDAV 连接失败（HTTP {}）", opt.status().as_u16()));
        }
    } else if !res.status().is_success() && code != 207 {
        return Err(anyhow!("WebDAV 连接失败（HTTP {code}）"));
    }
    webdav_ensure_dirs(&dirs, &user, &pass).await?;
    Ok("连接成功".to_string())
}

async fn webdav_get_text(file_url: &str, user: &str, pass: &str) -> Result<Option<String>> {
    let res = send_retry(|| net::client().get(file_url).basic_auth(user, Some(pass)).send()).await?;
    let code = res.status().as_u16();
    if code == 404 {
        return Ok(None);
    }
    if code == 401 || code == 403 {
        return Err(auth_err());
    }
    if !res.status().is_success() {
        return Err(anyhow!("读取 WebDAV 同步文件失败（HTTP {code}）"));
    }
    Ok(Some(res.text().await?))
}

async fn webdav_put_atomic(file_url: &str, tmp_url: &str, user: &str, pass: &str, body: Vec<u8>) -> Result<()> {
    let tmp_url = format!("{tmp_url}.{}", uuid::Uuid::new_v4());
    let put_tmp = send_retry(|| {
        net::client()
            .put(&tmp_url)
            .basic_auth(user, Some(pass))
            .header("Content-Type", "application/json; charset=utf-8")
            .body(body.clone())
            .send()
    })
    .await?;
    if matches!(put_tmp.status().as_u16(), 401 | 403) {
        return Err(auth_err());
    }
    if put_tmp.status().is_success() {
        let mv = Method::from_bytes(b"MOVE")?;
        let move_res = send_retry(|| {
            net::client()
                .request(mv.clone(), &tmp_url)
                .basic_auth(user, Some(pass))
                .header("Destination", file_url)
                .header("Overwrite", "T")
                .send()
        })
        .await;
        if let Ok(r) = move_res {
            if r.status().is_success() {
                return Ok(());
            }
        }
    }

    let put_direct = send_retry(|| {
        net::client()
            .put(file_url)
            .basic_auth(user, Some(pass))
            .header("Content-Type", "application/json; charset=utf-8")
            .body(body.clone())
            .send()
    })
    .await;
    let _ = net::client()
        .delete(&tmp_url)
        .basic_auth(user, Some(pass))
        .send()
        .await;
    let status = put_direct?.status();
    let code = status.as_u16();
    if code == 401 || code == 403 {
        return Err(auth_err());
    }
    if !status.is_success() {
        return Err(anyhow!("上传 WebDAV 同步文件失败（HTTP {code}）"));
    }
    Ok(())
}

// ---- Zero-registration E2EE Cloud Sync transport ----------------------------------------------------

#[derive(Clone, Debug)]
struct CloudKeys {
    space_id: String,
    auth_token: String,
    enc_key: [u8; 32],
}

pub fn encode_sync_code(raw: &[u8; SYNC_KEY_LEN]) -> String {
    let mut chars = String::with_capacity(32);
    let mut buffer: u32 = 0;
    let mut bits_left: u8 = 0;
    for &byte in raw {
        buffer = (buffer << 8) | u32::from(byte);
        bits_left += 8;
        while bits_left >= 5 {
            bits_left -= 5;
            let idx = ((buffer >> bits_left) & 0x1f) as usize;
            chars.push(BASE32_ALPHABET[idx] as char);
        }
    }
    if bits_left > 0 {
        let idx = ((buffer << (5 - bits_left)) & 0x1f) as usize;
        chars.push(BASE32_ALPHABET[idx] as char);
    }
    let mut out = String::from("SC1");
    for chunk in chars.as_bytes().chunks(4) {
        out.push('-');
        out.push_str(std::str::from_utf8(chunk).unwrap_or_default());
    }
    out
}

pub fn decode_sync_code(input: &str) -> Result<[u8; SYNC_KEY_LEN]> {
    let cleaned: String = input
        .trim()
        .to_ascii_uppercase()
        .chars()
        .filter(|c| *c != '-' && !c.is_whitespace())
        .collect();
    let payload = cleaned.strip_prefix("SC1").unwrap_or(&cleaned);
    if payload.len() != 32 {
        return Err(anyhow!("同步口令格式无效，请检查后重试"));
    }
    let mut out = [0u8; SYNC_KEY_LEN];
    let mut out_idx = 0usize;
    let mut buffer: u32 = 0;
    let mut bits_left: u8 = 0;
    for b in payload.bytes() {
        let val = match b {
            b'A'..=b'Z' => b - b'A',
            b'2'..=b'7' => 26 + (b - b'2'),
            _ => return Err(anyhow!("同步口令包含无效字符，请检查后重试")),
        };
        buffer = (buffer << 5) | u32::from(val);
        bits_left += 5;
        if bits_left >= 8 {
            bits_left -= 8;
            if out_idx < SYNC_KEY_LEN {
                out[out_idx] = ((buffer >> bits_left) & 0xff) as u8;
                out_idx += 1;
            }
        }
    }
    if out_idx != SYNC_KEY_LEN || bits_left != 0 {
        return Err(anyhow!("同步口令长度无效"));
    }
    Ok(out)
}

pub fn parse_pairing_input(input: &str) -> Result<([u8; SYNC_KEY_LEN], Option<String>)> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err(anyhow!("请输入同步口令或扫描配对二维码"));
    }
    if let Ok(url) = reqwest::Url::parse(trimmed) {
        if url.scheme().eq_ignore_ascii_case("subcast") {
            let mut key_param: Option<String> = None;
            let mut url_param: Option<String> = None;
            for (k, v) in url.query_pairs() {
                if k == "k" && !v.trim().is_empty() {
                    key_param = Some(v.into_owned());
                } else if k == "u" && !v.trim().is_empty() {
                    let u = v.trim().trim_end_matches('/').to_string();
                    if u.starts_with("http://") || u.starts_with("https://") {
                        url_param = Some(u);
                    }
                }
            }
            let code = key_param.ok_or_else(|| anyhow!("配对链接里缺少同步口令"))?;
            return Ok((decode_sync_code(&code)?, url_param));
        }
    }
    Ok((decode_sync_code(trimmed)?, None))
}

fn derive_cloud_keys(raw: &[u8; SYNC_KEY_LEN]) -> CloudKeys {
    let mut h_space = Sha256::new();
    h_space.update(b"subcast:sync:v1:space:");
    h_space.update(raw);
    let space_hex = hex::encode(h_space.finalize());

    let mut h_auth = Sha256::new();
    h_auth.update(b"subcast:sync:v1:auth:");
    h_auth.update(raw);
    let auth_token = hex::encode(h_auth.finalize());

    let mut h_enc = Sha256::new();
    h_enc.update(b"subcast:sync:v1:enc:");
    h_enc.update(raw);
    let enc_digest = h_enc.finalize();
    let mut enc_key = [0u8; 32];
    enc_key.copy_from_slice(&enc_digest);

    CloudKeys {
        space_id: space_hex[..32].to_string(),
        auth_token,
        enc_key,
    }
}

fn effective_cloud_base(cloud_url: &str) -> Result<String> {
    let raw = cloud_url.trim().trim_end_matches('/');
    if raw.is_empty() {
        return Ok(DEFAULT_CLOUD_SYNC_URL.to_string());
    }
    if !(raw.starts_with("http://") || raw.starts_with("https://")) {
        return Err(anyhow!("请填写有效的云同步服务器地址（以 https:// 开头）"));
    }
    Ok(raw.to_string())
}

fn make_pairing_info(raw: &[u8; SYNC_KEY_LEN], cloud_url: &str) -> CloudPairingInfo {
    let sync_code = encode_sync_code(raw);
    let keys = derive_cloud_keys(raw);
    let custom_url = {
        let trimmed = cloud_url.trim().trim_end_matches('/');
        if !trimmed.is_empty() && trimmed != DEFAULT_CLOUD_SYNC_URL {
            Some(trimmed.to_string())
        } else {
            None
        }
    };
    let mut qr_uri = format!("subcast://sync?k={}", urlencoding::encode(&sync_code));
    if let Some(ref u) = custom_url {
        qr_uri.push_str("&u=");
        qr_uri.push_str(&urlencoding::encode(u));
    }
    CloudPairingInfo {
        sync_code,
        qr_uri,
        space_id: keys.space_id,
        cloud_url: custom_url,
    }
}

fn encrypt_cloud_blob(enc_key: &[u8; 32], aad: &[u8], plain_json: &[u8]) -> Result<Vec<u8>> {
    use flate2::write::GzEncoder;
    use flate2::Compression;
    use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM};
    use ring::rand::{SecureRandom, SystemRandom};

    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder.write_all(plain_json)?;
    let compressed = encoder.finish()?;

    let mut nonce_bytes = [0u8; 12];
    SystemRandom::new()
        .fill(&mut nonce_bytes)
        .map_err(|_| anyhow!("生成加密随机数失败"))?;

    let unbound = UnboundKey::new(&AES_256_GCM, enc_key).map_err(|_| anyhow!("同步密钥初始化失败"))?;
    let key = LessSafeKey::new(unbound);
    let mut in_out = compressed;
    key.seal_in_place_append_tag(Nonce::assume_unique_for_key(nonce_bytes), Aad::from(aad), &mut in_out)
        .map_err(|_| anyhow!("加密同步数据失败"))?;

    let mut wire = Vec::with_capacity(1 + 12 + in_out.len());
    wire.push(CLOUD_WIRE_VERSION);
    wire.extend_from_slice(&nonce_bytes);
    wire.extend_from_slice(&in_out);
    Ok(wire)
}

fn decrypt_cloud_blob(enc_key: &[u8; 32], aad: &[u8], wire: &[u8]) -> Result<String> {
    use flate2::read::GzDecoder;
    use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM};

    if wire.len() <= 1 + 12 + 16 || wire[0] != CLOUD_WIRE_VERSION {
        return Err(anyhow!("云端同步数据版本不支持或已损坏"));
    }
    let mut nonce_bytes = [0u8; 12];
    nonce_bytes.copy_from_slice(&wire[1..13]);
    let mut buf = wire[13..].to_vec();

    let unbound = UnboundKey::new(&AES_256_GCM, enc_key).map_err(|_| anyhow!("同步密钥初始化失败"))?;
    let key = LessSafeKey::new(unbound);
    let plain = key
        .open_in_place(Nonce::assume_unique_for_key(nonce_bytes), Aad::from(aad), &mut buf)
        .map_err(|_| anyhow!("同步密钥不匹配或云端数据已损坏"))?;

    let mut decoder = GzDecoder::new(&*plain);
    let mut text = String::new();
    decoder.read_to_string(&mut text).map_err(|_| anyhow!("云端同步数据解压失败"))?;
    Ok(text)
}

pub fn cloud_create_space(cloud_url: &str) -> Result<CloudPairingInfo> {
    use ring::rand::{SecureRandom, SystemRandom};
    let mut raw = [0u8; SYNC_KEY_LEN];
    SystemRandom::new()
        .fill(&mut raw)
        .map_err(|_| anyhow!("生成同步密钥失败"))?;
    let info = make_pairing_info(&raw, cloud_url);
    llm::set_key(CLOUD_KEY_ACCOUNT, &info.sync_code)?;
    Ok(info)
}

pub fn cloud_join_space(input: &str, fallback_url: &str) -> Result<CloudPairingInfo> {
    let (raw, extracted_url) = parse_pairing_input(input)?;
    let chosen_url = extracted_url.as_deref().unwrap_or(fallback_url);
    let info = make_pairing_info(&raw, chosen_url);
    llm::set_key(CLOUD_KEY_ACCOUNT, &info.sync_code)?;
    Ok(info)
}

pub fn cloud_pairing_info(cloud_url: &str) -> Result<Option<CloudPairingInfo>> {
    let Some(saved) = llm::get_key(CLOUD_KEY_ACCOUNT) else {
        return Ok(None);
    };
    let Ok(raw) = decode_sync_code(&saved) else {
        return Ok(None);
    };
    Ok(Some(make_pairing_info(&raw, cloud_url)))
}

pub async fn cloud_leave_space(delete_remote: bool, cloud_url: &str) -> Result<()> {
    if delete_remote {
        if let Some(saved) = llm::get_key(CLOUD_KEY_ACCOUNT) {
            if let Ok(raw) = decode_sync_code(&saved) {
                let keys = derive_cloud_keys(&raw);
                let base = effective_cloud_base(cloud_url)?;
                let url = format!("{base}/api/v1/sync/{}", keys.space_id);
                let res = send_retry(|| {
                    net::client()
                        .delete(&url)
                        .bearer_auth(&keys.auth_token)
                        .send()
                })
                .await?;
                let code = res.status().as_u16();
                if code != 404 && !res.status().is_success() {
                    return Err(anyhow!("清空云端同步数据失败（HTTP {code}）"));
                }
            }
        }
    }
    llm::set_key(CLOUD_KEY_ACCOUNT, "")?;
    Ok(())
}

async fn cloud_get_bytes(url: &str, auth_token: &str) -> Result<Option<Vec<u8>>> {
    let res = send_retry(|| net::client().get(url).bearer_auth(auth_token).send()).await?;
    let code = res.status().as_u16();
    if code == 404 {
        return Ok(None);
    }
    if code == 401 || code == 403 {
        return Err(anyhow!("云同步密钥无效或已失效"));
    }
    if !res.status().is_success() {
        return Err(anyhow!("读取云端同步数据失败（HTTP {code}）"));
    }
    Ok(Some(res.bytes().await?.to_vec()))
}

async fn cloud_put_bytes(url: &str, auth_token: &str, body: Vec<u8>) -> Result<()> {
    let res = send_retry(|| {
        net::client()
            .put(url)
            .bearer_auth(auth_token)
            .header("Content-Type", "application/octet-stream")
            .body(body.clone())
            .send()
    })
    .await?;
    let code = res.status().as_u16();
    if code == 401 || code == 403 {
        return Err(anyhow!("云同步密钥无效或已失效"));
    }
    if code == 413 {
        return Err(anyhow!("云同步空间已满，请清理部分内容或使用自托管服务"));
    }
    if !res.status().is_success() {
        return Err(anyhow!("上传云端同步数据失败（HTTP {code}）"));
    }
    Ok(())
}

fn cloud_snapshot_aad(space_id: &str) -> Vec<u8> {
    format!("subcast:sync:v1:{space_id}:snapshot").into_bytes()
}

fn cloud_episode_aad(space_id: &str, ep_id: &str) -> Vec<u8> {
    format!("subcast:sync:v1:{space_id}:ep:{ep_id}").into_bytes()
}

// ---- Storage abstraction (Cloud / iOS iCloud plugin / Local folder / WebDAV) -------------------------

fn write_local_file(dir: &Path, rel_path: &str, bytes: &[u8]) -> Result<()> {
    let target = dir.join(rel_path);
    let parent = target.parent().ok_or_else(|| anyhow!("同步路径无效"))?;
    std::fs::create_dir_all(parent)?;
    let tmp = parent.join(format!(".subcast-sync.{}.tmp", uuid::Uuid::new_v4()));
    let res = (|| -> Result<()> {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        std::fs::rename(&tmp, &target)?;
        Ok(())
    })();
    if res.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    res
}

enum SyncStorage<'a> {
    Cloud {
        base_url: &'a str,
        keys: &'a CloudKeys,
    },
    IosICloud {
        app: &'a tauri::AppHandle,
    },
    LocalFolder {
        dir: &'a Path,
    },
    WebDav {
        root_dirs: &'a [String],
        base_dir_url: &'a str,
        user: &'a str,
        pass: &'a str,
        root_dirs_ready: bool,
        episodes_dir_ready: bool,
    },
}

impl SyncStorage<'_> {
    async fn read_snapshot(&self) -> Result<Option<SyncSnapshot>> {
        let raw = match self {
            SyncStorage::Cloud { base_url, keys } => {
                let url = format!("{base_url}/api/v1/sync/{}/snapshot", keys.space_id);
                match cloud_get_bytes(&url, &keys.auth_token).await? {
                    Some(wire) => Some(decrypt_cloud_blob(
                        &keys.enc_key,
                        &cloud_snapshot_aad(&keys.space_id),
                        &wire,
                    )?),
                    None => None,
                }
            }
            SyncStorage::IosICloud { app } => tauri_plugin_mobile::icloud_read(app, SYNC_FILE_NAME)
                .await
                .map_err(|e| anyhow!("{e}"))?,
            SyncStorage::LocalFolder { dir } => {
                let p = dir.join(SYNC_FILE_NAME);
                if p.exists() {
                    Some(tokio::fs::read_to_string(&p).await?)
                } else {
                    None
                }
            }
            SyncStorage::WebDav { base_dir_url, user, pass, .. } => {
                let file_url = format!("{base_dir_url}/{SYNC_FILE_NAME}");
                webdav_get_text(&file_url, user, pass).await?
            }
        };
        match raw {
            Some(text) => parse_snapshot(&text).map(Some),
            None => Ok(None),
        }
    }

    async fn write_snapshot(&mut self, snap: &SyncSnapshot) -> Result<()> {
        match self {
            SyncStorage::Cloud { base_url, keys } => {
                let json = serde_json::to_vec(snap)?;
                let wire = encrypt_cloud_blob(&keys.enc_key, &cloud_snapshot_aad(&keys.space_id), &json)?;
                let url = format!("{base_url}/api/v1/sync/{}/snapshot", keys.space_id);
                cloud_put_bytes(&url, &keys.auth_token, wire).await
            }
            SyncStorage::IosICloud { app } => {
                let text = serde_json::to_string_pretty(snap)?;
                tauri_plugin_mobile::icloud_write(app, SYNC_FILE_NAME, &text)
                    .await
                    .map_err(|e| anyhow!("{e}"))
            }
            SyncStorage::LocalFolder { dir } => {
                let text = serde_json::to_string_pretty(snap)?;
                write_local_file(dir, SYNC_FILE_NAME, text.as_bytes())
            }
            SyncStorage::WebDav { root_dirs, base_dir_url, user, pass, root_dirs_ready, .. } => {
                if !*root_dirs_ready {
                    webdav_ensure_dirs(root_dirs, user, pass).await?;
                    *root_dirs_ready = true;
                }
                let text = serde_json::to_string_pretty(snap)?;
                let file_url = format!("{base_dir_url}/{SYNC_FILE_NAME}");
                let tmp_url = format!("{base_dir_url}/{SYNC_FILE_NAME}.tmp");
                webdav_put_atomic(&file_url, &tmp_url, user, pass, text.into_bytes()).await
            }
        }
    }

    async fn read_episode(&self, ep_id: &str) -> Result<Option<EpisodeSyncBundle>> {
        let rel = format!("episodes/{ep_id}.json");
        let raw = match self {
            SyncStorage::Cloud { base_url, keys } => {
                let url = format!("{base_url}/api/v1/sync/{}/episodes/{ep_id}", keys.space_id);
                match cloud_get_bytes(&url, &keys.auth_token).await? {
                    Some(wire) => Some(decrypt_cloud_blob(
                        &keys.enc_key,
                        &cloud_episode_aad(&keys.space_id, ep_id),
                        &wire,
                    )?),
                    None => None,
                }
            }
            SyncStorage::IosICloud { app } => tauri_plugin_mobile::icloud_read(app, &rel)
                .await
                .map_err(|e| anyhow!("{e}"))?,
            SyncStorage::LocalFolder { dir } => {
                let p = dir.join(&rel);
                if p.exists() {
                    Some(tokio::fs::read_to_string(&p).await?)
                } else {
                    None
                }
            }
            SyncStorage::WebDav { base_dir_url, user, pass, .. } => {
                let (_, file_url, _) = webdav_episode_urls(base_dir_url, ep_id);
                webdav_get_text(&file_url, user, pass).await?
            }
        };
        let Some(text) = raw else { return Ok(None) };
        let bundle = serde_json::from_str::<EpisodeSyncBundle>(&text).map_err(|_| anyhow!("同步文件格式无效"))?;
        Ok(Some(bundle))
    }

    async fn write_episode(&mut self, bundle: &EpisodeSyncBundle) -> Result<()> {
        let rel = format!("episodes/{}.json", bundle.episode_id);
        match self {
            SyncStorage::Cloud { base_url, keys } => {
                let bytes = serde_json::to_vec(bundle)?;
                let wire = encrypt_cloud_blob(
                    &keys.enc_key,
                    &cloud_episode_aad(&keys.space_id, &bundle.episode_id),
                    &bytes,
                )?;
                let url = format!("{base_url}/api/v1/sync/{}/episodes/{}", keys.space_id, bundle.episode_id);
                cloud_put_bytes(&url, &keys.auth_token, wire).await
            }
            SyncStorage::IosICloud { app } => {
                let text = serde_json::to_string_pretty(bundle)?;
                tauri_plugin_mobile::icloud_write(app, &rel, &text)
                    .await
                    .map_err(|e| anyhow!("{e}"))
            }
            SyncStorage::LocalFolder { dir } => {
                let text = serde_json::to_string_pretty(bundle)?;
                write_local_file(dir, &rel, text.as_bytes())
            }
            SyncStorage::WebDav {
                root_dirs,
                base_dir_url,
                user,
                pass,
                root_dirs_ready,
                episodes_dir_ready,
            } => {
                let text = serde_json::to_string_pretty(bundle)?;
                let (ep_dir, file_url, tmp_url) = webdav_episode_urls(base_dir_url, &bundle.episode_id);
                if !*episodes_dir_ready {
                    let mut dirs_to_ensure = if *root_dirs_ready { Vec::new() } else { root_dirs.to_vec() };
                    dirs_to_ensure.push(ep_dir);
                    webdav_ensure_dirs(&dirs_to_ensure, user, pass).await?;
                    *root_dirs_ready = true;
                    *episodes_dir_ready = true;
                }
                webdav_put_atomic(&file_url, &tmp_url, user, pass, text.into_bytes()).await
            }
        }
    }

    async fn read_ai_config(&self) -> Result<Option<SyncAiConfig>> {
        let raw = match self {
            SyncStorage::Cloud { base_url, keys } => {
                let url = format!("{base_url}/api/v1/sync/{}/episodes/{}", keys.space_id, ai_sync::CLOUD_SLOT);
                match cloud_get_bytes(&url, &keys.auth_token).await? {
                    Some(wire) => Some(decrypt_cloud_blob(
                        &keys.enc_key,
                        &cloud_episode_aad(&keys.space_id, ai_sync::CLOUD_SLOT),
                        &wire,
                    )?),
                    None => None,
                }
            }
            SyncStorage::IosICloud { app } => tauri_plugin_mobile::icloud_read(app, ai_sync::FILE_NAME)
                .await
                .map_err(|e| anyhow!("{e}"))?,
            SyncStorage::LocalFolder { dir } => {
                let p = dir.join(ai_sync::FILE_NAME);
                if p.exists() {
                    Some(tokio::fs::read_to_string(&p).await?)
                } else {
                    None
                }
            }
            SyncStorage::WebDav { base_dir_url, user, pass, .. } => {
                let file_url = format!("{base_dir_url}/{}", ai_sync::FILE_NAME);
                webdav_get_text(&file_url, user, pass).await?
            }
        };
        let Some(text) = raw else { return Ok(None) };
        let cfg = serde_json::from_str::<SyncAiConfig>(&text).map_err(|_| anyhow!("同步文件格式无效"))?;
        Ok(Some(cfg))
    }

    async fn write_ai_config(&mut self, cfg: &SyncAiConfig) -> Result<()> {
        match self {
            SyncStorage::Cloud { base_url, keys } => {
                let bytes = serde_json::to_vec(cfg)?;
                let wire = encrypt_cloud_blob(
                    &keys.enc_key,
                    &cloud_episode_aad(&keys.space_id, ai_sync::CLOUD_SLOT),
                    &bytes,
                )?;
                let url = format!("{base_url}/api/v1/sync/{}/episodes/{}", keys.space_id, ai_sync::CLOUD_SLOT);
                cloud_put_bytes(&url, &keys.auth_token, wire).await
            }
            SyncStorage::IosICloud { app } => {
                let text = serde_json::to_string_pretty(cfg)?;
                tauri_plugin_mobile::icloud_write(app, ai_sync::FILE_NAME, &text)
                    .await
                    .map_err(|e| anyhow!("{e}"))
            }
            SyncStorage::LocalFolder { dir } => {
                let text = serde_json::to_string_pretty(cfg)?;
                write_local_file(dir, ai_sync::FILE_NAME, text.as_bytes())
            }
            SyncStorage::WebDav { root_dirs, base_dir_url, user, pass, root_dirs_ready, .. } => {
                if !*root_dirs_ready {
                    webdav_ensure_dirs(root_dirs, user, pass).await?;
                    *root_dirs_ready = true;
                }
                let text = serde_json::to_string_pretty(cfg)?;
                let file_url = format!("{base_dir_url}/{}", ai_sync::FILE_NAME);
                let tmp_url = format!("{base_dir_url}/{}.tmp", ai_sync::FILE_NAME);
                webdav_put_atomic(&file_url, &tmp_url, user, pass, text.into_bytes()).await
            }
        }
    }
}

pub fn is_synced_key_account(account: &str) -> bool {
    ai_sync::is_synced_key_account(account)
}

/// The shared part of the settings (ai_sync.rs): what a change to it stamps `sync.ai_updated_at` for.
pub fn extract_ai_settings_for_config(settings: &Value, sync_models: bool) -> BTreeMap<String, Value> {
    ai_sync::shared_settings_with_models(settings, sync_models)
}

pub fn extract_ai_settings(settings: &Value) -> BTreeMap<String, Value> {
    let sync_models = settings["sync"]["syncAiModels"].as_bool().unwrap_or(false);
    extract_ai_settings_for_config(settings, sync_models)
}

fn known_key_accounts(eff_settings: &Value, ledger: &[db::SyncKeyLedger]) -> BTreeSet<String> {
    let mut accounts: BTreeSet<String> = BTreeSet::new();
    for &id in BUILTIN_PROVIDER_IDS {
        accounts.insert(id.to_string());
    }
    for &acc in BUILTIN_ASR_ACCOUNTS {
        accounts.insert(acc.to_string());
    }
    for &acc in BUILTIN_TTS_ACCOUNTS {
        accounts.insert(acc.to_string());
    }
    if let Some(obj) = eff_settings.get("providers").and_then(|v| v.as_object()) {
        for (id, def) in obj {
            if is_synced_key_account(id) && !ai_sync::is_local_only_provider(id, Some(def)) {
                accounts.insert(id.clone());
            }
        }
    }
    if let Some(obj) = eff_settings.get("cloudAsr").and_then(|v| v.as_object()) {
        for id in obj.keys() {
            let acc = format!("asr.{id}");
            if is_synced_key_account(&acc) {
                accounts.insert(acc);
            }
        }
    }
    if let Some(obj) = eff_settings.get("ttsServices").and_then(|v| v.as_object()) {
        for id in obj.keys() {
            let acc = format!("tts.{id}");
            if is_synced_key_account(&acc) {
                accounts.insert(acc);
            }
        }
    }
    for item in ledger {
        if is_synced_key_account(&item.account) {
            accounts.insert(item.account.clone());
        }
    }
    accounts
}

/// This device's AI-config object, keys included when `with_keys` (the `syncAi` switch covers both).
fn build_local_ai_config(state: &AppState, eff_settings: &Value, with_keys: bool, sync_models: bool) -> Result<SyncAiConfig> {
    let (device_id, ledger, stored_ts) = {
        let conn = state.db.lock().unwrap();
        let device_id = crate::install_id(&conn);
        let ledger = db::list_sync_keys(&conn)?;
        let ts = db::get_setting(&conn, "sync.ai_updated_at")?
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(0);
        (device_id, ledger, ts)
    };
    let settings = extract_ai_settings_for_config(eff_settings, sync_models);
    let settings_updated_at = if stored_ts > 0 {
        stored_ts
    } else if !settings.is_empty() {
        1
    } else {
        0
    };
    let mut ledger_map: HashMap<String, &db::SyncKeyLedger> = HashMap::new();
    for item in &ledger {
        ledger_map.insert(item.account.clone(), item);
    }
    let mut keys = BTreeMap::new();
    for acc in known_key_accounts(eff_settings, &ledger).into_iter().filter(|_| with_keys) {
        let val = llm::get_key(&acc).map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
        let meta = ledger_map.get(&acc).copied();
        if let Some(v) = val {
            let updated_at = meta
                .filter(|m| m.deleted_at.is_none())
                .map(|m| m.updated_at.max(1))
                .unwrap_or(1);
            keys.insert(acc, SyncSecretEntry { value: Some(v), updated_at, deleted_at: None });
        } else if let Some(m) = meta.filter(|m| m.deleted_at.is_some()) {
            keys.insert(acc, SyncSecretEntry {
                value: None,
                updated_at: m.updated_at,
                deleted_at: m.deleted_at,
            });
        }
    }
    Ok(SyncAiConfig {
        version: ai_sync::VERSION,
        updated_at: now_ms(),
        device_id,
        settings,
        settings_updated_at,
        keys,
    })
}

fn apply_merged_ai_to_local(
    state: &AppState,
    local: &SyncAiConfig,
    merged: &SyncAiConfig,
    sync_models: bool,
) -> Result<(usize, bool)> {
    let mut updated_keys = 0usize;
    for (acc, entry) in &merged.keys {
        if !is_synced_key_account(acc) {
            continue;
        }
        let loc = local.keys.get(acc);
        if entry.is_deleted() {
            let del_at = entry.deleted_at.unwrap_or(entry.updated_at);
            if loc.is_some_and(|l| !l.is_deleted()) {
                let _ = llm::set_key(acc, "");
                updated_keys += 1;
            }
            let conn = state.db.lock().unwrap();
            let _ = db::upsert_sync_key(&conn, acc, Some(del_at), del_at);
        } else if let Some(val) = entry.value.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let local_val = loc.filter(|l| !l.is_deleted()).and_then(|l| l.value.as_deref());
            if local_val != Some(val) && llm::set_key(acc, val).is_ok() {
                updated_keys += 1;
            }
            let conn = state.db.lock().unwrap();
            let _ = db::upsert_sync_key(&conn, acc, None, entry.updated_at);
        }
    }
    {
        let conn = state.db.lock().unwrap();
        let _ = db::prune_sync_key_tombstones(&conn, now_ms() - TOMBSTONE_TTL_MS);
    }

    let mut settings_changed = false;
    let should_apply_settings = !merged.settings.is_empty()
        && (merged.settings_updated_at > local.settings_updated_at
            || ((local.settings.is_empty() || local.settings_updated_at <= 1) && merged.settings != local.settings));
    if should_apply_settings {
        let mut stored = get_app_settings(state)?;
        if stored.is_null() {
            stored = serde_json::json!({});
        }
        if let Some(obj) = stored.as_object_mut() {
            settings_changed = ai_sync::apply_settings_with_mode(obj, &merged.settings, KNOWN_AI_KEYS, sync_models);
            let conn = state.db.lock().unwrap();
            if settings_changed {
                let _ = db::set_setting(&conn, "app", &stored.to_string());
            }
            let _ = db::set_setting(&conn, "sync.ai_updated_at", &merged.settings_updated_at.to_string());
        }
    }

    Ok((updated_keys, settings_changed || updated_keys > 0))
}

// ---- Local state & orchestrator ---------------------------------------------------------------------

fn get_app_settings(state: &AppState) -> Result<Value> {
    let raw = db::get_setting(&state.db.lock().unwrap(), "app")?;
    Ok(raw.and_then(|r| serde_json::from_str(&r).ok()).unwrap_or(Value::Null))
}

fn read_config(state: &AppState) -> Result<(SyncConfig, Value)> {
    let eff = get_app_settings(state)?;
    let cfg: SyncConfig = if eff["sync"].is_object() {
        serde_json::from_value(eff["sync"].clone()).unwrap_or_default()
    } else {
        SyncConfig {
            auto_sync: true,
            sync_progress: true,
            sync_content: true,
            sync_ai: true,
            webdav_path: default_webdav_path(),
            ..Default::default()
        }
    };
    Ok((cfg, eff))
}

fn load_stored_status(state: &AppState) -> StoredSyncStatus {
    db::get_blob(&state.db.lock().unwrap(), "_sync", "status")
        .ok()
        .flatten()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save_stored_summary(state: &AppState, summary: &BackendSyncSummary) {
    let mut cur = load_stored_status(state);
    match summary.backend.as_str() {
        "cloud" => cur.cloud = Some(summary.clone()),
        "icloud" => cur.icloud = Some(summary.clone()),
        "webdav" => cur.webdav = Some(summary.clone()),
        _ => {}
    }
    if let Ok(json) = serde_json::to_string(&cur) {
        let _ = db::set_blob(&state.db.lock().unwrap(), "_sync", "status", &json);
    }
}

pub async fn icloud_status_for_app(app: Option<&tauri::AppHandle>) -> ICloudStatus {
    let Some(app_handle) = app else {
        return ICloudStatus {
            available: false,
            configured: false,
            mode: "unsupported".into(),
            path: String::new(),
            has_file: false,
            note: Some("当前设备不支持 iCloud 云盘".into()),
        };
    };
    match tauri_plugin_mobile::icloud_status(app_handle).await {
        Ok(val) => {
            let mut st: ICloudStatus = serde_json::from_value(val).unwrap_or_default();
            if !st.available && st.note.is_none() {
                st.note = Some(if st.mode == "unavailable" {
                    "未检测到 iCloud 云盘，请在系统设置中登录 Apple 账号并开启 iCloud 云盘".into()
                } else {
                    "当前设备不支持 iCloud 云盘".into()
                });
            } else if st.available && !st.configured && st.note.is_none() {
                st.note = Some("请先在设置里选择 iCloud 云盘同步文件夹".into());
            }
            st
        }
        Err(err) => ICloudStatus {
            available: false,
            configured: false,
            mode: "error".into(),
            path: String::new(),
            has_file: false,
            note: Some(err),
        },
    }
}

pub async fn sync_status(app: Option<&tauri::AppHandle>, state: &AppState) -> Result<SyncStatus> {
    let icloud = icloud_status_for_app(app).await;
    let stored = load_stored_status(state);
    let cloud_paired = llm::get_key(CLOUD_KEY_ACCOUNT)
        .and_then(|s| decode_sync_code(&s).ok())
        .is_some();
    Ok(SyncStatus {
        icloud,
        cloud_paired,
        last_cloud: stored.cloud,
        last_icloud: stored.icloud,
        last_webdav: stored.webdav,
    })
}

fn build_local_snapshot(
    state: &AppState,
    eff_settings: &Value,
    sync_progress: bool,
    sync_content: bool,
) -> Result<(SyncSnapshot, BTreeMap<String, EpisodeSyncBundle>)> {
    let conn = state.db.lock().unwrap();
    let device_id = crate::install_id(&conn);
    let shows = db::list_shows(&conn)?;
    let ledger_subs = db::list_sync_subs(&conn)?;
    let ledger_eps = if sync_progress {
        db::list_sync_episodes(&conn)?
    } else {
        Vec::new()
    };
    let synced_blobs = if sync_content {
        db::list_synced_blobs(&conn)?
    } else {
        Vec::new()
    };
    let mut bundles: BTreeMap<String, EpisodeSyncBundle> = BTreeMap::new();
    if sync_content {
        for tr in db::list_transcripts_for_sync(&conn)? {
            if !is_safe_ep_id(&tr.episode_id) {
                continue;
            }
            let Ok(segs) = serde_json::from_str::<Vec<SyncTranscriptSegment>>(&tr.segments_json) else {
                continue;
            };
            if segs.is_empty() {
                continue;
            }
            let zh_pair = db::get_blob_with_ts(&conn, &tr.episode_id, "zh").ok().flatten();
            let (zh_items, zh_ts) = match zh_pair {
                Some((raw, ts)) => {
                    let parsed = serde_json::from_str::<Vec<Option<String>>>(&raw)
                        .ok()
                        .filter(|v| v.len() == segs.len() && v.iter().any(|x| x.as_deref().is_some_and(|s| !s.trim().is_empty())));
                    let ts = if parsed.is_some() { ts } else { 0 };
                    (parsed, ts)
                }
                None => (None, 0),
            };
            let asr_model = db::get_blob(&conn, &tr.episode_id, "asr-meta")
                .ok()
                .flatten()
                .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                .and_then(|v| v["model"].as_str().map(str::to_string))
                .filter(|s| !s.trim().is_empty());
            let (zh_engine, zh_tier, zh_model, zh_prompt_v) = if zh_items.is_some() {
                (
                    db::get_blob(&conn, &tr.episode_id, "zh-engine").ok().flatten().filter(|s| !s.is_empty()),
                    db::get_blob(&conn, &tr.episode_id, "zh-tier").ok().flatten().filter(|s| !s.is_empty()),
                    db::get_blob(&conn, &tr.episode_id, "zh-model").ok().flatten().filter(|s| !s.is_empty()),
                    db::get_blob(&conn, &tr.episode_id, "zh-prompt-v").ok().flatten().filter(|s| !s.is_empty()),
                )
            } else {
                (None, None, None, None)
            };
            let payload = SyncTranscriptPayload {
                v: 1,
                source: tr.source,
                language: tr.language,
                asr_model,
                segments: segs,
                zh: zh_items,
                zh_engine,
                zh_tier,
                zh_model,
                zh_prompt_v,
            };
            let Ok(data) = serde_json::to_string(&payload) else { continue };
            if data.len() > MAX_TRANSCRIPT_SYNC_BYTES {
                continue;
            }
            let updated_at = tr.created_at.max(zh_ts).max(1);
            bundles
                .entry(tr.episode_id.clone())
                .or_insert_with(|| EpisodeSyncBundle {
                    episode_id: tr.episode_id,
                    blobs: BTreeMap::new(),
                })
                .blobs
                .insert(TRANSCRIPT_SYNC_KIND.to_string(), SyncBlobEntry { data, updated_at });
        }
    }
    drop(conn);

    let aliases = eff_settings["showAliases"].as_object();
    let mut sub_meta: HashMap<String, &db::SyncSubLedger> = HashMap::new();
    for item in &ledger_subs {
        sub_meta.insert(canonical_feed_key(&item.feed_url), item);
    }

    let mut subs: Vec<SyncSubscription> = Vec::new();
    let mut active_keys = std::collections::HashSet::new();
    for s in &shows {
        if s.kind == "single" || s.feed_url.trim().is_empty() {
            continue;
        }
        let key = canonical_feed_key(&s.feed_url);
        active_keys.insert(key.clone());
        let ledger = sub_meta.get(&key);
        let updated_at = ledger
            .filter(|l| l.deleted_at.is_none())
            .map(|l| l.updated_at)
            .unwrap_or(1);
        let alias = aliases
            .and_then(|m| m.get(&s.id))
            .and_then(|v| v.as_str())
            .and_then(|v| non_empty_opt(Some(v)));
        subs.push(SyncSubscription {
            feed_url: s.feed_url.clone(),
            kind: s.kind.clone(),
            title: s.title.clone(),
            author: non_empty_opt(s.author.as_deref()),
            cover: non_empty_opt(s.cover.as_deref()),
            link: non_empty_opt(s.link.as_deref()),
            alias,
            updated_at,
            deleted_at: None,
        });
    }
    for item in &ledger_subs {
        if item.deleted_at.is_some() {
            let key = canonical_feed_key(&item.feed_url);
            if !active_keys.contains(&key) {
                subs.push(SyncSubscription {
                    feed_url: item.feed_url.clone(),
                    kind: "podcast".to_string(),
                    title: String::new(),
                    author: None,
                    cover: None,
                    link: None,
                    alias: None,
                    updated_at: item.updated_at,
                    deleted_at: item.deleted_at,
                });
            }
        }
    }
    subs.sort_by(|a, b| canonical_feed_key(&a.feed_url).cmp(&canonical_feed_key(&b.feed_url)));

    let mut episodes = BTreeMap::new();
    for ep in ledger_eps {
        episodes.insert(
            ep.episode_id,
            SyncEpisodeState {
                progress: ep.progress,
                watched: ep.watched_override,
                updated_at: ep.updated_at,
            },
        );
    }

    let mut favorites: Option<SyncBlobEntry> = None;
    let mut notes: Option<SyncBlobEntry> = None;
    for row in synced_blobs {
        let entry = SyncBlobEntry {
            data: row.data,
            updated_at: row.updated_at,
        };
        if row.episode_id == "_app" {
            if row.kind == "favorites" {
                favorites = Some(entry);
            } else if row.kind == "notes" {
                notes = Some(entry);
            }
            continue;
        }
        if !is_safe_ep_id(&row.episode_id) {
            continue;
        }
        bundles
            .entry(row.episode_id.clone())
            .or_insert_with(|| EpisodeSyncBundle {
                episode_id: row.episode_id,
                blobs: BTreeMap::new(),
            })
            .blobs
            .insert(row.kind, entry);
    }
    let mut content_index = BTreeMap::new();
    for (ep_id, bundle) in &bundles {
        content_index.insert(ep_id.clone(), index_entry_for(bundle));
    }

    let snap = SyncSnapshot {
        version: SYNC_SCHEMA_VERSION,
        updated_at: now_ms(),
        device_id,
        subscriptions: subs,
        episodes,
        favorites,
        notes,
        content_index,
    };
    Ok((snap, bundles))
}

async fn apply_merged_to_local(
    state: &AppState,
    local: &SyncSnapshot,
    merged: &SyncSnapshot,
    sync_progress: bool,
    sync_content: bool,
) -> Result<(usize, usize, usize, bool, bool)> {
    let existing_shows: HashMap<String, Show> = {
        let conn = state.db.lock().unwrap();
        db::list_shows(&conn)?
            .into_iter()
            .filter(|s| s.kind != "single" && !s.feed_url.trim().is_empty())
            .map(|s| (canonical_feed_key(&s.feed_url), s))
            .collect()
    };

    let mut to_add: Vec<SyncSubscription> = Vec::new();
    let mut to_remove: Vec<(Show, i64)> = Vec::new();
    let mut tombstone_updates: Vec<(String, i64)> = Vec::new();

    for sub in &merged.subscriptions {
        let key = canonical_feed_key(&sub.feed_url);
        if sub.is_deleted() {
            let del_at = sub.deleted_at.unwrap_or(sub.updated_at);
            if let Some(local_show) = existing_shows.get(&key) {
                to_remove.push((local_show.clone(), del_at));
            } else {
                tombstone_updates.push((sub.feed_url.clone(), del_at));
            }
        } else if !existing_shows.contains_key(&key) {
            to_add.push(sub.clone());
        }
    }

    let slots = tokio::sync::Semaphore::new(6);
    let batch_deadline = tokio::time::Instant::now() + Duration::from_secs(25);
    let fetched = futures_util::future::join_all(to_add.iter().map(|sub| {
        let slots = &slots;
        async move {
            let Ok(_permit) = tokio::time::timeout_at(batch_deadline, slots.acquire()).await else {
                return (sub, None);
            };
            let per_budget = batch_deadline
                .saturating_duration_since(tokio::time::Instant::now())
                .min(Duration::from_secs(8));
            if per_budget.is_zero() {
                return (sub, None);
            }
            let res = tokio::time::timeout(per_budget, crate::fetch_input(state, &sub.feed_url))
                .await
                .ok();
            (sub, res)
        }
    }))
    .await;

    let mut added_shows = 0usize;
    for (sub, res) in fetched {
        let saved = match res {
            Some(Ok(Fetched::Show(show, eps))) => crate::store(state, &show, &eps).is_ok(),
            _ => false,
        };
        if !saved {
            let id = short_hash(&sub.feed_url, 16);
            let placeholder = Show {
                id,
                kind: if sub.kind.trim().is_empty() { "podcast".into() } else { sub.kind.clone() },
                title: if sub.title.trim().is_empty() { sub.feed_url.clone() } else { sub.title.clone() },
                author: sub.author.clone(),
                cover: sub.cover.clone(),
                feed_url: sub.feed_url.clone(),
                link: sub.link.clone(),
                description: None,
                updated_at: 0,
                unplayed: 0,
            };
            let conn = state.db.lock().unwrap();
            let _ = db::upsert_show(&conn, &placeholder);
        }
        let conn = state.db.lock().unwrap();
        let _ = db::upsert_sync_sub_raw(&conn, &sub.feed_url, None, sub.updated_at);
        added_shows += 1;
    }

    let mut removed_shows = 0usize;
    {
        let conn = state.db.lock().unwrap();
        for (show, del_at) in &to_remove {
            if db::delete_show_with_tombstone(&conn, &show.id, &show.feed_url, *del_at).is_ok() {
                removed_shows += 1;
            }
        }
        for (feed_url, del_at) in &tombstone_updates {
            let _ = db::upsert_sync_sub_raw(&conn, feed_url, Some(*del_at), *del_at);
        }
        let _ = db::prune_sync_sub_tombstones(&conn, now_ms() - TOMBSTONE_TTL_MS);
    }

    let mut settings_changed = false;
    {
        let current_shows: HashMap<String, Show> = {
            let conn = state.db.lock().unwrap();
            db::list_shows(&conn)?
                .into_iter()
                .filter(|s| s.kind != "single" && !s.feed_url.trim().is_empty())
                .map(|s| (canonical_feed_key(&s.feed_url), s))
                .collect()
        };
        let mut stored = get_app_settings(state)?;
        if stored.is_null() {
            stored = serde_json::json!({});
        }
        if let Some(obj) = stored.as_object_mut() {
            let mut aliases = obj
                .get("showAliases")
                .and_then(|v| v.as_object())
                .cloned()
                .unwrap_or_default();
            for sub in &merged.subscriptions {
                if sub.is_deleted() {
                    continue;
                }
                let Some(alias) = sub.alias.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
                    continue;
                };
                if let Some(show) = current_shows.get(&canonical_feed_key(&sub.feed_url)) {
                    let cur = aliases.get(&show.id).and_then(|v| v.as_str()).unwrap_or("");
                    if cur != alias {
                        aliases.insert(show.id.clone(), Value::String(alias.to_string()));
                        settings_changed = true;
                    }
                }
            }
            if settings_changed {
                obj.insert("showAliases".to_string(), Value::Object(aliases));
                let _ = db::set_setting(&state.db.lock().unwrap(), "app", &stored.to_string());
            }
        }
    }

    let mut updated_episodes = 0usize;
    if sync_progress {
        let conn = state.db.lock().unwrap();
        for (ep_id, st) in &merged.episodes {
            let differs = match local.episodes.get(ep_id) {
                Some(cur) => cur != st,
                None => true,
            };
            if differs
                && db::apply_sync_episode_raw(&conn, ep_id, st.progress, st.watched.as_deref(), st.updated_at).is_ok()
            {
                updated_episodes += 1;
            }
        }
    }

    let mut app_blobs_changed = false;
    if sync_content {
        let conn = state.db.lock().unwrap();
        for (kind, local_entry, merged_entry) in [
            ("favorites", local.favorites.as_ref(), merged.favorites.as_ref()),
            ("notes", local.notes.as_ref(), merged.notes.as_ref()),
        ] {
            if let Some(entry) = merged_entry {
                if local_entry != Some(entry)
                    && db::apply_sync_blob_raw(&conn, "_app", kind, &entry.data, entry.updated_at).is_ok()
                {
                    app_blobs_changed = true;
                }
            }
        }
    }

    Ok((added_shows, removed_shows, updated_episodes, settings_changed, app_blobs_changed))
}

fn apply_synced_bundle_entry(conn: &rusqlite::Connection, ep_id: &str, kind: &str, entry: &SyncBlobEntry) -> bool {
    if kind == TRANSCRIPT_SYNC_KIND {
        let Ok(payload) = serde_json::from_str::<SyncTranscriptPayload>(&entry.data) else {
            return false;
        };
        if payload.segments.is_empty() {
            return false;
        }
        let Ok(segments_json) = serde_json::to_string(&payload.segments) else {
            return false;
        };
        let zh_json = payload
            .zh
            .as_ref()
            .filter(|v| v.len() == payload.segments.len() && v.iter().any(|x| x.as_deref().is_some_and(|s| !s.trim().is_empty())))
            .and_then(|v| serde_json::to_string(v).ok());
        let asr_meta = payload
            .asr_model
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .map(|m| serde_json::json!({ "source": payload.source, "model": m }).to_string());
        return db::apply_sync_transcript_raw(
            conn,
            ep_id,
            &payload.source,
            &payload.language,
            &segments_json,
            entry.updated_at,
            zh_json.as_deref(),
            payload.zh_engine.as_deref(),
            payload.zh_tier.as_deref(),
            payload.zh_model.as_deref(),
            payload.zh_prompt_v.as_deref(),
            asr_meta.as_deref(),
        )
        .is_ok();
    }
    db::is_synced_blob(ep_id, kind)
        && db::apply_sync_blob_raw(conn, ep_id, kind, &entry.data, entry.updated_at).is_ok()
}

async fn sync_episode_contents(
    state: &AppState,
    storage: &mut SyncStorage<'_>,
    local_index: &BTreeMap<String, ContentIndexEntry>,
    local_bundles: &BTreeMap<String, EpisodeSyncBundle>,
    remote_index: Option<&BTreeMap<String, ContentIndexEntry>>,
) -> Result<(BTreeMap<String, ContentIndexEntry>, usize)> {
    let mut merged_index = BTreeMap::new();
    let mut updated_content = 0usize;

    let mut all_ids: BTreeSet<&String> = local_index.keys().collect();
    if let Some(ri) = remote_index {
        all_ids.extend(ri.keys());
    }

    for ep_id in all_ids {
        if !is_safe_ep_id(ep_id) {
            continue;
        }
        let loc_entry = local_index.get(ep_id);
        let rem_entry = remote_index.and_then(|ri| ri.get(ep_id));
        match (loc_entry, rem_entry) {
            (Some(l), Some(r)) if l.hash == r.hash => {
                merged_index.insert(ep_id.clone(), l.clone());
            }
            (None, Some(r)) => {
                if let Some(bundle) = storage.read_episode(ep_id).await? {
                    if !bundle.blobs.is_empty() {
                        let conn = state.db.lock().unwrap();
                        let mut changed = false;
                        for (kind, entry) in &bundle.blobs {
                            if apply_synced_bundle_entry(&conn, ep_id, kind, entry) {
                                changed = true;
                            }
                        }
                        if changed {
                            updated_content += 1;
                        }
                        merged_index.insert(ep_id.clone(), index_entry_for(&bundle));
                    } else {
                        merged_index.insert(ep_id.clone(), r.clone());
                    }
                } else {
                    merged_index.insert(ep_id.clone(), r.clone());
                }
            }
            (Some(l), None) => {
                if let Some(bundle) = local_bundles.get(ep_id) {
                    storage.write_episode(bundle).await?;
                }
                merged_index.insert(ep_id.clone(), l.clone());
            }
            (Some(l), Some(_r)) => {
                let Some(loc_bundle) = local_bundles.get(ep_id) else { continue };
                match storage.read_episode(ep_id).await? {
                    None => {
                        storage.write_episode(loc_bundle).await?;
                        merged_index.insert(ep_id.clone(), l.clone());
                    }
                    Some(rem_bundle) => {
                        let merged_bundle = merge_episode_bundles(loc_bundle, &rem_bundle);
                        let mut changed_local = false;
                        {
                            let conn = state.db.lock().unwrap();
                            for (kind, entry) in &merged_bundle.blobs {
                                if loc_bundle.blobs.get(kind) != Some(entry)
                                    && apply_synced_bundle_entry(&conn, ep_id, kind, entry)
                                {
                                    changed_local = true;
                                }
                            }
                        }
                        if changed_local {
                            updated_content += 1;
                        }
                        if merged_bundle.blobs != rem_bundle.blobs {
                            storage.write_episode(&merged_bundle).await?;
                        }
                        merged_index.insert(ep_id.clone(), index_entry_for(&merged_bundle));
                    }
                }
            }
            (None, None) => {}
        }
    }

    Ok((merged_index, updated_content))
}

async fn run_with_storage(
    state: &AppState,
    backend: &str,
    storage: &mut SyncStorage<'_>,
    cfg: &SyncConfig,
    eff_settings: &Value,
    local: &SyncSnapshot,
    local_bundles: &BTreeMap<String, EpisodeSyncBundle>,
) -> Result<(BackendSyncSummary, bool, bool)> {
    let remote = storage.read_snapshot().await?;
    let mut merged = merge_snapshots(
        local,
        remote.as_ref(),
        cfg.sync_progress,
        cfg.sync_content,
        now_ms(),
    );
    let (added, removed, eps, mut settings_changed, app_blobs_changed) =
        apply_merged_to_local(state, local, &merged, cfg.sync_progress, cfg.sync_content).await?;
    let updated_content = if cfg.sync_content {
        let (idx, cnt) = sync_episode_contents(
            state,
            storage,
            &local.content_index,
            local_bundles,
            remote.as_ref().map(|r| &r.content_index),
        )
        .await?;
        merged.content_index = idx;
        cnt
    } else {
        0
    };
    let local_is_empty = local.subscriptions.is_empty()
        && local.episodes.is_empty()
        && local.favorites.is_none()
        && local.notes.is_none()
        && local.content_index.is_empty();
    let needs_write = match remote.as_ref() {
        Some(r) => !snapshots_content_equal(r, &merged),
        None => !local_is_empty,
    };
    if needs_write {
        storage.write_snapshot(&merged).await?;
    }
    let mut updated_ai = 0usize;
    let mut ai_uploaded = false;
    if cfg.sync_ai {
        let local_ai = build_local_ai_config(state, eff_settings, true, cfg.sync_ai_models)?;
        let remote_ai = storage.read_ai_config().await?;
        let mut merged_ai = ai_sync::merge(&local_ai, remote_ai.as_ref(), now_ms());
        if !cfg.sync_ai_models {
            ai_sync::preserve_remote_provider_models(&mut merged_ai, remote_ai.as_ref());
        }
        let (applied_ai, ai_settings_changed) = apply_merged_ai_to_local(state, &local_ai, &merged_ai, cfg.sync_ai_models)?;
        if applied_ai > 0 || ai_settings_changed {
            updated_ai = applied_ai.max(usize::from(ai_settings_changed));
        }
        if ai_settings_changed {
            settings_changed = true;
        }
        let local_ai_is_empty = local_ai.keys.is_empty() && local_ai.settings_updated_at <= 1;
        let ai_needs_write = match remote_ai.as_ref() {
            Some(r) => !ai_sync::same_content(r, &merged_ai),
            None => !(local_is_empty && local_ai_is_empty),
        };
        if ai_needs_write {
            storage.write_ai_config(&merged_ai).await?;
            ai_uploaded = true;
        }
    }
    Ok((
        BackendSyncSummary {
            backend: backend.to_string(),
            synced_at: now_ms(),
            added_shows: added,
            removed_shows: removed,
            updated_episodes: eps,
            updated_content,
            updated_ai,
            uploaded: needs_write || ai_uploaded,
            error: None,
        },
        settings_changed,
        app_blobs_changed || updated_content > 0,
    ))
}

async fn run_backend(
    app: Option<&tauri::AppHandle>,
    state: &AppState,
    backend: &str,
    cfg: &SyncConfig,
    eff: &Value,
) -> (BackendSyncSummary, bool, bool) {
    let (local, local_bundles) = match build_local_snapshot(state, eff, cfg.sync_progress, cfg.sync_content) {
        Ok(s) => s,
        Err(e) => {
            let s = BackendSyncSummary {
                backend: backend.to_string(),
                synced_at: now_ms(),
                added_shows: 0,
                removed_shows: 0,
                updated_episodes: 0,
                updated_content: 0,
                updated_ai: 0,
                uploaded: false,
                error: Some(e.to_string()),
            };
            save_stored_summary(state, &s);
            return (s, false, false);
        }
    };

    let res: Result<(BackendSyncSummary, bool, bool)> = async {
        match backend {
            "cloud" => {
                let saved = llm::get_key(CLOUD_KEY_ACCOUNT)
                    .ok_or_else(|| anyhow!("请先创建或加入云同步空间"))?;
                let raw = decode_sync_code(&saved)?;
                let keys = derive_cloud_keys(&raw);
                let base_url = effective_cloud_base(&cfg.cloud_url)?;
                let mut storage = SyncStorage::Cloud {
                    base_url: &base_url,
                    keys: &keys,
                };
                run_with_storage(state, "cloud", &mut storage, cfg, eff, &local, &local_bundles).await
            }
            "icloud" => {
                if !cfg.icloud_dir.trim().is_empty() {
                    let dir = PathBuf::from(cfg.icloud_dir.trim());
                    let mut storage = SyncStorage::LocalFolder { dir: &dir };
                    return run_with_storage(state, "icloud", &mut storage, cfg, eff, &local, &local_bundles).await;
                }
                let st = icloud_status_for_app(app).await;
                if !st.available {
                    return Err(anyhow!("{}", st.note.unwrap_or_else(|| "当前设备不支持 iCloud 云盘".into())));
                }
                if !st.configured {
                    return Err(anyhow!("请先在设置里选择 iCloud 云盘同步文件夹"));
                }
                let app_handle = app.ok_or_else(|| anyhow!("当前设备不支持 iCloud 云盘"))?;
                let mut storage = SyncStorage::IosICloud { app: app_handle };
                run_with_storage(state, "icloud", &mut storage, cfg, eff, &local, &local_bundles).await
            }
            "webdav" => {
                let (user, pass) = resolve_webdav_creds(&cfg.webdav_username, None)?;
                let (root_dirs, _, _) = webdav_urls(&cfg.webdav_url, &cfg.webdav_path)?;
                let base_dir_url = root_dirs.last().unwrap().clone();
                let mut storage = SyncStorage::WebDav {
                    root_dirs: &root_dirs,
                    base_dir_url: &base_dir_url,
                    user: &user,
                    pass: &pass,
                    root_dirs_ready: false,
                    episodes_dir_ready: false,
                };
                run_with_storage(state, "webdav", &mut storage, cfg, eff, &local, &local_bundles).await
            }
            _ => Err(anyhow!("未知的同步方式")),
        }
    }
    .await;

    match res {
        Ok((summary, settings_changed, blobs_changed)) => {
            save_stored_summary(state, &summary);
            (summary, settings_changed, blobs_changed)
        }
        Err(err) => {
            let summary = BackendSyncSummary {
                backend: backend.to_string(),
                synced_at: now_ms(),
                added_shows: 0,
                removed_shows: 0,
                updated_episodes: 0,
                updated_content: 0,
                updated_ai: 0,
                uploaded: false,
                error: Some(err.to_string()),
            };
            save_stored_summary(state, &summary);
            (summary, false, false)
        }
    }
}

pub async fn sync_run(
    app: Option<&tauri::AppHandle>,
    state: &AppState,
    target: Option<&str>,
) -> Result<SyncReport> {
    let _guard = SYNC_LOCK.lock().await;
    let (cfg, eff) = read_config(state)?;
    let backends: Vec<&str> = match target {
        Some("cloud") => vec!["cloud"],
        Some("icloud") => vec!["icloud"],
        Some("webdav") => vec!["webdav"],
        Some(_) => return Err(anyhow!("未知的同步方式")),
        None => {
            let mut list = Vec::new();
            if cfg.cloud_enabled {
                list.push("cloud");
            }
            if cfg.icloud_enabled && (cfg!(target_os = "ios") || !cfg.icloud_dir.trim().is_empty()) {
                list.push("icloud");
            }
            if cfg.webdav_enabled {
                list.push("webdav");
            }
            list
        }
    };
    let mut report = SyncReport::default();
    for backend in backends {
        let (summary, settings_changed, blobs_changed) = run_backend(app, state, backend, &cfg, &eff).await;
        if summary.added_shows > 0 || summary.removed_shows > 0 {
            report.shows_changed = true;
        }
        if settings_changed {
            report.settings_changed = true;
        }
        if blobs_changed {
            report.blobs_changed = true;
        }
        report.results.push(summary);
    }
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    fn test_state(dir: &Path) -> AppState {
        std::fs::create_dir_all(dir).unwrap();
        let conn = db::open(&dir.join("subcast.db")).unwrap();
        conn.execute("INSERT OR IGNORE INTO shows(id,kind,title,feed_url,updated_at) VALUES('single','single','单独打开','',0)", []).unwrap();
        AppState {
            db: Mutex::new(conn),
            data: dir.to_path_buf(),
            jobs: Mutex::new(HashMap::new()),
            pending_urls: Mutex::new(Vec::new()),
        }
    }

    fn sub(url: &str, updated_at: i64, deleted_at: Option<i64>) -> SyncSubscription {
        SyncSubscription {
            feed_url: url.to_string(),
            kind: "podcast".to_string(),
            title: url.to_string(),
            author: None,
            cover: None,
            link: None,
            alias: None,
            updated_at,
            deleted_at,
        }
    }

    #[test]
    fn merge_subscriptions_union_tombstone_and_resubscribe() {
        let now = 2_000_000_000_000;
        let local = SyncSnapshot {
            version: 2,
            updated_at: now,
            device_id: "dev-a".into(),
            subscriptions: vec![
                sub("https://ex.com/keep.xml", now - 5000, None),
                sub("https://ex.com/local-only.xml", now - 4000, None),
                sub("https://ex.com/deleted-on-remote.xml", now - 5000, None),
                sub("https://ex.com/resub.xml", now - 1000, None),
            ],
            episodes: BTreeMap::new(),
            favorites: None,
            notes: None,
            content_index: BTreeMap::new(),
        };
        let remote = SyncSnapshot {
            version: 2,
            updated_at: now,
            device_id: "dev-b".into(),
            subscriptions: vec![
                sub("https://ex.com/keep.xml/", now - 5000, None),
                sub("https://ex.com/remote-only.xml", now - 3500, None),
                sub("https://ex.com/deleted-on-remote.xml", now - 2000, Some(now - 2000)),
                sub("https://ex.com/resub.xml", now - 3000, Some(now - 3000)),
            ],
            episodes: BTreeMap::new(),
            favorites: None,
            notes: None,
            content_index: BTreeMap::new(),
        };

        let merged = merge_snapshots(&local, Some(&remote), true, true, now);
        let map: HashMap<String, &SyncSubscription> = merged
            .subscriptions
            .iter()
            .map(|s| (canonical_feed_key(&s.feed_url), s))
            .collect();
        assert_eq!(map.len(), 5);
        assert!(!map["https://ex.com/keep.xml"].is_deleted());
        assert!(!map["https://ex.com/local-only.xml"].is_deleted());
        assert!(!map["https://ex.com/remote-only.xml"].is_deleted());
        assert!(map["https://ex.com/deleted-on-remote.xml"].is_deleted());
        assert!(!map["https://ex.com/resub.xml"].is_deleted());
    }

    #[test]
    fn merge_prunes_expired_tombstones() {
        let now = 2_000_000_000_000;
        let expired = now - TOMBSTONE_TTL_MS - 10_000;
        let fresh = now - 60_000;
        let local = SyncSnapshot {
            version: 2,
            updated_at: now,
            device_id: "dev-a".into(),
            subscriptions: vec![
                sub("https://ex.com/old-del.xml", expired, Some(expired)),
                sub("https://ex.com/new-del.xml", fresh, Some(fresh)),
            ],
            episodes: BTreeMap::new(),
            favorites: None,
            notes: None,
            content_index: BTreeMap::new(),
        };
        let merged = merge_snapshots(&local, None, true, true, now);
        assert_eq!(merged.subscriptions.len(), 1);
        assert_eq!(merged.subscriptions[0].feed_url, "https://ex.com/new-del.xml");
    }

    #[test]
    fn merge_episodes_lww_and_tiebreak() {
        let now = 2_000_000_000_000;
        let mut ep_a = BTreeMap::new();
        ep_a.insert("e1".into(), SyncEpisodeState { progress: 120.0, watched: None, updated_at: 100 });
        ep_a.insert("e2".into(), SyncEpisodeState { progress: 500.0, watched: None, updated_at: 200 });
        ep_a.insert("e3".into(), SyncEpisodeState { progress: 300.0, watched: None, updated_at: 300 });

        let mut ep_b = BTreeMap::new();
        ep_b.insert("e1".into(), SyncEpisodeState { progress: 240.0, watched: Some("done".into()), updated_at: 150 });
        ep_b.insert("e2".into(), SyncEpisodeState { progress: 100.0, watched: None, updated_at: 100 });
        ep_b.insert("e3".into(), SyncEpisodeState { progress: 350.0, watched: Some("done".into()), updated_at: 300 });

        let local = SyncSnapshot {
            version: 2, updated_at: now, device_id: "a".into(), subscriptions: vec![], episodes: ep_a,
            favorites: None, notes: None, content_index: BTreeMap::new(),
        };
        let remote = SyncSnapshot {
            version: 2, updated_at: now, device_id: "b".into(), subscriptions: vec![], episodes: ep_b,
            favorites: None, notes: None, content_index: BTreeMap::new(),
        };
        let merged = merge_snapshots(&local, Some(&remote), true, true, now);

        assert_eq!(merged.episodes["e1"].progress, 240.0);
        assert_eq!(merged.episodes["e1"].watched.as_deref(), Some("done"));
        assert_eq!(merged.episodes["e2"].progress, 500.0);
        assert_eq!(merged.episodes["e3"].progress, 350.0);
        assert_eq!(merged.episodes["e3"].watched.as_deref(), Some("done"));
    }

    #[test]
    fn merge_episode_bundles_guides_chat_and_archive() {
        let mut b_a = BTreeMap::new();
        b_a.insert("summary".into(), SyncBlobEntry { data: "Old summary".into(), updated_at: 100 });
        b_a.insert("deep-read".into(), SyncBlobEntry { data: "# Deep Read".into(), updated_at: 200 });
        b_a.insert("chat-archive".into(), SyncBlobEntry { data: r#"[{"id":"c1","at":10}]"#.into(), updated_at: 150 });

        let mut b_b = BTreeMap::new();
        b_b.insert("summary".into(), SyncBlobEntry { data: "New summary".into(), updated_at: 300 });
        b_b.insert("chat".into(), SyncBlobEntry { data: r#"[{"role":"user","content":"hi"}]"#.into(), updated_at: 250 });
        b_b.insert("chat-archive".into(), SyncBlobEntry { data: r#"[{"id":"c2","at":20}]"#.into(), updated_at: 180 });

        let merged = merge_episode_bundles(
            &EpisodeSyncBundle { episode_id: "ep1".into(), blobs: b_a },
            &EpisodeSyncBundle { episode_id: "ep1".into(), blobs: b_b },
        );
        assert_eq!(merged.blobs["summary"].data, "New summary");
        assert_eq!(merged.blobs["deep-read"].data, "# Deep Read");
        assert!(merged.blobs.contains_key("chat"));
        let archive: Vec<Value> = serde_json::from_str(&merged.blobs["chat-archive"].data).unwrap();
        assert_eq!(archive.len(), 2);
        assert_eq!(archive[0]["id"], "c2");
        assert_eq!(archive[1]["id"], "c1");
    }

    #[tokio::test]
    async fn local_folder_roundtrip_subs_progress_and_content() {
        let base = std::env::temp_dir().join(format!("subcast-mobile-sync-{}", uuid::Uuid::new_v4()));
        let sync_dir = base.join("icloud");
        let st_a = test_state(&base.join("a"));
        let st_b = test_state(&base.join("b"));

        for st in [&st_a, &st_b] {
            db::set_setting(
                &st.db.lock().unwrap(),
                "app",
                &serde_json::json!({
                    "sync": {
                        "icloudEnabled": true,
                        "icloudDir": sync_dir.to_string_lossy(),
                        "syncProgress": true,
                        "syncContent": true
                    }
                })
                .to_string(),
            )
            .unwrap();
        }

        {
            let mut conn = st_a.db.lock().unwrap();
            let s1 = Show { id: "s1".into(), kind: "podcast".into(), title: "Show 1".into(), feed_url: "https://ex.com/1.xml".into(), ..Default::default() };
            let s2 = Show { id: "s2".into(), kind: "podcast".into(), title: "Show 2".into(), feed_url: "https://ex.com/2.xml".into(), ..Default::default() };
            db::upsert_show(&conn, &s1).unwrap();
            db::upsert_show(&conn, &s2).unwrap();
            db::upsert_episodes(&mut conn, &[Episode { id: "ep1".into(), show_id: "s1".into(), guid: "g1".into(), title: "Ep 1".into(), duration: Some(600.0), ..Default::default() }]).unwrap();
            db::set_progress(&conn, "ep1", 210.0).unwrap();
            db::set_blob(&conn, "ep1", "summary", "## 导读").unwrap();
            db::set_blob(&conn, "ep1", "deep-read", "# 精读").unwrap();
            db::set_blob(&conn, "ep1", "chat", r#"[{"role":"user","content":"hello"}]"#).unwrap();
            db::set_blob(&conn, "_app", "notes", r#"[{"id":"n1","orig":"hi"}]"#).unwrap();
        }

        let r_a1 = sync_run(None, &st_a, Some("icloud")).await.unwrap();
        assert!(r_a1.results[0].error.is_none());
        assert!(r_a1.results[0].uploaded);

        let r_b1 = sync_run(None, &st_b, Some("icloud")).await.unwrap();
        assert_eq!(r_b1.results[0].added_shows, 2);
        assert_eq!(r_b1.results[0].updated_content, 1);
        assert!(r_b1.blobs_changed);
        {
            let conn = st_b.db.lock().unwrap();
            assert_eq!(db::get_blob(&conn, "ep1", "summary").unwrap().as_deref(), Some("## 导读"));
            assert_eq!(db::get_blob(&conn, "ep1", "deep-read").unwrap().as_deref(), Some("# 精读"));
            assert!(db::get_blob(&conn, "_app", "notes").unwrap().unwrap().contains("n1"));
            let shows_b = db::list_shows(&conn).unwrap();
            let s2_id = shows_b.iter().find(|s| s.feed_url == "https://ex.com/2.xml").unwrap().id.clone();
            db::delete_show(&conn, &s2_id).unwrap();
        }
        let r_b2 = sync_run(None, &st_b, Some("icloud")).await.unwrap();
        assert!(r_b2.results[0].uploaded);

        let r_a2 = sync_run(None, &st_a, Some("icloud")).await.unwrap();
        assert_eq!(r_a2.results[0].removed_shows, 1);
        assert_eq!(r_a2.results[0].updated_content, 0);
        assert!(!r_a2.results[0].uploaded);

        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn webdav_mock_server_roundtrip_with_episodes() {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let addr = server.server_addr().to_ip().unwrap();
        let base_url = format!("http://{addr}/dav");
        let files: std::sync::Arc<std::sync::Mutex<HashMap<String, Vec<u8>>>> = Default::default();
        let files_srv = files.clone();
        let reject_move = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let reject_move_srv = reject_move.clone();

        std::thread::spawn(move || {
            for mut req in server.incoming_requests() {
                let auth_ok = req
                    .headers()
                    .iter()
                    .any(|h| h.field.equiv("Authorization") && h.value.as_str().starts_with("Basic "));
                if !auth_ok {
                    let _ = req.respond(tiny_http::Response::empty(401));
                    continue;
                }
                let method = req.method().as_str().to_string();
                let path = req.url().to_string();
                match method.as_str() {
                    "PROPFIND" => { let _ = req.respond(tiny_http::Response::empty(207)); }
                    "MKCOL" => { let _ = req.respond(tiny_http::Response::empty(201)); }
                    "GET" => {
                        let data = files_srv.lock().unwrap().get(&path).cloned();
                        match data {
                            Some(bytes) => { let _ = req.respond(tiny_http::Response::from_data(bytes).with_status_code(200)); }
                            None => { let _ = req.respond(tiny_http::Response::empty(404)); }
                        }
                    }
                    "PUT" => {
                        let mut buf = Vec::new();
                        let _ = req.as_reader().read_to_end(&mut buf);
                        files_srv.lock().unwrap().insert(path, buf);
                        let _ = req.respond(tiny_http::Response::empty(201));
                    }
                    "MOVE" => {
                        if reject_move_srv.load(std::sync::atomic::Ordering::Relaxed) {
                            let _ = req.respond(tiny_http::Response::empty(502));
                            continue;
                        }
                        let dest = req
                            .headers()
                            .iter()
                            .find(|h| h.field.equiv("Destination"))
                            .map(|h| h.value.as_str().to_string())
                            .unwrap_or_default();
                        let dest_path = dest.split_once(&format!("http://{addr}")).map(|(_, p)| p.to_string()).unwrap_or(dest);
                        let mut map = files_srv.lock().unwrap();
                        if let Some(bytes) = map.remove(&path) {
                            map.insert(dest_path, bytes);
                            let _ = req.respond(tiny_http::Response::empty(204));
                        } else {
                            let _ = req.respond(tiny_http::Response::empty(404));
                        }
                    }
                    "DELETE" => {
                        files_srv.lock().unwrap().remove(&path);
                        let _ = req.respond(tiny_http::Response::empty(204));
                    }
                    _ => { let _ = req.respond(tiny_http::Response::empty(405)); }
                }
            }
        });

        let msg = test_webdav(&base_url, "/SubCast", "alice", Some("secret")).await.unwrap();
        assert_eq!(msg, "连接成功");

        let (root_dirs, _, _) = webdav_urls(&base_url, "/SubCast").unwrap();
        let base_dir_url = root_dirs.last().unwrap().clone();
        let mut storage = SyncStorage::WebDav {
            root_dirs: &root_dirs,
            base_dir_url: &base_dir_url,
            user: "alice",
            pass: "secret",
            root_dirs_ready: false,
            episodes_dir_ready: false,
        };
        let mut blobs = BTreeMap::new();
        blobs.insert("summary".into(), SyncBlobEntry { data: "Guide".into(), updated_at: 500 });
        let bundle = EpisodeSyncBundle { episode_id: "ep_dav".into(), blobs };
        storage.write_episode(&bundle).await.unwrap();
        assert_eq!(storage.read_episode("ep_dav").await.unwrap().unwrap(), bundle);

        reject_move.store(true, std::sync::atomic::Ordering::Relaxed);
        let snap = SyncSnapshot {
            version: 2,
            updated_at: 2000,
            device_id: "dev-1".into(),
            subscriptions: vec![sub("https://ex.com/feed2.xml", 2000, None)],
            episodes: BTreeMap::new(),
            favorites: None,
            notes: None,
            content_index: BTreeMap::new(),
        };
        storage.write_snapshot(&snap).await.unwrap();
        let loaded = storage.read_snapshot().await.unwrap().unwrap();
        assert!(snapshots_content_equal(&snap, &loaded));

        let mut ai_settings = BTreeMap::new();
        ai_settings.insert("chatProvider".into(), serde_json::json!("deepseek"));
        let mut ai_keys = BTreeMap::new();
        ai_keys.insert("deepseek".into(), SyncSecretEntry { value: Some("sk-dav".into()), updated_at: 2100, deleted_at: None });
        let ai_cfg = SyncAiConfig {
            version: 2,
            updated_at: 2100,
            device_id: "dev-1".into(),
            settings: ai_settings,
            settings_updated_at: 2100,
            keys: ai_keys,
        };
        storage.write_ai_config(&ai_cfg).await.unwrap();
        assert_eq!(storage.read_ai_config().await.unwrap().unwrap(), ai_cfg);
    }

    #[test]
    fn merge_ai_configs_lww_keys_tombstones_and_excludes_webdav() {
        let now = 3_000_000_000_000;
        let mut loc_settings = BTreeMap::new();
        loc_settings.insert("chatProvider".into(), serde_json::json!("deepseek"));
        let mut loc_keys = BTreeMap::new();
        loc_keys.insert("deepseek".into(), SyncSecretEntry { value: Some("sk-old".into()), updated_at: now - 5000, deleted_at: None });
        loc_keys.insert("openai".into(), SyncSecretEntry { value: Some("sk-keep".into()), updated_at: now - 1000, deleted_at: None });
        loc_keys.insert("asr.doubao".into(), SyncSecretEntry { value: Some("dk-1".into()), updated_at: now - 4000, deleted_at: None });
        let local = SyncAiConfig {
            version: 2,
            updated_at: now - 1000,
            device_id: "dev-a".into(),
            settings: loc_settings,
            settings_updated_at: now - 5000,
            keys: loc_keys,
        };

        let mut rem_settings = BTreeMap::new();
        rem_settings.insert("chatProvider".into(), serde_json::json!("anthropic"));
        let mut rem_keys = BTreeMap::new();
        rem_keys.insert("deepseek".into(), SyncSecretEntry { value: Some("sk-new".into()), updated_at: now - 2000, deleted_at: None });
        rem_keys.insert("asr.doubao".into(), SyncSecretEntry { value: None, updated_at: now - 4000, deleted_at: Some(now - 500) });
        rem_keys.insert("tts.doubao".into(), SyncSecretEntry { value: Some("tts-key".into()), updated_at: now - 500, deleted_at: None });
        rem_keys.insert(WEBDAV_KEY_ACCOUNT.into(), SyncSecretEntry { value: Some("should-not-sync".into()), updated_at: now, deleted_at: None });
        let remote = SyncAiConfig {
            version: 2,
            updated_at: now - 500,
            device_id: "dev-b".into(),
            settings: rem_settings,
            settings_updated_at: now - 1000,
            keys: rem_keys,
        };

        let merged = ai_sync::merge(&local, Some(&remote), now);
        assert_eq!(merged.settings.get("chatProvider").unwrap(), &serde_json::json!("anthropic"));
        assert_eq!(merged.keys.get("deepseek").unwrap().value.as_deref(), Some("sk-new"));
        assert_eq!(merged.keys.get("openai").unwrap().value.as_deref(), Some("sk-keep"));
        assert!(merged.keys.get("asr.doubao").unwrap().is_deleted());
        assert_eq!(merged.keys.get("tts.doubao").unwrap().value.as_deref(), Some("tts-key"));
        assert!(!merged.keys.contains_key(WEBDAV_KEY_ACCOUNT));
    }

    #[tokio::test]
    async fn local_folder_ai_config_roundtrip() {
        let root = std::env::temp_dir().join(format!("subcast-ai-sync-{}", uuid::Uuid::new_v4()));
        let sync_dir = root.join("cloud");
        std::fs::create_dir_all(&sync_dir).unwrap();
        let state = test_state(&root.join("app"));
        {
            let conn = state.db.lock().unwrap();
            db::set_setting(&conn, "app", r#"{"chatProvider":"anthropic","asrEngine":"doubao","proxy":"http://127.0.0.1:7890"}"#).unwrap();
            db::set_setting(&conn, "sync.ai_updated_at", "12345").unwrap();
        }
        let eff = get_app_settings(&state).unwrap();
        let local_ai = build_local_ai_config(&state, &eff, false, true).unwrap();
        assert_eq!(local_ai.settings.get("chatProvider").unwrap(), &serde_json::json!("anthropic"));
        assert!(!local_ai.settings.contains_key("proxy"));

        let mut storage = SyncStorage::LocalFolder { dir: &sync_dir };
        storage.write_ai_config(&local_ai).await.unwrap();
        let loaded = storage.read_ai_config().await.unwrap().unwrap();
        assert_eq!(loaded.settings, local_ai.settings);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn empty_local_does_not_overwrite_missing_remote_snapshot() {
        let base = std::env::temp_dir().join(format!("subcast-empty-guard-{}", uuid::Uuid::new_v4()));
        let sync_dir = base.join("icloud");
        std::fs::create_dir_all(&sync_dir).unwrap();
        let st_empty = test_state(&base.join("empty"));
        db::set_setting(
            &st_empty.db.lock().unwrap(),
            "app",
            &serde_json::json!({
                "sync": { "icloudEnabled": true, "icloudDir": sync_dir.to_string_lossy() }
            })
            .to_string(),
        )
        .unwrap();
        let rep = sync_run(None, &st_empty, Some("icloud")).await.unwrap();
        assert!(rep.results[0].error.is_none());
        assert!(!rep.results[0].uploaded);
        assert!(!sync_dir.join(SYNC_FILE_NAME).exists());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn ai_quotes_and_chapters_sync_roundtrip() {
        let base = std::env::temp_dir().join(format!("subcast-quotes-chapters-{}", uuid::Uuid::new_v4()));
        let sync_dir = base.join("icloud");
        let st_a = test_state(&base.join("a"));
        let st_b = test_state(&base.join("b"));

        for st in [&st_a, &st_b] {
            db::set_setting(
                &st.db.lock().unwrap(),
                "app",
                &serde_json::json!({
                    "sync": {
                        "icloudEnabled": true,
                        "icloudDir": sync_dir.to_string_lossy(),
                        "syncContent": true
                    }
                })
                .to_string(),
            )
            .unwrap();
        }
        {
            let mut conn = st_a.db.lock().unwrap();
            db::upsert_show(&conn, &Show { id: "s1".into(), kind: "podcast".into(), title: "S1".into(), feed_url: "https://ex.com/qc.xml".into(), ..Default::default() }).unwrap();
            db::upsert_episodes(&mut conn, &[Episode { id: "ep_qc".into(), show_id: "s1".into(), guid: "g1".into(), title: "Ep".into(), ..Default::default() }]).unwrap();
            db::set_blob(&conn, "ep_qc", "ai-quotes", r#"[{"start":10,"zh":"金句"}]"#).unwrap();
            db::set_blob(&conn, "ep_qc", "ai-chapters", r#"[{"start":0,"title":"开场"}]"#).unwrap();
        }

        let r_a = sync_run(None, &st_a, Some("icloud")).await.unwrap();
        assert!(r_a.results[0].error.is_none());
        let r_b = sync_run(None, &st_b, Some("icloud")).await.unwrap();
        assert_eq!(r_b.results[0].updated_content, 1);
        let conn_b = st_b.db.lock().unwrap();
        assert_eq!(db::get_blob(&conn_b, "ep_qc", "ai-quotes").unwrap().as_deref(), Some(r#"[{"start":10,"zh":"金句"}]"#));
        assert_eq!(db::get_blob(&conn_b, "ep_qc", "ai-chapters").unwrap().as_deref(), Some(r#"[{"start":0,"title":"开场"}]"#));
        drop(conn_b);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn webdav_trailing_slash_redirect_and_caches_mkcol() {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let addr = server.server_addr().to_ip().unwrap();
        let base_url = format!("http://{addr}/dav");
        let files: std::sync::Arc<std::sync::Mutex<HashMap<String, Vec<u8>>>> = Default::default();
        let files_srv = files.clone();
        let mkcol_count = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let mkcol_srv = mkcol_count.clone();

        std::thread::spawn(move || {
            for mut req in server.incoming_requests() {
                let method = req.method().as_str().to_string();
                let path = req.url().to_string();
                match method.as_str() {
                    "PROPFIND" => {
                        assert!(path.ends_with('/'), "PROPFIND collection must end with /: {path}");
                        let _ = req.respond(tiny_http::Response::empty(207));
                    }
                    "MKCOL" => {
                        assert!(path.ends_with('/'), "MKCOL collection must end with /: {path}");
                        mkcol_srv.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                        if path == "/dav/SubCast/" {
                            let _ = req.respond(tiny_http::Response::empty(301));
                        } else {
                            let _ = req.respond(tiny_http::Response::empty(201));
                        }
                    }
                    "GET" => {
                        let data = files_srv.lock().unwrap().get(&path).cloned();
                        match data {
                            Some(bytes) => { let _ = req.respond(tiny_http::Response::from_data(bytes).with_status_code(200)); }
                            None => { let _ = req.respond(tiny_http::Response::empty(404)); }
                        }
                    }
                    "PUT" => {
                        let mut buf = Vec::new();
                        let _ = req.as_reader().read_to_end(&mut buf);
                        files_srv.lock().unwrap().insert(path, buf);
                        let _ = req.respond(tiny_http::Response::empty(201));
                    }
                    "MOVE" => {
                        let dest = req.headers().iter().find(|h| h.field.equiv("Destination")).map(|h| h.value.as_str().to_string()).unwrap_or_default();
                        let dest_path = dest.split_once(&format!("http://{addr}")).map(|(_, p)| p.to_string()).unwrap_or(dest);
                        let mut map = files_srv.lock().unwrap();
                        if let Some(bytes) = map.remove(&path) {
                            map.insert(dest_path, bytes);
                            let _ = req.respond(tiny_http::Response::empty(204));
                        } else {
                            let _ = req.respond(tiny_http::Response::empty(404));
                        }
                    }
                    _ => { let _ = req.respond(tiny_http::Response::empty(405)); }
                }
            }
        });

        let (root_dirs, _, _) = webdav_urls(&base_url, "/SubCast").unwrap();
        let base_dir_url = root_dirs.last().unwrap().clone();
        let mut storage = SyncStorage::WebDav {
            root_dirs: &root_dirs,
            base_dir_url: &base_dir_url,
            user: "alice",
            pass: "secret",
            root_dirs_ready: false,
            episodes_dir_ready: false,
        };
        let snap = SyncSnapshot {
            version: 2, updated_at: 1000, device_id: "d1".into(), subscriptions: vec![],
            episodes: BTreeMap::new(), favorites: None, notes: None, content_index: BTreeMap::new(),
        };
        storage.write_snapshot(&snap).await.unwrap();
        let mut blobs = BTreeMap::new();
        blobs.insert("summary".into(), SyncBlobEntry { data: "ok".into(), updated_at: 100 });
        storage.write_episode(&EpisodeSyncBundle { episode_id: "ep1".into(), blobs }).await.unwrap();
        storage.write_episode(&EpisodeSyncBundle { episode_id: "ep2".into(), blobs: BTreeMap::new() }).await.unwrap();
        storage.write_ai_config(&SyncAiConfig {
            version: 2, updated_at: 1000, device_id: "d1".into(), settings: BTreeMap::new(), settings_updated_at: 0, keys: BTreeMap::new(),
        }).await.unwrap();

        // /dav/SubCast/ once + /dav/SubCast/episodes/ once = 2 MKCOL calls across 4 writes.
        assert_eq!(mkcol_count.load(std::sync::atomic::Ordering::Relaxed), 2);
    }

    #[tokio::test]
    async fn cloud_sync_e2ee_roundtrip_and_excludes_cloud_key() {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let addr = server.server_addr().to_ip().unwrap();
        let base_url = format!("http://{addr}");
        let blobs_srv: std::sync::Arc<std::sync::Mutex<HashMap<String, Vec<u8>>>> = Default::default();
        let blobs_map = blobs_srv.clone();

        std::thread::spawn(move || {
            for mut req in server.incoming_requests() {
                let auth_ok = req.headers().iter().any(|h| h.field.equiv("Authorization") && h.value.as_str().starts_with("Bearer "));
                if !auth_ok {
                    let _ = req.respond(tiny_http::Response::empty(401));
                    continue;
                }
                let method = req.method().as_str().to_string();
                let path = req.url().to_string();
                match method.as_str() {
                    "GET" => {
                        let data = blobs_map.lock().unwrap().get(&path).cloned();
                        match data {
                            Some(bytes) => { let _ = req.respond(tiny_http::Response::from_data(bytes).with_status_code(200)); }
                            None => { let _ = req.respond(tiny_http::Response::empty(404)); }
                        }
                    }
                    "PUT" => {
                        let mut buf = Vec::new();
                        let _ = req.as_reader().read_to_end(&mut buf);
                        blobs_map.lock().unwrap().insert(path, buf);
                        let _ = req.respond(tiny_http::Response::empty(200));
                    }
                    _ => { let _ = req.respond(tiny_http::Response::empty(405)); }
                }
            }
        });

        let mut raw_key = [0u8; SYNC_KEY_LEN];
        for (i, b) in raw_key.iter_mut().enumerate() { *b = (i as u8) + 1; }
        let code = encode_sync_code(&raw_key);
        let (parsed_raw, parsed_url) = parse_pairing_input(&format!("subcast://sync?k={code}&u={}", urlencoding::encode(&base_url))).unwrap();
        assert_eq!(parsed_raw, raw_key);
        assert_eq!(parsed_url.as_deref(), Some(base_url.as_str()));

        let keys = derive_cloud_keys(&raw_key);
        let mut storage_a = SyncStorage::Cloud { base_url: &base_url, keys: &keys };
        let snap = SyncSnapshot {
            version: 2, updated_at: 1000, device_id: "dev-a".into(),
            subscriptions: vec![sub("https://ex.com/cloud.xml", 1000, None)],
            episodes: BTreeMap::new(), favorites: None, notes: None, content_index: BTreeMap::new(),
        };
        storage_a.write_snapshot(&snap).await.unwrap();
        let mut ep_blobs = BTreeMap::new();
        ep_blobs.insert("summary".into(), SyncBlobEntry { data: "Cloud Guide".into(), updated_at: 1200 });
        storage_a.write_episode(&EpisodeSyncBundle { episode_id: "ep_c1".into(), blobs: ep_blobs }).await.unwrap();

        let mut ai_keys = BTreeMap::new();
        ai_keys.insert("deepseek".into(), SyncSecretEntry { value: Some("sk-test".into()), updated_at: 1300, deleted_at: None });
        ai_keys.insert(CLOUD_KEY_ACCOUNT.into(), SyncSecretEntry { value: Some(code.clone()), updated_at: 1300, deleted_at: None });
        let merged_ai = ai_sync::merge(
            &SyncAiConfig { version: 2, updated_at: 1300, device_id: "dev-a".into(), settings: BTreeMap::new(), settings_updated_at: 0, keys: ai_keys },
            None,
            1300,
        );
        assert!(!merged_ai.keys.contains_key(CLOUD_KEY_ACCOUNT));
        storage_a.write_ai_config(&merged_ai).await.unwrap();

        // Verify stored bytes are encrypted (do not contain plaintext JSON).
        let stored_snap = blobs_srv.lock().unwrap().get(&format!("/api/v1/sync/{}/snapshot", keys.space_id)).unwrap().clone();
        assert!(!String::from_utf8_lossy(&stored_snap).contains("https://ex.com/cloud.xml"));

        let storage_b = SyncStorage::Cloud { base_url: &base_url, keys: &keys };
        let loaded_snap = storage_b.read_snapshot().await.unwrap().unwrap();
        assert!(snapshots_content_equal(&snap, &loaded_snap));
        let loaded_ep = storage_b.read_episode("ep_c1").await.unwrap().unwrap();
        assert_eq!(loaded_ep.blobs["summary"].data, "Cloud Guide");
        let loaded_ai = storage_b.read_ai_config().await.unwrap().unwrap();
        assert_eq!(loaded_ai.keys["deepseek"].value.as_deref(), Some("sk-test"));
    }

    #[tokio::test]
    async fn non_ios_auto_sync_skips_unconfigured_icloud() {
        let base = std::env::temp_dir().join(format!("subcast-skip-icloud-{}", uuid::Uuid::new_v4()));
        let st = test_state(&base);
        db::set_setting(
            &st.db.lock().unwrap(),
            "app",
            &serde_json::json!({ "sync": { "icloudEnabled": true, "icloudDir": "" } }).to_string(),
        )
        .unwrap();
        let rep = sync_run(None, &st, None).await.unwrap();
        if !cfg!(target_os = "ios") {
            assert!(rep.results.is_empty());
        }
        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn transcript_sync_roundtrip_and_multi_model_conflict_keeps_pairs_atomic() {
        let base = std::env::temp_dir().join(format!("subcast-tr-sync-{}", uuid::Uuid::new_v4()));
        let sync_dir = base.join("icloud");
        let st_pc = test_state(&base.join("pc"));
        let st_phone = test_state(&base.join("phone"));

        for st in [&st_pc, &st_phone] {
            db::set_setting(
                &st.db.lock().unwrap(),
                "app",
                &serde_json::json!({
                    "sync": {
                        "icloudEnabled": true,
                        "icloudDir": sync_dir.to_string_lossy(),
                        "syncContent": true
                    }
                })
                .to_string(),
            )
            .unwrap();
            let mut conn = st.db.lock().unwrap();
            db::upsert_show(&conn, &Show { id: "s1".into(), kind: "podcast".into(), title: "S1".into(), feed_url: "https://ex.com/tr.xml".into(), ..Default::default() }).unwrap();
            db::upsert_episodes(&mut conn, &[Episode { id: "ep_tr".into(), show_id: "s1".into(), guid: "g1".into(), title: "Ep".into(), ..Default::default() }]).unwrap();
        }

        // Phone initially grabbed YouTube auto captions with Google translate (newer timestamp),
        // while PC transcribed with Qwen3-ASR + refined translation + Deep Read article.
        {
            let conn_phone = st_phone.db.lock().unwrap();
            db::save_transcript(
                &conn_phone,
                &Transcript {
                    episode_id: "ep_tr".into(),
                    source: "youtube-auto".into(),
                    language: "en".into(),
                    segments: vec![
                        Segment { start: 0.0, end: 1.0, text: "welcome".into(), words: None, speaker: None },
                        Segment { start: 1.0, end: 2.0, text: "back".into(), words: None, speaker: None },
                    ],
                },
            )
            .unwrap();
            db::set_blob(&conn_phone, "ep_tr", "zh", r#"["欢迎","回来"]"#).unwrap();
            db::set_blob(&conn_phone, "ep_tr", "zh-engine", "google").unwrap();
            db::set_blob(&conn_phone, "ep_tr", "zh-tier", "google").unwrap();
        }
        {
            let conn_pc = st_pc.db.lock().unwrap();
            db::save_transcript(
                &conn_pc,
                &Transcript {
                    episode_id: "ep_tr".into(),
                    source: "qwen3".into(),
                    language: "en".into(),
                    segments: vec![Segment { start: 0.0, end: 2.0, text: "Welcome back.".into(), words: None, speaker: None }],
                },
            )
            .unwrap();
            db::set_blob(&conn_pc, "ep_tr", "zh", r#"["欢迎回来。"]"#).unwrap();
            db::set_blob(&conn_pc, "ep_tr", "zh-engine", "llm").unwrap();
            db::set_blob(&conn_pc, "ep_tr", "zh-tier", "refined").unwrap();
            db::set_blob(&conn_pc, "ep_tr", "article", "# 精读全文").unwrap();
        }

        sync_run(None, &st_pc, Some("icloud")).await.unwrap();
        let rep_phone = sync_run(None, &st_phone, Some("icloud")).await.unwrap();
        assert_eq!(rep_phone.results[0].updated_content, 1);

        let conn_phone = st_phone.db.lock().unwrap();
        let tr = db::get_transcript(&conn_phone, "ep_tr").unwrap().unwrap();
        assert_eq!(tr.source, "qwen3");
        assert_eq!(tr.segments.len(), 1);
        assert_eq!(tr.segments[0].text, "Welcome back.");
        assert_eq!(db::get_blob(&conn_phone, "ep_tr", "zh").unwrap().as_deref(), Some(r#"["欢迎回来。"]"#));
        assert_eq!(db::get_blob(&conn_phone, "ep_tr", "zh-tier").unwrap().as_deref(), Some("refined"));
        assert_eq!(db::get_blob(&conn_phone, "ep_tr", "article").unwrap().as_deref(), Some("# 精读全文"));
        drop(conn_phone);
        let _ = std::fs::remove_dir_all(&base);
    }
}
