use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use sqlx::mysql::{MySqlConnectOptions, MySqlPoolOptions, MySqlRow, MySqlSslMode};
use sqlx::postgres::{PgConnectOptions, PgPoolOptions, PgRow, PgSslMode};
use sqlx::{Column, Executor, MySqlPool, PgPool, Row, TypeInfo, ValueRef};
use tokio::sync::Mutex;

use crate::error::{AppError, AppResult};
use crate::models::{
    DbColumnInfo, DbConnection, DbNamespace, DbObjectItem, DbQueryResult, DbSslMode, DbTestResult,
    DbTlsErrorKind, DbTlsInfo, DbTlsState,
};

pub fn resolve_effective_ssl_mode(conn: &DbConnection) -> DbSslMode {
    if let Some(mode) = conn.ssl_mode {
        return mode;
    }
    if conn.use_tls {
        DbSslMode::Required
    } else {
        DbSslMode::Disabled
    }
}

pub fn to_mysql_ssl_mode(mode: DbSslMode) -> MySqlSslMode {
    match mode {
        DbSslMode::Disabled => MySqlSslMode::Disabled,
        DbSslMode::Preferred => MySqlSslMode::Preferred,
        DbSslMode::Required => MySqlSslMode::Required,
        DbSslMode::VerifyCa => MySqlSslMode::VerifyCa,
        DbSslMode::VerifyIdentity => MySqlSslMode::VerifyIdentity,
    }
}

pub fn to_pg_ssl_mode(mode: DbSslMode) -> PgSslMode {
    match mode {
        DbSslMode::Disabled => PgSslMode::Disable,
        DbSslMode::Preferred => PgSslMode::Prefer,
        DbSslMode::Required => PgSslMode::Require,
        DbSslMode::VerifyCa => PgSslMode::VerifyCa,
        DbSslMode::VerifyIdentity => PgSslMode::VerifyFull,
    }
}

pub fn classify_tls_error_message(raw: &str, is_tls_variant: bool) -> DbTlsErrorKind {
    let lower = raw.to_ascii_lowercase();

    // 1. Server explicitly reports TLS/SSL is not supported
    if lower.contains("server does not support tls")
        || lower.contains("server does not support ssl")
        || lower.contains("does not support ssl")
        || lower.contains("does not support tls")
        || lower.contains("ssl is not supported")
        || lower.contains("tls is not supported")
        || lower.contains("server refused tls")
        || lower.contains("server does not accept ssl")
    {
        return DbTlsErrorKind::ServerUnsupported;
    }

    // 2. Certificate trust / expiry / hostname verification failures (NEVER downgrade to plaintext)
    if lower.contains("invalid peer certificate")
        || lower.contains("unknown issuer")
        || lower.contains("unknownissuer")
        || lower.contains("certificate")
        || lower.contains("not valid for name")
        || lower.contains("notvalidforname")
        || lower.contains("hostname")
        || lower.contains("self signed")
        || lower.contains("self-signed")
        || lower.contains("unknown ca")
        || lower.contains("unknownca")
        || lower.contains("untrusted")
        || lower.contains("cert expired")
        || lower.contains("expired")
        || lower.contains("x509")
        || lower.contains("webpki")
        || lower.contains("verify failed")
    {
        return DbTlsErrorKind::CertificateInvalid;
    }

    // 3. Protocol version / cipher suite incompatibility (e.g., legacy TLS 1.0/1.1)
    if lower.contains("unsupported protocol")
        || lower.contains("protocol version")
        || lower.contains("protocolversion")
        || lower.contains("no cipher")
        || lower.contains("cipher")
        || lower.contains("inappropriate fallback")
        || lower.contains("inappropriatefallback")
        || lower.contains("insufficient security")
        || lower.contains("insufficientsecurity")
    {
        return DbTlsErrorKind::HandshakeIncompatible;
    }

    // 4. Other TLS handshake / transport errors
    if is_tls_variant
        || lower.contains("tls")
        || lower.contains("ssl")
        || lower.contains("handshake")
    {
        return DbTlsErrorKind::HandshakeFailed;
    }

    DbTlsErrorKind::NotTls
}

pub fn classify_tls_error(err: &sqlx::Error) -> DbTlsErrorKind {
    classify_tls_error_message(&err.to_string(), matches!(err, sqlx::Error::Tls(_)))
}

/// Only allow automatic plaintext fallback in Preferred mode when the server explicitly
/// reports it does not support TLS. Never silently downgrade on certificate, protocol,
/// or handshake-failure errors (prevents SSL-stripping / MITM downgrade attacks).
pub fn should_preferred_fallback_to_plaintext(mode: DbSslMode, kind: DbTlsErrorKind) -> bool {
    mode == DbSslMode::Preferred && kind == DbTlsErrorKind::ServerUnsupported
}

