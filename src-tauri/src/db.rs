use crate::model::*;
use anyhow::Result;
use rusqlite::{params, Connection, OptionalExtension};
use std::path::Path;

pub fn open(path: &Path) -> Result<Connection> {
    let conn = Connection::open(path)?;
    conn.execute_batch(
        "PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS shows(
            id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, author TEXT, cover TEXT,
            feed_url TEXT NOT NULL, link TEXT, description TEXT, updated_at INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS episodes(
            id TEXT PRIMARY KEY, show_id TEXT NOT NULL, guid TEXT NOT NULL, title TEXT NOT NULL,
            published INTEGER, duration REAL, audio_url TEXT, video_id TEXT, link TEXT, cover TEXT, notes TEXT,
            transcript_url TEXT, transcript_type TEXT, progress REAL NOT NULL DEFAULT 0);
        CREATE INDEX IF NOT EXISTS episodes_show ON episodes(show_id, published DESC);
        CREATE TABLE IF NOT EXISTS transcripts(
            episode_id TEXT PRIMARY KEY, source TEXT NOT NULL, language TEXT NOT NULL, segments TEXT NOT NULL, created_at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS blobs(
            episode_id TEXT NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(episode_id, kind));
        CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS tr_cache(key TEXT PRIMARY KEY, value TEXT NOT NULL);
        -- Time actually spent listening (playing, not seeking), per local day and hour, for 我的收听.
        CREATE TABLE IF NOT EXISTS listens(day TEXT NOT NULL, hour INTEGER NOT NULL, episode_id TEXT NOT NULL, show_id TEXT NOT NULL,
            seconds REAL NOT NULL, translated INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(day, hour, episode_id));
        CREATE TABLE IF NOT EXISTS sync_subs(
            feed_url TEXT PRIMARY KEY,
            deleted_at INTEGER,
            updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS sync_episodes(
            episode_id TEXT PRIMARY KEY,
            progress REAL NOT NULL DEFAULT 0,
            watched_override TEXT,
            updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS sync_blobs(
            episode_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY(episode_id, kind)
        );
        CREATE TABLE IF NOT EXISTS sync_keys(
            account TEXT PRIMARY KEY,
            deleted_at INTEGER,
            updated_at INTEGER NOT NULL
        );",
    )?;
    let has_deep: bool = conn.query_row("SELECT COUNT(*) FROM pragma_table_info('episodes') WHERE name='deep'", [], |r| r.get::<_, i64>(0))? > 0;
    if !has_deep {
        conn.execute_batch("ALTER TABLE episodes ADD COLUMN deep INTEGER NOT NULL DEFAULT 0; UPDATE episodes SET deep=1 WHERE transcript_type='qiaomu';")?;
    }
    // When each show was last opened: its red dot and count are the episodes published after that. Existing
    // subscriptions start from now, so the back catalogue doesn't light up.
    let has_seen: bool = conn.query_row("SELECT COUNT(*) FROM pragma_table_info('shows') WHERE name='seen_at'", [], |r| r.get::<_, i64>(0))? > 0;
    if !has_seen {
        conn.execute_batch("ALTER TABLE shows ADD COLUMN seen_at INTEGER; UPDATE shows SET seen_at=CAST(strftime('%s','now') AS INTEGER)*1000;")?;
    }
    let has_watched_override: bool = conn.query_row("SELECT COUNT(*) FROM pragma_table_info('episodes') WHERE name='watched_override'", [], |r| r.get::<_, i64>(0))? > 0;
    if !has_watched_override {
        conn.execute_batch(
            "ALTER TABLE episodes ADD COLUMN watched_override TEXT;
             UPDATE episodes SET watched_override = (SELECT s.watched_override FROM sync_episodes s WHERE s.episode_id = episodes.id)
             WHERE EXISTS (SELECT 1 FROM sync_episodes s WHERE s.episode_id = episodes.id AND s.watched_override IS NOT NULL);",
        )?;
    }
    let has_last_played: bool = conn.query_row("SELECT COUNT(*) FROM pragma_table_info('episodes') WHERE name='last_played_at'", [], |r| r.get::<_, i64>(0))? > 0;
    if !has_last_played {
        conn.execute_batch(
            "ALTER TABLE episodes ADD COLUMN last_played_at INTEGER NOT NULL DEFAULT 0;
             UPDATE episodes SET last_played_at = COALESCE((SELECT s.updated_at FROM sync_episodes s WHERE s.episode_id = episodes.id), 0)
             WHERE progress > 0;",
        )?;
    }
    // Repair pre-existing episodes immediately, including before the first network refresh.
    let show = short_hash(&crate::qiaomu::rss_feed_url("nexttoken"), 16);
    let tx = conn.unchecked_transaction()?;
    for &(guid, video) in crate::qiaomu::NEXT_TOKEN_VIDEOS {
        let id = short_hash(&format!("{show}:{guid}"), 20);
        tx.execute("UPDATE episodes SET video_id=?1 WHERE id=?2 AND video_id IS NULL", params![video, id])?;
    }
    tx.commit()?;
    Ok(conn)
}

pub fn upsert_show(conn: &Connection, s: &Show) -> Result<()> {
    conn.execute(
        "INSERT INTO shows(id,kind,title,author,cover,feed_url,link,description,updated_at,seen_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,CAST(strftime('%s','now') AS INTEGER)*1000)
         ON CONFLICT(id) DO UPDATE SET title=excluded.title, author=excluded.author, cover=COALESCE(excluded.cover, shows.cover),
         link=excluded.link, description=excluded.description, updated_at=excluded.updated_at",
        params![s.id, s.kind, s.title, s.author, s.cover, s.feed_url, s.link, s.description, s.updated_at],
    )?;
    if s.kind != "single" && !s.feed_url.trim().is_empty() {
        let now = now_ms();
        conn.execute(
            "INSERT INTO sync_subs(feed_url, deleted_at, updated_at) VALUES(?1, NULL, ?2)
             ON CONFLICT(feed_url) DO UPDATE SET deleted_at = NULL, updated_at = excluded.updated_at
             WHERE sync_subs.deleted_at IS NOT NULL",
            params![s.feed_url.trim(), now],
        )?;
    }
    Ok(())
}

pub fn upsert_episodes(conn: &mut Connection, eps: &[Episode]) -> Result<()> {
    let tx = conn.transaction()?;
    {
        let mut st = tx.prepare(
            "INSERT INTO episodes(id,show_id,guid,title,published,duration,audio_url,video_id,link,cover,notes,transcript_url,transcript_type,deep)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)
             ON CONFLICT(id) DO UPDATE SET title=excluded.title, published=excluded.published, duration=COALESCE(excluded.duration, episodes.duration),
             audio_url=COALESCE(excluded.audio_url, episodes.audio_url), video_id=COALESCE(excluded.video_id, episodes.video_id), link=excluded.link, cover=COALESCE(excluded.cover, episodes.cover),
             notes=COALESCE(excluded.notes, episodes.notes), transcript_url=excluded.transcript_url, transcript_type=excluded.transcript_type, deep=excluded.deep",
        )?;
        for e in eps {
            st.execute(params![
                e.id, e.show_id, e.guid, e.title, e.published, e.duration, e.audio_url, e.video_id, e.link, e.cover, e.notes,
                e.transcript_url, e.transcript_type, e.deep
            ])?;
        }
    }
    tx.commit()?;
    Ok(())
}

/// Clears cached `video_id` links for a show before storing freshly verified matches.
pub fn clear_show_videos(conn: &Connection, show_id: &str) -> Result<()> {
    conn.execute("UPDATE episodes SET video_id = NULL WHERE show_id = ?1", [show_id])?;
    Ok(())
}

struct UpstreamRow {
    id: String,
    title: String,
    published: Option<i64>,
    progress: f64,
    audio_url: Option<String>,
    duration: Option<f64>,
    video_id: Option<String>,
    cover: Option<String>,
    notes: Option<String>,
}

/// Migrates user state from temporary `upstream:*` episodes to canonical curated episodes once the static site catches up.
pub fn reconcile_upstream_episodes(conn: &mut Connection, show_id: &str, fresh: &[Episode]) -> Result<usize> {
    let canonical: Vec<&Episode> = fresh.iter().filter(|e| !e.guid.starts_with("upstream:")).collect();
    if canonical.is_empty() {
        return Ok(0);
    }
    let upstream_rows: Vec<UpstreamRow> = {
        let mut st = conn.prepare(
            "SELECT id, title, published, progress, audio_url, duration, video_id, cover, notes
             FROM episodes WHERE show_id = ?1 AND guid LIKE 'upstream:%'",
        )?;
        let rows = st.query_map([show_id], |r| {
            Ok(UpstreamRow {
                id: r.get(0)?,
                title: r.get(1)?,
                published: r.get(2)?,
                progress: r.get(3)?,
                audio_url: r.get(4)?,
                duration: r.get(5)?,
                video_id: r.get(6)?,
                cover: r.get(7)?,
                notes: r.get(8)?,
            })
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    if upstream_rows.is_empty() {
        return Ok(0);
    }

    let mut pairs: Vec<(UpstreamRow, &Episode)> = Vec::new();
    for old in upstream_rows {
        if let Some(&new_ep) = canonical
            .iter()
            .find(|new_ep| old.id != new_ep.id && crate::qiaomu::same_episode(&old.title, old.published, &new_ep.title, new_ep.published))
        {
            pairs.push((old, new_ep));
        }
    }
    if pairs.is_empty() {
        return Ok(0);
    }

    let tx = conn.transaction()?;
    let mut remapped: Vec<(String, String)> = Vec::with_capacity(pairs.len());
    for (old, new_ep) in &pairs {
        tx.execute(
            "UPDATE episodes SET
                progress = MAX(progress, ?2),
                audio_url = COALESCE(audio_url, ?3),
                duration = COALESCE(duration, ?4),
                video_id = COALESCE(video_id, ?5),
                cover = COALESCE(cover, ?6),
                notes = COALESCE(notes, ?7)
             WHERE id = ?1",
            params![
                new_ep.id,
                old.progress,
                old.audio_url,
                old.duration,
                old.video_id,
                old.cover,
                old.notes,
            ],
        )?;
        tx.execute("UPDATE OR IGNORE transcripts SET episode_id = ?1 WHERE episode_id = ?2", params![new_ep.id, old.id])?;
        tx.execute("DELETE FROM transcripts WHERE episode_id = ?1", [&old.id])?;
        tx.execute("DELETE FROM blobs WHERE episode_id IN (?1, ?2) AND kind = 'rss-rewrite-id'", params![new_ep.id, old.id])?;
        tx.execute("UPDATE OR IGNORE blobs SET episode_id = ?1 WHERE episode_id = ?2", params![new_ep.id, old.id])?;
        tx.execute("DELETE FROM blobs WHERE episode_id = ?1", [&old.id])?;
        tx.execute("UPDATE OR IGNORE listens SET episode_id = ?1 WHERE episode_id = ?2", params![new_ep.id, old.id])?;
        tx.execute("DELETE FROM listens WHERE episode_id = ?1", [&old.id])?;
        tx.execute("UPDATE OR IGNORE sync_episodes SET episode_id = ?1 WHERE episode_id = ?2", params![new_ep.id, old.id])?;
        tx.execute("DELETE FROM sync_episodes WHERE episode_id = ?1", [&old.id])?;
        tx.execute("UPDATE OR IGNORE sync_blobs SET episode_id = ?1 WHERE episode_id = ?2", params![new_ep.id, old.id])?;
        tx.execute("DELETE FROM sync_blobs WHERE episode_id = ?1", [&old.id])?;
        tx.execute("DELETE FROM episodes WHERE id = ?1", [&old.id])?;
        remapped.push((old.id.clone(), new_ep.id.clone()));
    }

    if let Some(raw) = get_blob(&tx, "_app", "favorites")? {
        if let Ok(mut items) = serde_json::from_str::<Vec<serde_json::Value>>(&raw) {
            let mut changed = false;
            let mut seen = std::collections::HashSet::new();
            let mut out = Vec::with_capacity(items.len());
            for mut item in items.drain(..) {
                if let Some(id) = item.get("id").and_then(|v| v.as_str()).map(str::to_string) {
                    if let Some((_, new_id)) = remapped.iter().find(|(old_id, _)| old_id == &id) {
                        item["id"] = serde_json::Value::String(new_id.clone());
                        changed = true;
                    }
                    let final_id = item.get("id").and_then(|v| v.as_str()).unwrap_or_default().to_string();
                    if !seen.insert(final_id) {
                        changed = true;
                        continue;
                    }
                }
                out.push(item);
            }
            if changed {
                set_blob(&tx, "_app", "favorites", &serde_json::to_string(&out)?)?;
            }
        }
    }

    tx.commit()?;
    Ok(remapped.len())
}

fn show_from(r: &rusqlite::Row) -> rusqlite::Result<Show> {
    Ok(Show {
        id: r.get(0)?, kind: r.get(1)?, title: r.get(2)?, author: r.get(3)?, cover: r.get(4)?, feed_url: r.get(5)?,
        link: r.get(6)?, description: r.get(7)?, updated_at: r.get(8)?, unplayed: r.get(9).unwrap_or(0),
    })
}

const IS_WATCHED_SQL: &str = "(COALESCE(e.watched_override, '') = 'done' OR (e.watched_override IS NULL AND COALESCE(e.duration, 0) > 0 AND (e.progress >= e.duration * 0.95 OR (e.duration > 300.0 AND (e.duration - e.progress) <= 90.0))))";

pub fn list_shows(conn: &Connection) -> Result<Vec<Show>> {
    let sql = format!(
        "SELECT s.id,s.kind,s.title,s.author,s.cover,s.feed_url,s.link,s.description,s.updated_at,
         (SELECT COUNT(*) FROM episodes e WHERE e.show_id=s.id AND e.progress=0 AND NOT {IS_WATCHED_SQL} AND e.published > COALESCE(s.seen_at, 0)) FROM shows s WHERE s.kind != 'single' ORDER BY s.title COLLATE NOCASE"
    );
    let mut st = conn.prepare(&sql)?;
    let rows = st.query_map([], show_from)?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

/// The show was opened now: its new episodes are seen.
pub fn mark_show_seen(conn: &Connection, id: &str) -> Result<()> {
    conn.execute("UPDATE shows SET seen_at=CAST(strftime('%s','now') AS INTEGER)*1000 WHERE id=?1", [id])?;
    Ok(())
}

pub fn get_show(conn: &Connection, id: &str) -> Result<Option<Show>> {
    Ok(conn
        .query_row("SELECT id,kind,title,author,cover,feed_url,link,description,updated_at,0 FROM shows WHERE id=?1", [id], show_from)
        .optional()?)
}

pub fn delete_show(conn: &Connection, id: &str) -> Result<()> {
    let meta: Option<(String, String)> = conn
        .query_row("SELECT kind, feed_url FROM shows WHERE id=?1", [id], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()?;
    conn.execute("DELETE FROM episodes WHERE show_id=?1 AND id NOT IN (SELECT episode_id FROM transcripts)", [id])?;
    conn.execute("DELETE FROM shows WHERE id=?1", [id])?;
    if let Some((kind, feed_url)) = meta {
        if kind != "single" && !feed_url.trim().is_empty() {
            let now = now_ms();
            conn.execute(
                "INSERT OR REPLACE INTO sync_subs(feed_url, deleted_at, updated_at) VALUES(?1, ?2, ?2)",
                params![feed_url.trim(), now],
            )?;
        }
    }
    Ok(())
}

const EPISODE_COLS: &str = "e.id,e.show_id,e.guid,e.title,e.published,e.duration,e.audio_url,e.video_id,e.link,COALESCE(NULLIF(e.cover,''),s.cover),e.notes,e.transcript_url,e.transcript_type,e.progress,
    EXISTS(SELECT 1 FROM transcripts t WHERE t.episode_id=e.id), s.title, e.deep, e.watched_override";

fn episode_from(r: &rusqlite::Row) -> rusqlite::Result<Episode> {
    Ok(Episode {
        id: r.get(0)?, show_id: r.get(1)?, guid: r.get(2)?, title: r.get(3)?, published: r.get(4)?, duration: r.get(5)?,
        audio_url: r.get(6)?, video_id: r.get(7)?, link: r.get(8)?, cover: r.get(9)?, notes: r.get(10)?,
        transcript_url: r.get(11)?, transcript_type: r.get(12)?, progress: r.get(13)?, has_transcript: r.get(14)?, show_title: r.get(15)?,
        deep: r.get(16)?, watched_override: r.get(17)?,
    })
}

pub fn list_episodes(conn: &Connection, show_id: Option<&str>, limit: i64) -> Result<Vec<Episode>> {
    // Notes are large; the list does not need them.
    let sql = format!(
        "SELECT {EPISODE_COLS} FROM episodes e LEFT JOIN shows s ON s.id=e.show_id {} ORDER BY e.published DESC LIMIT ?1",
        if show_id.is_some() { "WHERE e.show_id=?2" } else { "WHERE s.kind != 'single'" }
    );
    let mut st = conn.prepare(&sql)?;
    let map = |r: &rusqlite::Row| episode_from(r).map(|mut e| { e.notes = None; e });
    let rows = match show_id {
        Some(id) => st.query_map(params![limit, id], map)?.collect::<rusqlite::Result<Vec<_>>>()?,
        None => st.query_map(params![limit], map)?.collect::<rusqlite::Result<Vec<_>>>()?,
    };
    Ok(rows)
}

pub fn recent_episodes(conn: &Connection, limit: i64) -> Result<Vec<Episode>> {
    let sql = format!(
        "SELECT {EPISODE_COLS} FROM episodes e LEFT JOIN shows s ON s.id=e.show_id
         WHERE e.progress > 0 OR COALESCE(e.last_played_at, 0) > 0 OR EXISTS(SELECT 1 FROM transcripts t WHERE t.episode_id=e.id) OR s.kind='single'
         ORDER BY COALESCE(e.last_played_at, 0) DESC, e.rowid DESC LIMIT ?1"
    );
    let mut st = conn.prepare(&sql)?;
    let rows = st.query_map(params![limit], |r| episode_from(r).map(|mut e| { e.notes = None; e }))?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

/// GUIDs of a show's episodes that already have something to play (audio or a video).
pub fn guids_with_media(conn: &Connection, show_id: &str) -> Result<std::collections::HashSet<String>> {
    let mut st = conn.prepare("SELECT guid FROM episodes WHERE show_id=?1 AND (audio_url IS NOT NULL OR video_id IS NOT NULL)")?;
    let rows = st.query_map(params![show_id], |r| r.get::<_, String>(0))?.collect::<rusqlite::Result<_>>()?;
    Ok(rows)
}

pub fn get_episode(conn: &Connection, id: &str) -> Result<Option<Episode>> {
    let sql = format!("SELECT {EPISODE_COLS} FROM episodes e LEFT JOIN shows s ON s.id=e.show_id WHERE e.id=?1");
    Ok(conn.query_row(&sql, [id], episode_from).optional()?)
}

pub fn subscribed_youtube_episode(conn: &Connection, video_id: &str) -> Result<Option<Episode>> {
    let sql = format!("SELECT {EPISODE_COLS} FROM episodes e JOIN shows s ON s.id=e.show_id
        WHERE e.video_id=?1 AND s.kind='youtube' ORDER BY s.updated_at DESC, s.id LIMIT 1");
    Ok(conn.query_row(&sql, [video_id], episode_from).optional()?)
}

pub fn set_audio_url(conn: &Connection, id: &str, url: &str) -> Result<()> {
    conn.execute("UPDATE episodes SET audio_url=?2 WHERE id=?1", params![id, url])?;
    Ok(())
}

pub fn set_progress(conn: &Connection, id: &str, seconds: f64) -> Result<()> {
    let s = seconds.max(0.01);
    let now = now_ms();
    let updated = conn.execute(
        "UPDATE episodes SET progress=?2, last_played_at=?3,
           watched_override = CASE WHEN watched_override = 'unseen' AND ?2 > 5.0 THEN NULL ELSE watched_override END
         WHERE id=?1",
        params![id, s, now],
    )?;
    if updated > 0 {
        conn.execute(
            "INSERT INTO sync_episodes(episode_id, progress, watched_override, updated_at) VALUES(?1, ?2, NULL, ?3)
             ON CONFLICT(episode_id) DO UPDATE SET
               progress = excluded.progress,
               watched_override = CASE WHEN sync_episodes.watched_override = 'unseen' AND excluded.progress > 5.0 THEN NULL ELSE sync_episodes.watched_override END,
               updated_at = excluded.updated_at",
            params![id, s, now],
        )?;
    }
    Ok(())
}

/// Sets or clears an explicit watched override ("done" | "unseen" | None). Marking "unseen" also resets progress to 0.
pub fn set_watched(conn: &Connection, id: &str, watched: Option<&str>) -> Result<()> {
    let updated = match watched {
        Some("done") => conn.execute("UPDATE episodes SET watched_override = 'done' WHERE id = ?1", [id])?,
        Some("unseen") => conn.execute("UPDATE episodes SET watched_override = 'unseen', progress = 0 WHERE id = ?1", [id])?,
        _ => conn.execute("UPDATE episodes SET watched_override = NULL WHERE id = ?1", [id])?,
    };
    if updated > 0 {
        if let Some((progress, watched_cur)) = conn
            .query_row("SELECT progress, watched_override FROM episodes WHERE id=?1", [id], |r| {
                Ok((r.get::<_, f64>(0)?, r.get::<_, Option<String>>(1)?))
            })
            .optional()?
        {
            conn.execute(
                "INSERT OR REPLACE INTO sync_episodes(episode_id, progress, watched_override, updated_at) VALUES(?1, ?2, ?3, ?4)",
                params![id, progress, watched_cur, now_ms()],
            )?;
        }
    }
    Ok(())
}

/// Marks every unwatched episode of a show as watched ("done"); returns how many changed.
pub fn mark_show_watched(conn: &Connection, show_id: &str) -> Result<usize> {
    let select_sql = format!("SELECT e.id, e.progress FROM episodes e WHERE e.show_id = ?1 AND NOT {IS_WATCHED_SQL}");
    let affected: Vec<(String, f64)> = {
        let mut st = conn.prepare(&select_sql)?;
        let rows = st.query_map([show_id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, f64>(1)?)))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    let sql = format!("UPDATE episodes SET watched_override = 'done' WHERE show_id = ?1 AND NOT {IS_WATCHED_SQL}");
    let sql = sql.replace("e.", "");
    let changed = conn.execute(&sql, [show_id])?;
    if !affected.is_empty() {
        let now = now_ms();
        let mut st = conn.prepare(
            "INSERT OR REPLACE INTO sync_episodes(episode_id, progress, watched_override, updated_at) VALUES(?1, ?2, 'done', ?3)",
        )?;
        for (id, progress) in affected {
            st.execute(params![id, progress, now])?;
        }
    }
    Ok(changed)
}

pub fn save_transcript(conn: &Connection, t: &Transcript) -> Result<()> {
    conn.execute(
        "INSERT OR REPLACE INTO transcripts(episode_id,source,language,segments,created_at) VALUES(?1,?2,?3,?4,?5)",
        params![t.episode_id, t.source, t.language, serde_json::to_string(&t.segments)?, now_ms()],
    )?;
    // A new transcript invalidates segment-aligned translations, while keeping synced guides,
    // deep-reads, highlights, quotes, chapters, Q&A, and episode metadata intact.
    conn.execute(
        "DELETE FROM blobs WHERE episode_id=?1 AND kind IN ('zh', 'zh-engine', 'zh-tier', 'zh-model', 'zh-prompt-v')",
        [&t.episode_id],
    )?;
    conn.execute(
        "DELETE FROM sync_blobs WHERE episode_id=?1 AND kind = 'zh'",
        [&t.episode_id],
    )?;
    Ok(())
}

pub fn get_transcript(conn: &Connection, id: &str) -> Result<Option<Transcript>> {
    let row: Option<(String, String, String)> = conn
        .query_row("SELECT source,language,segments FROM transcripts WHERE episode_id=?1", [id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .optional()?;
    Ok(match row {
        Some((source, language, segs)) => Some(Transcript { episode_id: id.to_string(), source, language, segments: serde_json::from_str(&segs)? }),
        None => None,
    })
}

pub fn get_blob(conn: &Connection, id: &str, kind: &str) -> Result<Option<String>> {
    Ok(conn.query_row("SELECT data FROM blobs WHERE episode_id=?1 AND kind=?2", [id, kind], |r| r.get(0)).optional()?)
}

pub fn is_synced_blob(episode_id: &str, kind: &str) -> bool {
    if episode_id == "_app" {
        return matches!(kind, "favorites" | "notes");
    }
    if matches!(episode_id, "_sync" | "learn" | "stats") {
        return false;
    }
    matches!(
        kind,
        "summary"
            | "summary-from"
            | "summary-model"
            | "summary-lang"
            | "deep-read"
            | "article"
            | "article-from"
            | "article-lang"
            | "article-model"
            | "chat"
            | "chat-archive"
            | "highlights"
            | "ai-quotes"
            | "ai-chapters"
            | "chapters-from"
            | "notes-zh"
    )
}

pub fn set_blob(conn: &Connection, id: &str, kind: &str, data: &str) -> Result<()> {
    conn.execute("INSERT OR REPLACE INTO blobs(episode_id,kind,data) VALUES(?1,?2,?3)", params![id, kind, data])?;
    if is_synced_blob(id, kind) || (kind == "zh" && !matches!(id, "_app" | "_sync" | "learn" | "stats")) {
        conn.execute(
            "INSERT OR REPLACE INTO sync_blobs(episode_id,kind,updated_at) VALUES(?1,?2,?3)",
            params![id, kind, now_ms()],
        )?;
    }
    Ok(())
}

pub fn get_setting(conn: &Connection, key: &str) -> Result<Option<String>> {
    Ok(conn.query_row("SELECT value FROM settings WHERE key=?1", [key], |r| r.get(0)).optional()?)
}

pub fn set_setting(conn: &Connection, key: &str, value: &str) -> Result<()> {
    conn.execute("INSERT OR REPLACE INTO settings(key,value) VALUES(?1,?2)", params![key, value])?;
    Ok(())
}

pub fn tr_get(conn: &Connection, key: &str) -> Result<Option<String>> {
    Ok(conn.query_row("SELECT value FROM tr_cache WHERE key=?1", [key], |r| r.get(0)).optional()?)
}

pub fn tr_put(conn: &Connection, key: &str, value: &str) -> Result<()> {
    conn.execute("INSERT OR REPLACE INTO tr_cache(key,value) VALUES(?1,?2)", params![key, value])?;
    Ok(())
}

/// Adds listening time to today's row for this hour (local time).
pub fn log_listen(conn: &Connection, episode_id: &str, show_id: &str, seconds: f64, translated: bool) -> Result<()> {
    let now = chrono::Local::now();
    conn.execute(
        "INSERT INTO listens(day,hour,episode_id,show_id,seconds,translated) VALUES(?1,?2,?3,?4,?5,?6)
         ON CONFLICT(day,hour,episode_id) DO UPDATE SET seconds = seconds + excluded.seconds, translated = MAX(translated, excluded.translated)",
        params![now.format("%Y-%m-%d").to_string(), now.format("%H").to_string().parse::<i64>().unwrap_or(0), episode_id, show_id, seconds.clamp(0.0, 120.0), translated as i64],
    )?;
    Ok(())
}

/// Every listening row since a day (YYYY-MM-DD), with the episode's show and kind for grouping.
pub fn listens_since(conn: &Connection, since: &str) -> Result<Vec<serde_json::Value>> {
    let mut st = conn.prepare(
        "SELECT l.day, l.hour, l.episode_id, l.show_id, l.seconds, l.translated, COALESCE(s.title,''), COALESCE(s.kind,''), COALESCE(s.cover,''), COALESCE(e.title,''), COALESCE(e.video_id,''),
                COALESCE(e.duration,0), COALESCE(e.progress,0), COALESCE(e.published,0)
         FROM listens l LEFT JOIN shows s ON s.id = l.show_id LEFT JOIN episodes e ON e.id = l.episode_id WHERE l.day >= ?1 ORDER BY l.day")?;
    let rows = st.query_map([since], |r| Ok(serde_json::json!({
        "day": r.get::<_, String>(0)?, "hour": r.get::<_, i64>(1)?, "episodeId": r.get::<_, String>(2)?, "showId": r.get::<_, String>(3)?,
        "seconds": r.get::<_, f64>(4)?, "translated": r.get::<_, i64>(5)? == 1, "showTitle": r.get::<_, String>(6)?, "kind": r.get::<_, String>(7)?,
        "cover": r.get::<_, String>(8)?, "episodeTitle": r.get::<_, String>(9)?, "video": !r.get::<_, String>(10)?.is_empty(),
        "duration": r.get::<_, f64>(11)?, "progress": r.get::<_, f64>(12)?, "published": r.get::<_, i64>(13)?,
    })))?;
    Ok(rows.collect::<std::result::Result<_, _>>()?)
}

#[derive(Clone, Debug)]
pub struct SyncSubLedger {
    pub feed_url: String,
    pub deleted_at: Option<i64>,
    pub updated_at: i64,
}

#[derive(Clone, Debug)]
pub struct SyncEpLedger {
    pub episode_id: String,
    pub progress: f64,
    pub watched_override: Option<String>,
    pub updated_at: i64,
}

#[derive(Clone, Debug)]
pub struct SyncBlobRow {
    pub episode_id: String,
    pub kind: String,
    pub data: String,
    pub updated_at: i64,
}

pub fn list_sync_subs(conn: &Connection) -> Result<Vec<SyncSubLedger>> {
    let mut st = conn.prepare("SELECT feed_url, deleted_at, updated_at FROM sync_subs")?;
    let rows = st.query_map([], |r| {
        Ok(SyncSubLedger {
            feed_url: r.get(0)?,
            deleted_at: r.get(1)?,
            updated_at: r.get(2)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

pub fn upsert_sync_sub_raw(conn: &Connection, feed_url: &str, deleted_at: Option<i64>, updated_at: i64) -> Result<()> {
    conn.execute(
        "INSERT OR REPLACE INTO sync_subs(feed_url, deleted_at, updated_at) VALUES(?1, ?2, ?3)",
        params![feed_url.trim(), deleted_at, updated_at],
    )?;
    Ok(())
}

pub fn prune_sync_sub_tombstones(conn: &Connection, cutoff_ms: i64) -> Result<usize> {
    Ok(conn.execute(
        "DELETE FROM sync_subs WHERE deleted_at IS NOT NULL AND deleted_at < ?1",
        params![cutoff_ms],
    )?)
}

#[derive(Clone, Debug)]
pub struct SyncKeyLedger {
    pub account: String,
    pub deleted_at: Option<i64>,
    pub updated_at: i64,
}

pub fn list_sync_keys(conn: &Connection) -> Result<Vec<SyncKeyLedger>> {
    let mut st = conn.prepare("SELECT account, deleted_at, updated_at FROM sync_keys")?;
    let rows = st.query_map([], |r| {
        Ok(SyncKeyLedger {
            account: r.get(0)?,
            deleted_at: r.get(1)?,
            updated_at: r.get(2)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

pub fn upsert_sync_key(conn: &Connection, account: &str, deleted_at: Option<i64>, updated_at: i64) -> Result<()> {
    conn.execute(
        "INSERT OR REPLACE INTO sync_keys(account, deleted_at, updated_at) VALUES(?1, ?2, ?3)",
        params![account.trim(), deleted_at, updated_at],
    )?;
    Ok(())
}

pub fn prune_sync_key_tombstones(conn: &Connection, cutoff_ms: i64) -> Result<usize> {
    Ok(conn.execute(
        "DELETE FROM sync_keys WHERE deleted_at IS NOT NULL AND deleted_at < ?1",
        params![cutoff_ms],
    )?)
}

pub fn list_sync_episodes(conn: &Connection) -> Result<Vec<SyncEpLedger>> {
    let mut st = conn.prepare(
        "SELECT episode_id, progress, watched_override, updated_at FROM sync_episodes
         UNION ALL
         SELECT e.id, e.progress, NULL, 1
         FROM episodes e
         WHERE e.progress > 0
           AND NOT EXISTS (SELECT 1 FROM sync_episodes s WHERE s.episode_id = e.id)",
    )?;
    let rows = st.query_map([], |r| {
        Ok(SyncEpLedger {
            episode_id: r.get(0)?,
            progress: r.get(1)?,
            watched_override: r.get(2)?,
            updated_at: r.get(3)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

pub fn apply_sync_episode_raw(
    conn: &Connection,
    episode_id: &str,
    progress: f64,
    watched_override: Option<&str>,
    updated_at: i64,
) -> Result<()> {
    let p = progress.max(0.0);
    conn.execute(
        "UPDATE episodes SET progress=?2, watched_override=?3, last_played_at=MAX(COALESCE(last_played_at, 0), ?4) WHERE id=?1",
        params![episode_id, p, watched_override, updated_at],
    )?;
    conn.execute(
        "INSERT OR REPLACE INTO sync_episodes(episode_id, progress, watched_override, updated_at) VALUES(?1, ?2, ?3, ?4)",
        params![episode_id, p, watched_override, updated_at],
    )?;
    Ok(())
}

pub fn delete_show_with_tombstone(conn: &Connection, id: &str, feed_url: &str, deleted_at: i64) -> Result<()> {
    delete_show(conn, id)?;
    upsert_sync_sub_raw(conn, feed_url, Some(deleted_at), deleted_at)?;
    Ok(())
}

pub fn list_synced_blobs(conn: &Connection) -> Result<Vec<SyncBlobRow>> {
    let mut st = conn.prepare(
        "SELECT b.episode_id, b.kind, b.data, COALESCE(s.updated_at, 1)
         FROM blobs b
         LEFT JOIN sync_blobs s ON s.episode_id = b.episode_id AND s.kind = b.kind
         WHERE b.kind IN ('summary','summary-from','summary-model','summary-lang','deep-read','article','article-from','article-lang','article-model','chat','chat-archive','highlights','ai-quotes','ai-chapters','chapters-from','notes-zh','favorites','notes')
           AND b.data != ''",
    )?;
    let rows = st.query_map([], |r| {
        Ok(SyncBlobRow {
            episode_id: r.get(0)?,
            kind: r.get(1)?,
            data: r.get(2)?,
            updated_at: r.get(3)?,
        })
    })?;
    Ok(rows
        .collect::<rusqlite::Result<Vec<_>>>()?
        .into_iter()
        .filter(|row| is_synced_blob(&row.episode_id, &row.kind))
        .collect())
}

#[derive(Clone, Debug)]
pub struct SyncTranscriptRow {
    pub episode_id: String,
    pub source: String,
    pub language: String,
    pub segments_json: String,
    pub created_at: i64,
}

pub fn list_transcripts_for_sync(conn: &Connection) -> Result<Vec<SyncTranscriptRow>> {
    let mut st = conn.prepare(
        "SELECT episode_id, source, language, segments, created_at FROM transcripts WHERE segments != '[]'",
    )?;
    let rows = st.query_map([], |r| {
        Ok(SyncTranscriptRow {
            episode_id: r.get(0)?,
            source: r.get(1)?,
            language: r.get(2)?,
            segments_json: r.get(3)?,
            created_at: r.get(4)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

pub fn get_blob_with_ts(conn: &Connection, id: &str, kind: &str) -> Result<Option<(String, i64)>> {
    Ok(conn
        .query_row(
            "SELECT b.data, COALESCE(s.updated_at, 0)
             FROM blobs b
             LEFT JOIN sync_blobs s ON s.episode_id = b.episode_id AND s.kind = b.kind
             WHERE b.episode_id = ?1 AND b.kind = ?2",
            params![id, kind],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?)
}

pub fn apply_sync_transcript_raw(
    conn: &Connection,
    episode_id: &str,
    source: &str,
    language: &str,
    segments_json: &str,
    updated_at: i64,
    zh_json: Option<&str>,
    zh_engine: Option<&str>,
    zh_tier: Option<&str>,
    zh_model: Option<&str>,
    zh_prompt_v: Option<&str>,
    asr_meta: Option<&str>,
) -> Result<()> {
    let prev_segments: Option<String> = conn
        .query_row("SELECT segments FROM transcripts WHERE episode_id=?1", [episode_id], |r| r.get(0))
        .optional()?;
    conn.execute(
        "INSERT OR REPLACE INTO transcripts(episode_id,source,language,segments,created_at) VALUES(?1,?2,?3,?4,?5)",
        params![episode_id, source, language, segments_json, updated_at.max(1)],
    )?;
    if let Some(zh) = zh_json {
        conn.execute(
            "INSERT OR REPLACE INTO blobs(episode_id,kind,data) VALUES(?1,'zh',?2)",
            params![episode_id, zh],
        )?;
        conn.execute(
            "INSERT OR REPLACE INTO sync_blobs(episode_id,kind,updated_at) VALUES(?1,'zh',?2)",
            params![episode_id, updated_at.max(1)],
        )?;
        for (kind, val) in [
            ("zh-engine", zh_engine),
            ("zh-tier", zh_tier),
            ("zh-model", zh_model),
            ("zh-prompt-v", zh_prompt_v),
        ] {
            if let Some(v) = val.filter(|s| !s.is_empty()) {
                conn.execute(
                    "INSERT OR REPLACE INTO blobs(episode_id,kind,data) VALUES(?1,?2,?3)",
                    params![episode_id, kind, v],
                )?;
            } else {
                conn.execute("DELETE FROM blobs WHERE episode_id=?1 AND kind=?2", params![episode_id, kind])?;
            }
        }
    } else if prev_segments.as_deref() != Some(segments_json) {
        conn.execute(
            "DELETE FROM blobs WHERE episode_id=?1 AND kind IN ('zh','zh-engine','zh-tier','zh-model','zh-prompt-v')",
            [episode_id],
        )?;
        conn.execute("DELETE FROM sync_blobs WHERE episode_id=?1 AND kind='zh'", [episode_id])?;
    }
    if let Some(meta) = asr_meta.filter(|s| !s.is_empty()) {
        conn.execute(
            "INSERT OR REPLACE INTO blobs(episode_id,kind,data) VALUES(?1,'asr-meta',?2)",
            params![episode_id, meta],
        )?;
    }
    Ok(())
}

pub fn apply_sync_blob_raw(
    conn: &Connection,
    episode_id: &str,
    kind: &str,
    data: &str,
    updated_at: i64,
) -> Result<()> {
    conn.execute(
        "INSERT OR REPLACE INTO blobs(episode_id,kind,data) VALUES(?1,?2,?3)",
        params![episode_id, kind, data],
    )?;
    conn.execute(
        "INSERT OR REPLACE INTO sync_blobs(episode_id,kind,updated_at) VALUES(?1,?2,?3)",
        params![episode_id, kind, updated_at],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn red_dot_counts_only_episodes_since_the_show_was_opened() {
        let path = std::env::temp_dir().join(format!("subcast-seen-{}.sqlite", uuid::Uuid::new_v4()));
        let mut db = open(&path).unwrap();
        let show = Show { id: "s".into(), kind: "podcast".into(), title: "S".into(), feed_url: "https://x/feed".into(), ..Default::default() };
        upsert_show(&db, &show).unwrap();
        let now = chrono::Utc::now().timestamp_millis();
        let ep = |id: &str, at: i64| Episode { id: id.into(), show_id: "s".into(), guid: id.into(), title: id.into(), published: Some(at), ..Default::default() };
        // The back catalogue from subscribing doesn't count; a later episode does.
        upsert_episodes(&mut db, &[ep("old", now - 86_400_000), ep("new", now + 60_000)]).unwrap();
        assert_eq!(list_shows(&db).unwrap()[0].unplayed, 1);
        // Re-subscribing (an upsert) keeps the seen time; opening the show clears the dot.
        upsert_show(&db, &show).unwrap();
        assert_eq!(list_shows(&db).unwrap()[0].unplayed, 1);
        db.execute("UPDATE shows SET seen_at=?1", [now + 120_000]).unwrap();
        assert_eq!(list_shows(&db).unwrap()[0].unplayed, 0);
        mark_show_seen(&db, "s").unwrap();
        drop(db);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn restores_missing_curated_video_without_overwriting_progress_or_newer_links() {
        let temp = std::env::temp_dir().join(format!("subcast-old-media-{}.sqlite", uuid::Uuid::new_v4()));
        let mut db = open(&temp).unwrap();
        let id = "413bc7dcf46f46b2b14b";
        let ep = Episode { id: id.into(), ..Default::default() };
        upsert_episodes(&mut db, &[ep]).unwrap();
        set_progress(&db, id, 123.0).unwrap();
        drop(db);
        let db = open(&temp).unwrap();
        let ep = get_episode(&db, id).unwrap().unwrap();
        assert_eq!(ep.video_id.as_deref(), Some("tBMlXQIrYK4"));
        assert_eq!(ep.progress, 123.0);
        db.execute("UPDATE episodes SET video_id='newer' WHERE id=?1", [id]).unwrap();
        drop(db);
        let db = open(&temp).unwrap();
        assert_eq!(get_episode(&db, id).unwrap().unwrap().video_id.as_deref(), Some("newer"));
        drop(db);
        std::fs::remove_file(temp).unwrap();
    }

    #[test]
    fn deep_column_migrates_and_round_trips() {
        let path = std::env::temp_dir().join(format!("subcast-db-test-{}.sqlite", std::process::id()));
        let _ = std::fs::remove_file(&path);
        {
            // A database from before the deep column existed.
            let old = Connection::open(&path).unwrap();
            old.execute_batch(
                "CREATE TABLE episodes(id TEXT PRIMARY KEY, show_id TEXT NOT NULL, guid TEXT NOT NULL, title TEXT NOT NULL,
                 published INTEGER, duration REAL, audio_url TEXT, video_id TEXT, link TEXT, cover TEXT, notes TEXT,
                 transcript_url TEXT, transcript_type TEXT, progress REAL NOT NULL DEFAULT 0);
                 INSERT INTO episodes(id,show_id,guid,title,transcript_type) VALUES('a','s','g','A','qiaomu'),('b','s','h','B',NULL);",
            ).unwrap();
        }
        let mut conn = open(&path).unwrap();
        assert!(get_episode(&conn, "a").unwrap().unwrap().deep);
        assert!(!get_episode(&conn, "b").unwrap().unwrap().deep);
        // Reopening must not try to add the column again.
        drop(conn);
        conn = open(&path).unwrap();
        let mut ep = get_episode(&conn, "b").unwrap().unwrap();
        ep.deep = true;
        ep.video_id = Some("video-from-refresh".into());
        upsert_episodes(&mut conn, std::slice::from_ref(&ep)).unwrap();
        assert!(get_episode(&conn, "b").unwrap().unwrap().deep);
        assert_eq!(get_episode(&conn, "b").unwrap().unwrap().video_id, ep.video_id);
        ep.deep = false;
        upsert_episodes(&mut conn, std::slice::from_ref(&ep)).unwrap();
        assert!(!get_episode(&conn, "b").unwrap().unwrap().deep);
        drop(conn);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn reconcile_upstream_migrates_state_and_removes_duplicate() {
        let mut conn = open(Path::new(":memory:")).unwrap();
        let show = Show {
            id: "sh".into(),
            kind: "qiaomu".into(),
            title: "知行小酒馆".into(),
            feed_url: "https://zhixing.qiaomu.ai/".into(),
            ..Default::default()
        };
        upsert_show(&conn, &show).unwrap();

        let old_ep = Episode {
            id: "ep_up".into(),
            show_id: "sh".into(),
            guid: "upstream:xyz-260".into(),
            title: "E260 对话美术史家巫鸿：我们以为熟悉的世界，还有多少没被看见？".into(),
            published: Some(1_795_800_000_000),
            duration: Some(3600.0),
            audio_url: Some("https://cdn.example/260.mp3".into()),
            ..Default::default()
        };
        let unmatched_ep = Episode {
            id: "ep_up_261".into(),
            show_id: "sh".into(),
            guid: "upstream:xyz-261".into(),
            title: "E261 尚未出精读的新节目".into(),
            published: Some(1_795_900_000_000),
            audio_url: Some("https://cdn.example/261.mp3".into()),
            ..Default::default()
        };
        upsert_episodes(&mut conn, &[old_ep.clone(), unmatched_ep.clone()]).unwrap();
        set_progress(&conn, "ep_up", 420.0).unwrap();
        save_transcript(
            &conn,
            &Transcript {
                episode_id: "ep_up".into(),
                source: "asr".into(),
                language: "zh".into(),
                segments: vec![Segment { start: 0.0, end: 2.0, text: "hello".into(), words: None, speaker: None }],
            },
        )
        .unwrap();
        set_blob(&conn, "ep_up", "summary", "AI summary").unwrap();
        set_blob(&conn, "ep_up", "rss-rewrite-id", "entry-260").unwrap();
        conn.execute(
            "INSERT INTO listens(day, hour, episode_id, show_id, seconds) VALUES('2026-11-28', 10, 'ep_up', 'sh', 120.0)",
            [],
        )
        .unwrap();
        set_blob(
            &conn,
            "_app",
            "favorites",
            r#"[{"id":"ep_up","at":123},{"id":"other","at":456}]"#,
        )
        .unwrap();

        let new_ep = Episode {
            id: "ep_static".into(),
            show_id: "sh".into(),
            guid: "e260-wuhong".into(),
            title: "对话美术史家巫鸿：我们以为熟悉的世界，还有多少没被看见？".into(),
            published: Some(1_795_800_000_000),
            deep: true,
            transcript_type: Some("qiaomu".into()),
            link: Some("https://zhixing.qiaomu.ai/ep/e260-wuhong/".into()),
            ..Default::default()
        };
        upsert_episodes(&mut conn, std::slice::from_ref(&new_ep)).unwrap();
        let count = reconcile_upstream_episodes(&mut conn, "sh", std::slice::from_ref(&new_ep)).unwrap();
        assert_eq!(count, 1);

        assert!(get_episode(&conn, "ep_up").unwrap().is_none());
        assert!(get_episode(&conn, "ep_up_261").unwrap().is_some());

        let migrated = get_episode(&conn, "ep_static").unwrap().unwrap();
        assert_eq!(migrated.progress, 420.0);
        assert_eq!(migrated.audio_url.as_deref(), Some("https://cdn.example/260.mp3"));
        assert_eq!(migrated.duration, Some(3600.0));
        assert!(migrated.deep);
        assert!(get_transcript(&conn, "ep_static").unwrap().is_some());
        assert_eq!(get_blob(&conn, "ep_static", "summary").unwrap().as_deref(), Some("AI summary"));
        assert_eq!(get_blob(&conn, "ep_static", "rss-rewrite-id").unwrap(), None);

        let listen_ep: String = conn
            .query_row("SELECT episode_id FROM listens WHERE day='2026-11-28' AND hour=10", [], |r| r.get(0))
            .unwrap();
        assert_eq!(listen_ep, "ep_static");

        let sync_ep_progress: f64 = conn
            .query_row("SELECT progress FROM sync_episodes WHERE episode_id='ep_static'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(sync_ep_progress, 420.0);

        let favs = get_blob(&conn, "_app", "favorites").unwrap().unwrap();
        assert!(favs.contains("ep_static") && !favs.contains("ep_up"), "{favs}");
    }

    #[test]
    fn watched_override_and_recent_ordering() {
        let mut conn = open(Path::new(":memory:")).unwrap();
        let show = Show { id: "s1".into(), kind: "podcast".into(), title: "S1".into(), feed_url: "https://x/rss".into(), ..Default::default() };
        upsert_show(&conn, &show).unwrap();
        let now = now_ms();
        conn.execute("UPDATE shows SET seen_at = ?1 WHERE id = 's1'", [now - 10_000]).unwrap();
        let e1 = Episode { id: "e1".into(), show_id: "s1".into(), guid: "g1".into(), title: "One".into(), published: Some(now), duration: Some(1000.0), ..Default::default() };
        let e2 = Episode { id: "e2".into(), show_id: "s1".into(), guid: "g2".into(), title: "Two".into(), published: Some(now + 1000), duration: Some(1000.0), ..Default::default() };
        upsert_episodes(&mut conn, &[e1, e2]).unwrap();
        assert_eq!(list_shows(&conn).unwrap()[0].unplayed, 2);

        set_progress(&conn, "e2", 100.0).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(5));
        set_progress(&conn, "e1", 50.0).unwrap();
        let rec = recent_episodes(&conn, 10).unwrap();
        assert_eq!(rec[0].id, "e1");
        assert_eq!(rec[1].id, "e2");

        set_watched(&conn, "e1", Some("done")).unwrap();
        assert_eq!(get_episode(&conn, "e1").unwrap().unwrap().watched_override.as_deref(), Some("done"));
        set_watched(&conn, "e1", Some("unseen")).unwrap();
        let e1_unseen = get_episode(&conn, "e1").unwrap().unwrap();
        assert_eq!(e1_unseen.watched_override.as_deref(), Some("unseen"));
        assert_eq!(e1_unseen.progress, 0.0);

        assert_eq!(mark_show_watched(&conn, "s1").unwrap(), 2);
        assert_eq!(list_shows(&conn).unwrap()[0].unplayed, 0);
    }

    #[test]
    fn save_transcript_keeps_synced_reading_blobs() {
        let mut conn = open(Path::new(":memory:")).unwrap();
        let show = Show { id: "s1".into(), kind: "podcast".into(), title: "S1".into(), feed_url: "https://x/rss".into(), ..Default::default() };
        upsert_show(&conn, &show).unwrap();
        upsert_episodes(&mut conn, &[Episode { id: "e1".into(), show_id: "s1".into(), guid: "g1".into(), title: "Ep".into(), ..Default::default() }]).unwrap();
        for (k, v) in [
            ("summary", "guide"),
            ("article", "deep article"),
            ("deep-read", "<p>deep</p>"),
            ("highlights", "[]"),
            ("ai-quotes", "[]"),
            ("ai-chapters", "[]"),
            ("notes-zh", "[]"),
            ("zh", r#"["你好"]"#),
            ("zh-engine", "llm"),
            ("zh-tier", "refined"),
        ] {
            set_blob(&conn, "e1", k, v).unwrap();
        }
        save_transcript(
            &conn,
            &Transcript {
                episode_id: "e1".into(),
                source: "qwen3".into(),
                language: "en".into(),
                segments: vec![Segment { start: 0.0, end: 1.0, text: "Hello".into(), words: None, speaker: None }],
            },
        )
        .unwrap();
        assert_eq!(get_blob(&conn, "e1", "zh").unwrap(), None);
        assert_eq!(get_blob(&conn, "e1", "zh-engine").unwrap(), None);
        assert_eq!(get_blob(&conn, "e1", "zh-tier").unwrap(), None);
        assert_eq!(get_blob(&conn, "e1", "summary").unwrap().as_deref(), Some("guide"));
        assert_eq!(get_blob(&conn, "e1", "article").unwrap().as_deref(), Some("deep article"));
        assert_eq!(get_blob(&conn, "e1", "deep-read").unwrap().as_deref(), Some("<p>deep</p>"));
        assert_eq!(get_blob(&conn, "e1", "ai-quotes").unwrap().as_deref(), Some("[]"));
        assert_eq!(get_blob(&conn, "e1", "ai-chapters").unwrap().as_deref(), Some("[]"));
    }
}
