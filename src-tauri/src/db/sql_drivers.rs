use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use sqlx::mysql::{MySqlConnectOptions, MySqlPoolOptions, MySqlRow, MySqlSslMode};
use sqlx::postgres::{PgConnectOptions, PgPoolOptions, PgRow, PgSslMode};
use sqlx::{Column, Executor, MySqlPool, PgPool, Row, TypeInfo, ValueRef};
use tokio::sync::Mutex;

use crate::error::{AppError, AppResult};
use crate::models::{
    DbColumnInfo, DbConnection, DbNamespace, DbObjectItem, DbQueryResult, DbTestResult,
};

pub const JS_MAX_SAFE_INT: i64 = 9_007_199_254_740_991;

#[inline]
pub fn i64_to_json_safe(v: i64) -> Value {
    if (-JS_MAX_SAFE_INT..=JS_MAX_SAFE_INT).contains(&v) {
        json!(v)
    } else {
        Value::String(v.to_string())
    }
}

#[inline]
pub fn u64_to_json_safe(v: u64) -> Value {
    if v <= JS_MAX_SAFE_INT as u64 {
        json!(v)
    } else {
        Value::String(v.to_string())
    }
}

pub fn quote_mysql_ident(name: &str) -> String {
    format!("`{}`", name.replace('`', "``"))
}