pub fn format_tls_connect_error(engine: &str, mode: DbSslMode, err: &sqlx::Error) -> String {
    let raw = err.to_string();
    let kind = classify_tls_error(err);
    match kind {
        DbTlsErrorKind::ServerUnsupported => format!(
            "[tls:server_unsupported] {} connection failed: {} (Tip: the target server does not have SSL/TLS enabled — use a one-time plaintext retry, SSH tunnel, or switch SSL/TLS mode to Disabled/Preferred in connection settings)",
            engine, raw
        ),
        DbTlsErrorKind::CertificateInvalid => {
            let extra = if matches!(mode, DbSslMode::VerifyCa | DbSslMode::VerifyIdentity) {
                "verify the server certificate/hostname, or temporarily connect with Required (encrypted without CA verification) instead of downgrading to plaintext"
            } else {
                "verify the server certificate/CA trust chain instead of downgrading to plaintext"
            };
            format!(
                "[tls:certificate_invalid] {} TLS certificate verification failed: {} (Security notice: plaintext downgrade is blocked — {})",
                engine, raw, extra
            )
        }
        DbTlsErrorKind::HandshakeIncompatible => format!(
            "[tls:handshake_incompatible] {} TLS protocol/cipher negotiation failed: {} (Tip: the server may only support legacy TLS versions/ciphers — upgrade server TLS, connect over an SSH tunnel, or explicitly retry without TLS)",
            engine, raw
        ),
        DbTlsErrorKind::HandshakeFailed => format!(
            "[tls:handshake_failed] {} TLS handshake failed: {} (Tip: check TLS port/proxy/firewall settings or try reconnecting; silent plaintext fallback is disabled for security)",
            engine, raw
        ),
        DbTlsErrorKind::NotTls => format!("{} connection failed: {}", engine, raw),
    }
}

pub fn build_static_tls_info(
    configured_mode: DbSslMode,
    effective_mode: DbSslMode,
    active: bool,
    temporary_override: bool,
    via_ssh_tunnel: bool,
    not_applicable: bool,
    note: Option<String>,
) -> DbTlsInfo {
    let state = if not_applicable {
        DbTlsState::NotApplicable
    } else if temporary_override {
        DbTlsState::TemporaryOverride
    } else if active {
        DbTlsState::Encrypted
    } else if effective_mode == DbSslMode::Preferred {
        DbTlsState::DowngradedPlaintext
    } else {
        DbTlsState::Plaintext
    };
    DbTlsInfo {
        configured_mode,
        effective_mode,
        active,
        state,
        protocol_version: None,
        cipher: None,
        temporary_override,
        via_ssh_tunnel,
        note,
    }
}

pub async fn inspect_mysql_tls(
    pool: &MySqlPool,
    configured_mode: DbSslMode,
    effective_mode: DbSslMode,
    temporary_override: bool,
    via_ssh_tunnel: bool,
) -> DbTlsInfo {
    if effective_mode == DbSslMode::Disabled {
        return build_static_tls_info(
            configured_mode,
            effective_mode,
            false,
            temporary_override,
            via_ssh_tunnel,
            false,
            if temporary_override {
                Some("One-time plaintext override active (saved TLS policy unchanged)".to_string())
            } else {
                None
            },
        );
    }

    let cipher_res = pool
        .fetch_optional("SHOW SESSION STATUS LIKE 'Ssl_cipher'")
        .await;
    let version_res = pool
        .fetch_optional("SHOW SESSION STATUS LIKE 'Ssl_version'")
        .await;

    let cipher = cipher_res
        .as_ref()
        .ok()
        .and_then(|opt| opt.as_ref())
        .map(|r| mysql_text_col(r, 1))
        .filter(|s| !s.trim().is_empty());
    let protocol_version = version_res
        .as_ref()
        .ok()
        .and_then(|opt| opt.as_ref())
        .map(|r| mysql_text_col(r, 1))
        .filter(|s| !s.trim().is_empty());

    let strict_tls = matches!(
        effective_mode,
        DbSslMode::Required | DbSslMode::VerifyCa | DbSslMode::VerifyIdentity
    );

    if cipher.is_some() {
        let state = if temporary_override {
            DbTlsState::TemporaryOverride
        } else {
            DbTlsState::Encrypted
        };
        return DbTlsInfo {
            configured_mode,
            effective_mode,
            active: true,
            state,
            protocol_version,
            cipher,
            temporary_override,
            via_ssh_tunnel,
            note: if temporary_override {
                Some("One-time TLS mode override active (saved TLS policy unchanged)".to_string())
            } else {
                None
            },
        };
    }

    if cipher_res.is_ok() {
        // Server responded cleanly with empty Ssl_cipher -> connection is plaintext
        let state = if temporary_override {
            DbTlsState::TemporaryOverride
        } else if effective_mode == DbSslMode::Preferred {
            DbTlsState::DowngradedPlaintext
        } else {
            DbTlsState::Plaintext
        };
        let note = if effective_mode == DbSslMode::Preferred {
            Some("Server does not support TLS; Preferred mode negotiated a plaintext connection".to_string())
        } else {
            None
        };
        return DbTlsInfo {
            configured_mode,
            effective_mode,
            active: false,
            state,
            protocol_version: None,
            cipher: None,
            temporary_override,
            via_ssh_tunnel,
            note,
        };
    }

    // SHOW SESSION STATUS unsupported by a proxy/engine (e.g. Doris/proxy)
    if strict_tls {
        DbTlsInfo {
            configured_mode,
            effective_mode,
            active: true,
            state: if temporary_override {
                DbTlsState::TemporaryOverride
            } else {
                DbTlsState::Encrypted
            },
            protocol_version: None,
            cipher: None,
            temporary_override,
            via_ssh_tunnel,
            note: Some("TLS enforced during handshake (cipher metadata unavailable from server)".to_string()),
        }
    } else {
        DbTlsInfo {
            configured_mode,
            effective_mode,
            active: false,
            state: DbTlsState::Unknown,
            protocol_version: None,
            cipher: None,
            temporary_override,
            via_ssh_tunnel,
            note: Some("Preferred mode connected, but server did not report Ssl_cipher status".to_string()),
        }
    }
}

