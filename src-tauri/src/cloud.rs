//! Cloud speech services ported from Capwise: transcription (Doubao 极速版 and OpenAI-compatible
//! `/audio/transcriptions` services) and Doubao text-to-speech. Keys live in the keychain as `asr.<id>` / `tts.doubao`.
use crate::model::Segment;
use crate::net;
use anyhow::{anyhow, Result};
use base64::Engine;
use futures_util::{StreamExt, TryStreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

const RATE: u32 = 16_000;

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CloudAsr {
    pub id: String,
    /// "doubao" | "openai"
    pub protocol: String,
    pub base_url: String,
    pub model: String,
    #[serde(default)]
    pub chunk_secs: Option<f64>,
    #[serde(default)]
    pub needs_key: Option<bool>,
}

pub fn wav_bytes(samples: &[f32], rate: u32) -> Vec<u8> {
    let data_len = (samples.len() * 2) as u32;
    let mut out = Vec::with_capacity(44 + data_len as usize);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + data_len).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&rate.to_le_bytes());
    out.extend_from_slice(&(rate * 2).to_le_bytes());
    out.extend_from_slice(&2u16.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_len.to_le_bytes());
    for s in samples { out.extend_from_slice(&((s.clamp(-1.0, 1.0) * 32767.0) as i16).to_le_bytes()); }
    out
}

/// A WAV file of 16-bit samples (what the phone decoder keeps, half the memory of f32).
pub fn wav_bytes_i16(samples: &[i16], rate: u32) -> Vec<u8> {
    let data_len = (samples.len() * 2) as u32;
    let mut out = Vec::with_capacity(44 + data_len as usize);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + data_len).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&rate.to_le_bytes());
    out.extend_from_slice(&(rate * 2).to_le_bytes());
    out.extend_from_slice(&2u16.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_len.to_le_bytes());
    for s in samples { out.extend_from_slice(&s.to_le_bytes()); }
    out
}

fn client() -> reqwest::Client { net::client() }

pub fn configured_key(cfg: &CloudAsr) -> Result<String> {
    if cfg.protocol == "mimo" && cfg.model != "mimo-v2.5-asr" {
        return Err(anyhow!("MiMo 音频识别请选择 mimo-v2.5-asr 模型"));
    }
    let shared = match cfg.id.as_str() {
        "deepseek" | "mimo" | "mimo-coding-plan" | "openai" | "siliconflow" | "groq" | "stepfun" => Some(cfg.id.as_str()),
        "glm" => Some("zhipu"),
        _ => None,
    };
    let key = crate::llm::get_key(&format!("asr.{}", cfg.id)).filter(|key| !key.trim().is_empty())
        .or_else(|| shared.and_then(crate::llm::get_key)).unwrap_or_default();
    if cfg.needs_key.unwrap_or(true) && key.is_empty() {
        return Err(anyhow!("请先在设置里填写这个识别服务的 API Key"));
    }
    Ok(key)
}

pub fn migrate_mimo_plan(settings: &mut Value) -> Result<bool> {
    if !settings.is_object() { return Ok(false); }
    let mut changed = false;
    for (source, destination, fields) in [
        ("asr.mimo", "asr.mimo-coding-plan", &["asrEngine"][..]),
        ("mimo", "mimo-coding-plan", &["chatProvider", "translateProvider"][..]),
    ] {
        let Some(key) = crate::llm::get_key(source).filter(|key| key.starts_with("tp-") || key.starts_with("ttp-")) else { continue };
        if crate::llm::get_key(destination).is_none_or(|saved| saved.trim().is_empty()) {
            crate::llm::set_key(destination, &key)?;
            changed = true;
        }
        for field in fields {
            if settings[*field] == "mimo" {
                settings[*field] = json!("mimo-coding-plan");
                changed = true;
            }
        }
        if source == "mimo" && settings["asrEngine"] == "mimo"
            && crate::llm::get_key("asr.mimo").is_none_or(|saved| saved.trim().is_empty()) {
            settings["asrEngine"] = json!("mimo-coding-plan");
            changed = true;
        }
    }
    Ok(changed)
}

