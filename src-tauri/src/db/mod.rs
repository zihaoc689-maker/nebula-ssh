pub mod advanced;
pub mod fk_nav;
pub mod nosql_drivers;
pub mod sql_drivers;

use std::collections::HashMap;
use std::sync::Arc;

use serde_json::Value;
use sqlx::{Executor, MySqlPool, PgPool, Row};
use tauri::AppHandle;
use tokio::sync::{oneshot, Mutex, RwLock};

use crate::db::advanced::*;
use crate::db::nosql_drivers::*;
use crate::db::sql_drivers::*;
use crate::error::{AppError, AppResult};
use crate::models::{
    DbColumnInfo, DbConnectResponse, DbConnection, DbEngine, DbErDiagram, DbKeyMatchPair,
    DbLocateRowResult, DbNamespace, DbObjectItem, DbQueryResult, DbRoutineItem, DbSearchHit,
    DbSecretInput, DbSslMode, DbTableMetadata, DbTestResult, MongoIndexInfo, RedisKeyDetail,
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
    cancel_tx: Arc<Mutex<Option<oneshot::Sender<()>>>>,
}

pub struct DbManager {
    store: Arc<JsonStore>,
    ssh: Arc<ConnectionManager>,
    active: RwLock<HashMap<String, ActiveDbEntry>>,
}