pub async fn inspect_pg_tls(
    pool: &PgPool,
    configured_mode: DbSslMode,
    effective_mode: DbSslMode,
    temporary_override: bool,
    via_ssh_tunnel: bool,
) -> DbTlsInfo {
    if effective_mode == DbSslMode::Disabled {
        return build_static_tls_info(
            configured_mode,
            effective_mode,
            false,
            temporary_override,
            via_ssh_tunnel,
            false,
            if temporary_override {
                Some("One-time plaintext override active (saved TLS policy unchanged)".to_string())
            } else {
                None
            },
        );
    }

    let probe: Result<Option<(bool, Option<String>, Option<String>)>, _> = sqlx::query_as(
        "SELECT ssl, version, cipher FROM pg_stat_ssl WHERE pid = pg_backend_pid()",
    )
    .fetch_optional(pool)
    .await;

    let strict_tls = matches!(
        effective_mode,
        DbSslMode::Required | DbSslMode::VerifyCa | DbSslMode::VerifyIdentity
    );

    match probe {
        Ok(Some((true, version, cipher))) => DbTlsInfo {
            configured_mode,
            effective_mode,
            active: true,
            state: if temporary_override {
                DbTlsState::TemporaryOverride
            } else {
                DbTlsState::Encrypted
            },
            protocol_version: version.filter(|s| !s.trim().is_empty()),
            cipher: cipher.filter(|s| !s.trim().is_empty()),
            temporary_override,
            via_ssh_tunnel,
            note: if temporary_override {
                Some("One-time TLS mode override active (saved TLS policy unchanged)".to_string())
            } else {
                None
            },
        },
        Ok(Some((false, _, _))) => DbTlsInfo {
            configured_mode,
            effective_mode,
            active: false,
            state: if temporary_override {
                DbTlsState::TemporaryOverride
            } else if effective_mode == DbSslMode::Preferred {
                DbTlsState::DowngradedPlaintext
            } else {
                DbTlsState::Plaintext
            },
            protocol_version: None,
            cipher: None,
            temporary_override,
            via_ssh_tunnel,
            note: if effective_mode == DbSslMode::Preferred {
                Some("Server does not support TLS; Preferred mode negotiated a plaintext connection".to_string())
            } else {
                None
            },
        },
        _ => {
            if strict_tls {
                DbTlsInfo {
                    configured_mode,
                    effective_mode,
                    active: true,
                    state: if temporary_override {
                        DbTlsState::TemporaryOverride
                    } else {
                        DbTlsState::Encrypted
                    },
                    protocol_version: None,
                    cipher: None,
                    temporary_override,
                    via_ssh_tunnel,
                    note: Some("TLS enforced during handshake (pg_stat_ssl unavailable)".to_string()),
                }
            } else {
                DbTlsInfo {
                    configured_mode,
                    effective_mode,
                    active: false,
                    state: DbTlsState::Unknown,
                    protocol_version: None,
                    cipher: None,
                    temporary_override,
                    via_ssh_tunnel,
                    note: Some("Preferred mode connected, but pg_stat_ssl was not readable".to_string()),
                }
            }
        }
    }
}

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

pub fn quote_mysql_str(s: &str) -> String {
    format!("'{}'", s.replace('\\', "\\\\").replace('\'', "''"))
}

