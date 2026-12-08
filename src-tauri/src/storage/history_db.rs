use std::path::Path;
use std::sync::Mutex;

use chrono::Utc;
use rusqlite::{params, Connection};

use crate::error::AppResult;
use crate::models::HistoryEntry;

pub struct HistoryDb {
    conn: Mutex<Connection>,
}

impl HistoryDb {
    pub fn new(db_path: &Path) -> AppResult<Self> {
        let conn = Connection::open(db_path)?;
        conn.execute_batch(
            "
            PRAGMA journal_mode = WAL;
            CREATE TABLE IF NOT EXISTS command_history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id TEXT,
                session_name TEXT NOT NULL,
                command TEXT NOT NULL,
                executed_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_history_session ON command_history(session_id);
            CREATE INDEX IF NOT EXISTS idx_history_executed_at ON command_history(executed_at DESC);
            ",
        )?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    pub fn add_entry(
        &self,
        session_id: Option<&str>,
        session_name: &str,
        command: &str,
    ) -> AppResult<HistoryEntry> {
        let trimmed = command.trim();
        let executed_at = Utc::now().to_rfc3339();
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO command_history (session_id, session_name, command, executed_at) VALUES (?1, ?2, ?3, ?4)",
            params![session_id, session_name, trimmed, executed_at],
        )?;
        let id = conn.last_insert_rowid();
        Ok(HistoryEntry {
            id,
            session_id: session_id.map(|s| s.to_string()),
            session_name: session_name.to_string(),
            command: trimmed.to_string(),
            executed_at,
        })
    }

    pub fn search(
        &self,
        session_id: Option<&str>,
        query: Option<&str>,
        limit: usize,
    ) -> AppResult<Vec<HistoryEntry>> {
        let conn = self.conn.lock().unwrap();
        let limit_i64 = limit.min(500) as i64;
        let like_pattern = query
            .map(|q| q.trim())
            .filter(|q| !q.is_empty())
            .map(|q| format!("%{}%", q));

        let mut results = Vec::new();
        match (session_id, like_pattern) {
            (Some(sid), Some(pat)) => {
                let mut stmt = conn.prepare(
                    "SELECT id, session_id, session_name, command, executed_at
                     FROM command_history
                     WHERE session_id = ?1 AND command LIKE ?2
                     ORDER BY id DESC LIMIT ?3",
                )?;
                let rows = stmt.query_map(params![sid, pat, limit_i64], map_row)?;
                for row in rows {
                    results.push(row?);
                }
            }
            (Some(sid), None) => {
                let mut stmt = conn.prepare(
                    "SELECT id, session_id, session_name, command, executed_at
                     FROM command_history
                     WHERE session_id = ?1
                     ORDER BY id DESC LIMIT ?2",
                )?;
                let rows = stmt.query_map(params![sid, limit_i64], map_row)?;
                for row in rows {
                    results.push(row?);
                }
            }
            (None, Some(pat)) => {
                let mut stmt = conn.prepare(
                    "SELECT id, session_id, session_name, command, executed_at
                     FROM command_history
                     WHERE command LIKE ?1 OR session_name LIKE ?1
                     ORDER BY id DESC LIMIT ?2",
                )?;
                let rows = stmt.query_map(params![pat, limit_i64], map_row)?;
                for row in rows {
                    results.push(row?);
                }
            }
            (None, None) => {
                let mut stmt = conn.prepare(
                    "SELECT id, session_id, session_name, command, executed_at
                     FROM command_history
                     ORDER BY id DESC LIMIT ?1",
                )?;
                let rows = stmt.query_map(params![limit_i64], map_row)?;
                for row in rows {
                    results.push(row?);
                }
            }
        }
        Ok(results)
    }

    pub fn delete_entry(&self, id: i64) -> AppResult<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM command_history WHERE id = ?1", params![id])?;
        Ok(())
    }

    pub fn clear(&self, session_id: Option<&str>) -> AppResult<()> {
        let conn = self.conn.lock().unwrap();
        if let Some(sid) = session_id {
            conn.execute(
                "DELETE FROM command_history WHERE session_id = ?1",
                params![sid],
            )?;
        } else {
            conn.execute("DELETE FROM command_history", [])?;
        }
        Ok(())
    }
}

fn map_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<HistoryEntry> {
    Ok(HistoryEntry {
        id: row.get(0)?,
        session_id: row.get(1)?,
        session_name: row.get(2)?,
        command: row.get(3)?,
        executed_at: row.get(4)?,
    })
}
