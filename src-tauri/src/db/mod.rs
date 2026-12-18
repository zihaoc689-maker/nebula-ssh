pub mod advanced;
pub mod fk_nav;
pub mod nosql_drivers;
pub mod sql_drivers;

use std::collections::HashMap;
use std::sync::Arc;

use serde_json::Value;
use sqlx::{Executor, MySqlPool, PgPool, Row};
use tauri::AppHandle;
use tokio::sync::{oneshot, watch, Mutex, RwLock};
use uuid::Uuid;

use crate::db::advanced::*;
use crate::db::nosql_drivers::*;
use crate::db::sql_drivers::*;
use crate::error::{AppError, AppResult};
use crate::models::{
    DbColumnInfo, DbConnectResponse, DbConnection, DbDumpResult, DbEngine, DbErDiagram,
    DbKeyMatchPair, DbLocateRowResult, DbNamespace, DbObjectItem, DbQueryResult, DbRoutineItem,
    DbSearchHit, DbSecretInput, DbSslMode, DbTableMetadata, DbTestResult, MongoIndexInfo,
    RedisKeyDetail, RedisPrefixPreview,
};
use crate::ssh::manager::{ConnectionManager, SshTunnelHandle};
use crate::storage::json_store::JsonStore;
use crate::storage::keychain::KeychainStore;

enum ActiveDbClient {
    Mysql(MySqlPool),
    Postgres(PgPool),
    Sqlite(Arc<Mutex<rusqlite::Connection>>),
    Clickhouse {
        client: reqwest::Client,
        base_url: String,
        username: String,
        password: Option<String>,
        default_db: String,
    },
    Redis {
        client: redis::Client,
        default_db: i64,
    },
    Mongodb {
        client: mongodb::Client,
        default_db: String,
    },
    Elasticsearch {
        client: reqwest::Client,
        base_url: String,
        username: String,
        password: Option<String>,
    },
}