pub fn quote_pg_ident(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

fn is_select_like(sql: &str) -> bool {
    let trimmed = sql.trim_start();
    let first = trimmed
        .split_whitespace()
        .next()
        .unwrap_or("")
        .to_ascii_uppercase();
    matches!(
        first.as_str(),
        "SELECT"
            | "SHOW"
            | "DESCRIBE"
            | "DESC"
            | "EXPLAIN"
            | "PRAGMA"
            | "WITH"
            | "VALUES"
            | "TABLE"
    )
}

// ==================== MySQL / MariaDB ====================

pub async fn connect_mysql_pool(
    conn: &DbConnection,
    password: Option<&str>,
) -> AppResult<MySqlPool> {
    let mut opts = MySqlConnectOptions::new()
        .host(&conn.host)
        .port(if conn.port == 0 { 3306 } else { conn.port })
        .username(&conn.username)
        .ssl_mode(if conn.use_tls {
            MySqlSslMode::Required
        } else {
            MySqlSslMode::Preferred
        });
    if let Some(pw) = password {
        if !pw.is_empty() {
            opts = opts.password(pw);
        }
    }
    if !conn.database.trim().is_empty() {
        opts = opts.database(conn.database.trim());
    }
    MySqlPoolOptions::new()
        .max_connections(4)
        .acquire_timeout(Duration::from_secs(12))
        .connect_with(opts)
        .await
        .map_err(|e| AppError::Db(format!("MySQL connection failed: {}", e)))
}

pub async fn test_mysql(conn: &DbConnection, password: Option<&str>) -> DbTestResult {
    let start = Instant::now();
    match connect_mysql_pool(conn, password).await {
        Ok(pool) => {
            let ver: Result<String, _> = sqlx::query_scalar("SELECT VERSION()")
                .fetch_one(&pool)
                .await;
            pool.close().await;
            let ms = start.elapsed().as_millis() as u64;
            match ver {
                Ok(v) => DbTestResult {
                    ok: true,
                    latency_ms: ms,
                    server_version: Some(v.clone()),
                    message: format!("Connected ({} ms) — {}", ms, v),
                },
                Err(e) => DbTestResult {
                    ok: false,
                    latency_ms: ms,
                    server_version: None,
                    message: e.to_string(),
                },
            }
        }
        Err(e) => DbTestResult {
            ok: false,
            latency_ms: start.elapsed().as_millis() as u64,
            server_version: None,
            message: e.to_string(),
        },
    }
}

pub async fn mysql_server_version(pool: &MySqlPool) -> Option<String> {
    sqlx::query_scalar::<_, String>("SELECT VERSION()")
        .fetch_one(pool)
        .await
        .ok()
}

pub async fn mysql_list_namespaces(pool: &MySqlPool) -> AppResult<Vec<DbNamespace>> {
    let rows = sqlx::query("SHOW DATABASES")
        .fetch_all(pool)
        .await
        .map_err(|e| AppError::Db(e.to_string()))?;
    let mut out = Vec::with_capacity(rows.len());
    for r in rows {
        let name: String = r.try_get(0).unwrap_or_default();
        out.push(DbNamespace { name, meta: None });
    }
    Ok(out)
}

fn mysql_text_col(r: &sqlx::mysql::MySqlRow, idx: usize) -> String {
    if let Ok(s) = r.try_get::<String, _>(idx) {
        return s;
    }
    if let Ok(Some(s)) = r.try_get::<Option<String>, _>(idx) {
        return s;
    }
    if let Ok(b) = r.try_get::<Vec<u8>, _>(idx) {
        return String::from_utf8_lossy(&b).to_string();
    }
    if let Ok(Some(b)) = r.try_get::<Option<Vec<u8>>, _>(idx) {
        return String::from_utf8_lossy(&b).to_string();
    }
    String::new()
}

fn mysql_opt_text_col(r: &sqlx::mysql::MySqlRow, idx: usize) -> Option<String> {
    if let Ok(opt) = r.try_get::<Option<String>, _>(idx) {
        return opt;
    }
    if let Ok(opt) = r.try_get::<Option<Vec<u8>>, _>(idx) {
        return opt.map(|b| String::from_utf8_lossy(&b).to_string());
    }
    None
}

pub async fn mysql_list_objects(
    pool: &MySqlPool,
    namespace: &str,
) -> AppResult<Vec<DbObjectItem>> {
    let rows = sqlx::query(
        "SELECT CAST(TABLE_NAME AS CHAR), CAST(TABLE_TYPE AS CHAR), TABLE_ROWS, DATA_LENGTH \
         FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME",
    )
    .bind(namespace)
    .fetch_all(pool)
    .await
    .map_err(|e| AppError::Db(e.to_string()))?;

    let mut items = Vec::with_capacity(rows.len());
    for r in rows {
        let name = mysql_text_col(&r, 0);
        let ttype = mysql_text_col(&r, 1);
        let row_count: Option<u64> = r
            .try_get::<Option<u64>, _>(2)
            .ok()
            .flatten()
            .or_else(|| r.try_get::<Option<i64>, _>(2).ok().flatten().map(|v| v.max(0) as u64));
        let size_bytes: Option<u64> = r
            .try_get::<Option<u64>, _>(3)
            .ok()
            .flatten()
            .or_else(|| r.try_get::<Option<i64>, _>(3).ok().flatten().map(|v| v.max(0) as u64));
        let kind = if ttype.to_ascii_uppercase().contains("VIEW") {
            "view"
        } else {
            "table"
        };
        items.push(DbObjectItem {
            name,
            kind: kind.to_string(),
            namespace: namespace.to_string(),
            row_count,
            size_bytes,
            extra: None,
        });
    }
    Ok(items)
}

pub async fn mysql_describe_object(
    pool: &MySqlPool,
    namespace: &str,
    object: &str,
) -> AppResult<Vec<DbColumnInfo>> {
    let rows = sqlx::query(
        "SELECT CAST(COLUMN_NAME AS CHAR), CAST(COLUMN_TYPE AS CHAR), \
                CAST(IS_NULLABLE AS CHAR), CAST(COLUMN_KEY AS CHAR), \
                CAST(COLUMN_DEFAULT AS CHAR), CAST(EXTRA AS CHAR) \
         FROM information_schema.COLUMNS \
         WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? \
         ORDER BY ORDINAL_POSITION",
    )
    .bind(namespace)
    .bind(object)
    .fetch_all(pool)
    .await
    .map_err(|e| AppError::Db(e.to_string()))?;

    let mut cols = Vec::with_capacity(rows.len());
    for r in rows {
        let name = mysql_text_col(&r, 0);
        let data_type = mysql_text_col(&r, 1);
        let nullable_str = mysql_text_col(&r, 2);
        let key_str = mysql_text_col(&r, 3);
        let default_value = mysql_opt_text_col(&r, 4);
        let extra_str = mysql_text_col(&r, 5);
        cols.push(DbColumnInfo {
            name,
            data_type,
            nullable: nullable_str.eq_ignore_ascii_case("YES"),
            key_kind: if key_str.is_empty() { None } else { Some(key_str) },
            default_value,
            extra: if extra_str.is_empty() {
                None
            } else {
                Some(extra_str)
            },
        });
    }
    Ok(cols)
}

pub(crate) fn mysql_cell_to_json(row: &MySqlRow, idx: usize) -> Value {
    if let Ok(raw) = row.try_get_raw(idx) {
        if raw.is_null() {
            return Value::Null;
        }
    }
    let type_name = row.column(idx).type_info().name().to_ascii_uppercase();
    if type_name == "BOOLEAN" || type_name == "BOOL" {
        if let Ok(v) = row.try_get::<bool, _>(idx) {
            return Value::Bool(v);
        }
    }
    if matches!(
        type_name.as_str(),
        "TINYINT" | "SMALLINT" | "INT" | "MEDIUMINT" | "BIGINT" | "YEAR"
    ) {
        if let Ok(v) = row.try_get::<i64, _>(idx) {
            return i64_to_json_safe(v);
        }
    }
    if type_name.contains("UNSIGNED") {
        if let Ok(v) = row.try_get::<u64, _>(idx) {
            return u64_to_json_safe(v);
        }
    }
    if matches!(type_name.as_str(), "FLOAT" | "DOUBLE") {
        if let Ok(v) = row.try_get::<f64, _>(idx) {
            return json!(v);
        }
    }
    if type_name == "JSON" {
        if let Ok(v) = row.try_get::<Value, _>(idx) {
            return v;
        }
    }
    if let Ok(v) = row.try_get::<String, _>(idx) {
        return Value::String(v);
    }
    if let Ok(v) = row.try_get::<chrono::NaiveDateTime, _>(idx) {
        return Value::String(v.format("%Y-%m-%d %H:%M:%S").to_string());
    }
    if let Ok(v) = row.try_get::<chrono::DateTime<chrono::Utc>, _>(idx) {
        return Value::String(v.to_rfc3339());
    }
    if let Ok(v) = row.try_get::<chrono::NaiveDate, _>(idx) {
        return Value::String(v.format("%Y-%m-%d").to_string());
    }
    if let Ok(v) = row.try_get::<chrono::NaiveTime, _>(idx) {
        return Value::String(v.format("%H:%M:%S").to_string());
    }
    if let Ok(v) = row.try_get::<i64, _>(idx) {
        return i64_to_json_safe(v);
    }
    if let Ok(v) = row.try_get::<u64, _>(idx) {
        return u64_to_json_safe(v);
    }
    if let Ok(v) = row.try_get::<f64, _>(idx) {
        return json!(v);
    }
    if let Ok(bytes) = row.try_get::<Vec<u8>, _>(idx) {
        return match String::from_utf8(bytes.clone()) {
            Ok(s) => Value::String(s),
            Err(_) => {
                let preview: String = bytes
                    .iter()
                    .take(32)
                    .map(|b| format!("{:02x}", b))
                    .collect();
                Value::String(format!("0x{} ({} bytes)", preview, bytes.len()))
            }
        };
    }
    Value::String(format!("<{}>", type_name))
}

pub async fn mysql_execute_query(
    pool: &MySqlPool,
    namespace: Option<&str>,
    sql: &str,
) -> AppResult<DbQueryResult> {
    let start = Instant::now();
    let mut conn = pool
        .acquire()
        .await
        .map_err(|e| AppError::Db(e.to_string()))?;

    if let Some(ns) = namespace.filter(|s| !s.trim().is_empty()) {
        let use_sql = format!("USE {}", quote_mysql_ident(ns));
        conn.execute(use_sql.as_str())
            .await
            .map_err(|e| AppError::Db(e.to_string()))?;
    }

    if is_select_like(sql) {
        let rows = sqlx::query(sql)
            .fetch_all(&mut *conn)
            .await
            .map_err(|e| AppError::Db(e.to_string()))?;
        let columns: Vec<String> = rows
            .first()
            .map(|r| r.columns().iter().map(|c| c.name().to_string()).collect())
            .unwrap_or_default();
        let data: Vec<Vec<Value>> = rows
            .iter()
            .map(|r| (0..columns.len()).map(|i| mysql_cell_to_json(r, i)).collect())
            .collect();
        let row_count = data.len() as u64;
        Ok(DbQueryResult {
            columns,
            rows: data,
            affected_rows: row_count,
            execution_ms: start.elapsed().as_millis() as u64,
            raw_json: None,
            message: None,
            total_rows: None,
        })
    } else {
        let done = sqlx::query(sql)
            .execute(&mut *conn)
            .await
            .map_err(|e| AppError::Db(e.to_string()))?;
        Ok(DbQueryResult {
            columns: vec![],
            rows: vec![],
            affected_rows: done.rows_affected(),
            execution_ms: start.elapsed().as_millis() as u64,
            raw_json: None,
            message: Some(format!("Query OK, {} row(s) affected", done.rows_affected())),
            total_rows: None,
        })
    }
}

// ==================== PostgreSQL ====================

pub async fn connect_pg_pool(
    conn: &DbConnection,
    password: Option<&str>,
) -> AppResult<PgPool> {
    let mut opts = PgConnectOptions::new()
        .host(&conn.host)
        .port(if conn.port == 0 { 5432 } else { conn.port })
        .username(&conn.username)
        .ssl_mode(if conn.use_tls {
            PgSslMode::Require
        } else {
            PgSslMode::Prefer
        });
    if let Some(pw) = password {
        if !pw.is_empty() {
            opts = opts.password(pw);
        }
    }
    let db = if conn.database.trim().is_empty() {
        "postgres"
    } else {
        conn.database.trim()
    };
    opts = opts.database(db);
    PgPoolOptions::new()
        .max_connections(4)
        .acquire_timeout(Duration::from_secs(12))
        .connect_with(opts)
        .await
        .map_err(|e| AppError::Db(format!("PostgreSQL connection failed: {}", e)))
}

pub async fn test_pg(conn: &DbConnection, password: Option<&str>) -> DbTestResult {
    let start = Instant::now();
    match connect_pg_pool(conn, password).await {
        Ok(pool) => {
            let ver: Result<String, _> = sqlx::query_scalar("SELECT version()")
                .fetch_one(&pool)
                .await;
            pool.close().await;
            let ms = start.elapsed().as_millis() as u64;
            match ver {
                Ok(v) => {
                    let short = v.split(',').next().unwrap_or(&v).to_string();
                    DbTestResult {
                        ok: true,
                        latency_ms: ms,
                        server_version: Some(short.clone()),
                        message: format!("Connected ({} ms) — {}", ms, short),
                    }
                }
                Err(e) => DbTestResult {
                    ok: false,
                    latency_ms: ms,
                    server_version: None,
                    message: e.to_string(),
                },
            }
        }
        Err(e) => DbTestResult {
            ok: false,
            latency_ms: start.elapsed().as_millis() as u64,
            server_version: None,
            message: e.to_string(),
        },
    }
}

pub async fn pg_server_version(pool: &PgPool) -> Option<String> {
    sqlx::query_scalar::<_, String>("SELECT version()")
        .fetch_one(pool)
        .await
        .ok()
        .map(|v| v.split(',').next().unwrap_or(&v).to_string())
}

pub async fn pg_list_namespaces(pool: &PgPool) -> AppResult<Vec<DbNamespace>> {
    let rows = sqlx::query(
        "SELECT schema_name FROM information_schema.schemata \
         WHERE schema_name NOT LIKE 'pg_toast%' AND schema_name NOT LIKE 'pg_temp%' \
         ORDER BY CASE WHEN schema_name = 'public' THEN 0 ELSE 1 END, schema_name",
    )
    .fetch_all(pool)
    .await
    .map_err(|e| AppError::Db(e.to_string()))?;

    Ok(rows
        .into_iter()
        .map(|r| DbNamespace {
            name: r.try_get(0).unwrap_or_default(),
            meta: None,
        })
        .collect())
}

pub async fn pg_list_objects(pool: &PgPool, schema: &str) -> AppResult<Vec<DbObjectItem>> {
    let rows = sqlx::query(
        "SELECT table_name, table_type FROM information_schema.tables \
         WHERE table_schema = $1 ORDER BY table_name",
    )
    .bind(schema)
    .fetch_all(pool)
    .await
    .map_err(|e| AppError::Db(e.to_string()))?;

    Ok(rows
        .into_iter()
        .map(|r| {
            let name: String = r.try_get(0).unwrap_or_default();
            let ttype: String = r.try_get(1).unwrap_or_default();
            let kind = if ttype.to_ascii_uppercase().contains("VIEW") {
                "view"
            } else {
                "table"
            };
            DbObjectItem {
                name,
                kind: kind.to_string(),
                namespace: schema.to_string(),
                row_count: None,
                size_bytes: None,
                extra: None,
            }
        })
        .collect())
}

pub async fn pg_describe_object(
    pool: &PgPool,
    schema: &str,
    table: &str,
) -> AppResult<Vec<DbColumnInfo>> {
    let rows = sqlx::query(
        "SELECT c.column_name, c.data_type, c.is_nullable, c.column_default, \
                CASE WHEN EXISTS ( \
                  SELECT 1 FROM information_schema.table_constraints tc \
                  JOIN information_schema.key_column_usage kcu \
                    ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema \
                  WHERE tc.constraint_type = 'PRIMARY KEY' \
                    AND tc.table_schema = c.table_schema \
                    AND tc.table_name = c.table_name \
                    AND kcu.column_name = c.column_name \
                ) THEN 'PRI' ELSE '' END AS key_kind \
         FROM information_schema.columns c \
         WHERE c.table_schema = $1 AND c.table_name = $2 \
         ORDER BY c.ordinal_position",
    )
    .bind(schema)
    .bind(table)
    .fetch_all(pool)
    .await
    .map_err(|e| AppError::Db(e.to_string()))?;

    Ok(rows
        .into_iter()
        .map(|r| {
            let name: String = r.try_get(0).unwrap_or_default();
            let data_type: String = r.try_get(1).unwrap_or_default();
            let nullable_str: String = r.try_get(2).unwrap_or_default();
            let default_value: Option<String> = r.try_get(3).ok().flatten();
            let key_str: String = r.try_get(4).unwrap_or_default();
            DbColumnInfo {
                name,
                data_type,
                nullable: nullable_str.eq_ignore_ascii_case("YES"),
                key_kind: if key_str.is_empty() { None } else { Some(key_str) },
                default_value,
                extra: None,
            }
        })
        .collect())
}

pub(crate) fn pg_cell_to_json(row: &PgRow, idx: usize) -> Value {
    if let Ok(raw) = row.try_get_raw(idx) {
        if raw.is_null() {
            return Value::Null;
        }
    }
    let type_name = row.column(idx).type_info().name().to_ascii_uppercase();
    match type_name.as_str() {
        "BOOL" => {
            if let Ok(v) = row.try_get::<bool, _>(idx) {
                return Value::Bool(v);
            }
        }
        "INT2" => {
            if let Ok(v) = row.try_get::<i16, _>(idx) {
                return json!(v);
            }
        }
        "INT4" => {
            if let Ok(v) = row.try_get::<i32, _>(idx) {
                return json!(v);
            }
        }
        "INT8" => {
            if let Ok(v) = row.try_get::<i64, _>(idx) {
                return i64_to_json_safe(v);
            }
        }
        "FLOAT4" => {
            if let Ok(v) = row.try_get::<f32, _>(idx) {
                return json!(v);
            }
        }
        "FLOAT8" => {
            if let Ok(v) = row.try_get::<f64, _>(idx) {
                return json!(v);
            }
        }
        "JSON" | "JSONB" => {
            if let Ok(v) = row.try_get::<Value, _>(idx) {
                return v;
            }
        }
        "UUID" => {
            if let Ok(v) = row.try_get::<uuid::Uuid, _>(idx) {
                return Value::String(v.to_string());
            }
        }
        "TIMESTAMP" => {
            if let Ok(v) = row.try_get::<chrono::NaiveDateTime, _>(idx) {
                return Value::String(v.format("%Y-%m-%d %H:%M:%S").to_string());
            }
        }
        "TIMESTAMPTZ" => {
            if let Ok(v) = row.try_get::<chrono::DateTime<chrono::Utc>, _>(idx) {
                return Value::String(v.to_rfc3339());
            }
        }
        "DATE" => {
            if let Ok(v) = row.try_get::<chrono::NaiveDate, _>(idx) {
                return Value::String(v.format("%Y-%m-%d").to_string());
            }
        }
        "TIME" => {
            if let Ok(v) = row.try_get::<chrono::NaiveTime, _>(idx) {
                return Value::String(v.format("%H:%M:%S").to_string());
            }
        }
        _ => {}
    }

    if let Ok(v) = row.try_get::<String, _>(idx) {
        return Value::String(v);
    }
    if let Ok(v) = row.try_get::<i64, _>(idx) {
        return json!(v);
    }
    if let Ok(v) = row.try_get::<f64, _>(idx) {
        return json!(v);
    }
    if let Ok(bytes) = row.try_get::<Vec<u8>, _>(idx) {
        let preview: String = bytes
            .iter()
            .take(32)
            .map(|b| format!("{:02x}", b))
            .collect();
        return Value::String(format!("\\x{} ({} bytes)", preview, bytes.len()));
    }
    Value::String(format!("<{}>", type_name))
}

pub async fn pg_execute_query(
    pool: &PgPool,
    namespace: Option<&str>,
    sql: &str,
) -> AppResult<DbQueryResult> {
    let start = Instant::now();
    let mut conn = pool
        .acquire()
        .await
        .map_err(|e| AppError::Db(e.to_string()))?;

    if let Some(ns) = namespace.filter(|s| !s.trim().is_empty()) {
        let set_path = format!("SET search_path TO {}", quote_pg_ident(ns));
        let _ = conn.execute(set_path.as_str()).await;
    }

    if is_select_like(sql) {
        let rows = sqlx::query(sql)
            .fetch_all(&mut *conn)
            .await
            .map_err(|e| AppError::Db(e.to_string()))?;
        let columns: Vec<String> = rows
            .first()
            .map(|r| r.columns().iter().map(|c| c.name().to_string()).collect())
            .unwrap_or_default();
        let data: Vec<Vec<Value>> = rows
            .iter()
            .map(|r| (0..columns.len()).map(|i| pg_cell_to_json(r, i)).collect())
            .collect();
        let row_count = data.len() as u64;
        Ok(DbQueryResult {
            columns,
            rows: data,
            affected_rows: row_count,
            execution_ms: start.elapsed().as_millis() as u64,
            raw_json: None,
            message: None,
            total_rows: None,
        })
    } else {
        let done = sqlx::query(sql)
            .execute(&mut *conn)
            .await
            .map_err(|e| AppError::Db(e.to_string()))?;
        Ok(DbQueryResult {
            columns: vec![],
            rows: vec![],
            affected_rows: done.rows_affected(),
            execution_ms: start.elapsed().as_millis() as u64,
            raw_json: None,
            message: Some(format!("Query OK, {} row(s) affected", done.rows_affected())),
            total_rows: None,
        })
    }
}

// ==================== SQLite ====================

pub fn open_sqlite_conn(conn: &DbConnection) -> AppResult<rusqlite::Connection> {
    let path = conn
        .file_path
        .as_deref()
        .filter(|p| !p.trim().is_empty())
        .or_else(|| {
            if conn.database.trim().is_empty() {
                None
            } else {
                Some(conn.database.trim())
            }
        })
        .ok_or_else(|| AppError::InvalidInput("SQLite file path is required".into()))?;
    rusqlite::Connection::open(path)
        .map_err(|e| AppError::Db(format!("SQLite open failed: {}", e)))
}

pub fn test_sqlite(conn: &DbConnection) -> DbTestResult {
    let start = Instant::now();
    match open_sqlite_conn(conn) {
        Ok(c) => {
            let ver: Result<String, _> =
                c.query_row("SELECT sqlite_version()", [], |r| r.get(0));
            let ms = start.elapsed().as_millis() as u64;
            match ver {
                Ok(v) => DbTestResult {
                    ok: true,
                    latency_ms: ms,
                    server_version: Some(format!("SQLite {}", v)),
                    message: format!("Connected ({} ms) — SQLite {}", ms, v),
                },
                Err(e) => DbTestResult {
                    ok: false,
                    latency_ms: ms,
                    server_version: None,
                    message: e.to_string(),
                },
            }
        }
        Err(e) => DbTestResult {
            ok: false,
            latency_ms: start.elapsed().as_millis() as u64,
            server_version: None,
            message: e.to_string(),
        },
    }
}

pub async fn sqlite_list_objects(
    conn: &Arc<Mutex<rusqlite::Connection>>,
) -> AppResult<Vec<DbObjectItem>> {
    let guard = conn.lock().await;
    let mut stmt = guard
        .prepare(
            "SELECT name, type FROM sqlite_master \
             WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' \
             ORDER BY name",
        )
        .map_err(|e| AppError::Db(e.to_string()))?;
    let rows = stmt
        .query_map([], |r| {
            Ok(DbObjectItem {
                name: r.get(0)?,
                kind: r.get(1)?,
                namespace: "main".to_string(),
                row_count: None,
                size_bytes: None,
                extra: None,
            })
        })
        .map_err(|e| AppError::Db(e.to_string()))?;
    let mut out = Vec::new();
    for item in rows {
        out.push(item.map_err(|e| AppError::Db(e.to_string()))?);
    }
    Ok(out)
}

pub async fn sqlite_describe_object(
    conn: &Arc<Mutex<rusqlite::Connection>>,
    table: &str,
) -> AppResult<Vec<DbColumnInfo>> {
    let guard = conn.lock().await;
    let sql = format!("PRAGMA table_info({})", quote_pg_ident(table));
    let mut stmt = guard
        .prepare(&sql)
        .map_err(|e| AppError::Db(e.to_string()))?;
    let rows = stmt
        .query_map([], |r| {
            let name: String = r.get(1)?;
            let data_type: String = r.get::<_, String>(2).unwrap_or_default();
            let notnull: i64 = r.get(3)?;
            let dflt: Option<String> = r.get(4)?;
            let pk: i64 = r.get(5)?;
            Ok(DbColumnInfo {
                name,
                data_type,
                nullable: notnull == 0,
                key_kind: if pk > 0 { Some("PRI".to_string()) } else { None },
                default_value: dflt,
                extra: None,
            })
        })
        .map_err(|e| AppError::Db(e.to_string()))?;
    let mut out = Vec::new();
    for item in rows {
        out.push(item.map_err(|e| AppError::Db(e.to_string()))?);
    }
    Ok(out)
}

pub async fn sqlite_execute_query(
    conn: &Arc<Mutex<rusqlite::Connection>>,
    sql: &str,
) -> AppResult<DbQueryResult> {
    let start = Instant::now();
    let guard = conn.lock().await;
    if is_select_like(sql) {
        let mut stmt = guard
            .prepare(sql)
            .map_err(|e| AppError::Db(e.to_string()))?;
        let columns: Vec<String> = stmt
            .column_names()
            .into_iter()
            .map(|s| s.to_string())
            .collect();
        let col_count = columns.len();
        let mut rows_out = Vec::new();
        let mut rows = stmt.query([]).map_err(|e| AppError::Db(e.to_string()))?;
        while let Some(row) = rows.next().map_err(|e| AppError::Db(e.to_string()))? {
            let mut vals = Vec::with_capacity(col_count);
            for i in 0..col_count {
                let v = match row.get_ref(i) {
                    Ok(rusqlite::types::ValueRef::Null) => Value::Null,
                    Ok(rusqlite::types::ValueRef::Integer(n)) => i64_to_json_safe(n),
                    Ok(rusqlite::types::ValueRef::Real(f)) => json!(f),
                    Ok(rusqlite::types::ValueRef::Text(bytes)) => {
                        Value::String(String::from_utf8_lossy(bytes).to_string())
                    }
                    Ok(rusqlite::types::ValueRef::Blob(bytes)) => {
                        let preview: String = bytes
                            .iter()
                            .take(32)
                            .map(|b| format!("{:02x}", b))
                            .collect();
                        Value::String(format!("0x{} ({} bytes)", preview, bytes.len()))
                    }
                    Err(_) => Value::Null,
                };
                vals.push(v);
            }
            rows_out.push(vals);
        }
        let count = rows_out.len() as u64;
        Ok(DbQueryResult {
            columns,
            rows: rows_out,
            affected_rows: count,
            execution_ms: start.elapsed().as_millis() as u64,
            raw_json: None,
            message: None,
            total_rows: None,
        })
    } else {
        let affected = guard
            .execute(sql, [])
            .map_err(|e| AppError::Db(e.to_string()))? as u64;
        Ok(DbQueryResult {
            columns: vec![],
            rows: vec![],
            affected_rows: affected,
            execution_ms: start.elapsed().as_millis() as u64,
            raw_json: None,
            message: Some(format!("Query OK, {} row(s) affected", affected)),
            total_rows: None,
        })
    }
}

// ==================== ClickHouse (HTTP JSON API) ====================

pub fn clickhouse_base_url(conn: &DbConnection) -> String {
    let scheme = if conn.use_tls { "https" } else { "http" };
    let port = if conn.port == 0 {
        if conn.use_tls { 8443 } else { 8123 }
    } else {
        conn.port
    };
    format!("{}://{}:{}", scheme, conn.host.trim(), port)
}

pub fn build_http_client(timeout_secs: u64) -> AppResult<reqwest::Client> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(timeout_secs))
        .build()
        .map_err(|e| AppError::Db(format!("Failed to build HTTP client: {}", e)))
}