fn parse_mimo_asr(body: &str, offset: f64, len: f64) -> Result<Vec<Segment>> {
    let value: Value = serde_json::from_str(body).map_err(|_| anyhow!("MiMo 返回了无法解析的识别结果"))?;
    if let Some(error) = value.get("error") {
        return Err(anyhow!("MiMo 识别失败：{}", error["message"].as_str().unwrap_or("服务返回错误")));
    }
    if value["choices"][0]["finish_reason"].as_str() == Some("length") {
        return Err(anyhow!("音频识别结果不完整，请缩短识别片段"));
    }
    let text = value["choices"][0]["message"]["content"].as_str()
        .ok_or_else(|| anyhow!("MiMo 没有返回识别文本"))?.trim();
    Ok(if text.is_empty() { vec![] } else { crate::transcript::split_timed(text, offset, offset + len) })
}

async fn recognize_chunk(cfg: &CloudAsr, key: &str, wav: Vec<u8>, offset: f64, len: f64, language: &str, ctx: &crate::asr::AsrContext) -> Result<Vec<Segment>> {
    let base = cfg.base_url.trim().trim_end_matches('/');
    let mut last = String::new();
    for attempt in 0..3 {
        let res = if cfg.protocol == "mimo" {
            let audio = base64::engine::general_purpose::STANDARD.encode(&wav);
            let language = if matches!(language, "zh" | "en") { language } else { "auto" };
            client().post(format!("{base}/chat/completions"))
                .header("api-key", key)
                .json(&json!({
                    "model": cfg.model,
                    "messages": [{ "role": "user", "content": [{
                        "type": "input_audio", "input_audio": { "data": format!("data:audio/wav;base64,{audio}") }
                    }] }],
                    "asr_options": { "language": language },
                    "stream": false
                }))
                .timeout(std::time::Duration::from_secs(180)).send().await
        } else if cfg.protocol == "deepseek" {
            // DeepSeek ASR (https://api-docs.deepseek.com/guides/asr): one WAV of ≤120 s / 8 MiB per request.
            let part = reqwest::multipart::Part::bytes(wav.clone()).file_name("input.wav").mime_str("audio/wav")?;
            client().post(format!("{base}/v1/tools/asr")).bearer_auth(key).multipart(reqwest::multipart::Form::new().part("file", part))
                .timeout(std::time::Duration::from_secs(180)).send().await
        } else if cfg.protocol == "doubao" {
            let audio = base64::engine::general_purpose::STANDARD.encode(&wav);
            client().post(format!("{base}/auc/bigmodel/recognize/flash"))
                .header("X-Api-Key", key)
                .header("X-Api-Resource-Id", "volc.bigasr.auc_turbo")
                .header("X-Api-Request-Id", uuid::Uuid::new_v4().to_string())
                .header("X-Api-Sequence", "-1")
                .json(&{
                    let mut body = json!({ "user": { "uid": "subcast" }, "audio": { "data": audio }, "request": { "model_name": if cfg.model.is_empty() { "bigmodel" } else { cfg.model.as_str() }, "enable_itn": true, "enable_punc": true, "show_utterances": true } });
                    // The show notes and glossary terms, as Doubao's context (soft guidance for names and terms).
                    if !ctx.doubao.is_empty() { body["request"]["corpus"] = json!({ "context": ctx.doubao }); }
                    body
                })
                .timeout(std::time::Duration::from_secs(180)).send().await
        } else {
            let part = reqwest::multipart::Part::bytes(wav.clone()).file_name("chunk.wav").mime_str("audio/wav")?;
            let mut form = reqwest::multipart::Form::new().text("model", cfg.model.clone()).text("response_format", "verbose_json").text("timestamp_granularities[]", "segment");
            if language != "auto" { form = form.text("language", language.to_string()); }
            // Only services seen to use it (OpenAI, Groq); others ignore it or reject extra text.
            if !ctx.prompt.is_empty() && (base.contains("openai.com") || base.contains("groq.com")) { form = form.text("prompt", ctx.prompt.clone()); }
            let b = client().post(format!("{base}/audio/transcriptions")).multipart(form.part("file", part)).timeout(std::time::Duration::from_secs(180));
            (if key.is_empty() { b } else { b.bearer_auth(key) }).send().await
        };
        match res {
            Err(err) => {
                crate::youtube_session::record("asr_chunk_transport", json!({
                    "service": cfg.id, "offset": offset, "timeout": err.is_timeout(), "connect": err.is_connect(),
                }))?;
                last = err.to_string();
            }
            Ok(r) => {
                let status = r.status();
                let code = r.headers().get("X-Api-Status-Code").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
                let msg = r.headers().get("X-Api-Message").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
                crate::youtube_session::record("asr_chunk_http", json!({
                    "service": cfg.id, "model": cfg.model, "offset": offset, "seconds": len,
                    "statusCode": status.as_u16(), "serviceCode": code.parse::<i64>().ok(),
                }))?;
                let body = r.text().await.unwrap_or_default();
                if !status.is_success() {
                    let detail: String = body.chars().take(200).collect();
                    if status.as_u16() == 401 || status.as_u16() == 403 { return Err(anyhow!("识别服务拒绝了请求：Key 无效或没有权限（{detail}）")); }
                    if status.is_client_error() && status.as_u16() != 429 { return Err(anyhow!("识别服务出错（{status}）：{detail}")); }
                    last = format!("{status} {detail}");
                } else if cfg.protocol == "mimo" {
                    return parse_mimo_asr(&body, offset, len);
                } else if cfg.protocol == "deepseek" {
                    let v: Value = serde_json::from_str(&body).map_err(|_| anyhow!("DeepSeek 返回了无法解析的结果"))?;
                    if let Some(err) = v.get("error") { return Err(anyhow!("DeepSeek 识别失败：{}", err["message"].as_str().unwrap_or(&err.to_string()))); }
                    let text = v["text"].as_str().unwrap_or("").trim().to_string();
                    // Text only: spread over the piece, sentence by sentence.
                    return Ok(if text.is_empty() { vec![] } else { crate::transcript::split_timed(&text, offset, offset + len) });
                } else if cfg.protocol == "doubao" {
                    if code == "20000003" { return Ok(vec![]); }
                    if !code.is_empty() && code != "20000000" {
                        if code.starts_with("55") { last = format!("{code} {msg}"); } else { return Err(anyhow!("豆包识别失败（{code}）：{msg}")); }
                    } else {
                        let v: Value = serde_json::from_str(&body).map_err(|_| anyhow!("豆包返回了无法解析的结果"))?;
                        let utts = v["result"]["utterances"].as_array().cloned().unwrap_or_default();
                        return Ok(utts.iter().filter_map(|u| {
                            let text = u["text"].as_str()?.trim().to_string();
                            (!text.is_empty()).then(|| Segment { start: offset + u["start_time"].as_f64().unwrap_or(0.0) / 1000.0, end: offset + u["end_time"].as_f64().unwrap_or(0.0) / 1000.0, text })
                        }).collect());
                    }
                } else {
                    let v: Value = serde_json::from_str(&body).map_err(|_| anyhow!("识别服务返回了无法解析的结果"))?;
                    let segs = v["segments"].as_array().cloned().unwrap_or_default();
                    if !segs.is_empty() {
                        return Ok(segs.iter().filter_map(|s| {
                            let text = s["text"].as_str()?.trim().to_string();
                            let st = s["start"].as_f64().unwrap_or(0.0);
                            (!text.is_empty()).then(|| Segment { start: offset + st, end: offset + s["end"].as_f64().unwrap_or(st).max(st), text })
                        }).collect());
                    }
                    let text = v["text"].as_str().unwrap_or("").trim().to_string();
                    return Ok(if text.is_empty() { vec![] } else { crate::transcript::split_timed(&text, offset, offset + len) });
                }
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(800 * (attempt + 1))).await;
    }
    Err(anyhow!("连接识别服务失败：{last}"))
}

/// Recognises 16 kHz mono samples in chunks, a few at a time, reporting progress 0–1.
pub async fn transcribe(cfg: &CloudAsr, samples: Vec<i16>, language: &str, ctx: &crate::asr::AsrContext, cancel: Arc<AtomicBool>, on_progress: impl Fn(f64)) -> Result<Vec<Segment>> {
    let key = configured_key(cfg)?;
    let seconds = cfg.chunk_secs.unwrap_or(if cfg.protocol == "doubao" { 300.0 } else { 20.0 });
    if !seconds.is_finite() || seconds <= 0.0 { return Err(anyhow!("识别片段时长必须大于零")); }
    let seconds = if cfg.protocol == "mimo" { seconds.min(120.0) } else { seconds };
    let chunk = (seconds * RATE as f64) as usize;
    let chunk = chunk.max(RATE as usize);
    let samples = Arc::new(samples);
    let total = samples.len().div_ceil(chunk).max(1);
    let chunks = (0..samples.len().div_ceil(chunk)).map(|i| (i, i * chunk..((i + 1) * chunk).min(samples.len())));
    let done = std::sync::atomic::AtomicUsize::new(0);
    let parallel = match cfg.protocol.as_str() { "doubao" | "mimo" => 2, "deepseek" => 4, _ => 4 };
    let mut results: Vec<(usize, Vec<Segment>)> = futures_util::stream::iter(chunks.map(|(i, range)| {
        let (key, cfg, cancel, done, on_progress, samples) = (key.clone(), cfg.clone(), cancel.clone(), &done, &on_progress, samples.clone());
        let (language, ctx) = (language.to_string(), ctx.clone());
        async move {
            if cancel.load(Ordering::Relaxed) { return Err(anyhow!("已取消")); }
            let offset = (i * chunk) as f64 / RATE as f64;
            let c = &samples[range];
            let len = c.len() as f64 / RATE as f64;
            let wav = wav_bytes_i16(c, RATE);
            let segments = recognize_chunk(&cfg, &key, wav, offset, len, &language, &ctx).await?;
            let n = done.fetch_add(1, Ordering::Relaxed) + 1;
            on_progress(n as f64 / total as f64);
            Ok::<_, anyhow::Error>((i, segments))
        }
    })).buffer_unordered(parallel).try_collect().await?;
    results.sort_by_key(|(index, _)| *index);
    let mut out = vec![];
    for (_, segments) in results { out.extend(segments); }
    Ok(out)
}

// ---- Doubao TTS (seed-tts-2.0) ------------------------------------------------------------------

const TTS_ENDPOINT: &str = "https://openspeech.bytedance.com/api/v3/tts/unidirectional";
const TTS_RATE: u32 = 24_000;

/// Synthesises up to 1,000 characters; returns a WAV file.
pub async fn tts(voice: &str, resource: &str, text: &str) -> Result<Vec<u8>> {
    let key = crate::llm::get_key("tts.doubao").or_else(|| crate::llm::get_key("asr.doubao")).filter(|k| !k.is_empty())
        .ok_or_else(|| anyhow!("请先在设置里填写豆包语音的 API Key"))?;
    let text = text.trim();
    if text.is_empty() || text.chars().count() > 1000 { return Err(anyhow!("每次朗读 1–1000 个字")); }
    let resp = client().post(TTS_ENDPOINT)
        .header("X-Api-Key", key)
        .header("X-Api-Resource-Id", if resource.is_empty() { "seed-tts-2.0" } else { resource })
        .header("X-Api-Request-Id", uuid::Uuid::new_v4().to_string())
        .json(&json!({ "req_params": { "text": text, "speaker": voice, "audio_params": { "format": "pcm", "sample_rate": TTS_RATE } } }))
        .timeout(std::time::Duration::from_secs(180))
        .send().await.map_err(|_| anyhow!("连不上豆包语音服务"))?;
    if !resp.status().is_success() { return Err(anyhow!("豆包语音合成返回 HTTP {}（检查 Key 与音色）", resp.status())); }
    let body = resp.text().await?;
    let mut pcm = vec![];
    for line in body.lines().filter(|l| !l.trim().is_empty()) {
        let v: Value = serde_json::from_str(line).map_err(|_| anyhow!("豆包返回了无法解析的音频"))?;
        let code = v["code"].as_i64().unwrap_or(0);
        if code != 0 && code != 20_000_000 { return Err(anyhow!("豆包拒绝了合成请求（{code}）：{}", v["message"].as_str().unwrap_or("检查 Key、模型和音色"))); }
        if let Some(d) = v["data"].as_str() { base64::engine::general_purpose::STANDARD.decode_vec(d, &mut pcm).map_err(|_| anyhow!("音频数据损坏"))?; }
    }
    if pcm.len() < 2 { return Err(anyhow!("豆包没有返回音频")); }
    let samples: Vec<f32> = pcm.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]]) as f32 / 32768.0).collect();
    Ok(wav_bytes(&samples, TTS_RATE))
}

