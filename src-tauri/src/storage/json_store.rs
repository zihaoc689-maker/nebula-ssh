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
}
