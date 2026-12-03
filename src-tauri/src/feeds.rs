//! Turning whatever the user pastes into a subscription, and reading feeds.
//! Every source ends up as RSS/Atom except 小宇宙, whose show page is merged with Apple Podcasts when available.
use crate::model::*;
use crate::net;
use anyhow::{anyhow, Result};
use once_cell::sync::Lazy;
use regex::Regex;
use roxmltree::{Document, Node, ParsingOptions};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::time::Duration;

pub const MAX_EPISODES: usize = 300;

/// Cached mapping from 小宇宙 podcast `pid` -> Apple Podcasts collection id (`None` = searched & not found).
static XYZ_APPLE_ID: Lazy<Mutex<HashMap<String, Option<i64>>>> = Lazy::new(|| Mutex::new(HashMap::new()));
/// Cached mapping from normalized feed URL -> Apple Podcasts collection id, used as fallback when an RSS feed is broken or blocked.
static FEED_APPLE_ID: Lazy<Mutex<HashMap<String, i64>>> = Lazy::new(|| Mutex::new(HashMap::new()));
/// Cached mapping from Apple Podcasts collection id -> verified 2-letter storefront code (e.g. "cn", "us").
static APPLE_ID_COUNTRY: Lazy<Mutex<HashMap<i64, String>>> = Lazy::new(|| Mutex::new(HashMap::new()));

pub enum Source {
    Feed(String),
    Xiaoyuzhou(String),
    YouTubeVideo(String),
    XiaoyuzhouEpisode(String),
}

fn re(p: &str) -> Regex { Regex::new(p).unwrap() }

fn norm_feed_key(url: &str) -> String {
    let u = url.trim().trim_end_matches('/').to_ascii_lowercase();
    u.strip_prefix("https://").or_else(|| u.strip_prefix("http://")).unwrap_or(&u).to_string()
}

fn remember_feed_apple(feed_url: &str, apple_id: i64) {
    let key = norm_feed_key(feed_url);
    if !key.is_empty() {
        if let Ok(mut map) = FEED_APPLE_ID.lock() {
            map.insert(key, apple_id);
        }
    }
}

fn lookup_feed_apple(feed_url: &str) -> Option<i64> {
    let key = norm_feed_key(feed_url);
    FEED_APPLE_ID.lock().ok()?.get(&key).copied()
}

fn normalize_feed_scheme(input: &str) -> String {
    let trimmed = input.trim();
    for prefix in ["feed:", "feeds:", "itpc:", "pcast:", "podcast:", "podcasts:"] {
        if trimmed.len() > prefix.len() && trimmed[..prefix.len()].eq_ignore_ascii_case(prefix) {
            let rest = &trimmed[prefix.len()..];
            if rest.get(..7).is_some_and(|s| s.eq_ignore_ascii_case("http://")) {
                return format!("http://{}", &rest[7..]);
            }
            if rest.get(..8).is_some_and(|s| s.eq_ignore_ascii_case("https://")) {
                return format!("https://{}", &rest[8..]);
            }
            if let Some(host) = rest.strip_prefix("//") {
                return format!("https://{host}");
            }
            return format!("https://{}", rest.trim_start_matches('/'));
        }
    }
    if trimmed.get(..7).is_some_and(|s| s.eq_ignore_ascii_case("http://")) {
        return format!("http://{}", &trimmed[7..]);
    }
    if trimmed.get(..8).is_some_and(|s| s.eq_ignore_ascii_case("https://")) {
        return format!("https://{}", &trimmed[8..]);
    }
    trimmed.to_string()
}

/// A feed hosted by 小宇宙 (feed.xyzfm.space), which turns away readers outside its whitelist.
fn is_xyzfm_feed(url: &str) -> bool { url.to_ascii_lowercase().contains("xyzfm.space/") }

/// Detect the HTML 403 block page returned by `feed.xyzfm.space` (case-insensitive + Chinese fallback text).
fn is_xyzfm_blocked(body: &str) -> bool {
    let head = body.trim_start().get(..800).unwrap_or(body.trim_start());
    if head.starts_with("<?xml") || head.contains("<rss") || head.contains("<feed") {
        return false;
    }
    let lower = body.to_ascii_lowercase();
    lower.contains("403 forbidden") || body.contains("403 · 无法访问") || body.contains("访问受限") // i18n-ignore (xyzfm HTML 403 block page markers)
}

fn extract_xyz_pid(s: &str) -> Option<String> {
    for pat in [
        r"xiaoyuzhoufm\.com/podcast/([0-9a-fA-F]{24})",
        r"media\.xyzcdn\.net/([0-9a-fA-F]{24})",
        r"dts-api\.xiaoyuzhoufm\.com/track/([0-9a-fA-F]{24})",
    ] {
        if let Some(c) = re(pat).captures(s) {
            return Some(c[1].to_ascii_lowercase());
        }
    }
    None
}

fn unwrap_xyz_audio(url: &str) -> String {
    if url.contains("dts-api.xiaoyuzhoufm.com/") {
        if let Some((_, rest)) = url.split_once("/media.xyzcdn.net/") {
            if !rest.is_empty() {
                return format!("https://media.xyzcdn.net/{rest}");
            }
        }
    }
    url.to_string()
}

/// A channel's long-form uploads (the "UULF" playlist), so Shorts do not crowd out real episodes.
pub fn channel_feed(channel_id: &str) -> String {
    format!("https://www.youtube.com/feeds/videos.xml?playlist_id=UULF{}", &channel_id[2..])
}

fn youtube_host(url: &reqwest::Url) -> bool {
    url.host_str().is_some_and(|host| host == "youtube.com" || host.ends_with(".youtube.com"))
}

