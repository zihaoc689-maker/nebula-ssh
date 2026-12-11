pub mod nosql_drivers;
pub mod sql_drivers;

use std::collections::HashMap;
use std::sync::Arc;

use serde_json::Value;
use sqlx::{MySqlPool, PgPool};
use tauri::AppHandle;
use tokio::sync::{Mutex, RwLock};

use crate::db::nosql_drivers::*;
use crate::db::sql_drivers::*;
use crate::error::{AppError, AppResult};
use crate::models::{
    DbColumnInfo, DbConnectResponse, DbConnection, DbEngine, DbNamespace, DbObjectItem,
    DbQueryResult, DbSecretInput, DbTestResult, RedisKeyDetail,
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
                }
            }
        };
        let (effective, _tunnel) = match self.prepare_effective_conn(app, conn).await {
            Ok(pair) => pair,
            Err(e) => {
                return DbTestResult {
                    ok: false,
                    latency_ms: 0,
                    server_version: None,
                    message: format!("SSH 隧道建立失败: {}", e),
                }
            }
        };
        let pw = password.as_deref();
        match effective.engine {
            DbEngine::Mysql | DbEngine::Mariadb => test_mysql(&effective, pw).await,
            DbEngine::Postgres => test_pg(&effective, pw).await,
            DbEngine::Sqlite => test_sqlite(&effective),
            DbEngine::Clickhouse => test_clickhouse(&effective, pw).await,
            DbEngine::Redis => test_redis(&effective, pw).await,
            DbEngine::Mongodb => test_mongo(&effective, pw).await,
            DbEngine::Elasticsearch => test_es(&effective, pw).await,
        }
    }

    pub async fn connect(
        &self,
        app: AppHandle,
        runtime_id: String,
        db_config_id: &str,
    ) -> AppResult<DbConnectResponse> {
        let raw_conn = self
            .store
            .get_db_connection(db_config_id)?
            .ok_or_else(|| AppError::NotFound(format!("Database connection {}", db_config_id)))?;
        self.connect_with_config(app, runtime_id, raw_conn, None).await
    }

    pub async fn connect_ephemeral(
        &self,
        app: AppHandle,
        runtime_id: String,
        raw_conn: DbConnection,
        secrets: Option<DbSecretInput>,
    ) -> AppResult<DbConnectResponse> {
        self.connect_with_config(app, runtime_id, raw_conn, secrets.as_ref())
            .await
    }

    async fn connect_with_config(
        &self,
        app: AppHandle,
        runtime_id: String,
        raw_conn: DbConnection,
        override_secret: Option<&DbSecretInput>,
    ) -> AppResult<DbConnectResponse> {
        let password = Self::resolve_password(&raw_conn, override_secret)?;
        let pw = password.as_deref();
        let (conn, tunnel) = self.prepare_effective_conn(app, &raw_conn).await?;

        let (client, server_version, namespaces) = match conn.engine {
            DbEngine::Mysql | DbEngine::Mariadb => {
                let pool = connect_mysql_pool(&conn, pw).await?;
                let ver = mysql_server_version(&pool).await;
                let ns = mysql_list_namespaces(&pool).await.unwrap_or_default();
                (ActiveDbClient::Mysql(pool), ver, ns)
            }
            DbEngine::Postgres => {
                let pool = connect_pg_pool(&conn, pw).await?;
                let ver = pg_server_version(&pool).await;
                let ns = pg_list_namespaces(&pool).await.unwrap_or_default();
                (ActiveDbClient::Postgres(pool), ver, ns)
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
                (ActiveDbClient::Sqlite(Arc::new(Mutex::new(c))), ver, ns)
            }
            DbEngine::Clickhouse => {
                let http = build_http_client(30)?;
                let base_url = clickhouse_base_url(&conn);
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
                (
                    ActiveDbClient::Redis {
                        client: rclient,
                        default_db: conn.redis_db.max(0),
                    },
                    ver,
                    ns,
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
                (
                    ActiveDbClient::Mongodb {
                        client: mclient,
                        default_db: conn.database.clone(),
                    },
                    ver,
                    ns,
                )
            }
            DbEngine::Elasticsearch => {
                let http = build_http_client(30)?;
                let base_url = es_base_url(&conn);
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
                (
                    ActiveDbClient::Elasticsearch {
                        client: http,
                        base_url,
                        username: conn.username.clone(),
                        password: password.clone(),
                    },
                    ver,
                    ns,
                )
            }
        };

        self.active.write().await.insert(
            runtime_id.clone(),
            ActiveDbEntry {
                client: Arc::new(client),
                _tunnel: tunnel,
            },
        );

        Ok(DbConnectResponse {
            connection_id: runtime_id,
            server_version,
            namespaces,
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
    ) -> AppResult<DbQueryResult> {
        let lim = limit.clamp(1, 500);
        let client = self.get_client(runtime_id).await?;
        match client.as_ref() {
            ActiveDbClient::Mysql(pool) => {
                let sql = format!(
                    "SELECT * FROM {}.{} LIMIT {} OFFSET {}",
                    quote_mysql_ident(namespace),
                    quote_mysql_ident(object),
                    lim,
                    offset
                );
                mysql_execute_query(pool, Some(namespace), &sql).await
            }
            ActiveDbClient::Postgres(pool) => {
                let sql = format!(
                    "SELECT * FROM {}.{} LIMIT {} OFFSET {}",
                    quote_pg_ident(namespace),
                    quote_pg_ident(object),
                    lim,
                    offset
                );
                pg_execute_query(pool, Some(namespace), &sql).await
            }
            ActiveDbClient::Sqlite(conn) => {
                let sql = format!(
                    "SELECT * FROM {} LIMIT {} OFFSET {}",
                    quote_pg_ident(object),
                    lim,
                    offset
                );
                sqlite_execute_query(conn, &sql).await
            }
            ActiveDbClient::Clickhouse {
                client,
                base_url,
                username,
                password,
                ..
            } => {
                let sql = format!(
                    "SELECT * FROM {}.{} LIMIT {} OFFSET {}",
                    quote_mysql_ident(namespace),
                    quote_mysql_ident(object),
                    lim,
                    offset
                );
                clickhouse_execute_query(
                    client,
                    base_url,
                    username,
                    password.as_deref(),
                    Some(namespace),
                    &sql,
                )
                .await
            }
            ActiveDbClient::Mongodb { client, .. } => {
                mongo_find_documents(client, namespace, object, filter_json, lim as i64, offset)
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
        let client = self.get_client(runtime_id).await?;
        match client.as_ref() {
            ActiveDbClient::Mysql(pool) => mysql_execute_query(pool, namespace, query).await,
            ActiveDbClient::Postgres(pool) => pg_execute_query(pool, namespace, query).await,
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
                clickhouse_execute_query(client, base_url, username, password.as_deref(), db, query)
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
                // Allow "GET /_cat/health?v" or raw JSON on "/_search"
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