pub async fn clickhouse_execute_query(
    client: &reqwest::Client,
    base_url: &str,
    username: &str,
    password: Option<&str>,
    database: Option<&str>,
    sql: &str,
) -> AppResult<DbQueryResult> {
    let start = Instant::now();
    let trimmed = sql.trim().trim_end_matches(';');
    let select_mode = is_select_like(trimmed);
    let body = if select_mode && !trimmed.to_ascii_uppercase().contains(" FORMAT ") {
        format!("{} FORMAT JSON", trimmed)
    } else {
        trimmed.to_string()
    };

    let mut req = client.post(base_url).body(body);
    if !username.trim().is_empty() {
        req = req.header("X-ClickHouse-User", username.trim());
    }
    if let Some(pw) = password {
        if !pw.is_empty() {
            req = req.header("X-ClickHouse-Key", pw);
        }
    }
    if let Some(db) = database.filter(|d| !d.trim().is_empty()) {
        req = req.header("X-ClickHouse-Database", db.trim());
    }

    let resp = req
        .send()
        .await
        .map_err(|e| AppError::Db(format!("ClickHouse request failed: {}", e)))?;
    let status = resp.status();
    let text = resp
        .text()
        .await
        .map_err(|e| AppError::Db(e.to_string()))?;
    if !status.is_success() {
        return Err(AppError::Db(format!(
            "ClickHouse HTTP {}: {}",
            status,
            text.trim()
        )));
    }

    if select_mode {
        if let Ok(parsed) = serde_json::from_str::<Value>(&text) {
            let columns: Vec<String> = parsed
                .get("meta")
                .and_then(|m| m.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|c| c.get("name").and_then(|n| n.as_str()).map(String::from))
                        .collect()
                })
                .unwrap_or_default();
            let rows: Vec<Vec<Value>> = parsed
                .get("data")
                .and_then(|d| d.as_array())
                .map(|arr| {
                    arr.iter()
                        .map(|row_obj| {
                            columns
                                .iter()
                                .map(|col| row_obj.get(col).cloned().unwrap_or(Value::Null))
                                .collect()
                        })
                        .collect()
                })
                .unwrap_or_default();
            let count = rows.len() as u64;
            return Ok(DbQueryResult {
                columns,
                rows,
                affected_rows: count,
                execution_ms: start.elapsed().as_millis() as u64,
                raw_json: None,
                message: None,
                total_rows: None,
            });
        }
    }

    Ok(DbQueryResult {
        columns: vec![],
        rows: vec![],
        affected_rows: 0,
        execution_ms: start.elapsed().as_millis() as u64,
        raw_json: None,
        message: Some(if text.trim().is_empty() {
            "Query OK".to_string()
        } else {
            text.trim().to_string()
        }),
        total_rows: None,
    })
}

