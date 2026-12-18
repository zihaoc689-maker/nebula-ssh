use std::fs;
use std::path::{Path, PathBuf};
use std::sync::RwLock;

use serde::{de::DeserializeOwned, Serialize};

use crate::error::AppResult;
use crate::models::{
    AppSettings, DbConnection, DbGroup, KnownHostEntry, Session, SessionGroup, Snippet,
};

#[derive(Debug, Default, Serialize, Deserialize)]
struct SessionsFile {
    #[serde(default)]
    groups: Vec<SessionGroup>,
    #[serde(default)]
    sessions: Vec<Session>,
}

use serde::Deserialize;

pub struct JsonStore {
    base_dir: PathBuf,
    sessions_lock: RwLock<()>,
    snippets_lock: RwLock<()>,
    settings_lock: RwLock<()>,
    hosts_lock: RwLock<()>,
    dbs_lock: RwLock<()>,
}

impl JsonStore {
    pub fn new(base_dir: PathBuf) -> AppResult<Self> {
        fs::create_dir_all(&base_dir)?;
        Ok(Self {
            base_dir,
            sessions_lock: RwLock::new(()),
            snippets_lock: RwLock::new(()),
            settings_lock: RwLock::new(()),
            hosts_lock: RwLock::new(()),
            dbs_lock: RwLock::new(()),
        })
    }

    pub fn base_dir(&self) -> &Path {
        &self.base_dir
    }

    fn read_json<T: DeserializeOwned + Default>(&self, filename: &str) -> AppResult<T> {
        let path = self.base_dir.join(filename);
        if !path.exists() {
            return Ok(T::default());
        }
        let content = fs::read_to_string(&path)?;
        if content.trim().is_empty() {
            return Ok(T::default());
        }
        Ok(serde_json::from_str(&content)?)
    }

    fn write_json_atomic<T: Serialize>(&self, filename: &str, data: &T) -> AppResult<()> {
        let path = self.base_dir.join(filename);
        let tmp_path = self.base_dir.join(format!("{}.tmp", filename));
        let json = serde_json::to_string_pretty(data)?;
        fs::write(&tmp_path, json)?;
        fs::rename(&tmp_path, &path)?;
        Ok(())
    }

    // ---- Sessions & Groups ----

    pub fn load_sessions_and_groups(&self) -> AppResult<(Vec<SessionGroup>, Vec<Session>)> {
        let _guard = self.sessions_lock.read().unwrap();
        let file: SessionsFile = self.read_json("sessions.json")?;
        Ok((file.groups, file.sessions))
    }

    pub fn save_sessions_and_groups(
        &self,
        groups: &[SessionGroup],
        sessions: &[Session],
    ) -> AppResult<()> {
        let _guard = self.sessions_lock.write().unwrap();
        let file = SessionsFile {
            groups: groups.to_vec(),
            sessions: sessions.to_vec(),
        };
        self.write_json_atomic("sessions.json", &file)
    }

    pub fn get_session(&self, id: &str) -> AppResult<Option<Session>> {
        let (_, sessions) = self.load_sessions_and_groups()?;
        Ok(sessions.into_iter().find(|s| s.id == id))
    }

    // ---- Snippets ----

    pub fn load_snippets(&self) -> AppResult<Vec<Snippet>> {
        let _guard = self.snippets_lock.read().unwrap();
        self.read_json("snippets.json")
    }

    pub fn save_snippets(&self, snippets: &[Snippet]) -> AppResult<()> {
        let _guard = self.snippets_lock.write().unwrap();
        self.write_json_atomic("snippets.json", &snippets)
    }

    // ---- Settings ----

    pub fn load_settings(&self) -> AppResult<AppSettings> {
        let _guard = self.settings_lock.read().unwrap();
        let path = self.base_dir.join("settings.json");
        if !path.exists() {
            return Ok(AppSettings::default());
        }
        let content = fs::read_to_string(&path)?;
        if content.trim().is_empty() {
            return Ok(AppSettings::default());
        }
        Ok(serde_json::from_str(&content)?)
    }