pub fn quote_pg_ident(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

pub fn strip_leading_sql_comments(sql: &str) -> &str {
    let bytes = sql.as_bytes();
    let len = bytes.len();
    let mut i = 0;
    loop {
        while i < len && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i + 1 < len && bytes[i] == b'-' && bytes[i + 1] == b'-' {
            i += 2;
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if i < len && bytes[i] == b'#' {
            i += 1;
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if i + 1 < len && bytes[i] == b'/' && bytes[i + 1] == b'*' {
            i += 2;
            let mut depth = 1usize;
            while i < len && depth > 0 {
                if i + 1 < len && bytes[i] == b'/' && bytes[i + 1] == b'*' {
                    depth += 1;
                    i += 2;
                } else if i + 1 < len && bytes[i] == b'*' && bytes[i + 1] == b'/' {
                    depth -= 1;
                    i += 2;
                } else {
                    i += 1;
                }
            }
            continue;
        }
        break;
    }
    &sql[i..]
}

fn contains_top_level_returning(sql: &str) -> bool {
    let bytes = sql.as_bytes();
    let len = bytes.len();
    let mut i = 0;
    let mut in_single = false;
    let mut in_double = false;
    let mut in_backtick = false;
    let mut paren_depth: usize = 0;

    while i < len {
        let b = bytes[i];
        if in_single {
            if b == b'\'' {
                if i + 1 < len && bytes[i + 1] == b'\'' {
                    i += 2;
                    continue;
                }
                in_single = false;
            } else if b == b'\\' && i + 1 < len {
                i += 2;
                continue;
            }
            i += 1;
            continue;
        }
        if in_double {
            if b == b'"' {
                if i + 1 < len && bytes[i + 1] == b'"' {
                    i += 2;
                    continue;
                }
                in_double = false;
            }
            i += 1;
            continue;
        }
        if in_backtick {
            if b == b'`' {
                if i + 1 < len && bytes[i + 1] == b'`' {
                    i += 2;
                    continue;
                }
                in_backtick = false;
            }
            i += 1;
            continue;
        }

        if b == b'\'' {
            in_single = true;
            i += 1;
            continue;
        }
        if b == b'"' {
            in_double = true;
            i += 1;
            continue;
        }
        if b == b'`' {
            in_backtick = true;
            i += 1;
            continue;
        }
        if b == b'-' && i + 1 < len && bytes[i + 1] == b'-' {
            i += 2;
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if b == b'/' && i + 1 < len && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < len && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(len);
            continue;
        }
        if b == b'(' {
            paren_depth += 1;
            i += 1;
            continue;
        }
        if b == b')' {
            paren_depth = paren_depth.saturating_sub(1);
            i += 1;
            continue;
        }

        if paren_depth == 0 && b.is_ascii_alphabetic() {
            let start = i;
            while i < len && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
            if sql[start..i].eq_ignore_ascii_case("RETURNING") {
                return true;
            }
            continue;
        }
        i += 1;
    }
    false
}

pub fn is_select_like(sql: &str) -> bool {
    let trimmed = strip_leading_sql_comments(sql);
    let first = trimmed
        .split(|c: char| c.is_ascii_whitespace() || c == '(' || c == ';')
        .next()
        .unwrap_or("")
        .to_ascii_uppercase();
    if matches!(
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
    ) {
        return true;
    }
    contains_top_level_returning(trimmed)
}

// ==================== MySQL / MariaDB ====================

fn build_mysql_connect_options(
    conn: &DbConnection,
    password: Option<&str>,
    ssl_mode: MySqlSslMode,
) -> MySqlConnectOptions {
    // Disable sqlx's default post-handshake `SET sql_mode=(SELECT CONCAT(@@sql_mode, ...)),
    // time_zone='+00:00', NAMES ... COLLATE ...` so MySQL-wire-compatible engines like
    // Apache Doris, StarRocks, TiDB, OceanBase, and proxies connect cleanly without mutating
    // session sql_mode or timezone. UTF-8 (utf8mb4) is still negotiated in the handshake packet.
    let mut opts = MySqlConnectOptions::new()
        .host(&conn.host)
        .port(if conn.port == 0 { 3306 } else { conn.port })
        .username(&conn.username)
        .ssl_mode(ssl_mode)
        .pipes_as_concat(false)
        .no_engine_substitution(false)
        .timezone(None)
        .set_names(false);
    if let Some(pw) = password {
        if !pw.is_empty() {
            opts = opts.password(pw);
        }
    }
    if !conn.database.trim().is_empty() {
        opts = opts.database(conn.database.trim());
    }
    opts
}

pub async fn connect_mysql_pool(
    conn: &DbConnection,
    password: Option<&str>,
) -> AppResult<MySqlPool> {
    let mode = resolve_effective_ssl_mode(conn);
    let opts = build_mysql_connect_options(conn, password, to_mysql_ssl_mode(mode));
    let res = MySqlPoolOptions::new()
        .max_connections(4)
        .acquire_timeout(Duration::from_secs(12))
        .connect_with(opts)
        .await;

    match res {
        Ok(pool) => Ok(pool),
        Err(err) if should_preferred_fallback_to_plaintext(mode, classify_tls_error(&err)) => {
            // Only fall back to plaintext in Preferred mode when server explicitly reports
            // TLS is unsupported — never downgrade on certificate/handshake failures.
            let fallback_opts =
                build_mysql_connect_options(conn, password, MySqlSslMode::Disabled);
            MySqlPoolOptions::new()
                .max_connections(4)
                .acquire_timeout(Duration::from_secs(12))
                .connect_with(fallback_opts)
                .await
                .map_err(|e| AppError::Db(format_tls_connect_error("MySQL", mode, &e)))
        }
        Err(err) => Err(AppError::Db(format_tls_connect_error("MySQL", mode, &err))),
    }
}

pub async fn test_mysql(
    conn: &DbConnection,
    password: Option<&str>,
    via_ssh_tunnel: bool,
) -> DbTestResult {
    let start = Instant::now();
    let mode = resolve_effective_ssl_mode(conn);
    match connect_mysql_pool(conn, password).await {
        Ok(pool) => {
            let ver = pool
                .fetch_one("SELECT VERSION()")
                .await
                .map(|r| mysql_text_col(&r, 0));
            let tls_info = inspect_mysql_tls(&pool, mode, mode, false, via_ssh_tunnel).await;
            pool.close().await;
            let ms = start.elapsed().as_millis() as u64;
            match ver {
                Ok(v) => DbTestResult {
                    ok: true,
                    latency_ms: ms,
                    server_version: Some(v.clone()),
                    message: format!("Connected ({} ms) — {}", ms, v),
                    tls_info: Some(tls_info),
                    tls_error_kind: None,
                },
                Err(e) => DbTestResult {
                    ok: false,
                    latency_ms: ms,
                    server_version: None,
                    message: e.to_string(),
                    tls_info: Some(tls_info),
                    tls_error_kind: None,
                },
            }
        }
        Err(e) => {
            let msg = e.to_string();
            let kind = classify_tls_error_message(&msg, false);
            DbTestResult {
                ok: false,
                latency_ms: start.elapsed().as_millis() as u64,
                server_version: None,
                message: msg,
                tls_info: None,
                tls_error_kind: if kind == DbTlsErrorKind::NotTls {
                    None
                } else {
                    Some(kind)
                },
            }
        }
    }
}

pub async fn mysql_server_version(pool: &MySqlPool) -> Option<String> {
    pool.fetch_one("SELECT VERSION()")
        .await
        .ok()
        .map(|r| mysql_text_col(&r, 0))
        .filter(|s| !s.is_empty())
}

pub async fn mysql_list_namespaces(pool: &MySqlPool) -> AppResult<Vec<DbNamespace>> {
    let rows = pool
        .fetch_all("SHOW DATABASES")
        .await
        .map_err(|e| AppError::Db(e.to_string()))?;
    let mut out = Vec::with_capacity(rows.len());
    for r in rows {
        let name = mysql_text_col(&r, 0);
        if !name.is_empty() {
            out.push(DbNamespace { name, meta: None });
        }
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
    let info_sql = format!(
        "SELECT CAST(TABLE_NAME AS CHAR), CAST(TABLE_TYPE AS CHAR), TABLE_ROWS, DATA_LENGTH \
         FROM information_schema.TABLES WHERE TABLE_SCHEMA = {} ORDER BY TABLE_NAME",
        quote_mysql_str(namespace)
    );
    match sqlx::raw_sql(sqlx::AssertSqlSafe(info_sql)).fetch_all(pool).await {
        Ok(rows) => {
            let mut items = Vec::with_capacity(rows.len());
            for r in rows {
                let name = mysql_text_col(&r, 0);
                let ttype = mysql_text_col(&r, 1);
                let row_count: Option<u64> = r
                    .try_get::<Option<u64>, _>(2)
                    .ok()
                    .flatten()
                    .or_else(|| {
                        r.try_get::<Option<i64>, _>(2)
                            .ok()
                            .flatten()
                            .map(|v| v.max(0) as u64)
                    })
                    .or_else(|| mysql_opt_text_col(&r, 2).and_then(|s| s.parse::<u64>().ok()));
                let size_bytes: Option<u64> = r
                    .try_get::<Option<u64>, _>(3)
                    .ok()
                    .flatten()
                    .or_else(|| {
                        r.try_get::<Option<i64>, _>(3)
                            .ok()
                            .flatten()
                            .map(|v| v.max(0) as u64)
                    })
                    .or_else(|| mysql_opt_text_col(&r, 3).and_then(|s| s.parse::<u64>().ok()));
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
        Err(_) => {
            // Fallback for MySQL-wire engines (e.g., older Doris / StarRocks / proxies)
            let show_sql = format!("SHOW FULL TABLES FROM {}", quote_mysql_ident(namespace));
            let rows = match sqlx::raw_sql(sqlx::AssertSqlSafe(show_sql)).fetch_all(pool).await {
                Ok(r) => r,
                Err(_) => {
                    let simple_sql = format!("SHOW TABLES FROM {}", quote_mysql_ident(namespace));
                    sqlx::raw_sql(sqlx::AssertSqlSafe(simple_sql))
                        .fetch_all(pool)
                        .await
                        .map_err(|e| AppError::Db(e.to_string()))?
                }
            };
            let mut items = Vec::with_capacity(rows.len());
            for r in rows {
                let name = mysql_text_col(&r, 0);
                let ttype = if r.len() > 1 {
                    mysql_text_col(&r, 1)
                } else {
                    String::new()
                };
                let kind = if ttype.to_ascii_uppercase().contains("VIEW") {
                    "view"
                } else {
                    "table"
                };
                if !name.is_empty() {
                    items.push(DbObjectItem {
                        name,
                        kind: kind.to_string(),
                        namespace: namespace.to_string(),
                        row_count: None,
                        size_bytes: None,
                        extra: None,
                    });
                }
            }
            Ok(items)
        }
    }
}

pub async fn mysql_describe_object(
    pool: &MySqlPool,
    namespace: &str,
    object: &str,
) -> AppResult<Vec<DbColumnInfo>> {
    let info_sql = format!(
        "SELECT CAST(COLUMN_NAME AS CHAR), CAST(COLUMN_TYPE AS CHAR), \
                CAST(IS_NULLABLE AS CHAR), CAST(COLUMN_KEY AS CHAR), \
                CAST(COLUMN_DEFAULT AS CHAR), CAST(EXTRA AS CHAR) \
         FROM information_schema.COLUMNS \
         WHERE TABLE_SCHEMA = {} AND TABLE_NAME = {} \
         ORDER BY ORDINAL_POSITION",
        quote_mysql_str(namespace),
        quote_mysql_str(object)
    );
    match sqlx::raw_sql(sqlx::AssertSqlSafe(info_sql)).fetch_all(pool).await {
        Ok(rows) if !rows.is_empty() => {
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
        _ => {
            // Fallback to DESCRIBE for engines where information_schema.COLUMNS differs
            let desc_sql = format!(
                "DESCRIBE {}.{}",
                quote_mysql_ident(namespace),
                quote_mysql_ident(object)
            );
            let rows = sqlx::raw_sql(sqlx::AssertSqlSafe(desc_sql))
                .fetch_all(pool)
                .await
                .map_err(|e| AppError::Db(e.to_string()))?;
            let mut cols = Vec::with_capacity(rows.len());
            for r in rows {
                let name = mysql_text_col(&r, 0);
                let data_type = if r.len() > 1 { mysql_text_col(&r, 1) } else { String::new() };
                let nullable_str = if r.len() > 2 { mysql_text_col(&r, 2) } else { "YES".into() };
                let key_str = if r.len() > 3 { mysql_text_col(&r, 3) } else { String::new() };
                let default_value = if r.len() > 4 { mysql_opt_text_col(&r, 4) } else { None };
                let extra_str = if r.len() > 5 { mysql_text_col(&r, 5) } else { String::new() };
                cols.push(DbColumnInfo {
                    name,
                    data_type,
                    nullable: nullable_str.eq_ignore_ascii_case("YES"),
                    key_kind: if key_str.is_empty() || key_str.eq_ignore_ascii_case("false") {
                        None
                    } else {
                        Some(key_str)
                    },
                    default_value,
                    extra: if extra_str.is_empty() { None } else { Some(extra_str) },
                });
            }
            Ok(cols)
        }
    }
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

pub async fn mysql_execute_query_on_conn(
    conn: &mut sqlx::MySqlConnection,
    namespace: Option<&str>,
    sql: &str,
) -> AppResult<DbQueryResult> {
    let start = Instant::now();

    if let Some(ns) = namespace.filter(|s| !s.trim().is_empty()) {
        let use_sql = format!("USE {}", quote_mysql_ident(ns));
        sqlx::raw_sql(sqlx::AssertSqlSafe(use_sql))
            .execute(&mut *conn)
            .await
            .map_err(|e| AppError::Db(e.to_string()))?;
    }

    if is_select_like(sql) {
        let rows = sqlx::raw_sql(sqlx::AssertSqlSafe(sql))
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
        let done = sqlx::raw_sql(sqlx::AssertSqlSafe(sql))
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

pub async fn mysql_execute_query(
    pool: &MySqlPool,
    namespace: Option<&str>,
    sql: &str,
) -> AppResult<DbQueryResult> {
    let mut conn = pool
        .acquire()
        .await
        .map_err(|e| AppError::Db(e.to_string()))?;
    mysql_execute_query_on_conn(&mut *conn, namespace, sql).await
}

// ==================== PostgreSQL ====================

fn build_pg_connect_options(
    conn: &DbConnection,
    password: Option<&str>,
    ssl_mode: PgSslMode,
) -> PgConnectOptions {
    let mut opts = PgConnectOptions::new()
        .host(&conn.host)
        .port(if conn.port == 0 { 5432 } else { conn.port })
        .username(&conn.username)
        .ssl_mode(ssl_mode);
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
    opts.database(db)
}

pub async fn connect_pg_pool(
    conn: &DbConnection,
    password: Option<&str>,
) -> AppResult<PgPool> {
    let mode = resolve_effective_ssl_mode(conn);
    let opts = build_pg_connect_options(conn, password, to_pg_ssl_mode(mode));
    let res = PgPoolOptions::new()
        .max_connections(4)
        .acquire_timeout(Duration::from_secs(12))
        .connect_with(opts)
        .await;

    match res {
        Ok(pool) => Ok(pool),
        Err(err) if should_preferred_fallback_to_plaintext(mode, classify_tls_error(&err)) => {
            let fallback_opts = build_pg_connect_options(conn, password, PgSslMode::Disable);
            PgPoolOptions::new()
                .max_connections(4)
                .acquire_timeout(Duration::from_secs(12))
                .connect_with(fallback_opts)
                .await
                .map_err(|e| AppError::Db(format_tls_connect_error("PostgreSQL", mode, &e)))
        }
        Err(err) => Err(AppError::Db(format_tls_connect_error("PostgreSQL", mode, &err))),
    }
}

pub async fn test_pg(
    conn: &DbConnection,
    password: Option<&str>,
    via_ssh_tunnel: bool,
) -> DbTestResult {
    let start = Instant::now();
    let mode = resolve_effective_ssl_mode(conn);
    match connect_pg_pool(conn, password).await {
        Ok(pool) => {
            let ver: Result<String, _> = sqlx::query_scalar("SELECT version()")
                .fetch_one(&pool)
                .await;
            let tls_info = inspect_pg_tls(&pool, mode, mode, false, via_ssh_tunnel).await;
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
                        tls_info: Some(tls_info),
                        tls_error_kind: None,
                    }
                }
                Err(e) => DbTestResult {
                    ok: false,
                    latency_ms: ms,
                    server_version: None,
                    message: e.to_string(),
                    tls_info: Some(tls_info),
                    tls_error_kind: None,
                },
            }
        }
        Err(e) => {
            let msg = e.to_string();
            let kind = classify_tls_error_message(&msg, false);
            DbTestResult {
                ok: false,
                latency_ms: start.elapsed().as_millis() as u64,
                server_version: None,
                message: msg,
                tls_info: None,
                tls_error_kind: if kind == DbTlsErrorKind::NotTls {
                    None
                } else {
                    Some(kind)
                },
            }
        }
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

pub async fn pg_execute_query_on_conn(
    conn: &mut sqlx::PgConnection,
    namespace: Option<&str>,
    sql: &str,
) -> AppResult<DbQueryResult> {
    let start = Instant::now();

    if let Some(ns) = namespace.filter(|s| !s.trim().is_empty()) {
        let set_path = format!("SET search_path TO {}", quote_pg_ident(ns));
        let _ = sqlx::raw_sql(sqlx::AssertSqlSafe(set_path))
            .execute(&mut *conn)
            .await;
    }

    if is_select_like(sql) {
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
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
        let done = sqlx::query(sqlx::AssertSqlSafe(sql))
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

pub async fn pg_execute_query(
    pool: &PgPool,
    namespace: Option<&str>,
    sql: &str,
) -> AppResult<DbQueryResult> {
    let mut conn = pool
        .acquire()
        .await
        .map_err(|e| AppError::Db(e.to_string()))?;
    pg_execute_query_on_conn(&mut *conn, namespace, sql).await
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
                    tls_info: Some(build_static_tls_info(
                        DbSslMode::Disabled,
                        DbSslMode::Disabled,
                        false,
                        false,
                        false,
                        true,
                        None,
                    )),
                    tls_error_kind: None,
                },
                Err(e) => DbTestResult {
                    ok: false,
                    latency_ms: ms,
                    server_version: None,
                    message: e.to_string(),
                    tls_info: None,
                    tls_error_kind: None,
                },
            }
        }
        Err(e) => DbTestResult {
            ok: false,
            latency_ms: start.elapsed().as_millis() as u64,
            server_version: None,
            message: e.to_string(),
            tls_info: None,
            tls_error_kind: None,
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
    // Always prepare first and branch on stmt.column_count() so leading comments, WITH CTEs,
    // PRAGMA, EXPLAIN, and INSERT/UPDATE/DELETE ... RETURNING execute exactly once without error.
    let mut stmt = guard
        .prepare(sql)
        .map_err(|e| AppError::Db(e.to_string()))?;
    let col_count = stmt.column_count();
    if col_count > 0 {
        let columns: Vec<String> = stmt
            .column_names()
            .into_iter()
            .map(|s| s.to_string())
            .collect();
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
        let affected = stmt
            .execute([])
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

pub async fn test_clickhouse(
    conn: &DbConnection,
    password: Option<&str>,
    via_ssh_tunnel: bool,
) -> DbTestResult {
    let start = Instant::now();
    let mode = resolve_effective_ssl_mode(conn);
    let client = match build_http_client(12) {
        Ok(c) => c,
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
    let base = clickhouse_base_url(conn);
    let is_https = base.starts_with("https://");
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
                tls_info: Some(build_static_tls_info(
                    mode,
                    if is_https { DbSslMode::Required } else { DbSslMode::Disabled },
                    is_https,
                    false,
                    via_ssh_tunnel,
                    false,
                    None,
                )),
                tls_error_kind: None,
            }
        }
        Err(e) => {
            let msg = e.to_string();
            let kind = classify_tls_error_message(&msg, false);
            DbTestResult {
                ok: false,
                latency_ms: start.elapsed().as_millis() as u64,
                server_version: None,
                message: msg,
                tls_info: None,
                tls_error_kind: if kind == DbTlsErrorKind::NotTls {
                    None
                } else {
                    Some(kind)
                },
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::DbEngine;

    fn sample_conn(use_tls: bool, ssl_mode: Option<DbSslMode>) -> DbConnection {
        DbConnection {
            id: "test".into(),
            name: "test".into(),
            engine: DbEngine::Mysql,
            host: "127.0.0.1".into(),
            port: 3306,
            username: "root".into(),
            has_password: false,
            database: String::new(),
            file_path: None,
            use_tls,
            ssl_mode,
            redis_db: 0,
            auth_source: None,
            connection_uri: None,
            group_id: None,
            ssh_tunnel_session_id: None,
            environment: None,
            notes: None,
            sort_order: 0,
            created_at: String::new(),
            updated_at: String::new(),
        }
    }

    #[test]
    fn resolves_ssl_mode_with_safe_navicat_compatible_defaults() {
        assert_eq!(
            resolve_effective_ssl_mode(&sample_conn(false, None)),
            DbSslMode::Disabled
        );
        assert_eq!(
            resolve_effective_ssl_mode(&sample_conn(true, None)),
            DbSslMode::Required
        );
        assert_eq!(
            resolve_effective_ssl_mode(&sample_conn(true, Some(DbSslMode::Preferred))),
            DbSslMode::Preferred
        );
        assert_eq!(
            resolve_effective_ssl_mode(&sample_conn(false, Some(DbSslMode::VerifyCa))),
            DbSslMode::VerifyCa
        );
    }

    #[test]
    fn formats_actionable_hint_for_server_without_tls() {
        let err = sqlx::Error::Tls("server does not support TLS".into());
        let msg = format_tls_connect_error("MySQL", DbSslMode::Required, &err);
        assert!(msg.contains("[tls:server_unsupported]"));
        assert!(msg.contains("server does not support TLS"));
        assert!(msg.contains("Disabled/Preferred"));
    }

    #[test]
    fn classifies_tls_errors_and_blocks_unsafe_preferred_downgrades() {
        assert_eq!(
            classify_tls_error_message("server does not support TLS", true),
            DbTlsErrorKind::ServerUnsupported
        );
        assert_eq!(
            classify_tls_error_message("invalid peer certificate: UnknownIssuer", true),
            DbTlsErrorKind::CertificateInvalid
        );
        assert_eq!(
            classify_tls_error_message("certificate not valid for name db.prod", true),
            DbTlsErrorKind::CertificateInvalid
        );
        assert_eq!(
            classify_tls_error_message("received fatal alert: ProtocolVersion", true),
            DbTlsErrorKind::HandshakeIncompatible
        );
        assert_eq!(
            classify_tls_error_message("unexpected EOF during TLS handshake", true),
            DbTlsErrorKind::HandshakeFailed
        );
        assert_eq!(
            classify_tls_error_message("Access denied for user 'root'", false),
            DbTlsErrorKind::NotTls
        );

        // Preferred mode may ONLY fall back to plaintext when server explicitly does not support TLS
        assert!(should_preferred_fallback_to_plaintext(
            DbSslMode::Preferred,
            DbTlsErrorKind::ServerUnsupported
        ));
        assert!(!should_preferred_fallback_to_plaintext(
            DbSslMode::Preferred,
            DbTlsErrorKind::CertificateInvalid
        ));
        assert!(!should_preferred_fallback_to_plaintext(
            DbSslMode::Preferred,
            DbTlsErrorKind::HandshakeIncompatible
        ));
        assert!(!should_preferred_fallback_to_plaintext(
            DbSslMode::Preferred,
            DbTlsErrorKind::HandshakeFailed
        ));
        assert!(!should_preferred_fallback_to_plaintext(
            DbSslMode::Required,
            DbTlsErrorKind::ServerUnsupported
        ));
    }

    #[test]
    fn formats_certificate_error_without_suggesting_plaintext_downgrade() {
        let err = sqlx::Error::Tls("invalid peer certificate: UnknownIssuer".into());
        let msg = format_tls_connect_error("PostgreSQL", DbSslMode::VerifyIdentity, &err);
        assert!(msg.contains("[tls:certificate_invalid]"));
        assert!(msg.contains("plaintext downgrade is blocked"));
        assert!(msg.contains("Required"));
    }

    #[test]
    fn mysql_connect_options_skip_doris_incompatible_init_set_statements() {
        let opts = build_mysql_connect_options(&sample_conn(false, None), Some("pw"), MySqlSslMode::Disabled);
        let debug = format!("{:?}", opts);
        assert!(debug.contains("pipes_as_concat: false"));
        assert!(debug.contains("no_engine_substitution: false"));
        assert!(debug.contains("timezone: None"));
        assert!(debug.contains("set_names: false"));
    }

    #[test]
    fn quotes_mysql_string_literals_safely() {
        assert_eq!(quote_mysql_str("doris_db"), "'doris_db'");
        assert_eq!(quote_mysql_str("a'b\\c"), "'a''b\\\\c'");
    }

    #[tokio::test]
    async fn sqlite_executes_returning_and_leading_comments_once_without_error() {
        let raw = rusqlite::Connection::open_in_memory().unwrap();
        raw.execute_batch("CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT);")
            .unwrap();
        let conn = Arc::new(Mutex::new(raw));

        // INSERT ... RETURNING should return the inserted row and execute exactly once
        let ins = sqlite_execute_query(&conn, "INSERT INTO t (name) VALUES ('alice') RETURNING id, name")
            .await
            .expect("RETURNING must succeed");
        assert_eq!(ins.columns, vec!["id", "name"]);
        assert_eq!(ins.rows.len(), 1);
        assert_eq!(ins.rows[0][0], json!(1));
        assert_eq!(ins.rows[0][1], json!("alice"));

        // Leading -- comment + /* block comment */ SELECT must return rows
        let sel = sqlite_execute_query(
            &conn,
            "-- leading line comment\n/* block comment */\nSELECT COUNT(*) AS cnt FROM t",
        )
        .await
        .expect("commented SELECT must succeed");
        assert_eq!(sel.columns, vec!["cnt"]);
        assert_eq!(sel.rows[0][0], json!(1));

        // WITH CTE must return rows
        let cte = sqlite_execute_query(&conn, "WITH x AS (SELECT name FROM t) SELECT * FROM x")
            .await
            .expect("WITH CTE must succeed");
        assert_eq!(cte.rows.len(), 1);
        assert_eq!(cte.rows[0][0], json!("alice"));

        // Verify is_select_like handles leading comments and RETURNING
        assert!(is_select_like("-- c\nSELECT 1"));
        assert!(is_select_like("/* c */ INSERT INTO t VALUES (1) RETURNING id"));
        assert!(!is_select_like("INSERT INTO t (name) VALUES ('RETURNING')"));
    }
}