impl DbManager {
    pub fn new(store: Arc<JsonStore>, ssh: Arc<ConnectionManager>) -> Self {
        Self {
            store,
            ssh,
            active: RwLock::new(HashMap::new()),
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
            let tunnel = self
                .ssh
                .open_db_ssh_tunnel(app, sid, &conn.host, conn.port)
                .await?;
            let mut effective = conn.clone();
            effective.host = "127.0.0.1".to_string();
            effective.port = tunnel.local_port;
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
        let (conn, tunnel) = self.prepare_effective_conn(app, &transient_conn).await?;
        let via_ssh_tunnel = tunnel.is_some();

        let (client, server_version, namespaces, tls_info) = match conn.engine {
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

        self.active.write().await.insert(
            runtime_id.clone(),
            ActiveDbEntry {
                client: Arc::new(client),
                _tunnel: tunnel,
                tx_mysql: Arc::new(Mutex::new(None)),
                tx_pg: Arc::new(Mutex::new(None)),
                tx_sqlite_active: Arc::new(Mutex::new(false)),
                cancel_tx: Arc::new(Mutex::new(None)),
            },
        );

        Ok(DbConnectResponse {
            connection_id: runtime_id,
            server_version,
            namespaces,
            tls_info,
        })
    }

    pub async fn disconnect(&self, runtime_id: &str) {
        let removed = self.active.write().await.remove(runtime_id);
        if let Some(entry) = removed {
            match entry.client.as_ref() {
                ActiveDbClient::Mysql(pool) => pool.close().await,
                ActiveDbClient::Postgres(pool) => pool.close().await,
                _ => {}
            }
            drop(entry._tunnel);
        }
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
    ) -> AppResult<DbQueryResult> {
        let started = std::time::Instant::now();
        let mut total_affected = 0u64;
        let mut executed = 0usize;
        for stmt in statements {
            let trimmed = stmt.trim();
            if trimmed.is_empty() {
                continue;
            }
            let res = self.execute_query(runtime_id, namespace, trimmed).await?;
            total_affected += res.affected_rows;
            executed += 1;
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
        let client = self.get_client(runtime_id).await?;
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
                let mut res = mysql_execute_query(pool, Some(namespace), &sql).await?;
                let count_sql = format!("SELECT COUNT(*) FROM {}{}", tbl, where_sql);
                if let Ok(row) = pool.fetch_one(count_sql.as_str()).await {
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
                let mut res = pg_execute_query(pool, Some(namespace), &sql).await?;
                let count_sql = format!("SELECT COUNT(*) FROM {}{}", tbl, where_sql);
                if let Ok(row) = sqlx::query(&count_sql).fetch_one(pool).await {
                    res.total_rows = row.try_get::<i64, _>(0).ok().map(|v| v.max(0) as u64);
                }
                Ok(res)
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
                let detail = redis_get_key_detail(client, namespace, object).await?;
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
    ) -> AppResult<DbQueryResult> {
        let (client, tx_mysql, tx_pg, cancel_slot) = {
            let map = self.active.read().await;
            let entry = map
                .get(runtime_id)
                .ok_or_else(|| AppError::NotFound("Database connection is not active".into()))?;
            (
                entry.client.clone(),
                entry.tx_mysql.clone(),
                entry.tx_pg.clone(),
                entry.cancel_tx.clone(),
            )
        };

        let (tx_cancel, rx_cancel) = oneshot::channel::<()>();
        {
            let mut slot = cancel_slot.lock().await;
            *slot = Some(tx_cancel);
        }

        let exec_fut = async {
            match client.as_ref() {
                ActiveDbClient::Mysql(pool) => {
                    let mut pinned = tx_mysql.lock().await;
                    if let Some(conn) = pinned.as_mut() {
                        mysql_exec_on_conn(conn, namespace, query).await
                    } else {
                        drop(pinned);
                        mysql_execute_query(pool, namespace, query).await
                    }
                }
                ActiveDbClient::Postgres(pool) => {
                    let mut pinned = tx_pg.lock().await;
                    if let Some(conn) = pinned.as_mut() {
                        pg_exec_on_conn(conn, namespace, query).await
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
            _ = rx_cancel => Err(AppError::Db("Query cancelled by user".into())),
        };

        {
            let mut slot = cancel_slot.lock().await;
            *slot = None;
        }
        result
    }

    pub async fn cancel_query(&self, runtime_id: &str) -> AppResult<()> {
        let cancel_slot = {
            let map = self.active.read().await;
            map.get(runtime_id).map(|e| e.cancel_tx.clone())
        };
        if let Some(slot) = cancel_slot {
            if let Some(tx) = slot.lock().await.take() {
                let _ = tx.send(());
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
                if pinned.is_none() {
                    let mut conn = pool.acquire().await.map_err(|e| AppError::Db(e.to_string()))?;
                    if let Some(ns) = namespace.filter(|s| !s.trim().is_empty()) {
                        let _ = (&mut *conn)
                            .execute(format!("USE {}", quote_mysql_ident(ns)).as_str())
                            .await;
                    }
                    (&mut *conn)
                        .execute("BEGIN")
                        .await
                        .map_err(|e| AppError::Db(e.to_string()))?;
                    *pinned = Some(conn);
                }
                Ok(())
            }
            ActiveDbClient::Postgres(pool) => {
                let mut pinned = tx_pg.lock().await;
                if pinned.is_none() {
                    let mut conn = pool.acquire().await.map_err(|e| AppError::Db(e.to_string()))?;
                    if let Some(ns) = namespace.filter(|s| !s.trim().is_empty()) {
                        let _ = (&mut *conn)
                            .execute(format!("SET search_path TO {}", quote_pg_ident(ns)).as_str())
                            .await;
                    }
                    (&mut *conn)
                        .execute("BEGIN")
                        .await
                        .map_err(|e| AppError::Db(e.to_string()))?;
                    *pinned = Some(conn);
                }
                Ok(())
            }
            ActiveDbClient::Sqlite(conn) => {
                let mut active = tx_sqlite.lock().await;
                if !*active {
                    conn.lock()
                        .await
                        .execute_batch("BEGIN TRANSACTION;")
                        .map_err(|e| AppError::Db(e.to_string()))?;
                    *active = true;
                }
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
                if *active {
                    conn.lock()
                        .await
                        .execute_batch("COMMIT;")
                        .map_err(|e| AppError::Db(e.to_string()))?;
                    *active = false;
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
                if *active {
                    conn.lock()
                        .await
                        .execute_batch("ROLLBACK;")
                        .map_err(|e| AppError::Db(e.to_string()))?;
                    *active = false;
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
    ) -> AppResult<String> {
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

    pub async fn redis_delete_pattern(
        &self,
        runtime_id: &str,
        namespace: &str,
        pattern: &str,
    ) -> AppResult<u64> {
        let client = self.get_client(runtime_id).await?;
        match client.as_ref() {
            ActiveDbClient::Redis { client, .. } => {
                redis_delete_pattern(client, namespace, pattern).await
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
    ) -> AppResult<RedisKeyDetail> {
        let client = self.get_client(runtime_id).await?;
        match client.as_ref() {
            ActiveDbClient::Redis { client, .. } => {
                redis_get_key_detail(client, namespace, key).await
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
    ) -> AppResult<()> {
        let client = self.get_client(runtime_id).await?;
        match client.as_ref() {
            ActiveDbClient::Redis { client, .. } => {
                redis_set_key(client, namespace, key, key_type, value, ttl_secs).await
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