    pub fn save_settings(&self, settings: &AppSettings) -> AppResult<()> {
        let _guard = self.settings_lock.write().unwrap();
        self.write_json_atomic("settings.json", settings)
    }

    // ---- Known Hosts ----

    pub fn load_known_hosts(&self) -> AppResult<Vec<KnownHostEntry>> {
        let _guard = self.hosts_lock.read().unwrap();
        self.read_json("known_hosts.json")
    }

    pub fn save_known_hosts(&self, hosts: &[KnownHostEntry]) -> AppResult<()> {
        let _guard = self.hosts_lock.write().unwrap();
        self.write_json_atomic("known_hosts.json", &hosts)
    }

    // ---- Database Connections ----

    pub fn load_db_connections(&self) -> AppResult<Vec<DbConnection>> {
        let _guard = self.dbs_lock.read().unwrap();
        self.read_json("databases.json")
    }

    pub fn save_db_connections(&self, dbs: &[DbConnection]) -> AppResult<()> {
        let _guard = self.dbs_lock.write().unwrap();
        self.write_json_atomic("databases.json", &dbs)
    }

    pub fn get_db_connection(&self, id: &str) -> AppResult<Option<DbConnection>> {
        let dbs = self.load_db_connections()?;
        Ok(dbs.into_iter().find(|d| d.id == id))
    }

    pub fn load_db_groups(&self) -> AppResult<Vec<DbGroup>> {
        let _guard = self.dbs_lock.read().unwrap();
        self.read_json("db_groups.json")
    }

    pub fn save_db_groups(&self, groups: &[DbGroup]) -> AppResult<()> {
        let _guard = self.dbs_lock.write().unwrap();
        self.write_json_atomic("db_groups.json", &groups)
    }

    /// Atomically replace all configuration files with a pre-restore snapshot and automatic
    /// rollback if any file replacement fails partway through.
    pub fn restore_all_configs_atomically_with<F>(
        &self,
        groups: &[SessionGroup],
        sessions: &[Session],
        db_groups: &[DbGroup],
        db_connections: &[DbConnection],
        snippets: &[Snippet],
        settings: &AppSettings,
        replace_fn: F,
    ) -> AppResult<PathBuf>
    where
        F: FnMut(&Path, &Path, usize) -> std::io::Result<()>,
    {
        self.restore_all_configs_atomically_with_hooks(
            groups,
            sessions,
            db_groups,
            db_connections,
            snippets,
            settings,
            replace_fn,
            |snapshot_file, target, had_orig| {
                if had_orig {
                    fs::copy(snapshot_file, target).map(|_| ())
                } else if target.exists() {
                    fs::remove_file(target)
                } else {
                    Ok(())
                }
            },
        )
    }

