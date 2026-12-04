//! Streaming chat with the user's own model service: OpenAI-compatible `/chat/completions` (DeepSeek, SiliconFlow,
//! OpenRouter, Ollama, OpenAI, Kimi…) or Anthropic's Messages API. Keys: see the key store below.
use crate::net;
use anyhow::{anyhow, Result};
use futures_util::StreamExt;
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};

#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
const KEYRING_SERVICE: &str = "ai.qiaomu.subcast";

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Provider {
    pub id: String,
    pub protocol: String,
    pub base_url: String,
    pub model: String,
}

#[derive(Deserialize, Clone, Debug)]
pub struct Message {
    pub role: String,
    pub content: String,
}

// ---- key store ----------------------------------------------------------------------------------------
// iOS: the system Keychain. Android: a JSON file in the app's private data directory (only this app can read it;
// Android has no keychain reachable from Rust without a Java bridge). Desktop builds (for `cargo test`) use the file.

static KEY_FILE: once_cell::sync::OnceCell<std::path::PathBuf> = once_cell::sync::OnceCell::new();
static KEY_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Where the file store lives; called once at startup.
pub fn init_store(data: &std::path::Path) { let _ = KEY_FILE.set(data.join("keys.json")); }

#[cfg(target_os = "ios")]
pub fn set_key(provider: &str, key: &str) -> Result<()> {
    let entry = keyring::Entry::new(KEYRING_SERVICE, provider)?;
    if key.is_empty() { let _ = entry.delete_credential(); } else { entry.set_password(key)?; }
    Ok(())
}

#[cfg(target_os = "ios")]
pub fn get_key(provider: &str) -> Option<String> {
    keyring::Entry::new(KEYRING_SERVICE, provider).ok()?.get_password().ok()
}

#[cfg(not(target_os = "ios"))]
fn read_keys() -> serde_json::Map<String, Value> {
    KEY_FILE.get().and_then(|f| std::fs::read(f).ok()).and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

#[cfg(not(target_os = "ios"))]
pub fn set_key(provider: &str, key: &str) -> Result<()> {
    let _g = KEY_LOCK.lock().unwrap();
    let file = KEY_FILE.get().ok_or_else(|| anyhow!("密钥存储还没准备好"))?;
    let mut keys = read_keys();
    if key.is_empty() { keys.remove(provider); } else { keys.insert(provider.to_string(), Value::String(key.to_string())); }
    let tmp = file.with_extension("tmp");
    std::fs::write(&tmp, serde_json::to_vec(&keys)?)?;
    #[cfg(unix)]
    { use std::os::unix::fs::PermissionsExt; let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600)); }
    std::fs::rename(&tmp, file)?;
    Ok(())
}

#[cfg(not(target_os = "ios"))]
pub fn get_key(provider: &str) -> Option<String> {
    let _g = KEY_LOCK.lock().unwrap();
    read_keys().get(provider).and_then(|v| v.as_str()).map(str::to_string)
}

/// OpenCode Go/Zen refuses requests without this header (it drives prompt-cache routing).
/// Any stable value passes; a per-install id gives the best cache affinity.
fn opencode_session() -> &'static str {
    static ID: once_cell::sync::Lazy<String> = once_cell::sync::Lazy::new(|| {
        if let Some(v) = get_key("opencode-session").filter(|v| !v.is_empty()) { return v; }
        let v = uuid::Uuid::new_v4().to_string();
        let _ = set_key("opencode-session", &v);
        v
    });
    &ID
}

fn needs_opencode_session(base_url: &str) -> bool { base_url.contains("opencode.ai") }

pub(crate) fn openai_url(base: &str) -> String {
    let b = base.trim().trim_end_matches('/');
    if b.ends_with("/chat/completions") { b.to_string() } else { format!("{b}/chat/completions") }
}

pub(crate) const MIMO_PLAN_ID: &str = "mimo-token-plan";