// ---- model lists ---------------------------------------------------------------------------------

/// The model ids a provider offers, for the model picker.
pub async fn list_models(p: &crate::llm::Provider) -> Result<Vec<String>> {
    let key = crate::llm::get_key(&p.id).unwrap_or_default();
    let base = p.base_url.trim().trim_end_matches('/').trim_end_matches("/chat/completions").trim_end_matches("/messages").to_string();
    let req = if p.protocol == "anthropic" {
        let b = if base.is_empty() { "https://api.anthropic.com".to_string() } else { base };
        let b = if b.ends_with("/v1") { b } else { format!("{b}/v1") };
        client().get(format!("{b}/models?limit=100")).header("anthropic-version", "2023-06-01")
    } else {
        client().get(format!("{base}/models"))
    };
    let resp = crate::llm::authorize(req, p, &key).timeout(std::time::Duration::from_secs(20)).send().await?;
    let status = resp.status();
    let v: Value = resp.json().await.unwrap_or(Value::Null);
    if !status.is_success() { return Err(anyhow!("获取模型列表失败（{status}）")); }
    let list = v["data"].as_array().or_else(|| v["models"].as_array()).cloned().unwrap_or_default();
    let mut ids: Vec<String> = list.iter().filter_map(|m| m["id"].as_str().or_else(|| m["name"].as_str()).map(String::from)).collect();
    ids.sort();
    ids.dedup();
    Ok(ids)
}

#[cfg(test)]
mod live_tests {
    use super::*;

    #[test]
    #[ignore]
    fn parses_real_mimo_asr_response() {
        let path = std::env::var("SUBCAST_MIMO_ASR_RESPONSE").expect("Provide a real MiMo ASR response file");
        let saved: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        let body = serde_json::to_string(&saved["response"]).unwrap();
        let segments = parse_mimo_asr(&body, 0.0, 30.0).unwrap();
        assert!(!segments.is_empty());
        assert!(segments.iter().all(|segment| segment.start >= 0.0 && segment.end <= 30.0 && segment.end > segment.start));
        assert!(!saved["transcript"].as_str().unwrap().trim().is_empty());
        println!("real MiMo ASR response parsed: {} segments", segments.len());
    }
}