pub async fn test_clickhouse(conn: &DbConnection, password: Option<&str>) -> DbTestResult {
    let start = Instant::now();
    let client = match build_http_client(12) {
        Ok(c) => c,
        Err(e) => {
            return DbTestResult {
                ok: false,
                latency_ms: 0,
                server_version: None,
                message: e.to_string(),
            }
        }
    };
    let base = clickhouse_base_url(conn);
    match clickhouse_execute_query(
        &client,
        &base,
        &conn.username,
        password,
        if conn.database.is_empty() {
            None
        } else {
            Some(conn.database.as_str())
        },
        "SELECT version()",
    )
    .await
    {
        Ok(res) => {
            let ver = res
                .rows
                .first()
                .and_then(|r| r.first())
                .and_then(|v| v.as_str())
                .unwrap_or("ClickHouse")
                .to_string();
            let ms = start.elapsed().as_millis() as u64;
            DbTestResult {
                ok: true,
                latency_ms: ms,
                server_version: Some(format!("ClickHouse {}", ver)),
                message: format!("Connected ({} ms) — ClickHouse {}", ms, ver),
            }
        }
        Err(e) => DbTestResult {
            ok: false,
            latency_ms: start.elapsed().as_millis() as u64,
            server_version: None,
            message: e.to_string(),
        },
    }
}
