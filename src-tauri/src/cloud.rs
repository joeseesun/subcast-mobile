//! Cloud speech services ported from Capwise: transcription (Doubao 极速版 and OpenAI-compatible
//! `/audio/transcriptions` services) and Doubao text-to-speech. Keys live in the keychain as `asr.<id>` / `tts.doubao`.
use crate::model::{Segment, WordTiming};
use crate::net;
use anyhow::{anyhow, Result};
use base64::Engine;
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

const RATE: u32 = 16_000;

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CloudAsr {
    pub id: String,
    /// "doubao" | "deepseek" | "mimo" | "openai"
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
    if cfg.id == crate::llm::MIMO_PLAN_ID {
        let _ = crate::llm::mimo_plan_base(&cfg.base_url)?;
        if let Some(key) = crate::llm::get_key(&format!("asr.{}", cfg.id)).filter(|k| !k.trim().is_empty()) {
            return Ok(key);
        }
        return crate::llm::mimo_plan_key();
    }
    let shared = match cfg.id.as_str() {
        "deepseek" | "mimo" | "openai" | "siliconflow" | "groq" | "stepfun" => Some(cfg.id.as_str()),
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

fn parse_mimo_asr(body: &str, pcm: Option<&[i16]>, offset: f64, len: f64) -> Result<Vec<Segment>> {
    let value: Value = serde_json::from_str(body).map_err(|_| anyhow!("MiMo 返回了无法解析的识别结果"))?;
    if let Some(error) = value.get("error") {
        return Err(anyhow!("MiMo 识别失败：{}", error["message"].as_str().unwrap_or("服务返回错误")));
    }
    if value["choices"][0]["finish_reason"].as_str() == Some("length") {
        return Err(anyhow!("音频识别结果不完整，请缩短识别片段"));
    }
    let text = value["choices"][0]["message"]["content"].as_str()
        .ok_or_else(|| anyhow!("MiMo 没有返回识别文本"))?.trim();
    Ok(if text.is_empty() { vec![] } else { time_text_i16(text, pcm, offset, len) })
}

async fn recognize_chunk(cfg: &CloudAsr, key: &str, wav: Vec<u8>, samples_slice: Option<&[i16]>, offset: f64, len: f64, language: &str, ctx: &crate::asr::AsrContext) -> Result<Vec<Segment>> {
    let is_mimo_plan = cfg.id == crate::llm::MIMO_PLAN_ID;
    let base = if is_mimo_plan {
        crate::llm::mimo_plan_base(&cfg.base_url)?
    } else {
        cfg.base_url.trim().trim_end_matches('/').to_string()
    };
    let mut last = String::new();
    for attempt in 0..3 {
        let res = if cfg.protocol == "mimo" {
            let audio = base64::engine::general_purpose::STANDARD.encode(&wav);
            let language = if matches!(language, "zh" | "en") { language } else { "auto" };
            let http = if is_mimo_plan { net::client_without_redirects()? } else { client() };
            http.post(format!("{base}/chat/completions"))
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
            let is_gpt4o = cfg.model.to_ascii_lowercase().contains("gpt-4o");
            let mut omit_verbose = is_gpt4o;
            // Inner attempt if an OpenAI-compatible relay rejects verbose_json / timestamp_granularities.
            loop {
                let part = reqwest::multipart::Part::bytes(wav.clone()).file_name("chunk.wav").mime_str("audio/wav")?;
                let mut form = reqwest::multipart::Form::new().text("model", cfg.model.clone());
                // SiliconFlow documents only model and file for this endpoint, returning text without timestamps.
                if cfg.id != "siliconflow" {
                    if omit_verbose {
                        form = form.text("response_format", "json");
                    } else {
                        form = form.text("response_format", "verbose_json").text("timestamp_granularities[]", "segment");
                        if base.contains("openai.com") || base.contains("groq.com") || cfg.id == "openai" || cfg.id == "groq" {
                            form = form.text("timestamp_granularities[]", "word");
                        }
                    }
                    if language != "auto" { form = form.text("language", language.to_string()); }
                }
                if !ctx.prompt.is_empty() && cfg.id != "siliconflow" && (base.contains("openai.com") || base.contains("groq.com")) {
                    form = form.text("prompt", ctx.prompt.clone());
                }
                let b = client().post(format!("{base}/audio/transcriptions")).multipart(form.part("file", part)).timeout(std::time::Duration::from_secs(180));
                let r = (if key.is_empty() { b } else { b.bearer_auth(key) }).send().await;
                match r {
                    Ok(resp) if !omit_verbose && resp.status().as_u16() == 400 => {
                        let status = resp.status();
                        let body = resp.text().await.unwrap_or_default();
                        if body.contains("verbose_json") || body.contains("timestamp_granularities") || body.contains("response_format") {
                            omit_verbose = true;
                            continue;
                        }
                        let detail: String = body.chars().take(200).collect();
                        return Err(anyhow!("识别服务出错（{status}）：{detail}"));
                    }
                    other => break other,
                }
            }
        };
        match res {
            Err(err) => { last = err.to_string(); }
            Ok(r) => {
                let status = r.status();
                let code = r.headers().get("X-Api-Status-Code").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
                let msg = r.headers().get("X-Api-Message").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
                let body = r.text().await.unwrap_or_default();
                if !status.is_success() {
                    let detail: String = body.chars().take(200).collect();
                    if status.as_u16() == 401 || status.as_u16() == 403 { return Err(anyhow!("识别服务拒绝了请求：Key 无效或没有权限（{detail}）")); }
                    if status.is_client_error() && status.as_u16() != 429 { return Err(anyhow!("识别服务出错（{status}）：{detail}")); }
                    last = format!("{status} {detail}");
                } else if cfg.protocol == "mimo" {
                    return parse_mimo_asr(&body, samples_slice, offset, len);
                } else if cfg.protocol == "deepseek" {
                    let v: Value = serde_json::from_str(&body).map_err(|_| anyhow!("DeepSeek 返回了无法解析的结果"))?;
                    if let Some(err) = v.get("error") { return Err(anyhow!("DeepSeek 识别失败：{}", err["message"].as_str().unwrap_or(&err.to_string()))); }
                    let text = v["text"].as_str().unwrap_or("").trim().to_string();
                    if text.is_empty() { return Ok(vec![]); }
                    return Ok(time_text_i16(&text, samples_slice, offset, len));
                } else if cfg.protocol == "doubao" {
                    if code == "20000003" { return Ok(vec![]); }
                    if !code.is_empty() && code != "20000000" {
                        if code.starts_with("55") { last = format!("{code} {msg}"); } else { return Err(anyhow!("豆包识别失败（{code}）：{msg}")); }
                    } else {
                        let v: Value = serde_json::from_str(&body).map_err(|_| anyhow!("豆包返回了无法解析的结果"))?;
                        let utts = v["result"]["utterances"].as_array().cloned().unwrap_or_default();
                        return Ok(utts.iter().filter_map(|u| {
                            let text = u["text"].as_str()?.trim().to_string();
                            if text.is_empty() { return None; }
                            let words: Vec<WordTiming> = u["words"].as_array().into_iter().flatten().filter_map(|w| {
                                let wt = w["text"].as_str().unwrap_or("").trim().to_string();
                                if wt.is_empty() { return None; }
                                let ws = offset + w["start_time"].as_f64()? / 1000.0;
                                let we = offset + w["end_time"].as_f64().unwrap_or(0.0) / 1000.0;
                                Some(WordTiming::new(ws, we.max(ws + 0.02), wt))
                            }).collect();
                            Some(Segment {
                                speaker: None,
                                start: offset + u["start_time"].as_f64().unwrap_or(0.0) / 1000.0,
                                end: offset + u["end_time"].as_f64().unwrap_or(0.0) / 1000.0,
                                text,
                                words: (!words.is_empty()).then_some(words),
                            })
                        }).collect());
                    }
                } else {
                    let v: Value = serde_json::from_str(&body).map_err(|_| anyhow!("识别服务返回了无法解析的结果"))?;
                    let top_words: Vec<WordTiming> = v["words"].as_array().into_iter().flatten().filter_map(|w| {
                        let wt = w["word"].as_str().or_else(|| w["text"].as_str())?.trim().to_string();
                        if wt.is_empty() { return None; }
                        let ws = offset + w["start"].as_f64()?;
                        let we = offset + w["end"].as_f64().unwrap_or(ws);
                        Some(WordTiming::new(ws, we.max(ws + 0.02), wt))
                    }).collect();
                    let segs = v["segments"].as_array().cloned().unwrap_or_default();
                    if !segs.is_empty() {
                        return Ok(segs.iter().filter_map(|s| {
                            let text = s["text"].as_str()?.trim().to_string();
                            if text.is_empty() { return None; }
                            let st = offset + s["start"].as_f64().unwrap_or(0.0);
                            let en = offset + s["end"].as_f64().unwrap_or(st - offset).max(st - offset);
                            let words: Vec<WordTiming> = top_words.iter()
                                .filter(|w| w.e > st + 0.01 && w.s < en - 0.01)
                                .cloned()
                                .collect();
                            Some(Segment { speaker: None, start: st, end: en, text, words: (!words.is_empty()).then_some(words) })
                        }).collect());
                    }
                    let text = v["text"].as_str().unwrap_or("").trim().to_string();
                    if text.is_empty() { return Ok(vec![]); }
                    return Ok(time_text_i16(&text, samples_slice, offset, len));
                }
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(800 * (attempt + 1))).await;
    }
    Err(anyhow!("连接识别服务失败：{last}"))
}

fn time_text_i16(text: &str, pcm: Option<&[i16]>, offset: f64, len: f64) -> Vec<Segment> {
    match pcm {
        Some(pcm) => crate::vad::align_sentences_to_audio_i16(text, offset, offset + len, pcm, RATE),
        None => crate::transcript::split_timed(text, offset, offset + len),
    }
}

/// Recognises 16 kHz mono `i16` samples in silence-aligned chunks, a few at a time, reporting progress 0–1
/// and streaming finished chunks via `on_chunk`.
pub async fn transcribe_stream(
    cfg: &CloudAsr,
    samples: Vec<i16>,
    language: &str,
    ctx: &crate::asr::AsrContext,
    cancel: Arc<AtomicBool>,
    on_progress: impl Fn(f64),
    on_chunk: impl Fn(&[Segment]),
) -> Result<Vec<Segment>> {
    let key = configured_key(cfg)?;
    let target_secs = cfg.chunk_secs.unwrap_or(if cfg.protocol == "doubao" { 300.0 } else { 20.0 }).max(4.0);
    let max_secs = (target_secs * 1.35).min(if cfg.protocol == "deepseek" { 118.0 } else { 360.0 }).max(target_secs);
    let chunks = crate::vad::split_audio_chunks_i16(&samples, RATE, target_secs, max_secs);
    let total = chunks.len().max(1);
    let done = std::sync::atomic::AtomicUsize::new(0);
    let parallel = match cfg.protocol.as_str() { "doubao" | "mimo" => 2, "deepseek" => 4, _ => 4 };
    let slots = tokio::sync::Semaphore::new(parallel);
    let parts: Vec<Vec<Segment>> = futures_util::future::try_join_all(chunks.into_iter().map(|(offset, end_sec, s_idx, e_idx)| {
        let (key, cfg, cancel, done, on_progress, on_chunk, slots) = (key.clone(), cfg.clone(), cancel.clone(), &done, &on_progress, &on_chunk, &slots);
        let (language, ctx) = (language.to_string(), ctx.clone());
        let c = &samples[s_idx..e_idx];
        async move {
            let _slot = slots.acquire().await;
            if cancel.load(Ordering::Relaxed) { return Err(anyhow!("已取消")); }
            let len = (end_sec - offset).max(0.05);
            let watch = async { while !cancel.load(Ordering::Relaxed) { tokio::time::sleep(std::time::Duration::from_millis(300)).await; } };
            let r = tokio::select! {
                r = recognize_chunk(&cfg, &key, wav_bytes_i16(c, RATE), Some(c), offset, len, &language, &ctx) => r,
                _ = watch => Err(anyhow!("已取消")),
            };
            if let Ok(ref segs) = r {
                if !segs.is_empty() { on_chunk(segs); }
            }
            let n = done.fetch_add(1, Ordering::Relaxed) + 1;
            on_progress(n as f64 / total as f64);
            r
        }
    })).await?;
    Ok(parts.into_iter().flatten().collect())
}

/// Recognises 16 kHz mono `i16` samples in silence-aligned chunks, a few at a time, reporting progress 0–1.
#[allow(dead_code)]
pub async fn transcribe(cfg: &CloudAsr, samples: Vec<i16>, language: &str, ctx: &crate::asr::AsrContext, cancel: Arc<AtomicBool>, on_progress: impl Fn(f64)) -> Result<Vec<Segment>> {
    transcribe_stream(cfg, samples, language, ctx, cancel, on_progress, |_| {}).await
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
    use crate::llm;
    let is_mimo_plan = p.id == llm::MIMO_PLAN_ID;
    let (base, key) = if is_mimo_plan {
        (llm::mimo_plan_base(&p.base_url)?, llm::mimo_plan_key()?)
    } else {
        (p.base_url.trim().trim_end_matches('/').trim_end_matches("/chat/completions").trim_end_matches("/messages").to_string(),
         llm::get_key(&p.id).unwrap_or_default())
    };
    let req = if p.protocol == "anthropic" && !is_mimo_plan {
        let b = if base.is_empty() { "https://api.anthropic.com".to_string() } else { base };
        let b = if b.ends_with("/v1") { b } else { format!("{b}/v1") };
        client().get(format!("{b}/models?limit=100")).header("x-api-key", &key).header("anthropic-version", "2023-06-01")
    } else {
        let client = if is_mimo_plan { net::client_without_redirects()? } else { client() };
        let r = client.get(format!("{base}/models"));
        if is_mimo_plan { r.header("api-key", &key) } else if key.is_empty() { r } else { r.bearer_auth(&key) }
    };
    let resp = req.timeout(std::time::Duration::from_secs(20)).send().await?;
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
mod tests {
    use super::*;

    #[test]
    fn parses_mimo_asr_text_and_rejects_truncation() {
        let ok = r#"{"choices":[{"finish_reason":"stop","message":{"content":"Hello world. Second sentence."}}]}"#;
        let segs = parse_mimo_asr(ok, None, 10.0, 6.0).unwrap();
        assert!(!segs.is_empty());
        assert!((segs[0].start - 10.0).abs() < 1e-6);

        let truncated = r#"{"choices":[{"finish_reason":"length","message":{"content":"cut off"}}]}"#;
        assert!(parse_mimo_asr(truncated, None, 0.0, 5.0).is_err());

        let err = r#"{"error":{"message":"invalid api key"}}"#;
        assert!(parse_mimo_asr(err, None, 0.0, 5.0).is_err());
    }

    #[test]
    fn validates_mimo_asr_model_and_plan_base() {
        let bad_model = CloudAsr {
            id: "mimo".into(),
            protocol: "mimo".into(),
            base_url: "https://api.xiaomimimo.com/v1".into(),
            model: "mimo-v2.6-pro".into(),
            chunk_secs: Some(30.0),
            needs_key: Some(true),
        };
        assert!(configured_key(&bad_model).is_err());

        let bad_plan = CloudAsr {
            id: crate::llm::MIMO_PLAN_ID.into(),
            protocol: "mimo".into(),
            base_url: "https://evil.example/v1".into(),
            model: "mimo-v2.5-asr".into(),
            chunk_secs: Some(30.0),
            needs_key: Some(true),
        };
        assert!(configured_key(&bad_plan).is_err());
    }
}