pub fn is_youtube_channel_id(id: &str) -> bool {
    id.len() == 24 && id.starts_with("UC")
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

pub fn youtube_channel_id_from_feed(feed: &str) -> Option<String> {
    let url = reqwest::Url::parse(feed).ok()?;
    if !youtube_host(&url) || url.path() != "/feeds/videos.xml" { return None; }
    for (key, value) in url.query_pairs() {
        match key.as_ref() {
            "channel_id" if is_youtube_channel_id(&value) => return Some(value.into_owned()),
            "playlist_id" => {
                if let Some(suffix) = value.strip_prefix("UULF").or_else(|| value.strip_prefix("UU")) {
                    let id = format!("UC{suffix}");
                    if is_youtube_channel_id(&id) { return Some(id); }
                }
            }
            _ => {}
        }
    }
    None
}

pub fn is_youtube_video_id(id: &str) -> bool {
    id.len() == 11 && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

pub fn youtube_video_id(url: &str) -> Option<String> {
    let parsed = reqwest::Url::parse(url).ok()?;
    let mut path = parsed.path_segments()?;
    let first = path.next()?;
    let id = if parsed.host_str() == Some("youtu.be") {
        first.to_string()
    } else if youtube_host(&parsed) {
        match first {
            "watch" => parsed.query_pairs().find(|(key, _)| key == "v")?.1.into_owned(),
            "shorts" | "live" | "embed" => path.next()?.to_string(),
            _ => return None,
        }
    } else {
        return None;
    };
    is_youtube_video_id(&id).then_some(id)
}

fn normalize_country(cc: &str) -> Option<String> {
    let low = cc.trim().to_ascii_lowercase();
    (low.len() == 2 && low.bytes().all(|b| b.is_ascii_alphabetic())).then_some(low)
}

fn remember_apple_country(id: i64, country: &str) {
    if let Some(cc) = normalize_country(country) {
        if let Ok(mut map) = APPLE_ID_COUNTRY.lock() {
            map.insert(id, cc);
        }
    }
}

fn lookup_apple_country(id: i64) -> Option<String> {
    APPLE_ID_COUNTRY.lock().ok()?.get(&id).cloned()
}

fn extract_apple_country(url: &str) -> Option<String> {
    re(r"podcasts\.apple\.com/([a-zA-Z]{2})/podcast\b")
        .captures(url)
        .and_then(|c| normalize_country(&c[1]))
}

fn apple_country_candidates(hint: Option<&str>) -> Vec<String> {
    let mut out = Vec::new();
    let mut push = |cc: &str| {
        if let Some(low) = normalize_country(cc) {
            if !out.contains(&low) {
                out.push(low);
            }
        }
    };
    if let Some(h) = hint {
        push(h);
    }
    for cc in ["us", "cn", "hk", "tw", "jp", "gb"] {
        push(cc);
    }
    out
}

fn apple_country_candidates_for(apple_id: i64, hint: Option<&str>) -> Vec<String> {
    let mut out = Vec::new();
    let mut push = |cc: &str| {
        if let Some(low) = normalize_country(cc) {
            if !out.contains(&low) {
                out.push(low);
            }
        }
    };
    if let Some(h) = hint {
        push(h);
    }
    if let Some(cached) = lookup_apple_country(apple_id) {
        push(&cached);
    }
    for cc in apple_country_candidates(None) {
        push(&cc);
    }
    out
}

fn apple_podcast_url(id: i64, country: Option<&str>) -> String {
    match country.and_then(normalize_country) {
        Some(cc) => format!("https://podcasts.apple.com/{cc}/podcast/id{id}"),
        None => format!("https://podcasts.apple.com/podcast/id{id}"),
    }
}

async fn fetch_apple_lookup_in(
    apple_id: i64,
    country_hint: Option<&str>,
    limit: usize,
    timeout_secs: u64,
) -> Result<(Vec<serde_json::Value>, Option<String>)> {
    let mut any_ok = false;
    let mut last_err: Option<anyhow::Error> = None;
    let mut fallback_meta: Option<(Vec<serde_json::Value>, String)> = None;
    let mut consecutive_errors = 0usize;
    for (idx, cc) in apple_country_candidates_for(apple_id, country_hint).into_iter().enumerate() {
        let req_timeout = if idx == 0 { timeout_secs } else { timeout_secs.min(6) };
        let url = format!(
            "https://itunes.apple.com/lookup?id={apple_id}&entity=podcastEpisode&country={cc}&limit={limit}"
        );
        let resp = match net::client().get(&url).timeout(Duration::from_secs(req_timeout)).send().await {
            Ok(r) => r,
            Err(err) => {
                last_err = Some(err.into());
                consecutive_errors += 1;
                if consecutive_errors >= 2 {
                    break;
                }
                continue;
            }
        };
        let v: serde_json::Value = match resp.json().await {
            Ok(v) => v,
            Err(err) => {
                last_err = Some(err.into());
                consecutive_errors += 1;
                if consecutive_errors >= 2 {
                    break;
                }
                continue;
            }
        };
        consecutive_errors = 0;
        any_ok = true;
        let rows = v["results"].as_array().cloned().unwrap_or_default();
        if !rows.is_empty() {
            let has_ep = rows.iter().any(|r| r["wrapperType"].as_str() == Some("podcastEpisode"));
            if has_ep || limit == 0 {
                remember_apple_country(apple_id, &cc);
                return Ok((rows, Some(cc)));
            }
            if fallback_meta.is_none() {
                fallback_meta = Some((rows, cc));
            }
        }
    }
    if let Some((rows, cc)) = fallback_meta {
        remember_apple_country(apple_id, &cc);
        return Ok((rows, Some(cc)));
    }
    if any_ok {
        Ok((Vec::new(), None))
    } else {
        Err(last_err.unwrap_or_else(|| anyhow!("Apple Podcasts 查询失败")))
    }
}

/// Works out what a pasted link points at. May fetch a page (YouTube handles, Apple Podcasts ids, HTML pages).
pub async fn resolve(input: &str) -> Result<Source> {
    let input = normalize_feed_scheme(input);
    if input.is_empty() {
        return Err(anyhow!("请粘贴链接"));
    }
    let url = if input.starts_with("http://") || input.starts_with("https://") { input } else if input.starts_with('@') {
        format!("https://www.youtube.com/{input}")
    } else {
        format!("https://{input}")
    };
    if let Some(id) = youtube_video_id(&url) {
        if !url.contains("list=") || url.contains("watch?v=") {
            return Ok(Source::YouTubeVideo(id));
        }
    }
    let parsed = reqwest::Url::parse(&url)?;
    if youtube_host(&parsed) {
        if matches!(parsed.path(), "/playlist" | "/watch") {
            if let Some((_, list)) = parsed.query_pairs().find(|(key, value)| key == "list"
                && !value.is_empty() && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_')))
            {
                return Ok(Source::Feed(format!("https://www.youtube.com/feeds/videos.xml?playlist_id={list}")));
            }
        }
        if let Some(id) = parsed.path().strip_prefix("/channel/").and_then(|path| path.split('/').next()).filter(|id| is_youtube_channel_id(id)) {
            return Ok(Source::Feed(channel_feed(id)));
        }
        if parsed.path() == "/feeds/videos.xml" {
            return Ok(Source::Feed(url));
        }
        let html = net::get_text(&url).await?;
        let id = re(r#"<link rel="canonical" href="https://www\.youtube\.com/channel/(UC[A-Za-z0-9_-]{22})""#)
            .captures(&html)
            .or_else(|| re(r#""externalId":"(UC[A-Za-z0-9_-]{22})""#).captures(&html))
            .or_else(|| re(r#""channelId":"(UC[A-Za-z0-9_-]{22})""#).captures(&html))
            .map(|c| c[1].to_string())
            .ok_or_else(|| anyhow!("没有在这个页面找到 YouTube 频道"))?;
        return Ok(Source::Feed(channel_feed(&id)));
    }
    if url.contains("podcasts.apple.com") {
        let id = re(r"/id(\d+)").captures(&url).map(|c| c[1].to_string()).ok_or_else(|| anyhow!("无法识别 Apple Podcasts 链接"))?;
        let aid = id.parse::<i64>().map_err(|_| anyhow!("无法识别 Apple Podcasts 链接"))?;
        let country_hint = extract_apple_country(&url);
        if let Some(cc) = country_hint.as_deref() {
            remember_apple_country(aid, cc);
        }
        let (results, matched_cc) = fetch_apple_lookup_in(aid, country_hint.as_deref(), 5, 10).await?;
        let effective_cc = matched_cc.as_deref().or(country_hint.as_deref());
        let feed = results.first().and_then(|r| r["feedUrl"].as_str()).map(str::trim).filter(|s| !s.is_empty());
        if let Some(f) = feed {
            remember_feed_apple(f, aid);
        }
        let mut pid = results.iter().skip(1).find_map(|r| {
            r["episodeUrl"].as_str().and_then(extract_xyz_pid)
                .or_else(|| r["previewUrl"].as_str().and_then(extract_xyz_pid))
        });
        if pid.is_none() && feed.is_some_and(is_xyzfm_feed) {
            let page_url = apple_podcast_url(aid, effective_cc);
            if let Ok(html) = net::get_text(&page_url).await {
                pid = extract_xyz_pid(&html);
            }
            if pid.is_none() && effective_cc.is_some() {
                if let Ok(html) = net::get_text(&apple_podcast_url(aid, None)).await {
                    pid = extract_xyz_pid(&html);
                }
            }
        }
        if let Some(pid) = pid {
            if let Ok(mut map) = XYZ_APPLE_ID.lock() {
                map.insert(pid.clone(), Some(aid));
            }
            return Ok(Source::Xiaoyuzhou(format!("https://www.xiaoyuzhoufm.com/podcast/{pid}")));
        }
        if let Some(feed) = feed {
            if is_xyzfm_feed(feed) {
                return Ok(Source::Feed(apple_podcast_url(aid, effective_cc)));
            }
            return Ok(Source::Feed(normalize_feed_scheme(feed)));
        }
        let has_apple_episodes = results.iter().any(|r| {
            r["wrapperType"].as_str() == Some("podcastEpisode")
                && (r["episodeUrl"].as_str().is_some() || r["previewUrl"].as_str().is_some())
        });
        if has_apple_episodes {
            return Ok(Source::Feed(apple_podcast_url(aid, effective_cc)));
        }
        return Err(anyhow!("这档节目没有公开 RSS（可能是 Apple 独家）"));
    }
    if let Some(pid) = re(r"xiaoyuzhoufm\.com/podcast/([0-9a-fA-F]{24})").captures(&url).map(|c| c[1].to_ascii_lowercase()) {
        return Ok(Source::Xiaoyuzhou(format!("https://www.xiaoyuzhoufm.com/podcast/{pid}")));
    }
    if url.contains("xiaoyuzhoufm.com/episode/") {
        return Ok(Source::XiaoyuzhouEpisode(url));
    }
    // Bare Ximalaya album page URL -> official album XML RSS feed.
    if let Some(id) = re(r"ximalaya\.com/album/(\d+)(?:[/?#]|$)").captures(&url).map(|c| c[1].to_string()) {
        return Ok(Source::Feed(format!("https://www.ximalaya.com/album/{id}.xml")));
    }
    // Third-party YouTube RSS bridge URLs (e.g. rssyes.com/yt-rss/UC...xml) embed the official UC channel id.
    if let Some(cid) = re(r"/(?:yt-rss|youtube-channel|youtube/channel)/(UC[A-Za-z0-9_-]{22})(?:\.xml)?(?:[/?#]|$)").captures(&url).map(|c| c[1].to_string()) {
        return Ok(Source::Feed(channel_feed(&cid)));
    }
    // A direct feed is downloaded again by fetch_show. Probing it here made Discover's + wait twice.
    if is_direct_feed(&url) {
        return Ok(Source::Feed(url));
    }
    // Anything else: a feed, or a page that links one.
    let body = net::get_text(&url).await?;
    let head = body.trim_start().get(..800).unwrap_or(body.trim_start());
    let looks_like_xml = head.starts_with("<?xml") || head.contains("<rss") || head.contains("<feed");
    if is_xyzfm_feed(&url) && (is_xyzfm_blocked(&body) || !looks_like_xml) {
        if let Some(aid) = lookup_feed_apple(&url) {
            return Ok(Source::Feed(format!("https://podcasts.apple.com/podcast/id{aid}")));
        }
        return Err(anyhow!("小宇宙的 RSS 不对外开放，请粘贴小宇宙 App 里分享的节目链接"));
    }
    if looks_like_xml {
        return Ok(Source::Feed(url));
    }
    if let Some(discovered) = discover_feed_from_html(&url, &body) {
        if discovered.contains("xiaoyuzhoufm.com/podcast/") {
            return Ok(Source::Xiaoyuzhou(discovered));
        }
        return Ok(Source::Feed(discovered));
    }
    Err(anyhow!("没有识别出订阅源。支持 YouTube 频道/视频、Apple Podcasts、小宇宙和 RSS 链接"))
}

pub(crate) fn discover_feed_from_html(base_url: &str, body: &str) -> Option<String> {
    let base = reqwest::Url::parse(base_url).ok();
    for pat in [
        r#"(?i)<link[^>]+type\s*=\s*["']application/(?:rss|atom)\+xml["'][^>]*href\s*=\s*["']([^"']+)["']"#,
        r#"(?i)<link[^>]+href\s*=\s*["']([^"']+)["'][^>]*type\s*=\s*["']application/(?:rss|atom)\+xml["']"#,
    ] {
        if let Some(c) = re(pat).captures(body) {
            let href = crate::transcript::decode_entities(&c[1]);
            if let Some(b) = &base {
                if let Ok(abs) = b.join(&href) {
                    return Some(abs.to_string());
                }
            } else if href.starts_with("http://") || href.starts_with("https://") {
                return Some(href);
            }
        }
    }
    if let Some(c) = re(r#"https?://(?:www\.)?xiaoyuzhoufm\.com/podcast/([0-9a-fA-F]{24})"#).captures(body) {
        return Some(format!("https://www.xiaoyuzhoufm.com/podcast/{}", c[1].to_ascii_lowercase()));
    }
    if let Some(c) = re(r#"https?://podcasts\.apple\.com/[^\s"'<>]+/id(\d+)"#).captures(body) {
        return Some(format!("https://podcasts.apple.com/podcast/id{}", &c[1]));
    }
    if let Some(c) = re(r#"https?://(?:www\.)?youtube\.com/channel/(UC[A-Za-z0-9_-]{22})"#).captures(body) {
        return Some(channel_feed(&c[1]));
    }
    None
}

/// True when `url` is the feed itself (RSS/Atom), not an HTML page that merely links one.
/// YouTube `@handle` pages are not feeds: those still need the channel page to find the id.
pub fn is_direct_feed(url: &str) -> bool {
    let u = url.trim().to_ascii_lowercase();
    let rest = u.split_once("://").map(|(_, r)| r).unwrap_or(&u);
    let (host, path) = rest.split_once('/').unwrap_or((rest, ""));
    let path = path.split(['?', '#']).next().unwrap_or(path);
    host.starts_with("feeds.") || host.starts_with("rss.")
        || path.ends_with(".xml") || path.ends_with(".rss")
        || path.split('/').any(|s| s == "rss" || s == "feed" || s == "atom")
}

// ---- RSS / Atom ---------------------------------------------------------------------------------

fn child<'a, 'i>(n: Node<'a, 'i>, name: &str) -> Option<Node<'a, 'i>> {
    n.children().find(|c| c.is_element() && c.tag_name().name() == name)
}
fn child_ns<'a, 'i>(n: Node<'a, 'i>, ns: &str, name: &str) -> Option<Node<'a, 'i>> {
    n.children().find(|c| c.is_element() && c.tag_name().name() == name && c.tag_name().namespace().is_some_and(|x| x.contains(ns)))
}
fn text_of(n: Option<Node>) -> Option<String> {
    let t: String = n?.descendants().filter(|d| d.is_text()).map(|d| d.text().unwrap_or("")).collect();
    let t = t.trim().to_string();
    (!t.is_empty()).then_some(t)
}
fn plain_child<'a, 'i>(n: Node<'a, 'i>, name: &str) -> Option<Node<'a, 'i>> {
    n.children().find(|c| c.is_element() && c.tag_name().name() == name && c.tag_name().namespace().is_none_or(|x| x.is_empty() || x.contains("Atom")))
}

fn parse_date(s: &str) -> Option<i64> {
    let s = s.trim();
    // Feeds often get the weekday wrong, which strict RFC 2822 parsing rejects; it is redundant anyway.
    let no_weekday = s.split_once(", ").filter(|(d, _)| d.len() <= 9 && d.chars().all(|c| c.is_ascii_alphabetic())).map(|(_, r)| r).unwrap_or(s);
    chrono::DateTime::parse_from_rfc2822(no_weekday)
        .or_else(|_| chrono::DateTime::parse_from_rfc2822(s))
        .or_else(|_| chrono::DateTime::parse_from_rfc3339(s))
        .or_else(|_| chrono::DateTime::parse_from_str(s, "%a, %d %b %Y %H:%M:%S %Z"))
        .map(|d| d.timestamp_millis())
        .ok()
}

fn parse_duration(s: &str) -> Option<f64> {
    let s = s.trim();
    if let Ok(v) = s.parse::<f64>() {
        return (v > 0.0).then_some(v);
    }
    let mut total = 0.0;
    for p in s.split(':') {
        total = total * 60.0 + p.trim().parse::<f64>().ok()?;
    }
    (total > 0.0).then_some(total)
}

/// Preferred transcript type when a feed lists several.
fn transcript_rank(kind: &str) -> i32 {
    match kind {
        k if k.contains("vtt") => 4,
        k if k.contains("srt") || k.contains("subrip") => 3,
        k if k.contains("json") => 2,
        _ => 0,
    }
}

/// Strips BOM/control characters, resolves common HTML entities, and escapes bare `&` outside CDATA so mildly broken feeds still parse.
fn sanitize_xml_for_fallback(xml: &str) -> String {
    let trimmed = xml.trim_start_matches('\u{FEFF}').trim_start();
    let mut out = String::with_capacity(trimmed.len());
    let mut rest = trimmed;
    while !rest.is_empty() {
        if rest.starts_with("<![CDATA[") {
            if let Some(end) = rest.find("]]>") {
                out.push_str(&rest[..end + 3]);
                rest = &rest[end + 3..];
                continue;
            }
        }
        let Some(ch) = rest.chars().next() else { break };
        rest = &rest[ch.len_utf8()..];
        let valid_xml_char = matches!(ch, '\t' | '\n' | '\r' | '\u{20}'..='\u{D7FF}' | '\u{E000}'..='\u{FFFD}' | '\u{10000}'..='\u{10FFFF}');
        if !valid_xml_char {
            continue;
        }
        if ch != '&' {
            out.push(ch);
            continue;
        }
        if let Some(semi) = rest.find(';').filter(|&i| i > 0 && i <= 12) {
            let name = &rest[..semi];
            let is_num = if let Some(hex) = name.strip_prefix("#x").or_else(|| name.strip_prefix("#X")) {
                !hex.is_empty() && hex.bytes().all(|b| b.is_ascii_hexdigit())
            } else if let Some(dec) = name.strip_prefix('#') {
                !dec.is_empty() && dec.bytes().all(|b| b.is_ascii_digit())
            } else {
                false
            };
            if is_num || matches!(name, "amp" | "lt" | "gt" | "quot" | "apos") {
                out.push('&');
                continue;
            }
            let html_char = match name {
                "nbsp" => Some(" "),
                "mdash" => Some("—"),
                "ndash" => Some("–"),
                "hellip" => Some("…"),
                "lsquo" | "rsquo" => Some("'"),
                "ldquo" | "rdquo" => Some("\""),
                "copy" => Some("©"),
                "reg" => Some("®"),
                "trade" => Some("™"),
                "middot" => Some("·"),
                "bull" => Some("•"),
                _ => None,
            };
            if let Some(rep) = html_char {
                out.push_str(rep);
                rest = &rest[semi + 1..];
                continue;
            }
        }
        out.push_str("&amp;");
    }
    out
}

pub fn parse_feed(xml: &str, feed_url: &str) -> Result<(Show, Vec<Episode>)> {
    parse_feed_limit(xml, feed_url, MAX_EPISODES)
}

pub fn parse_feed_limit(xml: &str, feed_url: &str, limit: usize) -> Result<(Show, Vec<Episode>)> {
    let opts = ParsingOptions { allow_dtd: true, ..Default::default() };
    let cleaned;
    let doc = match Document::parse_with_options(xml, opts) {
        Ok(d) => d,
        Err(e) => {
            cleaned = sanitize_xml_for_fallback(xml);
            Document::parse_with_options(&cleaned, opts).map_err(|_| anyhow!("订阅源格式错误：{e}"))?
        }
    };
    let root = doc.root_element();
    let show_id = short_hash(feed_url, 16);
    let mut episodes = Vec::new();
    if root.tag_name().name() == "feed" {
        // Atom (YouTube channels and playlists).
        let youtube = feed_url.contains("youtube.com");
        let title = text_of(child(root, "title")).unwrap_or_default();
        let author = child(root, "author").and_then(|a| text_of(child(a, "name")));
        // A channel's uploads playlist is titled "Videos"; the channel is what the user subscribed to.
        let title = if youtube && feed_url.contains("playlist_id=UU") { author.clone().unwrap_or(title) } else { title };
        let link = root.children().find(|c| c.tag_name().name() == "link" && c.attribute("rel") == Some("alternate")).and_then(|l| l.attribute("href")).map(String::from);
        for e in root.children().filter(|c| c.tag_name().name() == "entry").take(limit) {
            let video_id = text_of(child_ns(e, "youtube", "videoId"));
            let guid = video_id.clone().or_else(|| text_of(child(e, "id"))).unwrap_or_default();
            let group = child_ns(e, "search.yahoo.com/mrss", "group");
            let cover = group.and_then(|g| child_ns(g, "mrss", "thumbnail")).and_then(|t| t.attribute("url")).map(String::from);
            let notes = group.and_then(|g| text_of(child_ns(g, "mrss", "description"))).or_else(|| text_of(child(e, "summary")));
            let link = e.children().find(|c| c.tag_name().name() == "link").and_then(|l| l.attribute("href")).map(String::from);
            // Shorts are not what anyone subscribes to a channel for.
            if link.as_deref().is_some_and(|l| l.contains("/shorts/")) { continue; }
            episodes.push(Episode {
                id: short_hash(&format!("{show_id}:{guid}"), 20),
                show_id: show_id.clone(),
                guid,
                title: text_of(child(e, "title")).unwrap_or_default(),
                published: text_of(child(e, "published")).and_then(|d| parse_date(&d)),
                video_id,
                link,
                cover,
                notes: notes.map(|n| n.chars().take(20_000).collect()),
                ..Default::default()
            });
        }
        let cover = episodes.first().and_then(|e| e.cover.clone());
        let show = Show { id: show_id, kind: if youtube { "youtube" } else { "podcast" }.into(), title, author, cover, feed_url: feed_url.into(), link, description: None, updated_at: now_ms(), unplayed: 0 };
        return Ok((show, episodes));
    }
    let channel = child(root, "channel").ok_or_else(|| anyhow!("不是 RSS 订阅源"))?;
    let cover = child_ns(channel, "itunes", "image")
        .and_then(|i| i.attribute("href"))
        .map(String::from)
        .or_else(|| plain_child(channel, "image").and_then(|i| text_of(child(i, "url"))));
    for item in channel.children().filter(|c| c.tag_name().name() == "item").take(limit) {
        let enclosure = child(item, "enclosure");
        let audio = enclosure.and_then(|e| e.attribute("url")).map(|u| u.trim().to_string());
        let link = text_of(plain_child(item, "link"));
        let video_id = link.as_deref().and_then(youtube_video_id);
        if audio.is_none() && video_id.is_none() { continue; }
        let guid = text_of(child(item, "guid")).or_else(|| audio.clone()).unwrap_or_default();
        let transcript = item
            .children()
            .filter(|c| c.tag_name().name() == "transcript" && c.tag_name().namespace().is_some_and(|n| n.contains("podcastindex")))
            .filter_map(|t| Some((t.attribute("url")?.to_string(), t.attribute("type").unwrap_or("").to_lowercase())))
            .filter(|(_, k)| transcript_rank(k) > 0)
            .max_by_key(|(_, k)| transcript_rank(k));
        let notes = text_of(child_ns(item, "purl.org/rss/1.0/modules/content", "encoded"))
            .or_else(|| text_of(plain_child(item, "description")))
            .or_else(|| text_of(child_ns(item, "itunes", "summary")));
        episodes.push(Episode {
            id: short_hash(&format!("{show_id}:{guid}"), 20),
            show_id: show_id.clone(),
            guid,
            title: text_of(plain_child(item, "title")).unwrap_or_default(),
            published: text_of(child(item, "pubDate")).and_then(|d| parse_date(&d)),
            duration: text_of(child_ns(item, "itunes", "duration")).and_then(|d| parse_duration(&d)),
            audio_url: audio,
            video_id,
            link,
            cover: child_ns(item, "itunes", "image").and_then(|i| i.attribute("href")).map(String::from),
            notes: notes.map(|n| n.chars().take(40_000).collect()),
            transcript_url: transcript.as_ref().map(|t| t.0.clone()),
            transcript_type: transcript.map(|t| t.1),
            ..Default::default()
        });
    }
    let show = Show {
        id: show_id,
        kind: "podcast".into(),
        title: text_of(plain_child(channel, "title")).unwrap_or_default(),
        author: text_of(child_ns(channel, "itunes", "author")),
        cover,
        feed_url: feed_url.into(),
        link: text_of(plain_child(channel, "link")),
        description: text_of(plain_child(channel, "description")).map(|d| d.chars().take(2000).collect()),
        updated_at: now_ms(),
        unplayed: 0,
    };
    Ok((show, episodes))
}

// ---- 小宇宙 ---------------------------------------------------------------------------------------

fn next_data(html: &str) -> Result<serde_json::Value> {
    let c = re(r#"(?s)<script id="__NEXT_DATA__"[^>]*>(.*?)</script>"#).captures(html).ok_or_else(|| anyhow!("小宇宙页面结构变化，读取失败"))?;
    Ok(serde_json::from_str(&c[1])?)
}

fn xyz_episode(e: &serde_json::Value, show_id: &str) -> Option<Episode> {
    let eid = e["eid"].as_str()?;
    Some(Episode {
        id: short_hash(&format!("{show_id}:{eid}"), 20),
        show_id: show_id.to_string(),
        guid: eid.to_string(),
        title: e["title"].as_str().unwrap_or_default().to_string(),
        published: e["pubDate"].as_str().and_then(parse_date),
        duration: e["duration"].as_f64(),
        audio_url: e["enclosure"]["url"].as_str().or_else(|| e["media"]["source"]["url"].as_str()).map(String::from),
        link: Some(format!("https://www.xiaoyuzhoufm.com/episode/{eid}")),
        cover: e["image"]["picUrl"].as_str().map(String::from),
        notes: e["shownotes"].as_str().or_else(|| e["description"].as_str()).map(String::from),
        ..Default::default()
    })
}

fn extract_xyz_eid(s: &str) -> Option<String> {
    for pat in [
        r"xiaoyuzhoufm\.com/episode/([0-9a-fA-F]{24})",
        r"dts-api\.xiaoyuzhoufm\.com/track/[0-9a-fA-F]{24}/([0-9a-fA-F]{24})",
    ] {
        if let Some(c) = re(pat).captures(s) {
            return Some(c[1].to_ascii_lowercase());
        }
    }
    None
}

fn episode_xyz_eid(ep: &Episode) -> Option<String> {
    ep.link.as_deref().and_then(extract_xyz_eid)
        .or_else(|| ep.audio_url.as_deref().and_then(extract_xyz_eid))
        .or_else(|| {
            let g = ep.guid.trim();
            if re(r"^[0-9a-fA-F]{24}$").is_match(g) {
                Some(g.to_ascii_lowercase())
            } else {
                extract_xyz_eid(g)
            }
        })
}

fn normalize_audio_key(url: &str) -> String {
    let unwrapped = unwrap_xyz_audio(url.trim());
    unwrapped.split('?').next().unwrap_or(&unwrapped).to_string()
}

fn parse_apple_episodes(show_id: &str, results: &[serde_json::Value]) -> Vec<Episode> {
    results.iter().filter(|e| e["wrapperType"].as_str() == Some("podcastEpisode")).filter_map(|e| {
        let title = e["trackName"].as_str().map(str::trim).filter(|s| !s.is_empty())?.to_string();
        let raw_audio = e["episodeUrl"].as_str()
            .or_else(|| e["previewUrl"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let audio_url = raw_audio.map(unwrap_xyz_audio);
        let guid = e["episodeGuid"].as_str().map(str::trim).filter(|s| !s.is_empty()).map(String::from)
            .or_else(|| raw_audio.map(unwrap_xyz_audio))
            .or_else(|| e["trackId"].as_i64().map(|n| n.to_string()))
            .unwrap_or_else(|| short_hash(&title, 12));
        let id = short_hash(&format!("{show_id}:{guid}"), 20);
        let published = e["releaseDate"].as_str().and_then(parse_date);
        let duration = e["trackTimeMillis"].as_f64().filter(|&ms| ms > 0.0).map(|ms| ms / 1000.0);
        let link = raw_audio.and_then(extract_xyz_eid)
            .map(|eid| format!("https://www.xiaoyuzhoufm.com/episode/{eid}"))
            .or_else(|| e["trackViewUrl"].as_str().filter(|s| !s.is_empty()).map(String::from));
        let cover = e["artworkUrl600"].as_str()
            .or_else(|| e["artworkUrl160"].as_str())
            .or_else(|| e["artworkUrl60"].as_str())
            .filter(|s| !s.is_empty())
            .map(String::from);
        let notes = e["description"].as_str()
            .or_else(|| e["shortDescription"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        Some(Episode {
            id,
            show_id: show_id.into(),
            guid,
            title,
            published,
            duration,
            audio_url,
            link,
            cover,
            notes,
            ..Episode::default()
        })
    }).collect()
}

fn apple_matches_xyz_pid(pid: &str, web_eps: &[Episode], results: &[serde_json::Value]) -> bool {
    let target_pid = pid.to_ascii_lowercase();
    for r in results {
        for key in ["episodeUrl", "previewUrl"] {
            if let Some(u) = r[key].as_str() {
                if extract_xyz_pid(u).as_deref() == Some(target_pid.as_str()) {
                    return true;
                }
            }
        }
    }
    if web_eps.is_empty() {
        return false;
    }
    let web_guids: HashSet<&str> = web_eps.iter().map(|e| e.guid.trim()).filter(|s| !s.is_empty()).collect();
    let web_eids: HashSet<String> = web_eps.iter().filter_map(episode_xyz_eid).collect();
    let web_audios: HashSet<String> = web_eps.iter().filter_map(|e| e.audio_url.as_deref()).map(normalize_audio_key).collect();
    for r in results {
        if r["wrapperType"].as_str() != Some("podcastEpisode") {
            continue;
        }
        if let Some(g) = r["episodeGuid"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
            if web_guids.contains(g) {
                return true;
            }
            if let Some(eid) = extract_xyz_eid(g) {
                if web_eids.contains(&eid) {
                    return true;
                }
            }
        }
        for key in ["episodeUrl", "previewUrl"] {
            if let Some(u) = r[key].as_str().map(str::trim).filter(|s| !s.is_empty()) {
                if web_audios.contains(&normalize_audio_key(u)) {
                    return true;
                }
                if let Some(eid) = extract_xyz_eid(u) {
                    if web_eids.contains(&eid) {
                        return true;
                    }
                }
            }
        }
    }
    false
}

fn same_episode(a: &Episode, b: &Episode) -> bool {
    if !a.guid.is_empty() && a.guid == b.guid {
        return true;
    }
    if let (Some(ua), Some(ub)) = (a.audio_url.as_deref(), b.audio_url.as_deref()) {
        if !ua.is_empty() && !ub.is_empty() && normalize_audio_key(ua) == normalize_audio_key(ub) {
            return true;
        }
    }
    if let (Some(ea), Some(eb)) = (episode_xyz_eid(a), episode_xyz_eid(b)) {
        if ea == eb {
            return true;
        }
    }
    let ta = a.title.trim();
    let tb = b.title.trim();
    if !ta.is_empty() && ta == tb {
        if let (Some(pa), Some(pb)) = (a.published, b.published) {
            if (pa - pb).abs() <= 172_800_000 {
                return true;
            }
        }
    }
    false
}

fn merge_episodes(web: Vec<Episode>, apple: Vec<Episode>) -> Vec<Episode> {
    let mut out = web;
    for a in apple {
        if let Some(existing) = out.iter_mut().find(|w| same_episode(w, &a)) {
            if existing.published.is_none() {
                existing.published = a.published;
            }
            if existing.duration.unwrap_or(0.0) <= 0.0 {
                existing.duration = a.duration;
            }
            if existing.audio_url.as_deref().unwrap_or("").is_empty() {
                existing.audio_url = a.audio_url;
            }
            if existing.cover.as_deref().unwrap_or("").is_empty() {
                existing.cover = a.cover;
            }
            if existing.link.as_deref().unwrap_or("").is_empty() {
                existing.link = a.link;
            }
            match (&existing.notes, &a.notes) {
                (None, Some(an)) => existing.notes = Some(an.clone()),
                (Some(wn), Some(an)) if an.chars().count() > wn.chars().count() => existing.notes = Some(an.clone()),
                _ => {}
            }
        } else {
            out.push(a);
        }
    }
    out.sort_by(|a, b| b.published.unwrap_or(0).cmp(&a.published.unwrap_or(0)));
    out.truncate(MAX_EPISODES);
    out
}

async fn find_apple_for_xyz(pid: &str, title: &str, web_eps: &[Episode]) -> Result<Option<(i64, Vec<serde_json::Value>)>> {
    let q = title.trim();
    if q.is_empty() {
        return Ok(None);
    }
    let v: serde_json::Value = net::client()
        .get(format!(
            "https://itunes.apple.com/search?term={}&entity=podcast&country=CN&limit=5",
            urlencoding::encode(q)
        ))
        .timeout(Duration::from_secs(6))
        .send()
        .await?
        .json()
        .await?;
    let results = v["results"].as_array().cloned().unwrap_or_default();
    let ql = q.to_lowercase();
    let mut candidates: Vec<(i32, i64)> = results.iter().filter_map(|r| {
        let cid = r["collectionId"].as_i64()?;
        let cname = r["collectionName"].as_str().unwrap_or_default().to_lowercase();
        let feed = r["feedUrl"].as_str().unwrap_or_default();
        let mut score = 0;
        if is_xyzfm_feed(feed) { score += 4; }
        if cname == ql { score += 3; } else if cname.contains(&ql) || ql.contains(&cname) { score += 1; }
        Some((score, cid))
    }).collect();
    candidates.sort_by(|a, b| b.0.cmp(&a.0));
    candidates.dedup_by_key(|c| c.1);
    for (_, cid) in candidates.into_iter().take(2) {
        if let Ok((rows, _)) = fetch_apple_lookup_in(cid, Some("cn"), 200, 6).await {
            if apple_matches_xyz_pid(pid, web_eps, &rows) {
                return Ok(Some((cid, rows)));
            }
        }
    }
    Ok(None)
}

fn apple_show_from_results(
    show_id: &str,
    kind: &str,
    feed_url: String,
    link: Option<String>,
    results: &[serde_json::Value],
) -> Result<(Show, Vec<Episode>)> {
    let meta = results.first().ok_or_else(|| anyhow!("Apple Podcasts 没有返回节目信息"))?;
    let title = meta["collectionName"].as_str()
        .or_else(|| meta["trackName"].as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("Apple Podcasts 节目信息不完整"))?
        .to_string();
    let show = Show {
        id: show_id.into(),
        kind: kind.into(),
        title,
        author: meta["artistName"].as_str().filter(|s| !s.is_empty()).map(String::from),
        cover: meta["artworkUrl600"].as_str()
            .or_else(|| meta["artworkUrl100"].as_str())
            .or_else(|| meta["artworkUrl60"].as_str())
            .filter(|s| !s.is_empty())
            .map(String::from),
        feed_url,
        link,
        description: None,
        updated_at: now_ms(),
        unplayed: 0,
    };
    let episodes = merge_episodes(Vec::new(), parse_apple_episodes(show_id, results));
    Ok((show, episodes))
}

async fn xiaoyuzhou_web_show(url: &str) -> Result<(Show, Vec<Episode>)> {
    let v = next_data(&net::get_text(url).await?)?;
    let p = &v["props"]["pageProps"]["podcast"];
    let pid = p["pid"].as_str().ok_or_else(|| anyhow!("没有找到小宇宙节目"))?;
    let feed_url = format!("https://www.xiaoyuzhoufm.com/podcast/{pid}");
    let show_id = short_hash(&feed_url, 16);
    let episodes = p["episodes"].as_array().into_iter().flatten().filter_map(|e| xyz_episode(e, &show_id)).collect();
    let show = Show {
        id: show_id,
        kind: "xiaoyuzhou".into(),
        title: p["title"].as_str().unwrap_or_default().into(),
        author: p["author"].as_str().map(String::from),
        cover: p["image"]["middlePicUrl"].as_str().or_else(|| p["image"]["picUrl"].as_str()).map(String::from),
        feed_url: feed_url.clone(),
        link: Some(feed_url),
        description: p["description"].as_str().map(String::from),
        updated_at: now_ms(),
        unplayed: 0,
    };
    Ok((show, episodes))
}

pub async fn xiaoyuzhou_show(url: &str) -> Result<(Show, Vec<Episode>)> {
    let pid_hint = extract_xyz_pid(url);
    let cached = pid_hint.as_ref().and_then(|p| XYZ_APPLE_ID.lock().ok().and_then(|m| m.get(p).copied()));
    match cached {
        Some(Some(aid)) => {
            let (web_res, apple_res) = tokio::join!(xiaoyuzhou_web_show(url), fetch_apple_lookup_in(aid, Some("cn"), 200, 6));
            match (web_res, apple_res) {
                (Ok((show, web_eps)), Ok((rows, _))) => {
                    let episodes = match extract_xyz_pid(&show.feed_url) {
                        Some(pid) if apple_matches_xyz_pid(&pid, &web_eps, &rows) => {
                            merge_episodes(web_eps, parse_apple_episodes(&show.id, &rows))
                        }
                        _ => merge_episodes(web_eps, Vec::new()),
                    };
                    Ok((show, episodes))
                }
                (Ok((show, web_eps)), Err(_)) => Ok((show, merge_episodes(web_eps, Vec::new()))),
                (Err(err), Ok((rows, _))) => {
                    if let Some(pid) = pid_hint {
                        let feed_url = format!("https://www.xiaoyuzhoufm.com/podcast/{pid}");
                        let show_id = short_hash(&feed_url, 16);
                        if let Ok((show, eps)) = apple_show_from_results(&show_id, "xiaoyuzhou", feed_url.clone(), Some(feed_url), &rows) {
                            if !eps.is_empty() {
                                return Ok((show, eps));
                            }
                        }
                    }
                    Err(err)
                }
                (Err(err), Err(_)) => Err(err),
            }
        }
        Some(None) => xiaoyuzhou_web_show(url).await,
        None => {
            let (show, web_eps) = xiaoyuzhou_web_show(url).await?;
            let Some(pid) = extract_xyz_pid(&show.feed_url) else {
                return Ok((show, web_eps));
            };
            let cached_after = XYZ_APPLE_ID.lock().ok().and_then(|m| m.get(&pid).copied());
            let apple_rows = match cached_after {
                Some(Some(aid)) => fetch_apple_lookup_in(aid, Some("cn"), 200, 6).await.ok().map(|(rows, _)| rows).filter(|rows| apple_matches_xyz_pid(&pid, &web_eps, rows)),
                Some(None) => None,
                None => match find_apple_for_xyz(&pid, &show.title, &web_eps).await {
                    Ok(Some((aid, rows))) => {
                        if let Ok(mut map) = XYZ_APPLE_ID.lock() {
                            map.insert(pid, Some(aid));
                        }
                        Some(rows)
                    }
                    Ok(None) => {
                        if let Ok(mut map) = XYZ_APPLE_ID.lock() {
                            map.insert(pid, None);
                        }
                        None
                    }
                    Err(_) => None,
                },
            };
            let episodes = match apple_rows {
                Some(rows) => merge_episodes(web_eps, parse_apple_episodes(&show.id, &rows)),
                None => merge_episodes(web_eps, Vec::new()),
            };
            Ok((show, episodes))
        }
    }
}

async fn apple_podcast_by_id_in(id: i64, country_hint: Option<&str>) -> Result<(Show, Vec<Episode>)> {
    let (rows, matched_cc) = fetch_apple_lookup_in(id, country_hint, 200, 6).await?;
    let effective_cc = matched_cc.as_deref().or(country_hint);
    let pid = rows.iter().skip(1).find_map(|r| {
        r["episodeUrl"].as_str().and_then(extract_xyz_pid)
            .or_else(|| r["previewUrl"].as_str().and_then(extract_xyz_pid))
    });
    if let Some(pid) = pid {
        if let Ok(mut map) = XYZ_APPLE_ID.lock() {
            map.insert(pid.clone(), Some(id));
        }
        if let Ok((show, eps)) = xiaoyuzhou_show(&format!("https://www.xiaoyuzhoufm.com/podcast/{pid}")).await {
            if !eps.is_empty() {
                return Ok((show, eps));
            }
        }
    }
    let feed_url = apple_podcast_url(id, effective_cc);
    let show_id = short_hash(&feed_url, 16);
    apple_show_from_results(&show_id, "podcast", feed_url.clone(), Some(feed_url), &rows)
}

async fn apple_podcast_by_id(id: i64) -> Result<(Show, Vec<Episode>)> {
    apple_podcast_by_id_in(id, None).await
}

async fn apple_podcast_show(url: &str) -> Result<(Show, Vec<Episode>)> {
    let id_str = re(r"/id(\d+)").captures(url).map(|c| c[1].to_string())
        .ok_or_else(|| anyhow!("无法识别 Apple Podcasts 链接"))?;
    let id: i64 = id_str.parse().map_err(|_| anyhow!("无法识别 Apple Podcasts 链接"))?;
    let country_hint = extract_apple_country(url);
    apple_podcast_by_id_in(id, country_hint.as_deref()).await
}

pub async fn xiaoyuzhou_episode(url: &str) -> Result<Episode> {
    let v = next_data(&net::get_text(url).await?)?;
    let e = &v["props"]["pageProps"]["episode"];
    let mut ep = xyz_episode(e, "single").ok_or_else(|| anyhow!("没有找到这集节目"))?;
    ep.cover = ep.cover.or_else(|| e["podcast"]["image"]["middlePicUrl"].as_str().map(String::from));
    Ok(ep)
}

const PODCAST_UA: &str = "AppleCoreMedia/1.0.0.21A342 (iPhone; U; CPU OS 17_0 like Mac OS X)";

async fn fetch_feed_text_with_fallback(feed_url: &str) -> Result<String> {
    match net::get_text(feed_url).await {
        Ok(xml) => Ok(xml),
        Err(err) => {
            if let Some(rest) = feed_url.strip_prefix("http://") {
                let https_url = format!("https://{rest}");
                if let Ok(xml) = net::get_text(&https_url).await {
                    return Ok(xml);
                }
            }
            let msg = err.to_string();
            if !is_xyzfm_feed(feed_url) && (msg.contains("403") || msg.contains("406")) {
                if let Ok(res) = net::client()
                    .get(feed_url)
                    .header(reqwest::header::USER_AGENT, PODCAST_UA)
                    .send()
                    .await
                {
                    if res.status().is_success() {
                        if let Ok(xml) = res.text().await {
                            return Ok(xml);
                        }
                    }
                }
            }
            Err(err)
        }
    }
}

pub async fn fetch_show(feed_url: &str, kind: &str) -> Result<(Show, Vec<Episode>)> {
    if kind == "xiaoyuzhou" {
        return xiaoyuzhou_show(feed_url).await;
    }
    if feed_url.contains("podcasts.apple.com/") && re(r"/id\d+").is_match(feed_url) {
        return apple_podcast_show(feed_url).await;
    }
    let res = match fetch_feed_text_with_fallback(feed_url).await {
        Ok(xml) => {
            if is_xyzfm_blocked(&xml) {
                if let Some(aid) = lookup_feed_apple(feed_url) {
                    if let Ok((show, eps)) = apple_podcast_by_id(aid).await {
                        if !eps.is_empty() {
                            return Ok((show, eps));
                        }
                    }
                }
                return Err(anyhow!("小宇宙的 RSS 不对外开放，请粘贴小宇宙 App 里分享的节目链接"));
            }
            match parse_feed(&xml, feed_url) {
                Ok((show, eps)) if !eps.is_empty() => Ok((show, eps)),
                Ok((show, eps)) => {
                    if let Some(aid) = lookup_feed_apple(feed_url) {
                        if let Ok((apple_show, apple_eps)) = apple_podcast_by_id(aid).await {
                            if !apple_eps.is_empty() {
                                return Ok((apple_show, apple_eps));
                            }
                        }
                    }
                    Ok((show, eps))
                }
                Err(err) => {
                    if let Some(aid) = lookup_feed_apple(feed_url) {
                        if let Ok((show, eps)) = apple_podcast_by_id(aid).await {
                            if !eps.is_empty() {
                                return Ok((show, eps));
                            }
                        }
                    }
                    Err(err)
                }
            }
        }
        Err(err) => {
            if let Some(aid) = lookup_feed_apple(feed_url) {
                if let Ok((show, eps)) = apple_podcast_by_id(aid).await {
                    if !eps.is_empty() {
                        return Ok((show, eps));
                    }
                }
            }
            Err(err)
        }
    };
    if !res.as_ref().is_ok_and(|(_, eps)| !eps.is_empty()) && feed_url.contains("playlist_id=UULF") {
        if let Some(id) = youtube_channel_id_from_feed(feed_url) {
            let all = format!("https://www.youtube.com/feeds/videos.xml?channel_id={id}");
            if let Ok(xml) = net::get_text(&all).await {
                if let Ok((show, eps)) = parse_feed(&xml, feed_url) {
                    if !eps.is_empty() {
                        return Ok((show, eps));
                    }
                }
            }
        }
    }
    res
}

fn og_image(html: &str) -> Option<String> {
    let raw = re(r#"<meta property="og:image" content="([^"]+)""#).captures(html)?.get(1)?.as_str();
    let url = raw.replace("&amp;", "&");
    // The page asks for a large copy. The UI only needs a small one, and the smaller file inlines faster.
    let url = re(r"=s\d+").replace(&url, "=s176").into_owned();
    is_youtube_avatar_host(&url).then_some(url)
}

const AVATAR_HOSTS: &[&str] = &["https://yt3.ggpht.com/", "https://yt3.googleusercontent.com/"];
const AVATAR_MAX: usize = 256 * 1024;

fn is_youtube_avatar_host(url: &str) -> bool {
    AVATAR_HOSTS.iter().any(|host| url.starts_with(host))
}

fn image_data_url(mime: &str, bytes: &[u8]) -> Option<String> {
    let mime = mime.split(';').next().unwrap_or("").trim();
    if !mime.starts_with("image/") || mime.contains(['"', ' ', '\n']) { return None; }
    if bytes.is_empty() || bytes.len() > AVATAR_MAX { return None; }
    use base64::Engine;
    Some(format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes)))
}

async fn inline_youtube_avatar(url: &str) -> Option<String> {
    if !is_youtube_avatar_host(url) { return None; }
    tokio::time::timeout(std::time::Duration::from_secs(4), async {
        let mut res = net::get(url).await.ok()?;
        let mime = res.headers().get(reqwest::header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("image/jpeg").to_string();
        let mut bytes = Vec::new();
        while let Some(chunk) = res.chunk().await.ok()? {
            if chunk.len() > AVATAR_MAX - bytes.len() { return None; }
            bytes.extend_from_slice(&chunk);
        }
        image_data_url(&mime, &bytes)
    }).await.ok().flatten()
}

/// The channel's own picture, as a data URL the webview can show. None keeps the video thumbnail already on the show.
pub async fn youtube_channel_avatar(feed_url: &str) -> Option<String> {
    let id = youtube_channel_id_from_feed(feed_url)?;
    let html = net::get_text(&format!("https://www.youtube.com/channel/{id}")).await.ok()?;
    let url = og_image(&html)?;
    inline_youtube_avatar(&url).await
}

// ---- search -------------------------------------------------------------------------------------

pub fn normalize_show_title(s: &str) -> String {
    s.chars()
        .filter(|c| {
            !c.is_whitespace()
                && !matches!(
                    c,
                    '|' | '｜' | '—' | '–' | '-' | ':' | '：' | '·' | '•' | '(' | ')' | '（' | '）'
                        | '[' | ']' | '【' | '】' | '"' | '\'' | '“' | '”' | '‘' | '’' | '「' | '」'
                        | '『' | '』' | '.' | ',' | '!' | '?' | ';' | '，' | '。' | '！' | '？' | '；' | '、'
                        | '《' | '》'
                )
        })
        .flat_map(|c| c.to_lowercase())
        .collect()
}

pub async fn find_show_alternatives_by_exact_title(title: &str) -> Result<Vec<String>> {
    let trimmed = title.trim();
    if trimmed.chars().count() < 2 || trimmed.contains("://") {
        return Ok(Vec::new());
    }
    let target = normalize_show_title(trimmed);
    if target.chars().count() < 2 {
        return Ok(Vec::new());
    }
    let q = urlencoding::encode(trimmed);
    let fetch_country = |country: &str| {
        let url = format!("https://itunes.apple.com/search?media=podcast&entity=podcast&limit=10&country={country}&term={q}");
        async move {
            let res = net::client().get(url).timeout(Duration::from_secs(6)).send().await?;
            res.json::<serde_json::Value>().await
        }
    };
    let (cn, us) = tokio::join!(fetch_country("CN"), fetch_country("US"));
    let mut first_err: Option<anyhow::Error> = None;
    let mut any_ok = false;
    let mut direct: Vec<String> = Vec::new();
    let mut apple_urls: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut push_unique = |list: &mut Vec<String>, u: String| {
        let key = u.trim().to_ascii_lowercase();
        if !key.is_empty() && seen.insert(key) {
            list.push(u);
        }
    };
    for (cc, res) in [("cn", cn), ("us", us)] {
        match res {
            Ok(v) => {
                any_ok = true;
                for r in v["results"].as_array().into_iter().flatten() {
                    let Some(cname) = r["collectionName"].as_str() else { continue };
                    if normalize_show_title(cname) != target {
                        continue;
                    }
                    let cid = r["collectionId"].as_i64();
                    if let Some(id) = cid {
                        remember_apple_country(id, cc);
                    }
                    let raw_feed = r["feedUrl"].as_str().map(str::trim).filter(|s| !s.is_empty());
                    if let (Some(f), Some(id)) = (raw_feed, cid) {
                        remember_feed_apple(f, id);
                    }
                    match (raw_feed, cid) {
                        (Some(f), Some(id)) if is_xyzfm_feed(f) => {
                            push_unique(&mut apple_urls, apple_podcast_url(id, Some(cc)));
                        }
                        (Some(f), Some(id)) => {
                            let clean = normalize_feed_scheme(f);
                            remember_feed_apple(&clean, id);
                            push_unique(&mut direct, clean);
                        }
                        (Some(f), None) => {
                            let clean = normalize_feed_scheme(f);
                            if !is_xyzfm_feed(&clean) {
                                push_unique(&mut direct, clean);
                            }
                        }
                        (None, Some(id)) => {
                            push_unique(&mut apple_urls, apple_podcast_url(id, Some(cc)));
                        }
                        (None, None) => {}
                    }
                }
            }
            Err(e) if first_err.is_none() => first_err = Some(e.into()),
            Err(_) => {}
        }
    }
    if !any_ok {
        if let Some(e) = first_err {
            return Err(e);
        }
    }
    direct.extend(apple_urls);
    Ok(direct)
}

pub async fn find_show_by_exact_title(title: &str) -> Result<Option<String>> {
    Ok(find_show_alternatives_by_exact_title(title).await?.into_iter().next())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    pub title: String,
    pub author: String,
    pub cover: Option<String>,
    pub feed_url: String,
    pub genre: Option<String>,
    pub episodes: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<&'static str>,
}

/// Channels first (they carry video), then podcasts. Either search may fail on its own (YouTube is
/// unreachable without a proxy in mainland China); only when both fail is it an error.
pub async fn search_podcasts(term: &str, country: &str) -> Result<Vec<SearchResult>> {
    let (channels, podcasts) = tokio::join!(
        tokio::time::timeout(Duration::from_secs(8), search_youtube_channels(term)),
        search_apple(term, country)
    );
    let channels = channels.map_err(anyhow::Error::from).and_then(|result| result);
    match (channels, podcasts) {
        (Ok(mut channels), Ok(podcasts)) => { channels.extend(podcasts); Ok(channels) }
        (Ok(channels), Err(_)) if !channels.is_empty() => Ok(channels),
        (_, Ok(podcasts)) => Ok(podcasts),
        (_, Err(error)) => Err(error),
    }
}

async fn search_youtube_channels(term: &str) -> Result<Vec<SearchResult>> {
    const MAX: usize = 3;
    let url = format!("https://www.youtube.com/results?search_query={}&sp=EgIQAg%253D%253D", urlencoding::encode(term));
    let mut found = Vec::new();
    for attempt in 0..3 {
        let html = net::get_text(&url).await?;
        if let Some(data) = re(r"(?s)\bvar\s+ytInitialData\s*=\s*(\{.*?\});\s*</script>").captures(&html) {
            if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&data[1]) {
                collect_channels(&parsed, &mut found, MAX);
            }
        }
        if !found.is_empty() || attempt == 2 { break; }
    }
    let inlined = futures_util::future::join_all(found.iter().map(|r| {
        let cover = r.cover.clone();
        async move { match cover { Some(u) => inline_youtube_avatar(&u).await, None => None } }
    })).await;
    for (row, data) in found.iter_mut().zip(inlined) {
        if data.is_some() { row.cover = data; }
    }
    Ok(found)
}

fn collect_channels(value: &serde_json::Value, results: &mut Vec<SearchResult>, max: usize) {
    if results.len() >= max { return; }
    if let Some(channel) = value.get("channelRenderer") {
        let Some(id) = channel["channelId"].as_str().filter(|id| is_youtube_channel_id(id)) else { return };
        let Some(title) = channel["title"]["simpleText"].as_str().or_else(|| channel["title"]["runs"][0]["text"].as_str()).filter(|title| !title.is_empty()) else { return };
        let feed_url = channel_feed(id);
        if results.iter().any(|result| result.feed_url == feed_url) { return; }
        let cover = channel["thumbnail"]["thumbnails"].as_array().and_then(|images| images.last())
            .and_then(|image| image["url"].as_str())
            .map(|url| if url.starts_with("//") { format!("https:{url}") } else { url.to_string() })
            .filter(|url| reqwest::Url::parse(url).is_ok_and(|url| url.scheme() == "https" && matches!(url.host_str(), Some("yt3.ggpht.com" | "yt3.googleusercontent.com"))));
        results.push(SearchResult {
            title: title.into(), author: channel["subscriberCountText"]["simpleText"].as_str()
                .filter(|handle| handle.starts_with('@')).unwrap_or("").into(),
            cover, feed_url, genre: None, episodes: None, source: Some("youtube"),
        });
        return;
    }
    match value {
        serde_json::Value::Object(children) => for child in children.values() { collect_channels(child, results, max); },
        serde_json::Value::Array(children) => for child in children { collect_channels(child, results, max); },
        _ => {}
    }
}

async fn search_apple_storefront(term: &str, country: &str) -> Result<Vec<(Option<i64>, SearchResult)>> {
    let url = format!(
        "https://itunes.apple.com/search?media=podcast&entity=podcast&limit=25&country={}&term={}",
        country,
        urlencoding::encode(term)
    );
    let v: serde_json::Value = net::get_json(&url).await?;
    let cc = normalize_country(country);
    Ok(v["results"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|r| {
            let cid = r["collectionId"].as_i64();
            if let (Some(id), Some(c)) = (cid, cc.as_deref()) {
                remember_apple_country(id, c);
            }
            let raw_feed = r["feedUrl"].as_str().map(str::trim).filter(|s| !s.is_empty());
            if let (Some(f), Some(id)) = (raw_feed, cid) {
                remember_feed_apple(f, id);
            }
            let feed_url = match (raw_feed, cid) {
                (Some(f), Some(id)) if is_xyzfm_feed(f) => apple_podcast_url(id, cc.as_deref()),
                (Some(f), Some(id)) => {
                    let clean = normalize_feed_scheme(f);
                    remember_feed_apple(&clean, id);
                    clean
                }
                (Some(f), None) => normalize_feed_scheme(f),
                (None, Some(id)) => apple_podcast_url(id, cc.as_deref()),
                (None, None) => return None,
            };
            Some((
                cid,
                SearchResult {
                    title: r["collectionName"].as_str()?.into(),
                    author: r["artistName"].as_str().unwrap_or("").into(),
                    cover: r["artworkUrl600"].as_str().or_else(|| r["artworkUrl100"].as_str()).map(String::from),
                    feed_url,
                    genre: r["primaryGenreName"].as_str().map(String::from),
                    episodes: r["trackCount"].as_i64(),
                    source: None,
                },
            ))
        })
        .collect())
}

fn merge_apple_storefront_results(
    primary: Vec<(Option<i64>, SearchResult)>,
    secondary: Vec<(Option<i64>, SearchResult)>,
) -> Vec<SearchResult> {
    let mut out = Vec::with_capacity(primary.len() + secondary.len());
    let mut seen_ids = HashSet::new();
    let mut seen_titles = HashSet::new();
    for (cid, r) in primary {
        if let Some(id) = cid {
            seen_ids.insert(id);
        }
        let norm = normalize_show_title(&r.title);
        if !norm.is_empty() {
            seen_titles.insert(norm);
        }
        out.push(r);
    }
    for (cid, r) in secondary {
        if cid.is_some_and(|id| seen_ids.contains(&id)) {
            continue;
        }
        let norm = normalize_show_title(&r.title);
        if !norm.is_empty() && seen_titles.contains(&norm) {
            continue;
        }
        if let Some(id) = cid {
            seen_ids.insert(id);
        }
        if !norm.is_empty() {
            seen_titles.insert(norm);
        }
        out.push(r);
    }
    out
}

async fn search_apple(term: &str, country: &str) -> Result<Vec<SearchResult>> {
    if country.trim().eq_ignore_ascii_case("cn") {
        let (cn, us) = tokio::join!(
            search_apple_storefront(term, "CN"),
            search_apple_storefront(term, "US"),
        );
        return match (cn, us) {
            (Ok(c), Ok(u)) => Ok(merge_apple_storefront_results(c, u)),
            (Ok(c), Err(_)) => Ok(c.into_iter().map(|(_, r)| r).collect()),
            (Err(_), Ok(u)) => Ok(u.into_iter().map(|(_, r)| r).collect()),
            (Err(e), Err(_)) => Err(e),
        };
    }
    search_apple_storefront(term, country)
        .await
        .map(|v| v.into_iter().map(|(_, r)| r).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rss_with_transcript() {
        let xml = r#"<?xml version="1.0"?><rss xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:podcast="https://podcastindex.org/namespace/1.0"><channel><title>Show</title><itunes:image href="https://x/c.jpg"/>
        <item><title>Ep 1</title><guid>g1</guid><pubDate>Mon, 10 Nov 2026 10:00:00 GMT</pubDate><itunes:duration>1:02:03</itunes:duration>
        <enclosure url="https://x/1.mp3" type="audio/mpeg"/><podcast:transcript url="https://x/1.json" type="application/json"/><podcast:transcript url="https://x/1.vtt" type="text/vtt"/></item></channel></rss>"#;
        let (s, e) = parse_feed(xml, "https://x/feed").unwrap();
        assert_eq!(s.title, "Show");
        assert_eq!(s.cover.as_deref(), Some("https://x/c.jpg"));
        assert_eq!(e[0].duration, Some(3723.0));
        assert_eq!(e[0].transcript_url.as_deref(), Some("https://x/1.vtt"));
        assert!(e[0].published.is_some());
    }
    #[test]
    fn video_ids() {
        assert_eq!(youtube_video_id("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1").as_deref(), Some("dQw4w9WgXcQ"));
        assert_eq!(youtube_video_id("https://youtu.be/dQw4w9WgXcQ").as_deref(), Some("dQw4w9WgXcQ"));
    }

    #[test]
    fn xyzfm_feed_detection() {
        assert!(is_xyzfm_feed("https://feed.xyzfm.space/dk4yh3pkpjp3"));
        assert!(is_xyzfm_feed("HTTPS://FEED.XYZFM.SPACE/abc"));
        assert!(!is_xyzfm_feed("https://feeds.megaphone.fm/nopriors"));
        assert!(is_xyzfm_blocked("403 FORBIDDEN"));
        assert!(is_xyzfm_blocked("<html><title>403 · 无法访问</title><footer>403 FORBIDDEN · 访问受限</footer></html>"));
        assert!(!is_xyzfm_blocked("<?xml version=\"1.0\"?><rss><channel><description>403 Forbidden</description></channel></rss>"));
    }

    #[test]
    fn feed_scheme_normalization() {
        assert_eq!(normalize_feed_scheme("feed://example.com/rss.xml"), "https://example.com/rss.xml");
        assert_eq!(normalize_feed_scheme("ITPC://podcasts.example.com/feed"), "https://podcasts.example.com/feed");
        assert_eq!(normalize_feed_scheme("pcast://example.com/rss"), "https://example.com/rss");
        assert_eq!(normalize_feed_scheme("podcast://example.com/rss"), "https://example.com/rss");
        assert_eq!(normalize_feed_scheme("feed:https://example.com/rss.xml"), "https://example.com/rss.xml");
        assert_eq!(normalize_feed_scheme("HTTPS://Example.com/Feed"), "https://Example.com/Feed");
    }

    #[test]
    fn direct_feeds_skip_the_probe() {
        assert!(is_direct_feed("https://feeds.simplecast.com/JGE3yC0V"));
        assert!(is_direct_feed("https://rss.libsyn.com/shows/61840/destinations/240976.xml"));
        assert!(is_direct_feed("https://anchor.fm/s/f7cac464/podcast/rss"));
        assert!(is_direct_feed("https://api.substack.com/feed/podcast/10845.rss"));
        assert!(!is_direct_feed("https://www.youtube.com/@ycombinator"));
        assert!(!is_direct_feed("https://podcasts.apple.com/us/podcast/example/id123"));
    }

    #[test]
    fn channel_page_og_image_and_avatar_hosts() {
        let html = r#"<html><meta property="og:image" content="https://yt3.googleusercontent.com/abc=s900-c-k-c0x00ffffff-no-rj"></html>"#;
        assert_eq!(og_image(html).as_deref(), Some("https://yt3.googleusercontent.com/abc=s176-c-k-c0x00ffffff-no-rj"));
        assert!(og_image(r#"<meta property="og:image" content="https://evil.example/a.jpg">"#).is_none());
        assert!(is_youtube_avatar_host("https://yt3.ggpht.com/abc=s176-c-k-c0x00ffffff-no-rj-mo"));
        assert!(!is_youtube_avatar_host("https://yt3.ggpht.com.evil.test/abc"));
        let url = image_data_url("image/jpeg; charset=binary", &[0xff, 0xd8, 1, 2]).unwrap();
        assert!(url.starts_with("data:image/jpeg;base64,"));
        assert!(image_data_url("text/html", &[1, 2, 3]).is_none());
    }

    #[test]
    fn xyz_pid_extraction_and_audio_unwrapping() {
        let wrapped = "https://dts-api.xiaoyuzhoufm.com/track/626b46ea9cbbf0451cf5a962/6af9e512fe62f8f52c4ba6fb/media.xyzcdn.net/626b46ea9cbbf0451cf5a962/lqv9test.m4a";
        assert_eq!(unwrap_xyz_audio(wrapped), "https://media.xyzcdn.net/626b46ea9cbbf0451cf5a962/lqv9test.m4a");
        assert_eq!(extract_xyz_pid(wrapped).as_deref(), Some("626b46ea9cbbf0451cf5a962"));
        assert_eq!(extract_xyz_eid(wrapped).as_deref(), Some("6af9e512fe62f8f52c4ba6fb"));
    }

    #[test]
    fn apple_lookup_and_xyz_matching() {
        let rows = vec![
            serde_json::json!({
                "wrapperType": "track",
                "collectionName": "张小珺",
                "artistName": "张小珺",
                "artworkUrl600": "https://example.com/show.jpg"
            }),
            serde_json::json!({
                "wrapperType": "podcastEpisode",
                "trackId": 1001,
                "trackName": "157. 测试一期",
                "episodeGuid": "ep-guid-157",
                "releaseDate": "2026-11-18T03:08:54Z",
                "trackTimeMillis": 3600000,
                "episodeUrl": "https://dts-api.xiaoyuzhoufm.com/track/626b46ea9cbbf0451cf5a962/6af9e512fe62f8f52c4ba6fb/media.xyzcdn.net/626b46ea9cbbf0451cf5a962/test157.m4a",
                "artworkUrl600": "https://example.com/ep157.jpg",
                "description": "完整介绍内容"
            }),
        ];
        let eps = parse_apple_episodes("show123", &rows);
        assert_eq!(eps.len(), 1);
        assert_eq!(eps[0].audio_url.as_deref(), Some("https://media.xyzcdn.net/626b46ea9cbbf0451cf5a962/test157.m4a"));
        assert_eq!(eps[0].link.as_deref(), Some("https://www.xiaoyuzhoufm.com/episode/6af9e512fe62f8f52c4ba6fb"));
        assert!(apple_matches_xyz_pid("626b46ea9cbbf0451cf5a962", &[], &rows));
        assert!(!apple_matches_xyz_pid("ffffffffffffffffffffffff", &[], &rows));
    }

    #[test]
    fn merge_episodes_dedupes_sorts_and_backfills() {
        let web = vec![
            Episode {
                id: "web-157".into(),
                show_id: "s1".into(),
                guid: "eid-157".into(),
                title: "157".into(),
                published: Some(2000),
                audio_url: Some("https://media.xyzcdn.net/p1/a157.m4a".into()),
                link: Some("https://www.xiaoyuzhoufm.com/episode/eid157".into()),
                notes: Some("short".into()),
                ..Episode::default()
            },
        ];
        let apple = vec![
            Episode {
                id: "apple-dup".into(),
                show_id: "s1".into(),
                guid: "rss-uuid-157".into(),
                title: "157".into(),
                published: Some(2000),
                duration: Some(1800.0),
                audio_url: Some("https://media.xyzcdn.net/p1/a157.m4a".into()),
                notes: Some("much longer description from apple".into()),
                ..Episode::default()
            },
            Episode {
                id: "apple-158".into(),
                show_id: "s1".into(),
                guid: "rss-uuid-158".into(),
                title: "158".into(),
                published: Some(3000),
                ..Episode::default()
            },
            Episode {
                id: "apple-100".into(),
                show_id: "s1".into(),
                guid: "rss-uuid-100".into(),
                title: "100".into(),
                published: Some(1000),
                ..Episode::default()
            },
        ];
        let merged = merge_episodes(web, apple);
        assert_eq!(merged.len(), 3);
        assert_eq!(merged[0].id, "apple-158");
        assert_eq!(merged[1].id, "web-157");
        assert_eq!(merged[1].duration, Some(1800.0));
        assert_eq!(merged[1].notes.as_deref(), Some("much longer description from apple"));
        assert_eq!(merged[2].id, "apple-100");
    }

    #[test]
    fn sanitize_xml_parses_unescaped_ampersand_and_controls() {
        let dirty = "\u{FEFF}<?xml version=\"1.0\"?>\x0b<rss><channel><title>A & B &nbsp; Co</title><item><title>Ep 1 &amp; 2</title><guid>g1</guid><link>https://example.com/?a=1&b=2</link><enclosure url=\"https://x/1.mp3?k=1&v=2\" type=\"audio/mpeg\"/></item></channel></rss>";
        let (show, eps) = parse_feed(dirty, "https://example.com/feed").unwrap();
        assert_eq!(show.title, "A & B   Co");
        assert_eq!(eps.len(), 1);
        assert_eq!(eps[0].title, "Ep 1 & 2");
        assert_eq!(eps[0].audio_url.as_deref(), Some("https://x/1.mp3?k=1&v=2"));
    }

    #[tokio::test]
    async fn youtube_links_keep_video_and_channel_identity() {
        let video = "M7lc1UVf-VE";
        for url in [
            "https://m.youtube.com/watch?si=TY6qWRhJ5nkNq8pv&v=M7lc1UVf-VE",
            "https://youtu.be/M7lc1UVf-VE",
            "https://www.youtube.com/embed/M7lc1UVf-VE",
        ] {
            let Source::YouTubeVideo(id) = resolve(url).await.unwrap() else { panic!("video URL"); };
            assert_eq!(id, video);
        }
        assert!(youtube_video_id("https://m.youtube.com/watch?v=M7lc1UVf-VE-longer").is_none());
        let channel_id = "UCLA_DiR1FfKNvjuUpBHmylQ";
        let feed = channel_feed(channel_id);
        let Source::Feed(channel) = resolve("https://www.youtube.com/channel/UCLA_DiR1FfKNvjuUpBHmylQ/videos").await.unwrap()
            else { panic!("channel URL"); };
        let Source::Feed(playlist) = resolve("https://www.youtube.com/playlist?list=UULFLA_DiR1FfKNvjuUpBHmylQ").await.unwrap()
            else { panic!("playlist URL"); };
        assert_eq!(channel, feed);
        assert_eq!(playlist, feed);
        assert_eq!(youtube_channel_id_from_feed(&feed).as_deref(), Some(channel_id));
        assert_eq!(youtube_channel_id_from_feed("https://www.youtube.com/feeds/videos.xml?channel_id=UCLA_DiR1FfKNvjuUpBHmylQ").as_deref(), Some(channel_id));
        let Source::Feed(yt_proxy) = resolve("https://rssyes.com/yt-rss/UCLA_DiR1FfKNvjuUpBHmylQ.xml").await.unwrap() else { panic!("yt-rss proxy"); };
        let Source::Feed(yt_proxy_page) = resolve("https://rssyes.com/youtube-channel/UCLA_DiR1FfKNvjuUpBHmylQ").await.unwrap() else { panic!("youtube-channel proxy"); };
        assert_eq!(yt_proxy, feed);
        assert_eq!(yt_proxy_page, feed);
        let Source::Feed(ximalaya_feed) = resolve("https://www.ximalaya.com/album/51076156").await.unwrap() else { panic!("ximalaya album"); };
        assert_eq!(ximalaya_feed, "https://www.ximalaya.com/album/51076156.xml");
    }

    #[test]
    fn html_discovery_and_title_normalization() {
        let html_rev = r#"<html><head><link href="/feed.xml" rel="alternate" type="application/rss+xml"></head></html>"#;
        assert_eq!(
            discover_feed_from_html("https://example.com/podcast", html_rev).as_deref(),
            Some("https://example.com/feed.xml")
        );
        let html_xyz = r#"<a href="https://www.xiaoyuzhoufm.com/podcast/64ACD33C7A3D479103FBD32D?utm=1">xyz</a>"#;
        assert_eq!(
            discover_feed_from_html("https://example.com/", html_xyz).as_deref(),
            Some("https://www.xiaoyuzhoufm.com/podcast/64acd33c7a3d479103fbd32d")
        );
        assert_eq!(normalize_show_title(" 半拿铁 | 商业沉浮录 "), normalize_show_title("半拿铁·商业沉浮录"));
    }

    #[test]
    fn apple_country_hint_and_candidates_preserve_region() {
        assert_eq!(extract_apple_country("https://podcasts.apple.com/cn/podcast/%E8%AF%97%E6%A2%B3%E9%A3%8E/id1879692188").as_deref(), Some("cn"));
        assert_eq!(extract_apple_country("https://podcasts.apple.com/CN/podcast/id1879692188").as_deref(), Some("cn"));
        assert_eq!(extract_apple_country("https://podcasts.apple.com/podcast/id1879692188"), None);
        assert_eq!(apple_country_candidates(Some("cn")), vec!["cn", "us", "hk", "tw", "jp", "gb"]);
        assert_eq!(apple_country_candidates(Some("jp")), vec!["jp", "us", "cn", "hk", "tw", "gb"]);
        assert_eq!(apple_country_candidates(None), vec!["us", "cn", "hk", "tw", "jp", "gb"]);
        assert_eq!(apple_podcast_url(1879692188, Some("CN")), "https://podcasts.apple.com/cn/podcast/id1879692188");
        assert_eq!(apple_podcast_url(1879692188, None), "https://podcasts.apple.com/podcast/id1879692188");

        let synthetic_id = 999_000_001;
        remember_apple_country(synthetic_id, "jp");
        assert_eq!(
            apple_country_candidates_for(synthetic_id, Some("cn")),
            vec!["cn", "jp", "us", "hk", "tw", "gb"]
        );
        assert_eq!(
            apple_country_candidates_for(synthetic_id, None),
            vec!["jp", "us", "cn", "hk", "tw", "gb"]
        );
    }

    #[test]
    fn merge_apple_storefront_results_dedupes_and_appends_overseas() {
        let mk = |title: &str, feed_url: &str| SearchResult {
            title: title.into(),
            author: "Host".into(),
            cover: None,
            feed_url: feed_url.into(),
            genre: None,
            episodes: Some(10),
            source: None,
        };
        let cn = vec![
            (Some(1879692188), mk("诗梳风", "https://podcasts.apple.com/cn/podcast/id1879692188")),
            (Some(111), mk("本地节目", "https://example.com/local.xml")),
        ];
        let us = vec![
            (Some(1879692188), mk("诗梳风", "https://podcasts.apple.com/us/podcast/id1879692188")),
            (Some(1870811470), mk("「诗梳风」", "https://cdn.shishufeng.com/feed/podcast/apple")),
            (Some(1625856906), mk("不明白播客", "https://feeds.acast.com/public/shows/68004395b4ef799a7a410371")),
        ];
        let merged = merge_apple_storefront_results(cn, us);
        let titles: Vec<&str> = merged.iter().map(|r| r.title.as_str()).collect();
        assert_eq!(titles, vec!["诗梳风", "本地节目", "不明白播客"]);
        assert_eq!(merged[0].feed_url, "https://podcasts.apple.com/cn/podcast/id1879692188");
    }

    /// Network: the 小宇宙 page carries the full shownotes that rss.qiaomu.ai cuts to ~300 characters.
    #[tokio::test]
    #[ignore]
    async fn xiaoyuzhou_full_shownotes() {
        let ep = xiaoyuzhou_episode("https://www.xiaoyuzhoufm.com/episode/6af9e512fe62f8f52c4ba6fb").await.unwrap();
        let n = ep.notes.unwrap_or_default();
        println!("shownotes chars: {}", n.chars().count());
        assert!(n.chars().count() > 600);
    }

    #[tokio::test]
    #[ignore = "Requires public YouTube and Apple network access"]
    async fn live_youtube_search_feed_and_video_author() {
        let channels = search_podcasts("NASA", "US").await.unwrap();
        let nasa_id = "UCLA_DiR1FfKNvjuUpBHmylQ";
        let nasa = channels.iter().find(|result| youtube_channel_id_from_feed(&result.feed_url).as_deref() == Some(nasa_id))
            .expect("NASA in the YouTube channel search");
        assert_eq!(nasa.source, Some("youtube"));
        let (show, episodes) = fetch_show(&nasa.feed_url, "youtube").await.unwrap();
        assert_eq!(show.title, "NASA");
        assert!(!episodes.is_empty() && episodes.iter().all(|episode| episode.video_id.is_some() && episode.show_id == show.id));
        let vendor_video = "M7lc1UVf-VE";
        let author = crate::youtube::video_author(vendor_video).await.unwrap();
        assert_eq!(author.author_name, "Google for Developers");
        let Source::Feed(feed) = resolve(&author.author_url).await.unwrap() else { panic!("YouTube channel feed"); };
        assert!(youtube_channel_id_from_feed(&feed).is_some());
        let podcasts = search_podcasts("Radiolab", "US").await.unwrap();
        assert!(podcasts.iter().any(|result| result.source.is_none() && result.title == "Radiolab"));
    }

    #[tokio::test]
    #[ignore = "Requires public Apple Podcasts CN network access"]
    async fn xiaoyuzhou_shishufeng_apple_cn_subscribes() {
        let (show, episodes) = match resolve("https://podcasts.apple.com/cn/podcast/id1879692188").await.unwrap() {
            Source::Feed(u) => fetch_show(&u, "podcast").await.unwrap(),
            Source::Xiaoyuzhou(u) => xiaoyuzhou_show(&u).await.unwrap(),
            other => panic!("unexpected resolved source: {:?}", std::mem::discriminant(&other)),
        };
        println!("show={} episodes={} first_audio={:?}", show.title, episodes.len(), episodes.first().and_then(|e| e.audio_url.as_deref()));
        assert!(show.title.contains("诗梳风"), "unexpected title: {}", show.title);
        assert!(!episodes.is_empty(), "expected non-empty episodes");
        assert!(episodes[0].audio_url.as_deref().is_some_and(|u| !u.is_empty()), "expected audio_url on first episode");
    }
}