pub(crate) fn mimo_plan_base(base: &str) -> Result<String> {
    let url = reqwest::Url::parse(base.trim())
        .map_err(|_| anyhow!("请填写小米 MiMo Token Plan 的 OpenAI 兼容接口地址"))?;
    let valid_host = matches!(url.host_str(), Some(
        "token-plan-cn.xiaomimimo.com" | "token-plan-sgp.xiaomimimo.com" | "token-plan-ams.xiaomimimo.com"
    ));
    let path = url.path().trim_end_matches('/');
    if url.scheme() != "https" || !valid_host || url.port().is_some()
        || !url.username().is_empty() || url.password().is_some() || url.query().is_some()
        || url.fragment().is_some() || !matches!(path, "" | "/v1" | "/v1/chat/completions")
    {
        return Err(anyhow!("请填写小米 MiMo Token Plan 的 OpenAI 兼容接口地址"));
    }
    Ok(format!("{}/v1", url.origin().ascii_serialization()))
}

pub(crate) fn mimo_plan_key() -> Result<String> {
    get_key(MIMO_PLAN_ID)
        .filter(|key| key.starts_with("tp-") || key.starts_with("ttp-"))
        .ok_or_else(|| anyhow!("请先在设置里填写小米 MiMo Token Plan 专用 API Key"))
}

fn anthropic_url(base: &str) -> String {
    let b = base.trim().trim_end_matches('/');
    let b = if b.is_empty() { "https://api.anthropic.com" } else { b };
    if b.ends_with("/messages") { b.to_string() } else if b.ends_with("/v1") { format!("{b}/messages") } else { format!("{b}/v1/messages") }
}

// ---- prompt caching ------------------------------------------------------------------------------------------

fn cache_min_tokens(model: &str) -> usize {
    let m = model.to_ascii_lowercase();
    let has = |xs: &[&str]| xs.iter().any(|x| m.contains(x));
    if has(&["opus-4-5", "opus-4.5", "opus-4-6", "opus-4.6", "haiku-4-5", "haiku-4.5"]) { 4096 }
    else if has(&["opus-4-7", "opus-4.7", "haiku-3-5", "3-5-haiku"]) { 2048 }
    else if has(&["opus-5", "fable", "mythos", "sonnet-5-5", "sonnet-5.5", "haiku-5"]) { 512 }
    else if has(&["opus-4", "sonnet-4", "sonnet-5"]) { 1024 }
    else { 4096 }
}

const CACHE_CHARS_PER_TOKEN: usize = 4;

fn cache_system(model: &str, system: &str) -> bool {
    system.chars().count() >= cache_min_tokens(model) * CACHE_CHARS_PER_TOKEN
}

fn anthropic_system(model: &str, system: &str) -> Value {
    if cache_system(model, system) {
        json!([{ "type": "text", "text": system, "cache_control": { "type": "ephemeral" } }])
    } else {
        json!(system)
    }
}

fn wants_stream_usage(base_url: &str) -> bool {
    let b = base_url.to_ascii_lowercase();
    b.contains("api.deepseek.com") || b.contains("api.openai.com")
}

#[derive(Default, Debug, Clone, Copy, PartialEq, Eq)]
struct Usage { input: u64, output: u64, cache_read: u64, cache_write: u64 }

impl Usage {
    fn absorb(&mut self, event: &Value) {
        for u in [&event["message"]["usage"], &event["usage"]] {
            if !u.is_object() { continue; }
            let n = |keys: &[&str]| keys.iter().find_map(|k| k.split('.').fold(Some(u), |v, part| v.map(|v| &v[part])).and_then(Value::as_u64));
            let hit = n(&["cache_read_input_tokens", "prompt_cache_hit_tokens", "prompt_tokens_details.cached_tokens"]);
            let input = n(&["input_tokens"]).or_else(|| n(&["prompt_tokens"]).map(|p| p.saturating_sub(hit.unwrap_or(0))));
            let set = |field: &mut u64, v: Option<u64>| if let Some(v) = v { *field = (*field).max(v) };
            set(&mut self.input, input);
            set(&mut self.output, n(&["output_tokens", "completion_tokens"]));
            set(&mut self.cache_read, hit);
            set(&mut self.cache_write, n(&["cache_creation_input_tokens"]));
        }
    }