    pub fn restore_all_configs_atomically_with_hooks<F, R>(
        &self,
        groups: &[SessionGroup],
        sessions: &[Session],
        db_groups: &[DbGroup],
        db_connections: &[DbConnection],
        snippets: &[Snippet],
        settings: &AppSettings,
        mut replace_fn: F,
        mut rollback_fn: R,
    ) -> AppResult<PathBuf>
    where
        F: FnMut(&Path, &Path, usize) -> std::io::Result<()>,
        R: FnMut(&Path, &Path, bool) -> std::io::Result<()>,
    {
        // Lock all config stores in a deterministic order to avoid concurrent writes during restore
        let _g1 = self.sessions_lock.write().unwrap();
        let _g2 = self.snippets_lock.write().unwrap();
        let _g3 = self.settings_lock.write().unwrap();
        let _g4 = self.dbs_lock.write().unwrap();

        let sessions_file = SessionsFile {
            groups: groups.to_vec(),
            sessions: sessions.to_vec(),
        };
        let planned: Vec<(&str, String)> = vec![
            ("sessions.json", serde_json::to_string_pretty(&sessions_file)?),
            ("db_groups.json", serde_json::to_string_pretty(db_groups)?),
            ("databases.json", serde_json::to_string_pretty(db_connections)?),
            ("snippets.json", serde_json::to_string_pretty(snippets)?),
            ("settings.json", serde_json::to_string_pretty(settings)?),
        ];

        // 1) Save automatic pre-restore snapshot of all existing config files
        let token = uuid::Uuid::new_v4().simple().to_string();
        let stamp = chrono::Utc::now().format("%Y%m%d-%H%M%S");
        let snapshot_dir = self
            .base_dir
            .join("snapshots")
            .join(format!("pre-restore-{}-{}", stamp, &token[..8]));
        fs::create_dir_all(&snapshot_dir)?;

        let mut existed_originally: Vec<(&str, bool)> = Vec::with_capacity(planned.len());
        for (filename, _) in &planned {
            let orig = self.base_dir.join(filename);
            if orig.exists() {
                fs::copy(&orig, snapshot_dir.join(filename))?;
                existed_originally.push((filename, true));
            } else {
                existed_originally.push((filename, false));
            }
        }

        // 2) Stage all serialized files to temporary paths first
        let mut staged: Vec<(&str, PathBuf)> = Vec::with_capacity(planned.len());
        for (filename, content) in &planned {
            let tmp = self
                .base_dir
                .join(format!("{}.restore.{}.tmp", filename, &token[..8]));
            if let Err(e) = fs::write(&tmp, content) {
                for (_, p) in &staged {
                    let _ = fs::remove_file(p);
                }
                let _ = fs::remove_file(&tmp);
                return Err(crate::error::AppError::Io(e));
            }
            staged.push((filename, tmp));
        }

        // 3) Commit staged files; if any step fails, roll back all previously committed files
        //    and explicitly verify every rollback operation instead of swallowing errors.
        let mut committed: Vec<&str> = Vec::new();
        for (idx, (filename, tmp)) in staged.iter().enumerate() {
            let dest = self.base_dir.join(filename);
            if let Err(err) = replace_fn(tmp, &dest, idx) {
                for (_, remaining_tmp) in &staged[idx..] {
                    let _ = fs::remove_file(remaining_tmp);
                }
                let mut rollback_failures: Vec<String> = Vec::new();
                for prev_name in committed.into_iter().rev() {
                    let target = self.base_dir.join(prev_name);
                    let had_orig = existed_originally
                        .iter()
                        .find(|(n, _)| *n == prev_name)
                        .map(|(_, ex)| *ex)
                        .unwrap_or(false);
                    if let Err(rb_err) = rollback_fn(&snapshot_dir.join(prev_name), &target, had_orig) {
                        rollback_failures.push(format!("{}: {}", prev_name, rb_err));
                    }
                }
                if rollback_failures.is_empty() {
                    return Err(crate::error::AppError::Other(format!(
                        "Restore aborted on {} (original configuration restored from snapshot {}): {}",
                        filename,
                        snapshot_dir.display(),
                        err
                    )));
                }
                return Err(crate::error::AppError::Other(format!(
                    "Restore aborted on {} ({}); CRITICAL: rollback failed for [{}]. Pre-restore snapshot remains preserved at '{}'.",
                    filename,
                    err,
                    rollback_failures.join("; "),
                    snapshot_dir.display()
                )));
            }
            committed.push(filename);
        }

        Ok(snapshot_dir)
    }

    pub fn restore_all_configs_atomically(
        &self,
        groups: &[SessionGroup],
        sessions: &[Session],
        db_groups: &[DbGroup],
        db_connections: &[DbConnection],
        snippets: &[Snippet],
        settings: &AppSettings,
    ) -> AppResult<PathBuf> {
        self.restore_all_configs_atomically_with(
            groups,
            sessions,
            db_groups,
            db_connections,
            snippets,
            settings,
            |tmp, dest, _| fs::rename(tmp, dest),
        )
    }
}