struct ActiveDbEntry {
    client: Arc<ActiveDbClient>,
    _tunnel: Option<SshTunnelHandle>,
    tx_mysql: Arc<Mutex<Option<sqlx::pool::PoolConnection<sqlx::MySql>>>>,
    tx_pg: Arc<Mutex<Option<sqlx::pool::PoolConnection<sqlx::Postgres>>>>,
    tx_sqlite_active: Arc<Mutex<bool>>,
    cancel_tokens: Arc<Mutex<HashMap<String, oneshot::Sender<()>>>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SqlTxControl {
    None,
    Begin,
    Commit,
    Rollback,
}

/// Tokenize SQL keywords in a single statement while properly skipping ALL inline `--`, `#`,
/// and `/* ... */` (including nested block comments) and quoted string literals (#13).
fn tokenize_sql_keywords(sql: &str, max_tokens: usize) -> Vec<String> {
    let bytes = sql.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;
    let mut tokens = Vec::new();

    while i < len && tokens.len() < max_tokens {
        let b = bytes[i];
        if b.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        // `--` line comment
        if b == b'-' && i + 1 < len && bytes[i + 1] == b'-' {
            i += 2;
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        // MySQL `#` line comment
        if b == b'#' {
            i += 1;
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        // `/* ... */` block comment (supports nested PostgreSQL comments)
        if b == b'/' && i + 1 < len && bytes[i + 1] == b'*' {
            i += 2;
            let mut depth = 1usize;
            while i < len && depth > 0 {
                if bytes[i] == b'/' && i + 1 < len && bytes[i + 1] == b'*' {
                    depth += 1;
                    i += 2;
                } else if bytes[i] == b'*' && i + 1 < len && bytes[i + 1] == b'/' {
                    depth -= 1;
                    i += 2;
                } else {
                    i += 1;
                }
            }
            continue;
        }
        // Stop at statement terminator
        if b == b';' {
            break;
        }
        // Skip quoted strings/identifiers
        if b == b'\'' || b == b'"' || b == b'`' {
            let quote = b;
            i += 1;
            while i < len {
                if bytes[i] == b'\\' && quote != b'"' {
                    i = (i + 2).min(len);
                    continue;
                }
                if bytes[i] == quote {
                    i += 1;
                    if i < len && bytes[i] == quote {
                        i += 1;
                        continue;
                    }
                    break;
                }
                i += 1;
            }
            continue;
        }
        if b.is_ascii_alphabetic() || b == b'_' {
            let start = i;
            i += 1;
            while i < len && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
            tokens.push(sql[start..i].to_ascii_uppercase());
            continue;
        }
        i += 1;
    }

    tokens
}

fn has_and_chain_clause(words: &[String]) -> bool {
    for idx in 1..words.len() {
        if words[idx] == "AND" && words.get(idx + 1).map(String::as_str) == Some("CHAIN") {
            return true;
        }
    }
    false
}

/// Classify whether a SQL statement opens, commits, or fully rolls back a transaction so
/// MySQL and PostgreSQL console hand-typed `BEGIN` / `START TRANSACTION` / `COMMIT` / `ROLLBACK`
/// pin and release a dedicated pool connection consistently (#5 / Round 10 #13).
/// - Handles inline comments (`ROLLBACK /* c */ TO SAVEPOINT sp`) cleanly.
/// - Preserves pinned connection for savepoint rollbacks AND chained transactions
///   (`COMMIT AND CHAIN` / `ROLLBACK AND CHAIN`), while releasing on `AND NO CHAIN`.
pub(crate) fn classify_sql_tx_control(sql: &str) -> SqlTxControl {
    let words = tokenize_sql_keywords(sql, 12);
    if words.is_empty() {
        return SqlTxControl::None;
    }
    match words[0].as_str() {
        "BEGIN" => SqlTxControl::Begin,
        "START" if words.get(1).map(String::as_str) == Some("TRANSACTION") => SqlTxControl::Begin,
        "COMMIT" | "END" => {
            if has_and_chain_clause(&words) {
                SqlTxControl::None
            } else {
                SqlTxControl::Commit
            }
        }
        "ROLLBACK" => {
            // ROLLBACK [WORK|TRANSACTION] TO [SAVEPOINT] sp keeps the outer transaction open.
            let is_savepoint_rb = words.get(1).map(String::as_str) == Some("TO")
                || (matches!(
                    words.get(1).map(String::as_str),
                    Some("WORK") | Some("TRANSACTION")
                ) && words.get(2).map(String::as_str) == Some("TO"));
            if is_savepoint_rb || has_and_chain_clause(&words) {
                SqlTxControl::None
            } else {
                SqlTxControl::Rollback
            }
        }
        _ => SqlTxControl::None,
    }
}

pub struct DbManager {
    store: Arc<JsonStore>,
    ssh: Arc<ConnectionManager>,
    connecting: RwLock<HashMap<String, (Uuid, watch::Sender<bool>)>>,
    active: RwLock<HashMap<String, ActiveDbEntry>>,
}

async fn close_db_client(client: &ActiveDbClient) {
    match client {
        ActiveDbClient::Mysql(pool) => pool.close().await,
        ActiveDbClient::Postgres(pool) => pool.close().await,
        _ => {}
    }
}

async fn close_active_entry(entry: ActiveDbEntry) {
    // 1) Cancel any in-flight queries on this connection
    {
        let mut tokens = entry.cancel_tokens.lock().await;
        for (_, tx) in tokens.drain() {
            let _ = tx.send(());
        }
    }
    // 2) Explicitly rollback and release any borrowed pinned transaction connections
    // BEFORE calling pool.close().await so sqlx pool closing never deadlocks.
    if let Some(mut conn) = entry.tx_mysql.lock().await.take() {
        let _ = (&mut *conn).execute("ROLLBACK").await;
        drop(conn);
    }
    if let Some(mut conn) = entry.tx_pg.lock().await.take() {
        let _ = (&mut *conn).execute("ROLLBACK").await;
        drop(conn);
    }
    {
        let mut active = entry.tx_sqlite_active.lock().await;
        if *active {
            if let ActiveDbClient::Sqlite(conn) = entry.client.as_ref() {
                let _ = conn.lock().await.execute_batch("ROLLBACK;");
            }
            *active = false;
        }
    }
    close_db_client(entry.client.as_ref()).await;
    drop(entry._tunnel);
}

async fn wait_connect_cancelled(rx: &mut watch::Receiver<bool>) {
    loop {
        if *rx.borrow() {
            return;
        }
        if rx.changed().await.is_err() {
            return;
        }
    }
}

impl DbManager {
    pub fn new(store: Arc<JsonStore>, ssh: Arc<ConnectionManager>) -> Self {
        Self {
            store,
            ssh,
            connecting: RwLock::new(HashMap::new()),
            active: RwLock::new(HashMap::new()),
        }
    }

    async fn register_connecting(&self, runtime_id: &str) -> (Uuid, watch::Receiver<bool>) {
        let attempt_id = Uuid::new_v4();
        let (tx, rx) = watch::channel(false);
        let mut guard = self.connecting.write().await;
        if let Some((_, prev_tx)) = guard.insert(runtime_id.to_string(), (attempt_id, tx)) {
            let _ = prev_tx.send(true);
        }
        (attempt_id, rx)
    }

    async fn clear_connecting_if_match(&self, runtime_id: &str, attempt_id: Uuid) {
        let mut guard = self.connecting.write().await;
        if guard
            .get(runtime_id)
            .map(|(id, _)| *id == attempt_id)
            .unwrap_or(false)
        {
            guard.remove(runtime_id);
        }
    }

    async fn commit_or_cancel_connecting(
        &self,
        runtime_id: &str,
        attempt_id: Uuid,
        cancel_rx: &watch::Receiver<bool>,
        entry: ActiveDbEntry,
    ) -> AppResult<()> {
        let (committed, replaced) = {
            // Lock order is strictly `connecting` -> `active` (matching `disconnect`).
            let mut connecting = self.connecting.write().await;
            let still_valid = connecting
                .get(runtime_id)
                .map(|(id, _)| *id == attempt_id)
                .unwrap_or(false)
                && !*cancel_rx.borrow();
            if still_valid {
                let mut active = self.active.write().await;
                connecting.remove(runtime_id);
                let prev = active.insert(runtime_id.to_string(), entry);
                (true, prev)
            } else {
                (false, Some(entry))
            }
        };
        if let Some(old_or_aborted) = replaced {
            close_active_entry(old_or_aborted).await;
        }
        if committed {
            Ok(())
        } else {
            Err(AppError::Cancelled)
        }
    }

    fn resolve_password(
        conn: &DbConnection,
        override_secret: Option<&DbSecretInput>,
    ) -> AppResult<Option<String>> {
        if let Some(sec) = override_secret {
            if sec.clear_password {
                return Ok(None);
            }
            if let Some(pw) = sec.password.as_deref().filter(|p| !p.is_empty()) {
                return Ok(Some(pw.to_string()));
            }
        }
        if !conn.id.is_empty() && conn.has_password {
            return KeychainStore::get_secret(&KeychainStore::db_password_key(&conn.id));
        }
        Ok(None)
    }

    async fn prepare_effective_conn(
        &self,
        app: AppHandle,
        conn: &DbConnection,
    ) -> AppResult<(DbConnection, Option<SshTunnelHandle>)> {
        let tunnel_sid = conn
            .ssh_tunnel_session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if let (Some(sid), true) = (tunnel_sid, conn.engine != DbEngine::Sqlite) {
            if conn.engine == DbEngine::Mongodb {
                if let Some(uri) = conn.connection_uri.as_deref() {
                    if uri.trim().to_ascii_lowercase().starts_with("mongodb+srv://") {
                        return Err(AppError::Db(
                            "SSH tunnel cannot be combined with a mongodb+srv:// DNS seedlist URI; use a direct mongodb:// host:port address instead"
                                .into(),
                        ));
                    }
                }
            }
            let tunnel = self
                .ssh
                .open_db_ssh_tunnel(app, sid, &conn.host, conn.port)
                .await?;
            let mut effective = conn.clone();
            effective.host = "127.0.0.1".to_string();
            effective.port = tunnel.local_port;
            if effective.engine == DbEngine::Mongodb {
                if let Some(uri) = effective.connection_uri.as_deref() {
                    effective.connection_uri =
                        Some(rewrite_mongo_uri_for_tunnel(uri, tunnel.local_port)?);
                }
            }
            Ok((effective, Some(tunnel)))
        } else {
            Ok((conn.clone(), None))
        }
    }

    pub async fn test_connection(
        &self,
        app: AppHandle,
        conn: &DbConnection,
        secrets: Option<&DbSecretInput>,
    ) -> DbTestResult {
        let password = match Self::resolve_password(conn, secrets) {
            Ok(p) => p,
            Err(e) => {
                return DbTestResult {
                    ok: false,
                    latency_ms: 0,
                    server_version: None,
                    message: e.to_string(),
                    tls_info: None,
                    tls_error_kind: None,
                }
            }
        };
        let (effective, tunnel) = match self.prepare_effective_conn(app, conn).await {
            Ok(pair) => pair,
            Err(e) => {
                return DbTestResult {
                    ok: false,
                    latency_ms: 0,
                    server_version: None,
                    message: format!("SSH 隧道建立失败: {}", e),
                    tls_info: None,
                    tls_error_kind: None,
                }
            }
        };
        let via_ssh_tunnel = tunnel.is_some();
        let pw = password.as_deref();
        match effective.engine {
            DbEngine::Mysql | DbEngine::Mariadb => test_mysql(&effective, pw, via_ssh_tunnel).await,
            DbEngine::Postgres => test_pg(&effective, pw, via_ssh_tunnel).await,
            DbEngine::Sqlite => test_sqlite(&effective),
            DbEngine::Clickhouse => test_clickhouse(&effective, pw, via_ssh_tunnel).await,
            DbEngine::Redis => test_redis(&effective, pw, via_ssh_tunnel).await,
            DbEngine::Mongodb => test_mongo(&effective, pw, via_ssh_tunnel).await,
            DbEngine::Elasticsearch => test_es(&effective, pw, via_ssh_tunnel).await,
        }
    }

    pub async fn connect(
        &self,
        app: AppHandle,
        runtime_id: String,
        db_config_id: &str,
        ssl_mode_override: Option<DbSslMode>,
    ) -> AppResult<DbConnectResponse> {
        let raw_conn = self
            .store
            .get_db_connection(db_config_id)?
            .ok_or_else(|| AppError::NotFound(format!("Database connection {}", db_config_id)))?;
        self.connect_with_config(app, runtime_id, raw_conn, None, ssl_mode_override)
            .await
    }

    pub async fn connect_ephemeral(
        &self,
        app: AppHandle,
        runtime_id: String,
        raw_conn: DbConnection,
        secrets: Option<DbSecretInput>,
        ssl_mode_override: Option<DbSslMode>,
    ) -> AppResult<DbConnectResponse> {
        self.connect_with_config(
            app,
            runtime_id,
            raw_conn,
            secrets.as_ref(),
            ssl_mode_override,
        )
        .await
    }

    async fn connect_with_config(
        &self,
        app: AppHandle,
        runtime_id: String,
        raw_conn: DbConnection,
        override_secret: Option<&DbSecretInput>,
        ssl_mode_override: Option<DbSslMode>,
    ) -> AppResult<DbConnectResponse> {
        let configured_mode = resolve_effective_ssl_mode(&raw_conn);
        let effective_mode = ssl_mode_override.unwrap_or(configured_mode);
        let temporary_override = ssl_mode_override.is_some() && effective_mode != configured_mode;

        let mut transient_conn = raw_conn.clone();
        if let Some(ov) = ssl_mode_override {
            transient_conn.ssl_mode = Some(ov);
            transient_conn.use_tls = ov != DbSslMode::Disabled;
        }

        let password = Self::resolve_password(&raw_conn, override_secret)?;
        let pw = password.as_deref();
        let (attempt_id, mut cancel_rx) = self.register_connecting(&runtime_id).await;

        let prep_res = tokio::select! {
            res = self.prepare_effective_conn(app, &transient_conn) => Some(res),
            _ = wait_connect_cancelled(&mut cancel_rx) => None,
        };
        let (conn, tunnel) = match prep_res {
            Some(Ok(pair)) => {
                if *cancel_rx.borrow() {
                    drop(pair.1);
                    self.clear_connecting_if_match(&runtime_id, attempt_id).await;
                    return Err(AppError::Cancelled);
                }
                pair
            }
            Some(Err(e)) => {
                self.clear_connecting_if_match(&runtime_id, attempt_id).await;
                return Err(e);
            }
            None => {
                self.clear_connecting_if_match(&runtime_id, attempt_id).await;
                return Err(AppError::Cancelled);
            }
        };
        let via_ssh_tunnel = tunnel.is_some();

        let connect_driver_fut = async {
            let out = match conn.engine {
            DbEngine::Mysql | DbEngine::Mariadb => {
                let pool = connect_mysql_pool(&conn, pw).await?;
                let ver = mysql_server_version(&pool).await;
                let ns = mysql_list_namespaces(&pool).await.unwrap_or_default();
                let tls = inspect_mysql_tls(
                    &pool,
                    configured_mode,
                    effective_mode,
                    temporary_override,
                    via_ssh_tunnel,
                )
                .await;
                (ActiveDbClient::Mysql(pool), ver, ns, tls)
            }
            DbEngine::Postgres => {
                let pool = connect_pg_pool(&conn, pw).await?;
                let ver = pg_server_version(&pool).await;
                let ns = pg_list_namespaces(&pool).await.unwrap_or_default();
                let tls = inspect_pg_tls(
                    &pool,
                    configured_mode,
                    effective_mode,
                    temporary_override,
                    via_ssh_tunnel,
                )
                .await;
                (ActiveDbClient::Postgres(pool), ver, ns, tls)
            }
            DbEngine::Sqlite => {
                let c = open_sqlite_conn(&conn)?;
                let ver: Option<String> = c
                    .query_row("SELECT sqlite_version()", [], |r| r.get::<_, String>(0))
                    .ok()
                    .map(|v| format!("SQLite {}", v));
                let ns = vec![DbNamespace {
                    name: "main".to_string(),
                    meta: conn.file_path.clone(),
                }];
                let tls = build_static_tls_info(
                    DbSslMode::Disabled,
                    DbSslMode::Disabled,
                    false,
                    false,
                    false,
                    true,
                    None,
                );
                (ActiveDbClient::Sqlite(Arc::new(Mutex::new(c))), ver, ns, tls)
            }
            DbEngine::Clickhouse => {
                let http = build_http_client(30)?;
                let base_url = clickhouse_base_url(&conn);
                let is_https = base_url.starts_with("https://");
                let ver_res = clickhouse_execute_query(
                    &http,
                    &base_url,
                    &conn.username,
                    pw,
                    None,
                    "SELECT version()",
                )
                .await?;
                let ver = ver_res
                    .rows
                    .first()
                    .and_then(|r| r.first())
                    .and_then(|v| v.as_str())
                    .map(|s| format!("ClickHouse {}", s));
                let ns_res = clickhouse_execute_query(
                    &http,
                    &base_url,
                    &conn.username,
                    pw,
                    None,
                    "SHOW DATABASES",
                )
                .await
                .ok();
                let ns = ns_res
                    .map(|r| {
                        r.rows
                            .into_iter()
                            .filter_map(|row| {
                                row.first()
                                    .and_then(|v| v.as_str())
                                    .map(|name| DbNamespace {
                                        name: name.to_string(),
                                        meta: None,
                                    })
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                let tls = build_static_tls_info(
                    configured_mode,
                    if is_https {
                        effective_mode
                    } else {
                        DbSslMode::Disabled
                    },
                    is_https,
                    temporary_override,
                    via_ssh_tunnel,
                    false,
                    if temporary_override {
                        Some("One-time TLS override active (saved config unchanged)".to_string())
                    } else {
                        None
                    },
                );
                (
                    ActiveDbClient::Clickhouse {
                        client: http,
                        base_url,
                        username: conn.username.clone(),
                        password: password.clone(),
                        default_db: conn.database.clone(),
                    },
                    ver,
                    ns,
                    tls,
                )
            }
            DbEngine::Redis => {
                let rclient = build_redis_client(&conn, pw)?;
                // Verify connectivity immediately
                let mut c = tokio::time::timeout(
                    std::time::Duration::from_secs(10),
                    rclient.get_multiplexed_async_connection(),
                )
                .await
                .map_err(|_| AppError::Db("Redis connection timed out".into()))?
                .map_err(|e| AppError::Db(e.to_string()))?;
                let _: String = redis::cmd("PING")
                    .query_async(&mut c)
                    .await
                    .map_err(|e| AppError::Db(e.to_string()))?;
                let ver = redis_server_version(&rclient).await;
                let ns = redis_list_namespaces(&rclient).await.unwrap_or_default();
                let tls = build_static_tls_info(
                    configured_mode,
                    if conn.use_tls {
                        effective_mode
                    } else {
                        DbSslMode::Disabled
                    },
                    conn.use_tls,
                    temporary_override,
                    via_ssh_tunnel,
                    false,
                    if temporary_override {
                        Some("One-time TLS override active (saved config unchanged)".to_string())
                    } else {
                        None
                    },
                );
                (
                    ActiveDbClient::Redis {
                        client: rclient,
                        default_db: conn.redis_db.max(0),
                    },
                    ver,
                    ns,
                    tls,
                )
            }
            DbEngine::Mongodb => {
                let mclient = connect_mongo_client(&conn, pw).await?;
                let ping_db = if conn.database.trim().is_empty() {
                    "admin"
                } else {
                    conn.database.trim()
                };
                mclient
                    .database(ping_db)
                    .run_command(mongodb::bson::doc! { "ping": 1 })
                    .await
                    .map_err(|e| AppError::Db(e.to_string()))?;
                let ver = mongo_server_version(&mclient).await;
                let ns = mongo_list_namespaces(&mclient, &conn.database)
                    .await
                    .unwrap_or_default();
                let tls = build_static_tls_info(
                    configured_mode,
                    if conn.use_tls {
                        effective_mode
                    } else {
                        DbSslMode::Disabled
                    },
                    conn.use_tls,
                    temporary_override,
                    via_ssh_tunnel,
                    false,
                    if temporary_override {
                        Some("One-time TLS override active (saved config unchanged)".to_string())
                    } else {
                        None
                    },
                );
                (
                    ActiveDbClient::Mongodb {
                        client: mclient,
                        default_db: conn.database.clone(),
                    },
                    ver,
                    ns,
                    tls,
                )
            }
            DbEngine::Elasticsearch => {
                let http = build_http_client(30)?;
                let base_url = es_base_url(&conn);
                let is_https = base_url.starts_with("https://");
                let info = es_send_request(&http, &base_url, &conn.username, pw, "GET", "/", None)
                    .await?;
                let ver = info
                    .raw_json
                    .as_ref()
                    .and_then(|v| v.get("version"))
                    .and_then(|v| v.get("number"))
                    .and_then(|n| n.as_str())
                    .map(|n| format!("Elasticsearch {}", n));
                let ns = vec![DbNamespace {
                    name: "indices".to_string(),
                    meta: info
                        .raw_json
                        .as_ref()
                        .and_then(|v| v.get("cluster_name"))
                        .and_then(|c| c.as_str())
                        .map(String::from),
                }];
                let tls = build_static_tls_info(
                    configured_mode,
                    if is_https {
                        effective_mode
                    } else {
                        DbSslMode::Disabled
                    },
                    is_https,
                    temporary_override,
                    via_ssh_tunnel,
                    false,
                    if temporary_override {
                        Some("One-time TLS override active (saved config unchanged)".to_string())
                    } else {
                        None
                    },
                );
                (
                    ActiveDbClient::Elasticsearch {
                        client: http,
                        base_url,
                        username: conn.username.clone(),
                        password: password.clone(),
                    },
                    ver,
                    ns,
                    tls,
                )
            }
        };
            Ok::<_, AppError>(out)
        };

        let driver_res = tokio::select! {
            res = connect_driver_fut => Some(res),
            _ = wait_connect_cancelled(&mut cancel_rx) => None,
        };
        let (client, server_version, namespaces, tls_info) = match driver_res {
            Some(Ok(tuple)) => tuple,
            Some(Err(e)) => {
                drop(tunnel);
                self.clear_connecting_if_match(&runtime_id, attempt_id).await;
                return Err(e);
            }
            None => {
                drop(tunnel);
                self.clear_connecting_if_match(&runtime_id, attempt_id).await;
                return Err(AppError::Cancelled);
            }
        };

        let entry = ActiveDbEntry {
            client: Arc::new(client),
            _tunnel: tunnel,
            tx_mysql: Arc::new(Mutex::new(None)),
            tx_pg: Arc::new(Mutex::new(None)),
            tx_sqlite_active: Arc::new(Mutex::new(false)),
            cancel_tokens: Arc::new(Mutex::new(HashMap::new())),
        };
        self.commit_or_cancel_connecting(&runtime_id, attempt_id, &cancel_rx, entry)
            .await?;

        Ok(DbConnectResponse {
            connection_id: runtime_id,
            server_version,
            namespaces,
            tls_info,
        })
    }

    pub async fn disconnect(&self, runtime_id: &str) {
        let removed = {
            // Lock order strictly matches `commit_or_cancel_connecting`: `connecting` -> `active`.
            let mut connecting = self.connecting.write().await;
            if let Some((_, tx)) = connecting.remove(runtime_id) {
                let _ = tx.send(true);
            }
            let mut active = self.active.write().await;
            active.remove(runtime_id)
        };
        if let Some(entry) = removed {
            close_active_entry(entry).await;
        }
    }

    pub async fn has_active_tx(&self, runtime_id: &str) -> AppResult<bool> {
        let (client, tx_mysql, tx_pg, tx_sqlite) = {
            let map = self.active.read().await;
            let e = map
                .get(runtime_id)
                .ok_or_else(|| AppError::NotFound("Database connection is not active".into()))?;
            (
                e.client.clone(),
                e.tx_mysql.clone(),
                e.tx_pg.clone(),
                e.tx_sqlite_active.clone(),
            )
        };
        if tx_mysql.lock().await.is_some() {
            return Ok(true);
        }
        if tx_pg.lock().await.is_some() {
            return Ok(true);
        }
        if let ActiveDbClient::Sqlite(conn) = client.as_ref() {
            let mut flag = tx_sqlite.lock().await;
            let actual = !conn.lock().await.is_autocommit();
            *flag = actual;
            return Ok(actual);
        }
        let active = *tx_sqlite.lock().await;
        Ok(active)
    }

    async fn get_client(&self, runtime_id: &str) -> AppResult<Arc<ActiveDbClient>> {
        self.active
            .read()
            .await
            .get(runtime_id)
            .map(|e| e.client.clone())
            .ok_or_else(|| AppError::NotFound("Database connection is not active".into()))
    }

    pub async fn execute_batch(
        &self,
        runtime_id: &str,
        namespace: Option<&str>,
        statements: Vec<String>,
        max_affected_per_statement: Option<u64>,
        min_affected_per_statement: Option<u64>,
    ) -> AppResult<DbQueryResult> {
        let started = std::time::Instant::now();
        let non_empty: Vec<String> = statements
            .into_iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        if non_empty.is_empty() {
            return Ok(DbQueryResult {
                columns: Vec::new(),
                rows: Vec::new(),
                affected_rows: 0,
                execution_ms: 0,
                raw_json: None,
                message: Some("No statements to execute".to_string()),
                total_rows: None,
            });
        }

        let (client, tx_mysql, tx_pg, tx_sqlite) = {
            let map = self.active.read().await;
            let e = map
                .get(runtime_id)
                .ok_or_else(|| AppError::NotFound("Database connection is not active".into()))?;
            (
                e.client.clone(),
                e.tx_mysql.clone(),
                e.tx_pg.clone(),
                e.tx_sqlite_active.clone(),
            )
        };

        let sp_name = format!(
            "nebula_batch_{}",
            &uuid::Uuid::new_v4().simple().to_string()[..10]
        );
        let total_stmts = non_empty.len();

        match client.as_ref() {
            ActiveDbClient::Sqlite(conn) => {
                let mut manual_active = tx_sqlite.lock().await;
                let guard = conn.lock().await;
                let use_savepoint = *manual_active || !guard.is_autocommit();
                if use_savepoint {
                    guard
                        .execute_batch(&format!("SAVEPOINT {};", sp_name))
                        .map_err(|e| {
                            AppError::Db(format!("Failed to create batch savepoint: {}", e))
                        })?;
                } else {
                    guard
                        .execute_batch("BEGIN IMMEDIATE;")
                        .map_err(|e| AppError::Db(format!("Failed to begin batch transaction: {}", e)))?;
                }

                let mut total_affected = 0u64;
                let mut executed = 0usize;
                for (idx, stmt_sql) in non_empty.iter().enumerate() {
                    let step_res: Result<u64, String> = (|| {
                        let mut stmt = guard.prepare(stmt_sql).map_err(|e| e.to_string())?;
                        if stmt.column_count() > 0 {
                            let mut rows = stmt.query([]).map_err(|e| e.to_string())?;
                            let mut cnt = 0u64;
                            while rows.next().map_err(|e| e.to_string())?.is_some() {
                                cnt += 1;
                            }
                            Ok(cnt)
                        } else {
                            let aff = stmt.execute([]).map_err(|e| e.to_string())? as u64;
                            Ok(aff)
                        }
                    })();

                    let err_detail = match step_res {
                        Ok(aff) => {
                            if let Some(limit) = max_affected_per_statement {
                                if aff > limit {
                                    Some(format!(
                                        "affected {} row(s), exceeding safety limit of {} row(s) (duplicate rows matched)",
                                        aff, limit
                                    ))
                                } else if let Some(min_lim) = min_affected_per_statement {
                                    if aff < min_lim {
                                        Some(format!(
                                            "affected {} row(s), below expected minimum of {} row(s) (target row not found or already changed)",
                                            aff, min_lim
                                        ))
                                    } else {
                                        total_affected += aff;
                                        executed += 1;
                                        None
                                    }
                                } else {
                                    total_affected += aff;
                                    executed += 1;
                                    None
                                }
                            } else if let Some(min_lim) = min_affected_per_statement {
                                if aff < min_lim {
                                    Some(format!(
                                        "affected {} row(s), below expected minimum of {} row(s) (target row not found or already changed)",
                                        aff, min_lim
                                    ))
                                } else {
                                    total_affected += aff;
                                    executed += 1;
                                    None
                                }
                            } else {
                                total_affected += aff;
                                executed += 1;
                                None
                            }
                        }
                        Err(e) => Some(e),
                    };

                    if let Some(reason) = err_detail {
                        let rb_status = if use_savepoint {
                            match guard.execute_batch(&format!(
                                "ROLLBACK TO SAVEPOINT {}; RELEASE SAVEPOINT {};",
                                sp_name, sp_name
                            )) {
                                Ok(()) => "rolled back batch to savepoint (outer transaction preserved)".to_string(),
                                Err(rb_err) => format!("ROLLBACK TO SAVEPOINT FAILED: {}", rb_err),
                            }
                        } else {
                            match guard.execute_batch("ROLLBACK;") {
                                Ok(()) => {
                                    *manual_active = !guard.is_autocommit();
                                    "rolled back all prior statements in batch".to_string()
                                }
                                Err(rb_err) => {
                                    *manual_active = !guard.is_autocommit();
                                    format!("ROLLBACK FAILED: {}", rb_err)
                                }
                            }
                        };
                        return Err(AppError::Db(format!(
                            "Batch failed at statement #{}/{} ({} executed prior): {}. Status: {}",
                            idx + 1,
                            total_stmts,
                            executed,
                            reason,
                            rb_status
                        )));
                    }
                }

                if use_savepoint {
                    guard
                        .execute_batch(&format!("RELEASE SAVEPOINT {};", sp_name))
                        .map_err(|e| AppError::Db(format!("Failed to release savepoint: {}", e)))?;
                } else {
                    if let Err(commit_err) = guard.execute_batch("COMMIT;") {
                        // SQLite leaves the transaction open when COMMIT fails (e.g. deferred foreign key violation).
                        // Explicitly roll back our auto-started batch transaction and verify is_autocommit().
                        if !guard.is_autocommit() {
                            match guard.execute_batch("ROLLBACK;") {
                                Ok(()) => {
                                    let still_active = !guard.is_autocommit();
                                    *manual_active = still_active;
                                    if still_active {
                                        return Err(AppError::Db(format!(
                                            "Failed to commit batch: {}. Rollback ran but SQLite still reports an open transaction.",
                                            commit_err
                                        )));
                                    }
                                    return Err(AppError::Db(format!(
                                        "Failed to commit batch: {}. Batch transaction was rolled back cleanly.",
                                        commit_err
                                    )));
                                }
                                Err(rb_err) => {
                                    let still_active = !guard.is_autocommit();
                                    *manual_active = still_active;
                                    return Err(AppError::Db(format!(
                                        "Failed to commit batch: {}. CRITICAL: automatic ROLLBACK failed: {} (transaction active: {}).",
                                        commit_err, rb_err, still_active
                                    )));
                                }
                            }
                        }
                        *manual_active = false;
                        return Err(AppError::Db(format!(
                            "Failed to commit batch: {}",
                            commit_err
                        )));
                    }
                    *manual_active = !guard.is_autocommit();
                }

                Ok(DbQueryResult {
                    columns: Vec::new(),
                    rows: Vec::new(),
                    affected_rows: total_affected,
                    execution_ms: started.elapsed().as_millis() as u64,
                    raw_json: None,
                    message: Some(format!(
                        "Committed {} statement(s), {} row(s) affected",
                        executed, total_affected
                    )),
                    total_rows: None,
                })
            }
            ActiveDbClient::Mysql(pool) => {
                let mut pinned_guard = tx_mysql.lock().await;
                let use_savepoint = pinned_guard.is_some();
                let mut owned_conn = if use_savepoint {
                    None
                } else {
                    let mut c = pool
                        .acquire()
                        .await
                        .map_err(|e| AppError::Db(e.to_string()))?;
                    if let Some(ns) = namespace.filter(|s| !s.trim().is_empty()) {
                        let _ = sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
                            "USE {}",
                            quote_mysql_ident(ns)
                        )))
                        .execute(&mut *c)
                        .await;
                    }
                    (&mut *c)
                        .execute("BEGIN")
                        .await
                        .map_err(|e| AppError::Db(format!("Failed to begin batch transaction: {}", e)))?;
                    Some(c)
                };

                let conn_ref = if let Some(ref mut c) = *pinned_guard {
                    sqlx::raw_sql(sqlx::AssertSqlSafe(format!("SAVEPOINT {}", sp_name)))
                        .execute(&mut **c)
                        .await
                        .map_err(|e| AppError::Db(format!("Failed to create savepoint: {}", e)))?;
                    c
                } else {
                    owned_conn.as_mut().unwrap()
                };

                let mut total_affected = 0u64;
                let mut executed = 0usize;
                for (idx, stmt_sql) in non_empty.iter().enumerate() {
                    let step_res = mysql_exec_on_conn(conn_ref, namespace, stmt_sql).await;
                    let err_detail = match step_res {
                        Ok(r) => {
                            if let Some(limit) = max_affected_per_statement {
                                if r.affected_rows > limit {
                                    Some(format!(
                                        "affected {} row(s), exceeding safety limit of {} row(s)",
                                        r.affected_rows, limit
                                    ))
                                } else if let Some(min_lim) = min_affected_per_statement {
                                    if r.affected_rows < min_lim {
                                        Some(format!(
                                            "affected {} row(s), below expected minimum of {} row(s) (target row not found or already changed)",
                                            r.affected_rows, min_lim
                                        ))
                                    } else {
                                        total_affected += r.affected_rows;
                                        executed += 1;
                                        None
                                    }
                                } else {
                                    total_affected += r.affected_rows;
                                    executed += 1;
                                    None
                                }
                            } else if let Some(min_lim) = min_affected_per_statement {
                                if r.affected_rows < min_lim {
                                    Some(format!(
                                        "affected {} row(s), below expected minimum of {} row(s) (target row not found or already changed)",
                                        r.affected_rows, min_lim
                                    ))
                                } else {
                                    total_affected += r.affected_rows;
                                    executed += 1;
                                    None
                                }
                            } else {
                                total_affected += r.affected_rows;
                                executed += 1;
                                None
                            }
                        }
                        Err(e) => Some(e.to_string()),
                    };

                    if let Some(reason) = err_detail {
                        let rb_status = if use_savepoint {
                            match sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
                                "ROLLBACK TO SAVEPOINT {}",
                                sp_name
                            )))
                            .execute(&mut **conn_ref)
                            .await
                            {
                                Ok(_) => {
                                    let _ = sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
                                        "RELEASE SAVEPOINT {}",
                                        sp_name
                                    )))
                                    .execute(&mut **conn_ref)
                                    .await;
                                    "rolled back batch to savepoint (outer transaction preserved)".to_string()
                                }
                                Err(rb_err) => format!("ROLLBACK TO SAVEPOINT FAILED: {}", rb_err),
                            }
                        } else {
                            match (&mut **conn_ref).execute("ROLLBACK").await {
                                Ok(_) => "rolled back all prior statements in batch".to_string(),
                                Err(rb_err) => format!("ROLLBACK FAILED: {}", rb_err),
                            }
                        };
                        return Err(AppError::Db(format!(
                            "Batch failed at statement #{}/{} ({} executed prior): {}. Status: {}",
                            idx + 1,
                            total_stmts,
                            executed,
                            reason,
                            rb_status
                        )));
                    }
                }

                if use_savepoint {
                    sqlx::raw_sql(sqlx::AssertSqlSafe(format!("RELEASE SAVEPOINT {}", sp_name)))
                        .execute(&mut **conn_ref)
                        .await
                        .map_err(|e| AppError::Db(format!("Failed to release savepoint: {}", e)))?;
                } else if let Err(commit_err) = (&mut **conn_ref).execute("COMMIT").await {
                    let rb = (&mut **conn_ref).execute("ROLLBACK").await;
                    let rb_note = match rb {
                        Ok(_) => "Batch transaction was rolled back cleanly.".to_string(),
                        Err(rb_err) => format!("Automatic ROLLBACK also failed: {}", rb_err),
                    };
                    return Err(AppError::Db(format!(
                        "Failed to commit batch: {}. {}",
                        commit_err, rb_note
                    )));
                }

                Ok(DbQueryResult {
                    columns: Vec::new(),
                    rows: Vec::new(),
                    affected_rows: total_affected,
                    execution_ms: started.elapsed().as_millis() as u64,
                    raw_json: None,
                    message: Some(format!(
                        "Committed {} statement(s), {} row(s) affected",
                        executed, total_affected
                    )),
                    total_rows: None,
                })
            }
            ActiveDbClient::Postgres(pool) => {
                let mut pinned_guard = tx_pg.lock().await;
                let use_savepoint = pinned_guard.is_some();
                let mut owned_conn = if use_savepoint {
                    None
                } else {
                    let mut c = pool
                        .acquire()
                        .await
                        .map_err(|e| AppError::Db(e.to_string()))?;
                    if let Some(ns) = namespace.filter(|s| !s.trim().is_empty()) {
                        let _ = sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
                            "SET search_path TO {}",
                            quote_pg_ident(ns)
                        )))
                        .execute(&mut *c)
                        .await;
                    }
                    (&mut *c)
                        .execute("BEGIN")
                        .await
                        .map_err(|e| AppError::Db(format!("Failed to begin batch transaction: {}", e)))?;
                    Some(c)
                };

                let conn_ref = if let Some(ref mut c) = *pinned_guard {
                    sqlx::raw_sql(sqlx::AssertSqlSafe(format!("SAVEPOINT {}", sp_name)))
                        .execute(&mut **c)
                        .await
                        .map_err(|e| AppError::Db(format!("Failed to create savepoint: {}", e)))?;
                    c
                } else {
                    owned_conn.as_mut().unwrap()
                };

                let mut total_affected = 0u64;
                let mut executed = 0usize;
                for (idx, stmt_sql) in non_empty.iter().enumerate() {
                    let step_res = pg_exec_on_conn(conn_ref, namespace, stmt_sql).await;
                    let err_detail = match step_res {
                        Ok(r) => {
                            if let Some(limit) = max_affected_per_statement {
                                if r.affected_rows > limit {
                                    Some(format!(
                                        "affected {} row(s), exceeding safety limit of {} row(s)",
                                        r.affected_rows, limit
                                    ))
                                } else if let Some(min_lim) = min_affected_per_statement {
                                    if r.affected_rows < min_lim {
                                        Some(format!(
                                            "affected {} row(s), below expected minimum of {} row(s) (target row not found or already changed)",
                                            r.affected_rows, min_lim
                                        ))
                                    } else {
                                        total_affected += r.affected_rows;
                                        executed += 1;
                                        None
                                    }
                                } else {
                                    total_affected += r.affected_rows;
                                    executed += 1;
                                    None
                                }
                            } else if let Some(min_lim) = min_affected_per_statement {
                                if r.affected_rows < min_lim {
                                    Some(format!(
                                        "affected {} row(s), below expected minimum of {} row(s) (target row not found or already changed)",
                                        r.affected_rows, min_lim
                                    ))
                                } else {
                                    total_affected += r.affected_rows;
                                    executed += 1;
                                    None
                                }
                            } else {
                                total_affected += r.affected_rows;
                                executed += 1;
                                None
                            }
                        }
                        Err(e) => Some(e.to_string()),
                    };

                    if let Some(reason) = err_detail {
                        let rb_status = if use_savepoint {
                            match sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
                                "ROLLBACK TO SAVEPOINT {}",
                                sp_name
                            )))
                            .execute(&mut **conn_ref)
                            .await
                            {
                                Ok(_) => {
                                    let _ = sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
                                        "RELEASE SAVEPOINT {}",
                                        sp_name
                                    )))
                                    .execute(&mut **conn_ref)
                                    .await;
                                    "rolled back batch to savepoint (outer transaction preserved)".to_string()
                                }
                                Err(rb_err) => format!("ROLLBACK TO SAVEPOINT FAILED: {}", rb_err),
                            }
                        } else {
                            match (&mut **conn_ref).execute("ROLLBACK").await {
                                Ok(_) => "rolled back all prior statements in batch".to_string(),
                                Err(rb_err) => format!("ROLLBACK FAILED: {}", rb_err),
                            }
                        };
                        return Err(AppError::Db(format!(
                            "Batch failed at statement #{}/{} ({} executed prior): {}. Status: {}",
                            idx + 1,
                            total_stmts,
                            executed,
                            reason,
                            rb_status
                        )));
                    }
                }

                if use_savepoint {
                    sqlx::raw_sql(sqlx::AssertSqlSafe(format!("RELEASE SAVEPOINT {}", sp_name)))
                        .execute(&mut **conn_ref)
                        .await
                        .map_err(|e| AppError::Db(format!("Failed to release savepoint: {}", e)))?;
                } else if let Err(commit_err) = (&mut **conn_ref).execute("COMMIT").await {
                    let rb = (&mut **conn_ref).execute("ROLLBACK").await;
                    let rb_note = match rb {
                        Ok(_) => "Batch transaction was rolled back cleanly.".to_string(),
                        Err(rb_err) => format!("Automatic ROLLBACK also failed: {}", rb_err),
                    };
                    return Err(AppError::Db(format!(
                        "Failed to commit batch: {}. {}",
                        commit_err, rb_note
                    )));
                }

                Ok(DbQueryResult {
                    columns: Vec::new(),
                    rows: Vec::new(),
                    affected_rows: total_affected,
                    execution_ms: started.elapsed().as_millis() as u64,
                    raw_json: None,
                    message: Some(format!(
                        "Committed {} statement(s), {} row(s) affected",
                        executed, total_affected
                    )),
                    total_rows: None,
                })
            }
            _ => {
                // Non-transactional engines (ClickHouse / Redis / MongoDB / ES)
                let mut total_affected = 0u64;
                let mut executed = 0usize;
                for (idx, stmt_sql) in non_empty.iter().enumerate() {
                    match self.execute_query(runtime_id, namespace, stmt_sql, None).await {
                        Ok(res) => {
                            total_affected += res.affected_rows;
                            executed += 1;
                        }
                        Err(e) => {
                            return Err(AppError::Db(format!(
                                "Batch failed at statement #{}/{} ({} already executed; engine does not support atomic rollback): {}",
                                idx + 1,
                                total_stmts,
                                executed,
                                e
                            )));
                        }
                    }
                }
                Ok(DbQueryResult {
                    columns: Vec::new(),
                    rows: Vec::new(),
                    affected_rows: total_affected,
                    execution_ms: started.elapsed().as_millis() as u64,
                    raw_json: None,
                    message: Some(format!(
                        "Executed {} statement(s), {} row(s) affected",
                        executed, total_affected
                    )),
                    total_rows: None,
                })
            }
        }
    }

    pub async fn list_namespaces(&self, runtime_id: &str) -> AppResult<Vec<DbNamespace>> {
        let client = self.get_client(runtime_id).await?;
        match client.as_ref() {
            ActiveDbClient::Mysql(pool) => mysql_list_namespaces(pool).await,
            ActiveDbClient::Postgres(pool) => pg_list_namespaces(pool).await,
            ActiveDbClient::Sqlite(_) => Ok(vec![DbNamespace {
                name: "main".to_string(),
                meta: None,
            }]),
            ActiveDbClient::Clickhouse {
                client,
                base_url,
                username,
                password,
                ..
            } => {
                let res = clickhouse_execute_query(
                    client,
                    base_url,
                    username,
                    password.as_deref(),
                    None,
                    "SHOW DATABASES",
                )
                .await?;
                Ok(res
                    .rows
                    .into_iter()
                    .filter_map(|r| {
                        r.first().and_then(|v| v.as_str()).map(|s| DbNamespace {
                            name: s.to_string(),
                            meta: None,
                        })
                    })
                    .collect())
            }
            ActiveDbClient::Redis { client, .. } => redis_list_namespaces(client).await,
            ActiveDbClient::Mongodb { client, default_db } => {
                mongo_list_namespaces(client, default_db).await
            }
            ActiveDbClient::Elasticsearch { .. } => Ok(vec![DbNamespace {
                name: "indices".to_string(),
                meta: None,
            }]),
        }
    }

    pub async fn list_objects(
        &self,
        runtime_id: &str,
        namespace: &str,
        pattern: Option<&str>,
    ) -> AppResult<Vec<DbObjectItem>> {
        let client = self.get_client(runtime_id).await?;
        match client.as_ref() {
            ActiveDbClient::Mysql(pool) => mysql_list_objects(pool, namespace).await,
            ActiveDbClient::Postgres(pool) => pg_list_objects(pool, namespace).await,
            ActiveDbClient::Sqlite(conn) => sqlite_list_objects(conn).await,
            ActiveDbClient::Clickhouse {
                client,
                base_url,
                username,
                password,
                ..
            } => {
                let sql = format!(
                    "SELECT name, engine, total_rows, total_bytes FROM system.tables WHERE database = '{}' ORDER BY name",
                    namespace.replace('\'', "''")
                );
                let res = clickhouse_execute_query(
                    client,
                    base_url,
                    username,
                    password.as_deref(),
                    Some(namespace),
                    &sql,
                )
                .await?;
                Ok(res
                    .rows
                    .into_iter()
                    .map(|r| {
                        let name = r.first().and_then(|v| v.as_str()).unwrap_or("").to_string();
                        let engine = r.get(1).and_then(|v| v.as_str()).map(String::from);
                        let rows = r.get(2).and_then(|v| {
                            v.as_u64()
                                .or_else(|| v.as_str().and_then(|s| s.parse::<u64>().ok()))
                        });
                        let bytes = r.get(3).and_then(|v| {
                            v.as_u64()
                                .or_else(|| v.as_str().and_then(|s| s.parse::<u64>().ok()))
                        });
                        DbObjectItem {
                            name,
                            kind: "table".to_string(),
                            namespace: namespace.to_string(),
                            row_count: rows,
                            size_bytes: bytes,
                            extra: engine,
                        }
                    })
                    .collect())
            }
            ActiveDbClient::Redis { client, default_db } => {
                let ns = if namespace.trim().is_empty() {
                    format!("db{}", default_db)
                } else {
                    namespace.to_string()
                };
                redis_scan_keys(client, &ns, pattern.unwrap_or("*"), 200).await
            }
            ActiveDbClient::Mongodb { client, .. } => {
                mongo_list_collections(client, namespace).await
            }
            ActiveDbClient::Elasticsearch {
                client,
                base_url,
                username,
                password,
            } => es_list_indices(client, base_url, username, password.as_deref()).await,
        }
    }

    pub async fn describe_object(
        &self,
        runtime_id: &str,
        namespace: &str,
        object: &str,
    ) -> AppResult<Vec<DbColumnInfo>> {
        let client = self.get_client(runtime_id).await?;
        match client.as_ref() {
            ActiveDbClient::Mysql(pool) => mysql_describe_object(pool, namespace, object).await,
            ActiveDbClient::Postgres(pool) => pg_describe_object(pool, namespace, object).await,
            ActiveDbClient::Sqlite(conn) => sqlite_describe_object(conn, object).await,
            ActiveDbClient::Clickhouse {
                client,
                base_url,
                username,
                password,
                ..
            } => {
                let sql = format!(
                    "DESCRIBE TABLE {}.{}",
                    quote_mysql_ident(namespace),
                    quote_mysql_ident(object)
                );
                let res = clickhouse_execute_query(
                    client,
                    base_url,
                    username,
                    password.as_deref(),
                    Some(namespace),
                    &sql,
                )
                .await?;
                Ok(res
                    .rows
                    .into_iter()
                    .map(|r| DbColumnInfo {
                        name: r.first().and_then(|v| v.as_str()).unwrap_or("").to_string(),
                        data_type: r.get(1).and_then(|v| v.as_str()).unwrap_or("").to_string(),
                        nullable: r
                            .get(1)
                            .and_then(|v| v.as_str())
                            .map(|t| t.starts_with("Nullable("))
                            .unwrap_or(false),
                        key_kind: None,
                        default_value: r
                            .get(3)
                            .and_then(|v| v.as_str())
                            .filter(|s| !s.is_empty())
                            .map(String::from),
                        extra: r
                            .get(2)
                            .and_then(|v| v.as_str())
                            .filter(|s| !s.is_empty())
                            .map(String::from),
                    })
                    .collect())
            }
            ActiveDbClient::Elasticsearch {
                client,
                base_url,
                username,
                password,
            } => es_describe_index(client, base_url, username, password.as_deref(), object).await,
            ActiveDbClient::Redis { .. } | ActiveDbClient::Mongodb { .. } => Ok(vec![]),
        }
    }

    pub async fn preview_object(
        &self,
        runtime_id: &str,
        namespace: &str,
        object: &str,
        limit: u64,
        offset: u64,
        filter_json: Option<&str>,
        where_clause: Option<&str>,
        order_by: Option<&str>,
        order_dir: Option<&str>,
        sort_json: Option<&str>,
        projection_json: Option<&str>,
    ) -> AppResult<DbQueryResult> {
        let lim = limit.clamp(1, 2000);
        let (client, tx_mysql, tx_pg) = {
            let map = self.active.read().await;
            let entry = map
                .get(runtime_id)
                .ok_or_else(|| AppError::NotFound("Database connection is not active".into()))?;
            (entry.client.clone(), entry.tx_mysql.clone(), entry.tx_pg.clone())
        };
        let where_sql = where_clause
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| format!(" WHERE {}", s))
            .unwrap_or_default();
        let dir = match order_dir.map(|s| s.to_ascii_uppercase()).as_deref() {
            Some("DESC") => "DESC",
            _ => "ASC",
        };
        let explicit_desc = dir == "DESC";
        match client.as_ref() {
            ActiveDbClient::Mysql(pool) => {
                let tbl = format!("{}.{}", quote_mysql_ident(namespace), quote_mysql_ident(object));
                let meta = mysql_table_metadata(pool, namespace, object).await.ok();
                let pk_cols = meta
                    .as_ref()
                    .map(|m| fk_nav::extract_pk_columns(&m.indexes, &m.columns))
                    .unwrap_or_default();
                let cols = meta.as_ref().map(|m| m.columns.as_slice()).unwrap_or(&[]);
                let terms = fk_nav::resolve_order_terms(
                    fk_nav::SqlDialect::Mysql,
                    order_by,
                    explicit_desc,
                    &pk_cols,
                    cols,
                    false,
                );
                let ord_sql = fk_nav::build_order_by_sql(fk_nav::SqlDialect::Mysql, &terms);
                let sql = format!("SELECT * FROM {}{}{} LIMIT {} OFFSET {}", tbl, where_sql, ord_sql, lim, offset);
                let count_sql = format!("SELECT COUNT(*) FROM {}{}", tbl, where_sql);

                // Reuse pinned manual-transaction connection so uncommitted grid edits & total count remain visible (#12)
                let mut pinned = tx_mysql.lock().await;
                if let Some(conn) = pinned.as_mut() {
                    let mut res = mysql_execute_query_on_conn(&mut **conn, Some(namespace), &sql).await?;
                    if let Ok(row) = sqlx::raw_sql(sqlx::AssertSqlSafe(count_sql))
                        .fetch_one(&mut **conn)
                        .await
                    {
                        res.total_rows = row
                            .try_get::<i64, _>(0)
                            .ok()
                            .map(|v| v.max(0) as u64)
                            .or_else(|| row.try_get::<u64, _>(0).ok())
                            .or_else(|| {
                                row.try_get::<String, _>(0)
                                    .ok()
                                    .and_then(|s| s.parse::<u64>().ok())
                            });
                    }
                    Ok(res)
                } else {
                    drop(pinned);
                    let mut res = mysql_execute_query(pool, Some(namespace), &sql).await?;
                    if let Ok(row) = sqlx::raw_sql(sqlx::AssertSqlSafe(count_sql))
                        .fetch_one(pool)
                        .await
                    {
                        res.total_rows = row
                            .try_get::<i64, _>(0)
                            .ok()
                            .map(|v| v.max(0) as u64)
                            .or_else(|| row.try_get::<u64, _>(0).ok())
                            .or_else(|| {
                                row.try_get::<String, _>(0)
                                    .ok()
                                    .and_then(|s| s.parse::<u64>().ok())
                            });
                    }
                    Ok(res)
                }
            }
            ActiveDbClient::Postgres(pool) => {
                let tbl = format!("{}.{}", quote_pg_ident(namespace), quote_pg_ident(object));
                let meta = pg_table_metadata(pool, namespace, object).await.ok();
                let pk_cols = meta
                    .as_ref()
                    .map(|m| fk_nav::extract_pk_columns(&m.indexes, &m.columns))
                    .unwrap_or_default();
                let cols = meta.as_ref().map(|m| m.columns.as_slice()).unwrap_or(&[]);
                let terms = fk_nav::resolve_order_terms(
                    fk_nav::SqlDialect::Postgres,
                    order_by,
                    explicit_desc,
                    &pk_cols,
                    cols,
                    false,
                );
                let ord_sql = fk_nav::build_order_by_sql(fk_nav::SqlDialect::Postgres, &terms);
                let sql = format!("SELECT * FROM {}{}{} LIMIT {} OFFSET {}", tbl, where_sql, ord_sql, lim, offset);
                let count_sql = format!("SELECT COUNT(*) FROM {}{}", tbl, where_sql);

                // Reuse pinned manual-transaction connection so uncommitted grid edits & total count remain visible (#12)
                let mut pinned = tx_pg.lock().await;
                if let Some(conn) = pinned.as_mut() {
                    let mut res = pg_execute_query_on_conn(&mut **conn, None, &sql).await?;
                    if let Ok(row) = sqlx::query(sqlx::AssertSqlSafe(count_sql))
                        .fetch_one(&mut **conn)
                        .await
                    {
                        res.total_rows = row.try_get::<i64, _>(0).ok().map(|v| v.max(0) as u64);
                    }
                    Ok(res)
                } else {
                    drop(pinned);
                    let mut res = pg_execute_query(pool, Some(namespace), &sql).await?;
                    if let Ok(row) = sqlx::query(sqlx::AssertSqlSafe(count_sql))
                        .fetch_one(pool)
                        .await
                    {
                        res.total_rows = row.try_get::<i64, _>(0).ok().map(|v| v.max(0) as u64);
                    }
                    Ok(res)
                }
            }
            ActiveDbClient::Sqlite(conn) => {
                let tbl = quote_pg_ident(object);
                let meta = sqlite_table_metadata(conn, object).await.ok();
                let pk_cols = meta
                    .as_ref()
                    .map(|m| fk_nav::extract_pk_columns(&m.indexes, &m.columns))
                    .unwrap_or_default();
                let cols = meta.as_ref().map(|m| m.columns.as_slice()).unwrap_or(&[]);
                let without_rowid = {
                    let g = conn.lock().await;
                    fk_nav::sqlite_is_without_rowid(&g, object)
                };
                let terms = fk_nav::resolve_order_terms(
                    fk_nav::SqlDialect::Sqlite,
                    order_by,
                    explicit_desc,
                    &pk_cols,
                    cols,
                    without_rowid,
                );
                let ord_sql = fk_nav::build_order_by_sql(fk_nav::SqlDialect::Sqlite, &terms);
                let sql = format!("SELECT * FROM {}{}{} LIMIT {} OFFSET {}", tbl, where_sql, ord_sql, lim, offset);
                let mut res = sqlite_execute_query(conn, &sql).await?;
                let count_sql = format!("SELECT COUNT(*) FROM {}{}", tbl, where_sql);
                let guard = conn.lock().await;
                if let Ok(cnt) = guard.query_row(&count_sql, [], |r| r.get::<_, i64>(0)) {
                    res.total_rows = Some(cnt.max(0) as u64);
                }
                Ok(res)
            }
            ActiveDbClient::Clickhouse {
                client,
                base_url,
                username,
                password,
                ..
            } => {
                let tbl = format!("{}.{}", quote_mysql_ident(namespace), quote_mysql_ident(object));
                let ord_sql = order_by
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|c| format!(" ORDER BY {} {}", quote_mysql_ident(c), dir))
                    .unwrap_or_default();
                let sql = format!("SELECT * FROM {}{}{} LIMIT {} OFFSET {}", tbl, where_sql, ord_sql, lim, offset);
                let mut res = clickhouse_execute_query(
                    client,
                    base_url,
                    username,
                    password.as_deref(),
                    Some(namespace),
                    &sql,
                )
                .await?;
                let count_sql = format!("SELECT count() FROM {}{}", tbl, where_sql);
                if let Ok(cnt_res) = clickhouse_execute_query(
                    client,
                    base_url,
                    username,
                    password.as_deref(),
                    Some(namespace),
                    &count_sql,
                )
                .await
                {
                    res.total_rows = cnt_res
                        .rows
                        .first()
                        .and_then(|r| r.first())
                        .and_then(|v| v.as_u64().or_else(|| v.as_str()?.parse().ok()));
                }
                Ok(res)
            }
            ActiveDbClient::Mongodb { client, .. } => {
                mongo_find_advanced(
                    client,
                    namespace,
                    object,
                    filter_json,
                    sort_json,
                    projection_json,
                    lim as i64,
                    offset,
                )
                .await
            }
            ActiveDbClient::Elasticsearch {
                client,
                base_url,
                username,
                password,
            } => {
                let body = match filter_json.filter(|s| !s.trim().is_empty()) {
                    Some(q) => q.to_string(),
                    None => serde_json::json!({
                        "from": offset,
                        "size": lim,
                        "query": { "match_all": {} }
                    })
                    .to_string(),
                };
                let path = format!("/{}/_search", object);
                es_send_request(
                    client,
                    base_url,
                    username,
                    password.as_deref(),
                    "POST",
                    &path,
                    Some(&body),
                )
                .await
            }
            ActiveDbClient::Redis { client, .. } => {
                let detail =
                    redis_get_key_detail(client, namespace, object, offset, lim).await?;
                let val = serde_json::to_value(&detail).unwrap_or(Value::Null);
                Ok(DbQueryResult {
                    columns: vec!["key".into(), "type".into(), "ttl".into(), "value".into()],
                    rows: vec![vec![
                        Value::String(detail.key),
                        Value::String(detail.key_type),
                        serde_json::json!(detail.ttl_secs),
                        detail.value,
                    ]],
                    affected_rows: 1,
                    execution_ms: 0,
                    raw_json: Some(val),
                    message: None,
                    total_rows: Some(1),
                })
            }
        }
    }

    pub async fn execute_query(
        &self,
        runtime_id: &str,
        namespace: Option<&str>,
        query: &str,
        query_id: Option<&str>,
    ) -> AppResult<DbQueryResult> {
        let (client, tx_mysql, tx_pg, cancel_tokens) = {
            let map = self.active.read().await;
            let entry = map
                .get(runtime_id)
                .ok_or_else(|| AppError::NotFound("Database connection is not active".into()))?;
            (
                entry.client.clone(),
                entry.tx_mysql.clone(),
                entry.tx_pg.clone(),
                entry.cancel_tokens.clone(),
            )
        };

        let query_id = query_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let (tx_cancel, rx_cancel) = oneshot::channel::<()>();
        {
            let mut tokens = cancel_tokens.lock().await;
            tokens.insert(query_id.clone(), tx_cancel);
        }

        let tx_ctrl = classify_sql_tx_control(query);
        let exec_fut = async {
            match client.as_ref() {
                ActiveDbClient::Mysql(pool) => {
                    let mut pinned = tx_mysql.lock().await;
                    if let Some(conn) = pinned.as_mut() {
                        let res = mysql_exec_on_conn(conn, namespace, query).await;
                        if matches!(tx_ctrl, SqlTxControl::Commit | SqlTxControl::Rollback)
                            && (res.is_ok() || tx_ctrl == SqlTxControl::Rollback)
                        {
                            *pinned = None;
                        }
                        res
                    } else if tx_ctrl == SqlTxControl::Begin {
                        let mut conn = pool
                            .acquire()
                            .await
                            .map_err(|e| AppError::Db(format!("MySQL pool error: {}", e)))?;
                        let res = mysql_exec_on_conn(&mut conn, namespace, query).await;
                        if res.is_ok() {
                            *pinned = Some(conn);
                        }
                        res
                    } else {
                        drop(pinned);
                        mysql_execute_query(pool, namespace, query).await
                    }
                }
                ActiveDbClient::Postgres(pool) => {
                    let mut pinned = tx_pg.lock().await;
                    if let Some(conn) = pinned.as_mut() {
                        let res = pg_exec_on_conn(conn, namespace, query).await;
                        if matches!(tx_ctrl, SqlTxControl::Commit | SqlTxControl::Rollback)
                            && (res.is_ok() || tx_ctrl == SqlTxControl::Rollback)
                        {
                            *pinned = None;
                        }
                        res
                    } else if tx_ctrl == SqlTxControl::Begin {
                        let mut conn = pool
                            .acquire()
                            .await
                            .map_err(|e| AppError::Db(format!("PostgreSQL pool error: {}", e)))?;
                        let res = pg_exec_on_conn(&mut conn, namespace, query).await;
                        if res.is_ok() {
                            *pinned = Some(conn);
                        }
                        res
                    } else {
                        drop(pinned);
                        pg_execute_query(pool, namespace, query).await
                    }
                }
                ActiveDbClient::Sqlite(conn) => sqlite_execute_query(conn, query).await,
                ActiveDbClient::Clickhouse {
                    client,
                    base_url,
                    username,
                    password,
                    default_db,
                } => {
                    let db = namespace.or(if default_db.is_empty() {
                        None
                    } else {
                        Some(default_db.as_str())
                    });
                    clickhouse_execute_query(
                        client,
                        base_url,
                        username,
                        password.as_deref(),
                        db,
                        query,
                    )
                    .await
                }
                ActiveDbClient::Redis { client, default_db } => {
                    let ns = namespace
                        .filter(|s| !s.trim().is_empty())
                        .map(|s| s.to_string())
                        .unwrap_or_else(|| format!("db{}", default_db));
                    redis_exec_command(client, &ns, query).await
                }
                ActiveDbClient::Mongodb { client, default_db } => {
                    let db = namespace
                        .filter(|s| !s.trim().is_empty())
                        .unwrap_or(if default_db.is_empty() {
                            "admin"
                        } else {
                            default_db.as_str()
                        });
                    mongo_run_query(client, db, query).await
                }
                ActiveDbClient::Elasticsearch {
                    client,
                    base_url,
                    username,
                    password,
                } => {
                    let trimmed = query.trim();
                    let mut lines = trimmed.lines();
                    let first = lines.next().unwrap_or("");
                    let parts: Vec<&str> = first.split_whitespace().collect();
                    if parts.len() >= 2
                        && matches!(
                            parts[0].to_ascii_uppercase().as_str(),
                            "GET" | "POST" | "PUT" | "DELETE" | "HEAD"
                        )
                    {
                        let rest: String = lines.collect::<Vec<_>>().join("\n");
                        es_send_request(
                            client,
                            base_url,
                            username,
                            password.as_deref(),
                            parts[0],
                            parts[1],
                            if rest.trim().is_empty() {
                                None
                            } else {
                                Some(&rest)
                            },
                        )
                        .await
                    } else {
                        es_send_request(
                            client,
                            base_url,
                            username,
                            password.as_deref(),
                            "POST",
                            "/_search",
                            Some(trimmed),
                        )
                        .await
                    }
                }
            }
        };

        let result = tokio::select! {
            res = exec_fut => res,
            cancel_res = rx_cancel => match cancel_res {
                Ok(()) => Err(AppError::Db("Query cancelled by user".into())),
                Err(_) => Err(AppError::Db("Query execution interrupted".into())),
            },
        };

        {
            let mut tokens = cancel_tokens.lock().await;
            tokens.remove(&query_id);
        }
        result
    }

    pub async fn cancel_query(
        &self,
        runtime_id: &str,
        query_id: Option<&str>,
    ) -> AppResult<()> {
        let cancel_tokens = {
            let map = self.active.read().await;
            map.get(runtime_id).map(|e| e.cancel_tokens.clone())
        };
        if let Some(tokens) = cancel_tokens {
            let mut guard = tokens.lock().await;
            if let Some(qid) = query_id.map(str::trim).filter(|s| !s.is_empty()) {
                if let Some(tx) = guard.remove(qid) {
                    let _ = tx.send(());
                }
            } else {
                for (_, tx) in guard.drain() {
                    let _ = tx.send(());
                }
            }
        }
        Ok(())
    }

    pub async fn tx_begin(&self, runtime_id: &str, namespace: Option<&str>) -> AppResult<()> {
        let (client, tx_mysql, tx_pg, tx_sqlite) = {
            let map = self.active.read().await;
            let e = map
                .get(runtime_id)
                .ok_or_else(|| AppError::NotFound("Database connection is not active".into()))?;
            (
                e.client.clone(),
                e.tx_mysql.clone(),
                e.tx_pg.clone(),
                e.tx_sqlite_active.clone(),
            )
        };
        match client.as_ref() {
            ActiveDbClient::Mysql(pool) => {
                let mut pinned = tx_mysql.lock().await;
                if pinned.is_some() {
                    return Err(AppError::Db(
                        "A manual transaction is already active on this connection. Commit or roll it back before starting a new transaction.".into(),
                    ));
                }
                let mut conn = pool.acquire().await.map_err(|e| AppError::Db(e.to_string()))?;
                if let Some(ns) = namespace.filter(|s| !s.trim().is_empty()) {
                    let _ = sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
                        "USE {}",
                        quote_mysql_ident(ns)
                    )))
                    .execute(&mut *conn)
                    .await;
                }
                (&mut *conn)
                    .execute("BEGIN")
                    .await
                    .map_err(|e| AppError::Db(e.to_string()))?;
                *pinned = Some(conn);
                Ok(())
            }
            ActiveDbClient::Postgres(pool) => {
                let mut pinned = tx_pg.lock().await;
                if pinned.is_some() {
                    return Err(AppError::Db(
                        "A manual transaction is already active on this connection. Commit or roll it back before starting a new transaction.".into(),
                    ));
                }
                let mut conn = pool.acquire().await.map_err(|e| AppError::Db(e.to_string()))?;
                if let Some(ns) = namespace.filter(|s| !s.trim().is_empty()) {
                    let _ = sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
                        "SET search_path TO {}",
                        quote_pg_ident(ns)
                    )))
                    .execute(&mut *conn)
                    .await;
                }
                (&mut *conn)
                    .execute("BEGIN")
                    .await
                    .map_err(|e| AppError::Db(e.to_string()))?;
                *pinned = Some(conn);
                Ok(())
            }
            ActiveDbClient::Sqlite(conn) => {
                let mut active = tx_sqlite.lock().await;
                let guard = conn.lock().await;
                if *active || !guard.is_autocommit() {
                    return Err(AppError::Db(
                        "A manual transaction is already active on this connection. Commit or roll it back before starting a new transaction.".into(),
                    ));
                }
                guard
                    .execute_batch("BEGIN TRANSACTION;")
                    .map_err(|e| AppError::Db(e.to_string()))?;
                *active = !guard.is_autocommit();
                Ok(())
            }
            _ => Err(AppError::InvalidInput(
                "Manual transactions are supported on MySQL, PostgreSQL, and SQLite".into(),
            )),
        }
    }

    pub async fn tx_commit(&self, runtime_id: &str) -> AppResult<()> {
        let (client, tx_mysql, tx_pg, tx_sqlite) = {
            let map = self.active.read().await;
            let e = map
                .get(runtime_id)
                .ok_or_else(|| AppError::NotFound("Database connection is not active".into()))?;
            (
                e.client.clone(),
                e.tx_mysql.clone(),
                e.tx_pg.clone(),
                e.tx_sqlite_active.clone(),
            )
        };
        match client.as_ref() {
            ActiveDbClient::Mysql(_) => {
                if let Some(mut conn) = tx_mysql.lock().await.take() {
                    (&mut *conn)
                        .execute("COMMIT")
                        .await
                        .map_err(|e| AppError::Db(e.to_string()))?;
                }
                Ok(())
            }
            ActiveDbClient::Postgres(_) => {
                if let Some(mut conn) = tx_pg.lock().await.take() {
                    (&mut *conn)
                        .execute("COMMIT")
                        .await
                        .map_err(|e| AppError::Db(e.to_string()))?;
                }
                Ok(())
            }
            ActiveDbClient::Sqlite(conn) => {
                let mut active = tx_sqlite.lock().await;
                let guard = conn.lock().await;
                if *active || !guard.is_autocommit() {
                    match guard.execute_batch("COMMIT;") {
                        Ok(()) => {
                            *active = !guard.is_autocommit();
                        }
                        Err(e) => {
                            *active = !guard.is_autocommit();
                            return Err(AppError::Db(format!(
                                "{}{}",
                                e,
                                if *active {
                                    " (transaction remains open — fix and commit again, or ROLLBACK)"
                                } else {
                                    ""
                                }
                            )));
                        }
                    }
                }
                Ok(())
            }
            _ => Ok(()),
        }
    }

    pub async fn tx_rollback(&self, runtime_id: &str) -> AppResult<()> {
        let (client, tx_mysql, tx_pg, tx_sqlite) = {
            let map = self.active.read().await;
            let e = map
                .get(runtime_id)
                .ok_or_else(|| AppError::NotFound("Database connection is not active".into()))?;
            (
                e.client.clone(),
                e.tx_mysql.clone(),
                e.tx_pg.clone(),
                e.tx_sqlite_active.clone(),
            )
        };
        match client.as_ref() {
            ActiveDbClient::Mysql(_) => {
                if let Some(mut conn) = tx_mysql.lock().await.take() {
                    (&mut *conn)
                        .execute("ROLLBACK")
                        .await
                        .map_err(|e| AppError::Db(e.to_string()))?;
                }
                Ok(())
            }
            ActiveDbClient::Postgres(_) => {
                if let Some(mut conn) = tx_pg.lock().await.take() {
                    (&mut *conn)
                        .execute("ROLLBACK")
                        .await
                        .map_err(|e| AppError::Db(e.to_string()))?;
                }
                Ok(())
            }
            ActiveDbClient::Sqlite(conn) => {
                let mut active = tx_sqlite.lock().await;
                let guard = conn.lock().await;
                if *active || !guard.is_autocommit() {
                    let res = guard.execute_batch("ROLLBACK;");
                    *active = !guard.is_autocommit();
                    res.map_err(|e| AppError::Db(e.to_string()))?;
                }
                Ok(())
            }
            _ => Ok(()),
        }
    }

    pub async fn get_table_metadata(
        &self,
        runtime_id: &str,
        namespace: &str,
        table: &str,
    ) -> AppResult<DbTableMetadata> {
        let client = self.get_client(runtime_id).await?;
        match client.as_ref() {
            ActiveDbClient::Mysql(pool) => mysql_table_metadata(pool, namespace, table).await,
            ActiveDbClient::Postgres(pool) => pg_table_metadata(pool, namespace, table).await,
            ActiveDbClient::Sqlite(conn) => sqlite_table_metadata(conn, table).await,
            _ => Ok(DbTableMetadata {
                columns: self.describe_object(runtime_id, namespace, table).await?,
                indexes: vec![],
                foreign_keys: vec![],
            }),
        }
    }

    pub async fn get_er_diagram(
        &self,
        runtime_id: &str,
        namespace: &str,
    ) -> AppResult<DbErDiagram> {
        let client = self.get_client(runtime_id).await?;
        match client.as_ref() {
            ActiveDbClient::Mysql(pool) => mysql_er_diagram(pool, namespace).await,
            ActiveDbClient::Postgres(pool) => pg_er_diagram(pool, namespace).await,
            ActiveDbClient::Sqlite(conn) => sqlite_er_diagram(conn).await,
            _ => Ok(DbErDiagram {
                tables: vec![],
                relations: vec![],
            }),
        }
    }

    pub async fn list_routines(
        &self,
        runtime_id: &str,
        namespace: &str,
    ) -> AppResult<Vec<DbRoutineItem>> {
        let client = self.get_client(runtime_id).await?;
        match client.as_ref() {
            ActiveDbClient::Mysql(pool) => mysql_list_routines(pool, namespace).await,
            ActiveDbClient::Postgres(pool) => pg_list_routines(pool, namespace).await,
            ActiveDbClient::Sqlite(conn) => sqlite_list_routines(conn).await,
            _ => Ok(vec![]),
        }
    }

    pub async fn get_routine_definition(
        &self,
        runtime_id: &str,
        namespace: &str,
        name: &str,
        kind: &str,
    ) -> AppResult<String> {
        let client = self.get_client(runtime_id).await?;
        match client.as_ref() {
            ActiveDbClient::Mysql(pool) => {
                mysql_routine_definition(pool, namespace, name, kind).await
            }
            ActiveDbClient::Postgres(pool) => {
                pg_routine_definition(pool, namespace, name, kind).await
            }
            ActiveDbClient::Sqlite(conn) => sqlite_routine_definition(conn, name).await,
            _ => Ok(String::new()),
        }
    }

    pub async fn dump_sql(
        &self,
        runtime_id: &str,
        namespace: &str,
        tables: &[String],
        include_schema: bool,
        include_data: bool,
    ) -> AppResult<DbDumpResult> {
        let client = self.get_client(runtime_id).await?;
        match client.as_ref() {
            ActiveDbClient::Mysql(pool) => {
                mysql_dump_sql(pool, namespace, tables, include_schema, include_data).await
            }
            ActiveDbClient::Postgres(pool) => {
                pg_dump_sql(pool, namespace, tables, include_schema, include_data).await
            }
            ActiveDbClient::Sqlite(conn) => {
                sqlite_dump_sql(conn, tables, include_schema, include_data).await
            }
            _ => Err(AppError::InvalidInput(
                "SQL dump is supported on MySQL, PostgreSQL, and SQLite".into(),
            )),
        }
    }

    pub async fn redis_key_memory(
        &self,
        runtime_id: &str,
        namespace: &str,
        key: &str,
    ) -> AppResult<Option<u64>> {
        let client = self.get_client(runtime_id).await?;
        match client.as_ref() {
            ActiveDbClient::Redis { client, .. } => redis_key_memory(client, namespace, key).await,
            _ => Err(AppError::InvalidInput("Not a Redis connection".into())),
        }
    }

    pub async fn redis_preview_delete_prefix(
        &self,
        runtime_id: &str,
        namespace: &str,
        literal_prefix: &str,
    ) -> AppResult<RedisPrefixPreview> {
        let client = self.get_client(runtime_id).await?;
        match client.as_ref() {
            ActiveDbClient::Redis { client, .. } => {
                redis_preview_delete_prefix(client, namespace, literal_prefix).await
            }
            _ => Err(AppError::InvalidInput("Not a Redis connection".into())),
        }
    }

    pub async fn redis_delete_pattern(
        &self,
        runtime_id: &str,
        namespace: &str,
        pattern: &str,
        literal_prefix: Option<&str>,
    ) -> AppResult<u64> {
        let client = self.get_client(runtime_id).await?;
        match client.as_ref() {
            ActiveDbClient::Redis { client, .. } => {
                redis_delete_pattern(client, namespace, pattern, literal_prefix).await
            }
            _ => Err(AppError::InvalidInput("Not a Redis connection".into())),
        }
    }

    pub async fn redis_edit_collection(
        &self,
        runtime_id: &str,
        namespace: &str,
        key: &str,
        key_type: &str,
        action: &str,
        field: Option<&str>,
        value: Option<&str>,
        score: Option<f64>,
    ) -> AppResult<()> {
        let client = self.get_client(runtime_id).await?;
        match client.as_ref() {
            ActiveDbClient::Redis { client, .. } => {
                redis_edit_collection(client, namespace, key, key_type, action, field, value, score)
                    .await
            }
            _ => Err(AppError::InvalidInput("Not a Redis connection".into())),
        }
    }

    pub async fn mongo_aggregate(
        &self,
        runtime_id: &str,
        namespace: &str,
        collection: &str,
        pipeline_json: &str,
    ) -> AppResult<DbQueryResult> {
        let client = self.get_client(runtime_id).await?;
        match client.as_ref() {
            ActiveDbClient::Mongodb { client, .. } => {
                mongo_aggregate(client, namespace, collection, pipeline_json).await
            }
            _ => Err(AppError::InvalidInput("Not a MongoDB connection".into())),
        }
    }

    pub async fn mongo_list_indexes(
        &self,
        runtime_id: &str,
        namespace: &str,
        collection: &str,
    ) -> AppResult<Vec<MongoIndexInfo>> {
        let client = self.get_client(runtime_id).await?;
        match client.as_ref() {
            ActiveDbClient::Mongodb { client, .. } => {
                mongo_list_indexes(client, namespace, collection).await
            }
            _ => Err(AppError::InvalidInput("Not a MongoDB connection".into())),
        }
    }

    pub async fn mongo_create_index(
        &self,
        runtime_id: &str,
        namespace: &str,
        collection: &str,
        keys_json: &str,
        unique: bool,
    ) -> AppResult<String> {
        let client = self.get_client(runtime_id).await?;
        match client.as_ref() {
            ActiveDbClient::Mongodb { client, .. } => {
                mongo_create_index(client, namespace, collection, keys_json, unique).await
            }
            _ => Err(AppError::InvalidInput("Not a MongoDB connection".into())),
        }
    }

    pub async fn locate_foreign_key_row(
        &self,
        runtime_id: &str,
        namespace: &str,
        table: &str,
        pairs: &[DbKeyMatchPair],
        page_size: u64,
    ) -> AppResult<DbLocateRowResult> {
        let client = self.get_client(runtime_id).await?;
        match client.as_ref() {
            ActiveDbClient::Mysql(pool) => {
                fk_nav::mysql_locate_row(pool, namespace, table, pairs, page_size).await
            }
            ActiveDbClient::Postgres(pool) => {
                fk_nav::pg_locate_row(pool, namespace, table, pairs, page_size).await
            }
            ActiveDbClient::Sqlite(conn) => {
                fk_nav::sqlite_locate_row(conn, table, pairs, page_size).await
            }
            _ => Err(AppError::InvalidInput(
                "Foreign key row locating is supported for MySQL, MariaDB, PostgreSQL, and SQLite"
                    .into(),
            )),
        }
    }

    pub async fn search_database(
        &self,
        runtime_id: &str,
        namespace: &str,
        keyword: &str,
        max_rows_per_table: u32,
    ) -> AppResult<Vec<DbSearchHit>> {
        let client = self.get_client(runtime_id).await?;
        match client.as_ref() {
            ActiveDbClient::Mysql(pool) => {
                mysql_search_database(pool, namespace, keyword, max_rows_per_table).await
            }
            ActiveDbClient::Postgres(pool) => {
                pg_search_database(pool, namespace, keyword, max_rows_per_table).await
            }
            ActiveDbClient::Sqlite(conn) => {
                sqlite_search_database(conn.clone(), keyword, max_rows_per_table).await
            }
            _ => Err(AppError::InvalidInput(
                "Global database keyword search is supported for MySQL, MariaDB, PostgreSQL, and SQLite".into(),
            )),
        }
    }

    // ---- Redis Specific Operations ----

    pub async fn redis_get_key(
        &self,
        runtime_id: &str,
        namespace: &str,
        key: &str,
        offset: u64,
        limit: u64,
    ) -> AppResult<RedisKeyDetail> {
        let client = self.get_client(runtime_id).await?;
        match client.as_ref() {
            ActiveDbClient::Redis { client, .. } => {
                redis_get_key_detail(client, namespace, key, offset, limit).await
            }
            _ => Err(AppError::InvalidInput("Not a Redis connection".into())),
        }
    }

    pub async fn redis_set_key_value(
        &self,
        runtime_id: &str,
        namespace: &str,
        key: &str,
        key_type: &str,
        value: Value,
        ttl_secs: Option<i64>,
        preserve_ttl: bool,
        overwrite: bool,
    ) -> AppResult<()> {
        let client = self.get_client(runtime_id).await?;
        match client.as_ref() {
            ActiveDbClient::Redis { client, .. } => {
                redis_set_key(
                    client,
                    namespace,
                    key,
                    key_type,
                    value,
                    ttl_secs,
                    preserve_ttl,
                    overwrite,
                )
                .await
            }
            _ => Err(AppError::InvalidInput("Not a Redis connection".into())),
        }
    }

    pub async fn redis_delete_key_item(
        &self,
        runtime_id: &str,
        namespace: &str,
        key: &str,
    ) -> AppResult<u64> {
        let client = self.get_client(runtime_id).await?;
        match client.as_ref() {
            ActiveDbClient::Redis { client, .. } => redis_delete_key(client, namespace, key).await,
            _ => Err(AppError::InvalidInput("Not a Redis connection".into())),
        }
    }

    // ---- MongoDB Specific Operations ----

    pub async fn mongo_insert(
        &self,
        runtime_id: &str,
        namespace: &str,
        collection: &str,
        doc_json: &str,
    ) -> AppResult<Value> {
        let client = self.get_client(runtime_id).await?;
        match client.as_ref() {
            ActiveDbClient::Mongodb { client, .. } => {
                mongo_insert_document(client, namespace, collection, doc_json).await
            }
            _ => Err(AppError::InvalidInput("Not a MongoDB connection".into())),
        }
    }

    pub async fn mongo_update(
        &self,
        runtime_id: &str,
        namespace: &str,
        collection: &str,
        filter_json: &str,
        replacement_json: &str,
    ) -> AppResult<u64> {
        let client = self.get_client(runtime_id).await?;
        match client.as_ref() {
            ActiveDbClient::Mongodb { client, .. } => {
                mongo_update_document(client, namespace, collection, filter_json, replacement_json)
                    .await
            }
            _ => Err(AppError::InvalidInput("Not a MongoDB connection".into())),
        }
    }

    pub async fn mongo_delete(
        &self,
        runtime_id: &str,
        namespace: &str,
        collection: &str,
        filter_json: &str,
    ) -> AppResult<u64> {
        let client = self.get_client(runtime_id).await?;
        match client.as_ref() {
            ActiveDbClient::Mongodb { client, .. } => {
                mongo_delete_document(client, namespace, collection, filter_json).await
            }
            _ => Err(AppError::InvalidInput("Not a MongoDB connection".into())),
        }
    }

    // ---- Elasticsearch Specific Operations ----

    pub async fn es_request(
        &self,
        runtime_id: &str,
        method: &str,
        path: &str,
        body_json: Option<&str>,
    ) -> AppResult<DbQueryResult> {
        let client = self.get_client(runtime_id).await?;
        match client.as_ref() {
            ActiveDbClient::Elasticsearch {
                client,
                base_url,
                username,
                password,
            } => {
                es_send_request(
                    client,
                    base_url,
                    username,
                    password.as_deref(),
                    method,
                    path,
                    body_json,
                )
                .await
            }
            _ => Err(AppError::InvalidInput(
                "Not an Elasticsearch connection".into(),
            )),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ssh::host_key::HostKeyVerifier;

    async fn make_sqlite_manager(runtime_id: &str) -> (DbManager, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "nebula_db_mgr_test_{}",
            uuid::Uuid::new_v4().simple()
        ));
        let store = Arc::new(JsonStore::new(dir.clone()).unwrap());
        let verifier = Arc::new(HostKeyVerifier::new(store.clone()));
        let ssh = Arc::new(ConnectionManager::new(store.clone(), verifier));
        let mgr = DbManager::new(store, ssh);

        let conn = rusqlite::Connection::open_in_memory().unwrap();
        mgr.active.write().await.insert(
            runtime_id.to_string(),
            ActiveDbEntry {
                client: Arc::new(ActiveDbClient::Sqlite(Arc::new(Mutex::new(conn)))),
                _tunnel: None,
                tx_mysql: Arc::new(Mutex::new(None)),
                tx_pg: Arc::new(Mutex::new(None)),
                tx_sqlite_active: Arc::new(Mutex::new(false)),
                cancel_tokens: Arc::new(Mutex::new(HashMap::new())),
            },
        );
        (mgr, dir)
    }

    #[tokio::test]
    async fn rejects_nested_tx_begin_and_preserves_outer_manual_tx_on_batch_savepoint_rollback() {
        let (mgr, dir) = make_sqlite_manager("rt1").await;
        mgr.execute_query("rt1", None, "CREATE TABLE items (id INTEGER PRIMARY KEY)", None)
            .await
            .unwrap();

        mgr.tx_begin("rt1", None).await.unwrap();
        assert!(mgr.has_active_tx("rt1").await.unwrap());
        mgr.execute_query("rt1", None, "INSERT INTO items (id) VALUES (2)", None)
            .await
            .unwrap();

        // Duplicate BEGIN (e.g. from import) must be rejected instead of silently reusing/hijacking tx
        assert!(mgr.tx_begin("rt1", None).await.is_err());

        // Batch inside active manual tx uses SAVEPOINT; failure rolls back only the batch
        let batch_err = mgr
            .execute_batch(
                "rt1",
                None,
                vec![
                    "INSERT INTO items (id) VALUES (3)".into(),
                    "INSERT INTO items (id) VALUES (3)".into(), // PK conflict
                ],
                None,
                None,
            )
            .await;
        assert!(batch_err.is_err());
        assert!(batch_err.unwrap_err().to_string().contains("savepoint"));

        // Outer manual tx row 2 is still uncommitted; rolling back outer tx removes 2 as well
        mgr.tx_rollback("rt1").await.unwrap();
        let cnt = mgr
            .execute_query("rt1", None, "SELECT COUNT(*) FROM items", None)
            .await
            .unwrap();
        assert_eq!(cnt.rows[0][0], serde_json::json!(0));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn autocommit_batch_rolls_back_all_prior_inserts_on_conflict() {
        let (mgr, dir) = make_sqlite_manager("rt2").await;
        mgr.execute_query("rt2", None, "CREATE TABLE uniq (k TEXT UNIQUE)", None)
            .await
            .unwrap();

        let err = mgr
            .execute_batch(
                "rt2",
                None,
                vec![
                    "INSERT INTO uniq (k) VALUES ('dup')".into(),
                    "INSERT INTO uniq (k) VALUES ('dup')".into(),
                ],
                None,
                None,
            )
            .await;
        assert!(err.is_err());
        let msg = err.unwrap_err().to_string();
        assert!(msg.contains("statement #2/2"));
        assert!(msg.contains("rolled back"));

        let cnt = mgr
            .execute_query("rt2", None, "SELECT COUNT(*) FROM uniq", None)
            .await
            .unwrap();
        assert_eq!(cnt.rows[0][0], serde_json::json!(0));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn batch_max_and_min_affected_safety_rejects_duplicate_and_missing_rows() {
        let (mgr, dir) = make_sqlite_manager("rt3").await;
        mgr.execute_query("rt3", None, "CREATE TABLE dups (id INTEGER, name TEXT, val INT)", None)
            .await
            .unwrap();
        mgr.execute_query(
            "rt3",
            None,
            "INSERT INTO dups (id, name, val) VALUES (1, 'same', 1), (2, 'same', 1)",
            None,
        )
        .await
        .unwrap();

        // Exceeding max_affected_per_statement rolls back duplicate multi-row update
        let err = mgr
            .execute_batch(
                "rt3",
                None,
                vec!["UPDATE dups SET val = 99 WHERE name = 'same' AND val = 1".into()],
                Some(1),
                Some(1),
            )
            .await;
        assert!(err.is_err());
        assert!(err.unwrap_err().to_string().contains("affected 2 row(s)"));

        // Matching 0 rows (missing target) with min_affected_per_statement=1 fails & rolls back prior statement
        let zero_err = mgr
            .execute_batch(
                "rt3",
                None,
                vec![
                    "UPDATE dups SET val = 77 WHERE id = 1".into(),
                    "UPDATE dups SET val = 88 WHERE id = 9999".into(),
                ],
                Some(1),
                Some(1),
            )
            .await;
        assert!(zero_err.is_err());
        assert!(zero_err.unwrap_err().to_string().contains("affected 0 row(s)"));

        // Verify neither row was modified
        let check = mgr
            .execute_query("rt3", None, "SELECT SUM(val) FROM dups", None)
            .await
            .unwrap();
        assert_eq!(check.rows[0][0], serde_json::json!(2));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn sqlite_deferred_fk_commit_failure_rolls_back_and_leaves_no_dangling_tx() {
        let (mgr, dir) = make_sqlite_manager("rt_defer").await;
        mgr.execute_query("rt_defer", None, "PRAGMA foreign_keys = ON", None)
            .await
            .unwrap();
        mgr.execute_query(
            "rt_defer",
            None,
            "CREATE TABLE parent (id INTEGER PRIMARY KEY)",
            None,
        )
        .await
        .unwrap();
        mgr.execute_query(
            "rt_defer",
            None,
            "CREATE TABLE child (id INTEGER PRIMARY KEY, pid INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED)",
            None,
        )
        .await
        .unwrap();

        // INSERT succeeds inside tx, COMMIT fails on deferred FK violation!
        let err = mgr
            .execute_batch(
                "rt_defer",
                None,
                vec!["INSERT INTO child (id, pid) VALUES (1, 999)".into()],
                None,
                None,
            )
            .await;
        assert!(err.is_err());
        let msg = err.unwrap_err().to_string();
        assert!(msg.contains("FOREIGN KEY"), "unexpected err: {}", msg);
        assert!(msg.contains("rolled back"), "must report rollback: {}", msg);

        // Must NOT leave an open transaction or uncommitted orphan row
        assert!(!mgr.has_active_tx("rt_defer").await.unwrap());
        let cnt = mgr
            .execute_query("rt_defer", None, "SELECT COUNT(*) FROM child", None)
            .await
            .unwrap();
        assert_eq!(cnt.rows[0][0], serde_json::json!(0));

        // Next transaction must start cleanly without `cannot start a transaction within a transaction`
        mgr.tx_begin("rt_defer", None).await.expect("next tx_begin must succeed immediately");
        mgr.tx_rollback("rt_defer").await.unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn targeted_cancel_query_cancels_only_specified_query_id() {
        let (mgr, dir) = make_sqlite_manager("rt_cancel").await;
        let tokens = {
            let map = mgr.active.read().await;
            map.get("rt_cancel").unwrap().cancel_tokens.clone()
        };
        let (tx_a, mut rx_a) = oneshot::channel::<()>();
        let (tx_b, mut rx_b) = oneshot::channel::<()>();
        {
            let mut guard = tokens.lock().await;
            guard.insert("query-a".into(), tx_a);
            guard.insert("query-b".into(), tx_b);
        }

        // Cancelling only "query-a" must NOT cancel "query-b"
        mgr.cancel_query("rt_cancel", Some("query-a")).await.unwrap();
        assert!(rx_a.try_recv().is_ok());
        assert!(rx_b.try_recv().is_err());
        assert!(tokens.lock().await.contains_key("query-b"));

        // Cancelling with None cancels remaining active queries
        mgr.cancel_query("rt_cancel", None).await.unwrap();
        assert!(rx_b.try_recv().is_ok());
        assert!(tokens.lock().await.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn sqlite_dump_roundtrips_through_default_import_with_generated_cols_triggers_and_blobs() {
        let (src_mgr, src_dir) = make_sqlite_manager("rt_src").await;
        src_mgr
            .execute_query(
                "rt_src",
                None,
                "CREATE TABLE items (id INTEGER PRIMARY KEY, x INTEGER NOT NULL, y INTEGER GENERATED ALWAYS AS (x + 1) STORED, z INTEGER GENERATED ALWAYS AS (x * 2) VIRTUAL, raw BLOB)",
                None,
            )
            .await
            .unwrap();
        src_mgr
            .execute_query(
                "rt_src",
                None,
                "CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, item_id INTEGER NOT NULL, note TEXT)",
                None,
            )
            .await
            .unwrap();
        src_mgr
            .execute_query(
                "rt_src",
                None,
                "CREATE TRIGGER trg_items_after_insert AFTER INSERT ON items \
                 BEGIN \
                   INSERT INTO audit_log(item_id, note) VALUES (NEW.id, CASE WHEN NEW.x > 0 THEN 'pos' ELSE 'nonpos' END); \
                 END",
                None,
            )
            .await
            .unwrap();

        let blob_45: Vec<u8> = (0u8..45u8).collect();
        let hex_45: String = blob_45.iter().map(|b| format!("{:02X}", b)).collect();
        src_mgr
            .execute_query(
                "rt_src",
                None,
                &format!("INSERT INTO items (id, x, raw) VALUES (1, 10, X'{}')", hex_45),
                None,
            )
            .await
            .unwrap();

        // 1) Export full SQLite dump (tables + generated columns + trigger + BLOB)
        let dumped = src_mgr
            .dump_sql(
                "rt_src",
                "main",
                &["items".to_string(), "audit_log".to_string()],
                true,
                true,
            )
            .await
            .expect("dump must succeed");
        assert!(!dumped.sql.contains("\"y\""));
        assert!(!dumped.sql.contains("\"z\""));
        assert!(dumped.sql.contains("CREATE TRIGGER trg_items_after_insert"));

        // 2) Split with SQLite native sqlite3_complete splitter
        let raw_stmts = crate::db::advanced::sqlite_split_statements_native(&dumped.sql)
            .expect("native SQLite splitter must succeed");
        assert!(
            raw_stmts.iter().any(|s| s.contains("CREATE TRIGGER") && s.contains("END")),
            "trigger must remain a single intact statement"
        );

        // 3) Replay the exact default DbImportModal flow into a fresh SQLite DB:
        //    PRAGMA foreign_keys = OFF -> tx_begin -> body statements (outer BEGIN/COMMIT stripped) -> tx_commit -> PRAGMA foreign_keys = ON
        let (dst_mgr, dst_dir) = make_sqlite_manager("rt_dst").await;
        let mut pre_tx = Vec::new();
        let mut body = Vec::new();
        let mut post_tx = Vec::new();
        for s in raw_stmts {
            let clean = crate::db::sql_drivers::strip_leading_sql_comments(&s).trim();
            let upper = clean.to_ascii_uppercase();
            if upper == "BEGIN TRANSACTION" || upper == "BEGIN" || upper == "COMMIT" {
                continue;
            }
            if upper.starts_with("PRAGMA FOREIGN_KEYS = OFF") {
                pre_tx.push(s);
                continue;
            }
            if upper.starts_with("PRAGMA FOREIGN_KEYS = ON") {
                post_tx.push(s);
                continue;
            }
            body.push(s);
        }

        for s in &pre_tx {
            dst_mgr.execute_query("rt_dst", None, s, None).await.unwrap();
        }
        dst_mgr.tx_begin("rt_dst", None).await.unwrap();
        for s in &body {
            dst_mgr
                .execute_query("rt_dst", None, s, None)
                .await
                .unwrap_or_else(|e| panic!("statement failed: {}\nerror: {}", s, e));
        }
        dst_mgr.tx_commit("rt_dst").await.unwrap();
        for s in &post_tx {
            dst_mgr.execute_query("rt_dst", None, s, None).await.unwrap();
        }

        // 4) Verify generated columns, BLOB bytes, and that restored trigger actually fires on new INSERT!
        let row_check = dst_mgr
            .execute_query("rt_dst", None, "SELECT id, x, y, z, typeof(raw), hex(raw) FROM items WHERE id = 1", None)
            .await
            .unwrap();
        assert_eq!(row_check.rows[0][1], serde_json::json!(10));
        assert_eq!(row_check.rows[0][2], serde_json::json!(11));
        assert_eq!(row_check.rows[0][3], serde_json::json!(20));
        assert_eq!(row_check.rows[0][4], serde_json::json!("blob"));
        assert_eq!(row_check.rows[0][5], serde_json::json!(hex_45));

        dst_mgr
            .execute_query("rt_dst", None, "INSERT INTO items (id, x, raw) VALUES (2, 5, NULL)", None)
            .await
            .unwrap();
        let audit_check = dst_mgr
            .execute_query("rt_dst", None, "SELECT COUNT(*) FROM audit_log WHERE item_id = 2 AND note = 'pos'", None)
            .await
            .unwrap();
        assert_eq!(audit_check.rows[0][0], serde_json::json!(1));

        let _ = std::fs::remove_dir_all(&src_dir);
        let _ = std::fs::remove_dir_all(&dst_dir);
    }

    #[tokio::test]
    async fn concurrent_queries_on_same_sqlite_conn_never_falsely_cancel_each_other() {
        let (mgr, dir) = make_sqlite_manager("rt4").await;
        let (r1, r2) = tokio::join!(
            mgr.execute_query("rt4", None, "SELECT 101", None),
            mgr.execute_query("rt4", None, "SELECT 202", None),
        );
        assert_eq!(r1.expect("query 1 must not be cancelled").rows[0][0], serde_json::json!(101));
        assert_eq!(r2.expect("query 2 must not be cancelled").rows[0][0], serde_json::json!(202));

        // Disconnect with active manual tx cleans up without hanging
        mgr.tx_begin("rt4", None).await.unwrap();
        mgr.disconnect("rt4").await;
        assert!(mgr.has_active_tx("rt4").await.is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn disconnect_cancels_in_flight_db_connect_without_leaking_active_entry() {
        let dir = std::env::temp_dir().join(format!("nebula-db-cancel-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let store = Arc::new(JsonStore::new(dir.clone()).unwrap());
        let verifier = Arc::new(HostKeyVerifier::new(store.clone()));
        let ssh = Arc::new(ConnectionManager::new(store.clone(), verifier));
        let mgr = Arc::new(DbManager::new(store, ssh));

        // 1) Register an in-flight connect, disconnect BEFORE commit -> cancel_rx fires AND commit refuses insertion
        let (attempt_id, mut cancel_rx) = mgr.register_connecting("rt-inflight").await;
        mgr.disconnect("rt-inflight").await;
        wait_connect_cancelled(&mut cancel_rx).await;
        assert!(*cancel_rx.borrow());

        let late_entry = ActiveDbEntry {
            client: Arc::new(ActiveDbClient::Sqlite(Arc::new(Mutex::new(
                rusqlite::Connection::open_in_memory().unwrap(),
            )))),
            _tunnel: None,
            tx_mysql: Arc::new(Mutex::new(None)),
            tx_pg: Arc::new(Mutex::new(None)),
            tx_sqlite_active: Arc::new(Mutex::new(false)),
            cancel_tokens: Arc::new(Mutex::new(HashMap::new())),
        };
        let commit_res = mgr
            .commit_or_cancel_connecting("rt-inflight", attempt_id, &cancel_rx, late_entry)
            .await;
        assert!(matches!(commit_res, Err(AppError::Cancelled)));
        assert!(mgr.active.read().await.is_empty());
        assert!(mgr.connecting.read().await.is_empty());

        // 2) A newer connect attempt for the same runtime_id cancels the earlier attempt
        let (attempt1, mut rx1) = mgr.register_connecting("rt-superseded").await;
        let (attempt2, rx2) = mgr.register_connecting("rt-superseded").await;
        wait_connect_cancelled(&mut rx1).await;
        assert!(*rx1.borrow());
        assert!(!*rx2.borrow());

        let stale_entry = ActiveDbEntry {
            client: Arc::new(ActiveDbClient::Sqlite(Arc::new(Mutex::new(
                rusqlite::Connection::open_in_memory().unwrap(),
            )))),
            _tunnel: None,
            tx_mysql: Arc::new(Mutex::new(None)),
            tx_pg: Arc::new(Mutex::new(None)),
            tx_sqlite_active: Arc::new(Mutex::new(false)),
            cancel_tokens: Arc::new(Mutex::new(HashMap::new())),
        };
        assert!(matches!(
            mgr.commit_or_cancel_connecting("rt-superseded", attempt1, &rx1, stale_entry)
                .await,
            Err(AppError::Cancelled)
        ));

        let valid_entry = ActiveDbEntry {
            client: Arc::new(ActiveDbClient::Sqlite(Arc::new(Mutex::new(
                rusqlite::Connection::open_in_memory().unwrap(),
            )))),
            _tunnel: None,
            tx_mysql: Arc::new(Mutex::new(None)),
            tx_pg: Arc::new(Mutex::new(None)),
            tx_sqlite_active: Arc::new(Mutex::new(false)),
            cancel_tokens: Arc::new(Mutex::new(HashMap::new())),
        };
        mgr.commit_or_cancel_connecting("rt-superseded", attempt2, &rx2, valid_entry)
            .await
            .unwrap();
        assert_eq!(mgr.active.read().await.len(), 1);
        mgr.disconnect("rt-superseded").await;
        assert!(mgr.active.read().await.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn sqlite_dump_preserves_autoincrement_sequences_for_deleted_max_and_empty_tables() {
        let (src_mgr, src_dir) = make_sqlite_manager("rt_seq_src").await;
        src_mgr
            .execute_query(
                "rt_seq_src",
                None,
                "CREATE TABLE orders (id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT)",
                None,
            )
            .await
            .unwrap();
        src_mgr
            .execute_query(
                "rt_seq_src",
                None,
                "CREATE TABLE cleared_seq (id INTEGER PRIMARY KEY AUTOINCREMENT, note TEXT)",
                None,
            )
            .await
            .unwrap();

        // Case A: Insert 1 and 250, then delete max ID 250 -> next insert must be 251
        src_mgr
            .execute_query(
                "rt_seq_src",
                None,
                "INSERT INTO orders (id, label) VALUES (1, 'first'), (250, 'peak')",
                None,
            )
            .await
            .unwrap();
        src_mgr
            .execute_query("rt_seq_src", None, "DELETE FROM orders WHERE id = 250", None)
            .await
            .unwrap();

        // Case B: Insert 100 into cleared_seq, then delete ALL rows -> empty table still has seq 100
        src_mgr
            .execute_query(
                "rt_seq_src",
                None,
                "INSERT INTO cleared_seq (id, note) VALUES (100, 'temp')",
                None,
            )
            .await
            .unwrap();
        src_mgr
            .execute_query("rt_seq_src", None, "DELETE FROM cleared_seq", None)
            .await
            .unwrap();

        // Export full schema + data
        let dumped = src_mgr
            .dump_sql(
                "rt_seq_src",
                "main",
                &["orders".to_string(), "cleared_seq".to_string()],
                true,
                true,
            )
            .await
            .expect("dump must succeed");
        assert!(dumped.sql.contains("sqlite_sequence"));

        // Replay into empty target DB through the default import flow
        let raw_stmts = crate::db::advanced::sqlite_split_statements_native(&dumped.sql)
            .expect("native SQLite splitter must succeed");
        let (dst_mgr, dst_dir) = make_sqlite_manager("rt_seq_dst").await;
        dst_mgr.tx_begin("rt_seq_dst", None).await.unwrap();
        for s in &raw_stmts {
            let clean = crate::db::sql_drivers::strip_leading_sql_comments(s).trim();
            let upper = clean.to_ascii_uppercase();
            if upper == "BEGIN TRANSACTION"
                || upper == "BEGIN"
                || upper == "COMMIT"
                || upper.starts_with("PRAGMA FOREIGN_KEYS")
            {
                continue;
            }
            dst_mgr
                .execute_query("rt_seq_dst", None, s, None)
                .await
                .unwrap_or_else(|e| panic!("statement failed: {}\nerror: {}", s, e));
        }
        dst_mgr.tx_commit("rt_seq_dst").await.unwrap();

        // Both source and restored DB must allocate 251 for orders and 101 for cleared_seq
        for (mgr, rt) in [(&src_mgr, "rt_seq_src"), (&dst_mgr, "rt_seq_dst")] {
            mgr.execute_query(rt, None, "INSERT INTO orders (label) VALUES ('next')", None)
                .await
                .unwrap();
            let next_order = mgr
                .execute_query(rt, None, "SELECT id FROM orders WHERE label = 'next'", None)
                .await
                .unwrap();
            assert_eq!(next_order.rows[0][0], serde_json::json!(251));

            mgr.execute_query(
                rt,
                None,
                "INSERT INTO cleared_seq (note) VALUES ('after-empty')",
                None,
            )
            .await
            .unwrap();
            let next_cleared = mgr
                .execute_query(
                    rt,
                    None,
                    "SELECT id FROM cleared_seq WHERE note = 'after-empty'",
                    None,
                )
                .await
                .unwrap();
            assert_eq!(next_cleared.rows[0][0], serde_json::json!(101));
        }

        // Verify non-lowering behavior: restoring sequence into a DB whose seq is already higher (500) must NOT lower it
        dst_mgr
            .execute_query(
                "rt_seq_dst",
                None,
                "UPDATE \"sqlite_sequence\" SET seq = 500 WHERE name = 'orders'",
                None,
            )
            .await
            .unwrap();
        for s in &raw_stmts {
            if s.contains("sqlite_sequence") {
                dst_mgr
                    .execute_query("rt_seq_dst", None, s, None)
                    .await
                    .unwrap();
            }
        }
        dst_mgr
            .execute_query(
                "rt_seq_dst",
                None,
                "INSERT INTO orders (label) VALUES ('after-500')",
                None,
            )
            .await
            .unwrap();
        let after_500 = dst_mgr
            .execute_query(
                "rt_seq_dst",
                None,
                "SELECT id FROM orders WHERE label = 'after-500'",
                None,
            )
            .await
            .unwrap();
        assert_eq!(after_500.rows[0][0], serde_json::json!(501));

        // Verify schema-only or data-only dumps do NOT inject sqlite_sequence writes
        let schema_only = src_mgr
            .dump_sql("rt_seq_src", "main", &["orders".to_string()], true, false)
            .await
            .unwrap();
        assert!(!schema_only.sql.contains("sqlite_sequence"));
        let data_only = src_mgr
            .dump_sql("rt_seq_src", "main", &["orders".to_string()], false, true)
            .await
            .unwrap();
        assert!(!data_only.sql.contains("sqlite_sequence"));

        let _ = std::fs::remove_dir_all(&src_dir);
        let _ = std::fs::remove_dir_all(&dst_dir);
    }

    #[tokio::test]
    async fn sqlite_import_preserves_exact_64bit_integers_and_leading_zero_codes() {
        let (mgr, dir) = make_sqlite_manager("rt_prec").await;
        mgr.execute_query(
            "rt_prec",
            None,
            "CREATE TABLE \"ledger\" (\"id\" INTEGER, \"amount\" TEXT, \"code\" TEXT)",
            None,
        )
        .await
        .unwrap();
        mgr.execute_query(
            "rt_prec",
            None,
            "INSERT INTO \"ledger\" (\"id\", \"amount\", \"code\") VALUES \
             (9007199254740993, '1234567890123456.78', '00123'), \
             (9007199254740992, '9999999999999999.99', '00456')",
            None,
        )
        .await
        .unwrap();

        let res = mgr
            .execute_query(
                "rt_prec",
                None,
                "SELECT CAST(id AS TEXT), amount, code FROM \"ledger\" ORDER BY id DESC",
                None,
            )
            .await
            .unwrap();
        assert_eq!(res.rows.len(), 2);
        assert_eq!(res.rows[0][0], serde_json::json!("9007199254740993"));
        assert_eq!(res.rows[0][1], serde_json::json!("1234567890123456.78"));
        assert_eq!(res.rows[0][2], serde_json::json!("00123"));
        assert_eq!(res.rows[1][0], serde_json::json!("9007199254740992"));
        assert_eq!(res.rows[1][1], serde_json::json!("9999999999999999.99"));
        assert_eq!(res.rows[1][2], serde_json::json!("00456"));

        // Verify boolean 1/0 mapping and NOT NULL text preserving "" and " "
        mgr.execute_query(
            "rt_prec",
            None,
            "CREATE TABLE \"flags_and_text\" (\"id\" INTEGER PRIMARY KEY, \"active\" INTEGER NOT NULL, \"val\" TEXT NOT NULL)",
            None,
        )
        .await
        .unwrap();
        mgr.execute_query(
            "rt_prec",
            None,
            "INSERT INTO \"flags_and_text\" (\"id\", \"active\", \"val\") VALUES \
             (1, 1, ''), (2, 0, ' '), (3, 1, 'hello')",
            None,
        )
        .await
        .unwrap();
        let ft = mgr
            .execute_query(
                "rt_prec",
                None,
                "SELECT id, active, val, length(val) FROM \"flags_and_text\" ORDER BY id ASC",
                None,
            )
            .await
            .unwrap();
        assert_eq!(ft.rows.len(), 3);
        assert_eq!(ft.rows[0][1], serde_json::json!(1));
        assert_eq!(ft.rows[0][2], serde_json::json!(""));
        assert_eq!(ft.rows[0][3], serde_json::json!(0));
        assert_eq!(ft.rows[1][1], serde_json::json!(0));
        assert_eq!(ft.rows[1][2], serde_json::json!(" "));
        assert_eq!(ft.rows[1][3], serde_json::json!(1));
        assert_eq!(ft.rows[2][1], serde_json::json!(1));
        assert_eq!(ft.rows[2][2], serde_json::json!("hello"));

        // Verify SQLite executes formatted shift operators & hex binary literals identically
        let expr_res = mgr
            .execute_query(
                "rt_prec",
                None,
                "SELECT\n  1 << 4,\n  16 >> 2,\n  hex(x'41')",
                None,
            )
            .await
            .unwrap();
        assert_eq!(expr_res.rows[0][0], serde_json::json!(16));
        assert_eq!(expr_res.rows[0][1], serde_json::json!(4));
        assert_eq!(expr_res.rows[0][2], serde_json::json!("41"));

        // #17: Verify SQLite executes formatted SQL with trailing line comment before comma
        let comment_res = mgr
            .execute_query("rt_prec", None, "SELECT\n  1 -- Hi\n,\n  2\n", None)
            .await
            .unwrap();
        assert_eq!(comment_res.columns.len(), 2);
        assert_eq!(comment_res.rows[0][0], serde_json::json!(1));
        assert_eq!(comment_res.rows[0][1], serde_json::json!(2));

        // #12: Verify preview_object sees uncommitted batch edits & COUNT(*) inside manual tx, then reverts on rollback
        mgr.tx_begin("rt_prec", None).await.unwrap();
        mgr.execute_batch(
            "rt_prec",
            None,
            vec!["INSERT INTO \"flags_and_text\" (\"id\", \"active\", \"val\") VALUES (99, 1, 'in-tx')".into()],
            Some(1),
            Some(1),
        )
        .await
        .unwrap();
        let preview_in_tx = mgr
            .preview_object("rt_prec", "main", "flags_and_text", 50, 0, None, None, None, None, None, None)
            .await
            .unwrap();
        assert_eq!(preview_in_tx.total_rows, Some(4));
        assert_eq!(preview_in_tx.rows.len(), 4);
        mgr.tx_rollback("rt_prec").await.unwrap();
        let preview_after_rb = mgr
            .preview_object("rt_prec", "main", "flags_and_text", 50, 0, None, None, None, None, None, None)
            .await
            .unwrap();
        assert_eq!(preview_after_rb.total_rows, Some(3));
        assert_eq!(preview_after_rb.rows.len(), 3);

        // #2: Verify tables "sample" and "sample " are distinct in SQLite and targeting "sample " leaves "sample" untouched
        mgr.execute_query("rt_prec", None, "CREATE TABLE \"sample\" (\"v\" INTEGER)", None)
            .await
            .unwrap();
        mgr.execute_query("rt_prec", None, "CREATE TABLE \"sample \" (\"v\" INTEGER)", None)
            .await
            .unwrap();
        mgr.execute_query("rt_prec", None, "INSERT INTO \"sample\" (\"v\") VALUES (100)", None)
            .await
            .unwrap();
        mgr.execute_query("rt_prec", None, "INSERT INTO \"sample \" (\"v\") VALUES (200)", None)
            .await
            .unwrap();
        mgr.execute_query("rt_prec", None, "DELETE FROM \"sample \";", None)
            .await
            .unwrap();
        mgr.execute_query("rt_prec", None, "INSERT INTO \"sample \" (\"v\") VALUES (2);", None)
            .await
            .unwrap();
        let plain_res = mgr
            .execute_query("rt_prec", None, "SELECT v FROM \"sample\"", None)
            .await
            .unwrap();
        let trailing_res = mgr
            .execute_query("rt_prec", None, "SELECT v FROM \"sample \"", None)
            .await
            .unwrap();
        assert_eq!(plain_res.rows, vec![vec![serde_json::json!(100)]]);
        assert_eq!(trailing_res.rows, vec![vec![serde_json::json!(2)]]);

        // Round 8 #5: Raw SQL BEGIN/COMMIT/ROLLBACK via execute_query accurately toggles has_active_tx
        assert!(!mgr.has_active_tx("rt_prec").await.unwrap());
        mgr.execute_query("rt_prec", None, "BEGIN;", None).await.unwrap();
        assert!(mgr.has_active_tx("rt_prec").await.unwrap());
        mgr.execute_query("rt_prec", None, "INSERT INTO \"sample\" (\"v\") VALUES (777);", None)
            .await
            .unwrap();
        assert!(mgr.has_active_tx("rt_prec").await.unwrap());
        mgr.execute_query("rt_prec", None, "ROLLBACK;", None).await.unwrap();
        assert!(!mgr.has_active_tx("rt_prec").await.unwrap());

        // Round 8 #6: Existing table with distinct "id" and "id " columns writes accurately to "id " without touching "id"
        mgr.execute_query(
            "rt_prec",
            None,
            "CREATE TABLE \"spaced_cols\" (\"id\" INTEGER, \"id \" INTEGER)",
            None,
        )
        .await
        .unwrap();
        mgr.execute_query(
            "rt_prec",
            None,
            "INSERT INTO \"spaced_cols\" (\"id \") VALUES (2);",
            None,
        )
        .await
        .unwrap();
        let sc_res = mgr
            .execute_query("rt_prec", None, "SELECT \"id\", \"id \" FROM \"spaced_cols\"", None)
            .await
            .unwrap();
        assert_eq!(sc_res.rows, vec![vec![serde_json::Value::Null, serde_json::json!(2)]]);

        // Round 8 #8: INSERT distinguishes DEFAULT, NULL, '', '  ', and literal 'NULL'
        mgr.execute_query(
            "rt_prec",
            None,
            "CREATE TABLE \"null_sem\" (\"k\" INTEGER PRIMARY KEY, \"v\" TEXT DEFAULT 'guest')",
            None,
        )
        .await
        .unwrap();
        mgr.execute_query("rt_prec", None, "INSERT INTO \"null_sem\" (\"k\") VALUES (1);", None)
            .await
            .unwrap();
        mgr.execute_query(
            "rt_prec",
            None,
            "INSERT INTO \"null_sem\" (\"k\", \"v\") VALUES (2, NULL), (3, ''), (4, '  '), (5, 'NULL');",
            None,
        )
        .await
        .unwrap();
        let ns_res = mgr
            .execute_query("rt_prec", None, "SELECT \"k\", \"v\" FROM \"null_sem\" ORDER BY \"k\"", None)
            .await
            .unwrap();
        assert_eq!(
            ns_res.rows,
            vec![
                vec![serde_json::json!(1), serde_json::json!("guest")],
                vec![serde_json::json!(2), serde_json::Value::Null],
                vec![serde_json::json!(3), serde_json::json!("")],
                vec![serde_json::json!(4), serde_json::json!("  ")],
                vec![serde_json::json!(5), serde_json::json!("NULL")],
            ]
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn classify_sql_tx_control_handles_begin_commit_rollback_and_savepoint_rollback() {
        // #5: Hand-typed BEGIN / START TRANSACTION / COMMIT / ROLLBACK for MySQL & PostgreSQL pinning
        assert_eq!(classify_sql_tx_control("BEGIN;"), SqlTxControl::Begin);
        assert_eq!(classify_sql_tx_control("  -- start\nSTART TRANSACTION"), SqlTxControl::Begin);
        assert_eq!(classify_sql_tx_control("/* c */ BEGIN WORK;"), SqlTxControl::Begin);
        assert_eq!(classify_sql_tx_control("COMMIT;"), SqlTxControl::Commit);
        assert_eq!(classify_sql_tx_control("ROLLBACK;"), SqlTxControl::Rollback);
        assert_eq!(classify_sql_tx_control("ROLLBACK TRANSACTION;"), SqlTxControl::Rollback);

        // Savepoint rollbacks MUST keep the pinned connection active!
        assert_eq!(classify_sql_tx_control("ROLLBACK TO sp1;"), SqlTxControl::None);
        assert_eq!(classify_sql_tx_control("ROLLBACK TO SAVEPOINT sp1;"), SqlTxControl::None);
        assert_eq!(classify_sql_tx_control("ROLLBACK WORK TO SAVEPOINT sp1;"), SqlTxControl::None);
        assert_eq!(classify_sql_tx_control("SAVEPOINT sp1;"), SqlTxControl::None);
        assert_eq!(classify_sql_tx_control("SELECT 1;"), SqlTxControl::None);
    }

    #[test]
    fn classify_sql_tx_control_handles_inline_comments_and_chained_transactions() {
        // R10 #13: Inline comments between ROLLBACK and TO SAVEPOINT must NOT release the pinned connection
        assert_eq!(
            classify_sql_tx_control("ROLLBACK /* c */ TO SAVEPOINT sp1;"),
            SqlTxControl::None
        );
        assert_eq!(
            classify_sql_tx_control("ROLLBACK WORK /* outer /* nested */ */ TO sp1;"),
            SqlTxControl::None
        );
        assert_eq!(
            classify_sql_tx_control("ROLLBACK -- inline\nTO SAVEPOINT sp1;"),
            SqlTxControl::None
        );

        // R10 #13: COMMIT/ROLLBACK AND CHAIN immediately starts a new transaction on the same connection
        assert_eq!(classify_sql_tx_control("COMMIT AND CHAIN;"), SqlTxControl::None);
        assert_eq!(classify_sql_tx_control("COMMIT WORK /* c */ AND CHAIN;"), SqlTxControl::None);
        assert_eq!(classify_sql_tx_control("ROLLBACK AND CHAIN;"), SqlTxControl::None);
        assert_eq!(classify_sql_tx_control("ROLLBACK TRANSACTION AND CHAIN;"), SqlTxControl::None);

        // AND NO CHAIN actually ends the transaction and releases the pinned connection
        assert_eq!(classify_sql_tx_control("COMMIT AND NO CHAIN;"), SqlTxControl::Commit);
        assert_eq!(classify_sql_tx_control("ROLLBACK AND NO CHAIN;"), SqlTxControl::Rollback);
    }
}