    fn line(&self, model: &str) -> Option<String> {
        if *self == Usage::default() { return None; }
        let prompt = self.input + self.cache_read + self.cache_write;
        let hit = if prompt > 0 { self.cache_read * 100 / prompt } else { 0 };
        Some(format!("llm usage {model}: input={} cache_read={} cache_write={} output={} hit={hit}%", self.input, self.cache_read, self.cache_write, self.output))
    }
}

fn api_error(status: u16, body: &str) -> anyhow::Error {
    let msg = serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| v["error"]["message"].as_str().or_else(|| v["error"].as_str()).or_else(|| v["message"].as_str()).map(String::from))
        .unwrap_or_else(|| body.chars().take(200).collect());
    match status {
        401 | 403 => anyhow!("API Key 无效或没有权限：{msg}"),
        402 => anyhow!("账户余额不足，请到模型服务商充值：{msg}"),
        404 => anyhow!("模型或地址不存在：{msg}"),
        429 => anyhow!("请求太频繁或额度不足：{msg}"),
        _ => anyhow!("模型服务出错（{status}）：{msg}"),
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum ThinkingCtrl {
    None,
    ThinkingDisabled,
    EnableThinkingFalse,
    EffortNone,
    EffortLow,
}

fn initial_thinking_ctrl(base_url: &str, model: &str, mode: &str) -> ThinkingCtrl {
    if mode != "off" { return ThinkingCtrl::None; }
    let b = base_url.to_lowercase();
    let m = model.to_lowercase();
    if b.contains("volces.com") || b.contains("ark.") || b.contains("bigmodel.cn") || m.contains("doubao") || m.contains("seed") || m.contains("glm") {
        ThinkingCtrl::ThinkingDisabled
    } else if b.contains("dashscope") || b.contains("siliconflow") || m.contains("qwen") {
        ThinkingCtrl::EnableThinkingFalse
    } else if b.contains("deepseek.com") && m == "deepseek-chat" {
        ThinkingCtrl::None
    } else {
        ThinkingCtrl::EffortNone
    }
}

fn is_bad_request(status: u16) -> bool { status == 400 || status == 422 }

fn step_down_budget(budget: &mut u32, omit_max_tokens: &mut bool, anthropic: bool) -> bool {
    if *budget > 32_768 { *budget = 32_768; return true; }
    if *budget > 16_384 { *budget = 16_384; return true; }
    if *budget > 8_192 { *budget = 8_192; return true; }
    if *budget > 4_096 { *budget = 4_096; return true; }
    if !anthropic && !*omit_max_tokens { *omit_max_tokens = true; return true; }
    false
}

pub async fn chat(p: &Provider, system: &str, messages: &[Message], max_tokens: u32, json_mode: bool, cancel: &AtomicBool, on_delta: impl FnMut(&str)) -> Result<String> {
    chat_with_thinking(p, system, messages, max_tokens, json_mode, "off", cancel, on_delta).await
}

/// Streams one reply; `on_delta` gets each piece of text. Returns the whole text.
/// Handles reasoning/thinking models cleanly: supports disabling thinking when requested (`thinking_mode == "off"`),
/// raises output token budgets to avoid starving visible text (even for 5h transcripts), steps down caps on HTTP 400,
/// and retries automatically if hidden thinking still consumes the entire output.
pub async fn chat_with_thinking(
    p: &Provider,
    system: &str,
    messages: &[Message],
    max_tokens: u32,
    json_mode: bool,
    thinking_mode: &str,
    cancel: &AtomicBool,
    mut on_delta: impl FnMut(&str),
) -> Result<String> {
    let is_mimo_plan = p.id == MIMO_PLAN_ID;
    let (base, key) = if is_mimo_plan {
        (mimo_plan_base(&p.base_url)?, Some(mimo_plan_key()?))
    } else {
        (p.base_url.clone(), get_key(&p.id))
    };
    let anthropic = p.protocol == "anthropic" && !is_mimo_plan;
    let client = if is_mimo_plan { net::client_without_redirects()? } else { net::client() };
    if anthropic && key.is_none() { return Err(anyhow!("请先在设置里填写 API Key")); }
    let mut completion_tokens = false;
    let mut json = json_mode;
    let mut thinking_ctrl = if anthropic { ThinkingCtrl::None } else { initial_thinking_ctrl(&base, &p.model, thinking_mode) };
    let mut budget = if thinking_mode == "high" { max_tokens.max(65_536) } else { max_tokens.max(32_768) };
    let mut omit_max_tokens = false;

    for attempt in 0..2 {
        let mut tries = 0;
        let res = loop {
            tries += 1;
            let req = if anthropic {
                let msgs: Vec<Value> = messages.iter().map(|m| json!({"role": m.role, "content": m.content})).collect();
                let mut body = json!({ "model": p.model, "max_tokens": budget, "system": anthropic_system(&p.model, system), "messages": msgs, "stream": true });
                if thinking_mode == "high" {
                    body["thinking"] = json!({ "type": "enabled", "budget_tokens": 16_384 });
                }
                client
                    .post(anthropic_url(&base))
                    .header("x-api-key", key.clone().unwrap_or_default())
                    .header("anthropic-version", "2023-06-01")
                    .json(&body)
            } else {
                let mut msgs = vec![json!({"role": "system", "content": system})];
                msgs.extend(messages.iter().map(|m| json!({"role": m.role, "content": m.content})));
                let mut body = json!({ "model": p.model, "messages": msgs, "stream": true });
                if wants_stream_usage(&base) {
                    body["stream_options"] = json!({ "include_usage": true });
                }
                if !omit_max_tokens {
                    body[if completion_tokens { "max_completion_tokens" } else { "max_tokens" }] = json!(budget);
                }
                if json { body["response_format"] = json!({"type": "json_object"}); }
                match thinking_ctrl {
                    ThinkingCtrl::None => {}
                    ThinkingCtrl::ThinkingDisabled => { body["thinking"] = json!({"type": "disabled"}); }
                    ThinkingCtrl::EnableThinkingFalse => { body["enable_thinking"] = json!(false); }
                    ThinkingCtrl::EffortNone => { body["reasoning_effort"] = json!("none"); }
                    ThinkingCtrl::EffortLow => { body["reasoning_effort"] = json!("low"); }
                }
                let mut r = client.post(openai_url(&base)).json(&body);
                if needs_opencode_session(&base) { r = r.header("x-opencode-session", opencode_session()); }
                if let Some(k) = key.as_ref().filter(|k| !k.is_empty()) {
                    r = if is_mimo_plan { r.header("api-key", k) } else { r.bearer_auth(k) };
                }
                r
            };
            let res = req.send().await.map_err(|e| anyhow!("连不上模型服务：{e}"))?;
            let status = res.status();
            if status.is_success() { break res; }
            let body = res.text().await.unwrap_or_default();
            let l = body.to_lowercase();
            // DeepSeek reports bad parameters as 422 (OpenAI and most relays as 400): both get the same step-downs.
            if is_bad_request(status.as_u16()) && tries < 6 {
                if !anthropic && !completion_tokens && l.contains("max_completion_tokens") {
                    completion_tokens = true;
                    continue;
                }
                if !anthropic && json && (l.contains("response_format") || l.contains("json_object") || l.contains("json mode")) {
                    json = false;
                    continue;
                }
                let about_budget = l.contains("max_tokens") || l.contains("max_completion_tokens") || l.contains("max_output");
                if !anthropic && thinking_ctrl != ThinkingCtrl::None && !about_budget && (l.contains("thinking") || l.contains("reasoning") || l.contains("unknown") || l.contains("unsupported") || l.contains("extra") || l.contains("invalid") || l.contains("unrecognized") || l.contains("supported values")) {
                    thinking_ctrl = if thinking_ctrl == ThinkingCtrl::EffortNone && (l.contains("none") || l.contains("reasoning_effort") || l.contains("supported values")) {
                        ThinkingCtrl::EffortLow
                    } else {
                        ThinkingCtrl::None
                    };
                    continue;
                }
                if (l.contains("max_tokens") || l.contains("max_completion_tokens") || l.contains("max_output") || l.contains("range") || l.contains("exceed") || l.contains("must be") || l.contains("at most") || l.contains("less than") || l.contains("maximum"))
                    && step_down_budget(&mut budget, &mut omit_max_tokens, anthropic)
                {
                    continue;
                }
            }
            return Err(api_error(status.as_u16(), &body));
        };

        let mut stream = res.bytes_stream();
        let mut lines = LineBuf::default();
        let mut full = String::new();
        let mut think = ThinkFilter::default();
        let (mut thought, mut cut, mut streamed) = (false, false, false);
        let mut raw = String::new();
        let mut usage = Usage::default();
        while let Some(chunk) = stream.next().await {
            if cancel.load(Ordering::Relaxed) { return Err(anyhow!("已停止")); }
            lines.push(&chunk.map_err(|e| anyhow!("连接中断：{e}"))?);
            while let Some(line) = lines.next_line() {
                let line = line.trim().to_string();
                let Some(data) = line.strip_prefix("data:") else { if !streamed && raw.len() < 4_000_000 { raw.push_str(&line); raw.push('\n'); } continue };
                streamed = true;
                let data = data.trim();
                if data == "[DONE]" { break; }
                let Ok(v) = serde_json::from_str::<Value>(data) else { continue };
                usage.absorb(&v);
                let piece = if anthropic {
                    if v["delta"]["thinking"].is_string() { thought = true; }
                    if v["delta"]["stop_reason"].as_str() == Some("max_tokens") { cut = true; }
                    match v["type"].as_str() {
                        Some("content_block_delta") => v["delta"]["text"].as_str().map(String::from),
                        Some("error") => return Err(anyhow!("模型服务出错：{}", v["error"]["message"].as_str().unwrap_or("未知错误"))),
                        _ => None,
                    }
                } else {
                    if let Some(e) = v["error"]["message"].as_str() { return Err(anyhow!("模型服务出错：{e}")); }
                    let d = &v["choices"][0]["delta"];
                    if d["reasoning_content"].as_str().is_some_and(|x| !x.is_empty()) || d["reasoning"].as_str().is_some_and(|x| !x.is_empty()) { thought = true; }
                    if v["choices"][0]["finish_reason"].as_str() == Some("length") { cut = true; }
                    text_of(&d["content"])
                };
                if let Some(piece) = piece.map(|x| think.feed(&x)).filter(|p| !p.is_empty()) {
                    full.push_str(&piece);
                    on_delta(&piece);
                }
            }
        }
        // Not a stream after all: one JSON body (OpenAI-style message or Anthropic content blocks).
        if !streamed {
            let rest = lines.rest();
            let v: Value = serde_json::from_str(format!("{raw}{rest}").trim()).unwrap_or(Value::Null);
            usage.absorb(&v);
            if let Some(e) = v["error"]["message"].as_str() { return Err(anyhow!("模型服务出错：{e}")); }
            let msg = &v["choices"][0]["message"];
            if msg["reasoning_content"].is_string() || msg["reasoning"].is_string() { thought = true; }
            if v["choices"][0]["finish_reason"].as_str() == Some("length") || v["stop_reason"].as_str() == Some("max_tokens") { cut = true; }
            let text = text_of(&msg["content"]).or_else(|| text_of(&v["content"])).unwrap_or_default();
            let text = think.feed(&text);
            if !text.is_empty() { on_delta(&text); full.push_str(&text); }
        }
        if let Some(line) = usage.line(&p.model) { eprintln!("{line}"); }

        match finish(full, thought || think.saw, cut) {
            Ok(out) => return Ok(out),
            Err(err) if attempt == 0 && !cancel.load(Ordering::Relaxed) && err.to_string().contains("思考") => { // i18n-ignore
                if !omit_max_tokens && budget < 65_536 {
                    budget = 65_536;
                    continue;
                }
                if !anthropic && !omit_max_tokens {
                    omit_max_tokens = true;
                    continue;
                }
                return Err(err);
            }
            Err(err) => return Err(err),
        }
    }
    unreachable!()
}

/// Message content as text: a string, or an array of parts ({type:"text", text}).
fn text_of(v: &Value) -> Option<String> {
    if let Some(s) = v.as_str() { return Some(s.to_string()); }
    let parts = v.as_array()?;
    Some(parts.iter().filter(|x| x["type"].as_str().is_none_or(|t| t == "text" || t == "output_text")).filter_map(|x| x["text"].as_str()).collect())
}

fn finish(full: String, thought: bool, cut: bool) -> Result<String> {
    if !full.trim().is_empty() { return Ok(full.trim_start().to_string()); }
    if thought || cut { return Err(anyhow!("模型把篇幅都用在了思考上，没有写出正文。请重试，或换一个不带深度思考的模型")); }
    Err(anyhow!("模型没有返回内容"))
}

/// Drops <think>…</think> (some models and relays put their reasoning in the content) across stream pieces.
#[derive(Default)]
struct ThinkFilter { inside: bool, pending: String, saw: bool }

impl ThinkFilter {
    fn feed(&mut self, piece: &str) -> String {
        let mut s = std::mem::take(&mut self.pending) + piece;
        let mut out = String::new();
        loop {
            let tag = if self.inside { "</think>" } else { "<think>" };
            if let Some(i) = s.find(tag) {
                if !self.inside { out.push_str(&s[..i]); }
                self.inside = !self.inside;
                if self.inside { self.saw = true; }
                s = s[i + tag.len()..].to_string();
                continue;
            }
            // Keep a possible partial tag for the next piece.
            let keep = (1..tag.len()).rev().find(|&n| s.len() >= n && s.is_char_boundary(s.len() - n) && tag.starts_with(&s[s.len() - n..])).unwrap_or(0);
            let (now, later) = s.split_at(s.len() - keep);
            if !self.inside { out.push_str(now); }
            self.pending = later.to_string();
            return out;
        }
    }
}

/// Bytes from a stream, handed out as whole lines. Decoding per network chunk would split a Chinese
/// character (3 bytes in UTF-8) that straddles two chunks into "��"; a line is only decoded once complete.
#[derive(Default)]
struct LineBuf { bytes: Vec<u8> }

impl LineBuf {
    fn push(&mut self, chunk: &[u8]) { self.bytes.extend_from_slice(chunk); }
    fn next_line(&mut self) -> Option<String> {
        let pos = self.bytes.iter().position(|&b| b == b'\n')?;
        let line: Vec<u8> = self.bytes.drain(..=pos).collect();
        Some(String::from_utf8_lossy(&line[..pos]).into_owned())
    }
    /// What's left without a final newline.
    fn rest(&mut self) -> String { String::from_utf8_lossy(&std::mem::take(&mut self.bytes)).into_owned() }
}

#[cfg(test)]
mod line_buf_tests {
    use super::LineBuf;
    #[test]
    fn a_character_split_across_chunks_stays_whole() {
        let text = "data: 黄仁勋能\n\ndata: [DONE]\n".as_bytes();
        let mut b = LineBuf::default();
        let mut got = Vec::new();
        // Split inside 仁 (bytes 9..12) and again inside 勋.
        for part in [&text[..10], &text[10..14], &text[14..]] {
            b.push(part);
            while let Some(l) = b.next_line() { got.push(l); }
        }
        assert_eq!(got, ["data: 黄仁勋能", "", "data: [DONE]"]);
        assert!(!got.concat().contains('\u{FFFD}'));
    }
}

#[cfg(test)]
mod reply_tests {
    use super::*;
    #[test]
    fn mimo_plan_routes_only_to_official_openai_clusters() {
        for host in ["token-plan-cn", "token-plan-sgp", "token-plan-ams"] {
            let origin = format!("https://{host}.xiaomimimo.com");
            let base = format!("{origin}/v1");
            for endpoint in [&origin, &base, &format!("{base}/chat/completions/")] {
                assert_eq!(mimo_plan_base(endpoint).unwrap(), base);
            }
        }
        for endpoint in [
            "https://api.xiaomimimo.com/v1",
            "https://token-plan-cn.xiaomimimo.com/anthropic",
            "http://token-plan-cn.xiaomimimo.com/v1",
            "https://token-plan-cn.xiaomimimo.com@api.xiaomimimo.com/v1",
        ] {
            assert!(mimo_plan_base(endpoint).is_err(), "{endpoint}");
        }
    }

    #[test]
    fn think_tags_are_dropped_across_pieces() {
        let mut f = ThinkFilter::default();
        let out: String = ["<thi", "nk>let me see</th", "ink>\n答案", "是 <b>42</b>"].iter().map(|p| f.feed(p)).collect();
        assert_eq!(out, "\n答案是 <b>42</b>");
        assert!(f.saw);
        let mut g = ThinkFilter::default();
        assert_eq!(g.feed("a < b"), "a < b");
        assert_eq!(g.feed(" x <"), " x ");
        assert_eq!(g.feed(" ok"), "< ok");
    }
    #[test]
    fn content_as_parts_and_empty_answers() {
        assert_eq!(text_of(&json!([{ "type": "text", "text": "你" }, { "type": "image_url" }, { "text": "好" }])).unwrap(), "你好");
        assert!(finish(String::new(), true, false).unwrap_err().to_string().contains("思考"));
        assert_eq!(finish("  \n答".into(), false, false).unwrap(), "答");
    }
    #[test]
    fn thinking_ctrl_and_budget_step_down() {
        assert_eq!(initial_thinking_ctrl("https://ark.cn-beijing.volces.com/api/v3", "doubao-seed-1-6", "off"), ThinkingCtrl::ThinkingDisabled);
        assert_eq!(initial_thinking_ctrl("https://dashscope.aliyuncs.com/compatible-mode/v1", "qwen3-max", "off"), ThinkingCtrl::EnableThinkingFalse);
        assert_eq!(initial_thinking_ctrl("https://api.openai.com/v1", "gpt-5", "off"), ThinkingCtrl::EffortNone);
        assert_eq!(initial_thinking_ctrl("https://api.openai.com/v1", "gpt-5", "high"), ThinkingCtrl::None);
        assert!(is_bad_request(400) && is_bad_request(422), "DeepSeek's 422 Invalid Parameters gets the same step-downs");
        assert!(!is_bad_request(401) && !is_bad_request(402));

        let mut b = 65_536;
        let mut omit = false;
        assert!(step_down_budget(&mut b, &mut omit, false) && b == 32_768 && !omit);
        assert!(step_down_budget(&mut b, &mut omit, false) && b == 16_384 && !omit);
        assert!(step_down_budget(&mut b, &mut omit, false) && b == 8_192 && !omit);
        assert!(step_down_budget(&mut b, &mut omit, false) && b == 4_096 && !omit);
        assert!(step_down_budget(&mut b, &mut omit, false) && omit);
        assert!(!step_down_budget(&mut b, &mut omit, false));
    }
}

#[cfg(all(test, not(target_os = "ios")))]
mod key_store_tests {
    use super::*;
    #[test]
    fn file_store_round_trip() {
        let dir = std::env::temp_dir().join(format!("subcast-keys-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        init_store(&dir);
        set_key("deepseek", "sk-test").unwrap();
        set_key("asr.doubao", "dk-test").unwrap();
        assert_eq!(get_key("deepseek").as_deref(), Some("sk-test"));
        assert_eq!(get_key("asr.doubao").as_deref(), Some("dk-test"));
        set_key("deepseek", "").unwrap();
        assert_eq!(get_key("deepseek"), None, "an empty key deletes it");
        #[cfg(unix)]
        { use std::os::unix::fs::PermissionsExt; assert_eq!(std::fs::metadata(dir.join("keys.json")).unwrap().permissions().mode() & 0o777, 0o600); }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
