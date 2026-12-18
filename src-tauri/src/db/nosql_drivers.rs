use std::time::{Duration, Instant};

use mongodb::bson::{self, doc, Document};
use futures_util::TryStreamExt;
use mongodb::options::{ClientOptions, FindOptions};
use serde_json::{json, Value};

use crate::db::sql_drivers::{
    build_http_client, build_static_tls_info, classify_tls_error_message,
    resolve_effective_ssl_mode,
};
use crate::error::{AppError, AppResult};
use crate::models::{
    DbColumnInfo, DbConnection, DbNamespace, DbObjectItem, DbQueryResult, DbSslMode, DbTestResult,
    DbTlsErrorKind, RedisKeyDetail,
};

// ==================== Redis ====================

pub fn build_redis_client(
    conn: &DbConnection,
    password: Option<&str>,
) -> AppResult<redis::Client> {
    let scheme = if conn.use_tls { "rediss" } else { "redis" };
    let port = if conn.port == 0 { 6379 } else { conn.port };
    let auth_part = match (
        conn.username.trim().is_empty(),
        password.filter(|p| !p.is_empty()),
    ) {
        (true, None) => String::new(),
        (true, Some(pw)) => format!(":{}@", url_encode(pw)),
        (false, None) => format!("{}@", url_encode(conn.username.trim())),
        (false, Some(pw)) => format!("{}:{}@", url_encode(conn.username.trim()), url_encode(pw)),
    };
    let url = format!(
        "{}://{}{}:{}/{}",
        scheme,
        auth_part,
        conn.host.trim(),
        port,
        conn.redis_db.max(0)
    );
    redis::Client::open(url).map_err(|e| AppError::Db(format!("Invalid Redis config: {}", e)))
}

fn url_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

pub fn tokenize_redis_command(input: &str) -> Vec<String> {
    let mut args = Vec::new();
    let mut cur = String::new();
    let mut in_quote: Option<char> = None;
    let mut chars = input.chars().peekable();

    while let Some(c) = chars.next() {
        if let Some(q) = in_quote {
            if c == '\\' {
                if let Some(next) = chars.next() {
                    cur.push(next);
                }
            } else if c == q {
                in_quote = None;
            } else {
                cur.push(c);
            }
        } else if c == '"' || c == '\'' {
            in_quote = Some(c);
        } else if c.is_whitespace() {
            if !cur.is_empty() {
                args.push(std::mem::take(&mut cur));
            }
        } else {
            cur.push(c);
        }
    }
    if !cur.is_empty() {
        args.push(cur);
    }
    args
}

pub fn redis_value_to_json(val: redis::Value) -> Value {
    match val {
        redis::Value::Nil => Value::Null,
        redis::Value::Int(i) => json!(i),
        redis::Value::BulkString(bytes) => Value::String(String::from_utf8_lossy(&bytes).into_owned()),
        redis::Value::SimpleString(s) => Value::String(s),
        redis::Value::Okay => Value::String("OK".to_string()),
        redis::Value::Double(f) => json!(f),
        redis::Value::Boolean(b) => Value::Bool(b),
        redis::Value::VerbatimString { text, .. } => Value::String(text),
        redis::Value::BigNumber(n) => Value::String(n.to_string()),
        redis::Value::Array(arr) | redis::Value::Set(arr) => {
            Value::Array(arr.into_iter().map(redis_value_to_json).collect())
        }
        redis::Value::Map(pairs) => {
            let mut map = serde_json::Map::new();
            for (k, v) in pairs {
                let key_str = match redis_value_to_json(k) {
                    Value::String(s) => s,
                    other => other.to_string(),
                };
                map.insert(key_str, redis_value_to_json(v));
            }
            Value::Object(map)
        }
        redis::Value::Attribute { data, .. } => redis_value_to_json(*data),
        redis::Value::Push { kind, data } => json!({
            "kind": format!("{:?}", kind),
            "data": data.into_iter().map(redis_value_to_json).collect::<Vec<_>>()
        }),
        redis::Value::ServerError(e) => Value::String(format!("ERR: {:?}", e)),
    }
}

pub async fn test_redis(
    conn: &DbConnection,
    password: Option<&str>,
    via_ssh_tunnel: bool,
) -> DbTestResult {
    let start = Instant::now();
    let mode = resolve_effective_ssl_mode(conn);
    let client = match build_redis_client(conn, password) {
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
    let res = tokio::time::timeout(
        Duration::from_secs(10),
        client.get_multiplexed_async_connection(),
    )
    .await;
    match res {
        Ok(Ok(mut c)) => {
            let pong: Result<String, _> = redis::cmd("PING").query_async(&mut c).await;
            let info: Result<String, _> = redis::cmd("INFO").arg("server").query_async(&mut c).await;
            let version = info.ok().and_then(|txt| {
                txt.lines()
                    .find(|l| l.starts_with("redis_version:"))
                    .map(|l| format!("Redis {}", l.trim_start_matches("redis_version:").trim()))
            });
            let ms = start.elapsed().as_millis() as u64;
            match pong {
                Ok(_) => DbTestResult {
                    ok: true,
                    latency_ms: ms,
                    server_version: version.clone(),
                    message: format!(
                        "Connected ({} ms) — {}",
                        ms,
                        version.unwrap_or_else(|| "PONG".to_string())
                    ),
                    tls_info: Some(build_static_tls_info(
                        mode,
                        if conn.use_tls { DbSslMode::Required } else { DbSslMode::Disabled },
                        conn.use_tls,
                        false,
                        via_ssh_tunnel,
                        false,
                        None,
                    )),
                    tls_error_kind: None,
                },
                Err(e) => {
                    let msg = e.to_string();
                    let kind = classify_tls_error_message(&msg, false);
                    DbTestResult {
                        ok: false,
                        latency_ms: ms,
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
        Ok(Err(e)) => {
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
        Err(_) => DbTestResult {
            ok: false,
            latency_ms: start.elapsed().as_millis() as u64,
            server_version: None,
            message: "Redis connection timed out".to_string(),
            tls_info: None,
            tls_error_kind: None,
        },
    }
}

pub async fn redis_server_version(client: &redis::Client) -> Option<String> {
    let mut c = client.get_multiplexed_async_connection().await.ok()?;
    let info: String = redis::cmd("INFO").arg("server").query_async(&mut c).await.ok()?;
    info.lines()
        .find(|l| l.starts_with("redis_version:"))
        .map(|l| format!("Redis {}", l.trim_start_matches("redis_version:").trim()))
}

pub async fn redis_list_namespaces(client: &redis::Client) -> AppResult<Vec<DbNamespace>> {
    let mut c = client
        .get_multiplexed_async_connection()
        .await
        .map_err(|e| AppError::Db(e.to_string()))?;
    let keyspace: String = redis::cmd("INFO")
        .arg("keyspace")
        .query_async(&mut c)
        .await
        .unwrap_or_default();
    let mut counts = std::collections::HashMap::<i64, String>::new();
    for line in keyspace.lines() {
        if let Some(rest) = line.strip_prefix("db") {
            if let Some((idx_s, stats)) = rest.split_once(':') {
                if let Ok(idx) = idx_s.parse::<i64>() {
                    let keys_part = stats.split(',').next().unwrap_or(stats).trim();
                    counts.insert(idx, keys_part.to_string());
                }
            }
        }
    }
    let mut out = Vec::with_capacity(16);
    for i in 0..16 {
        out.push(DbNamespace {
            name: format!("db{}", i),
            meta: counts.remove(&i),
        });
    }
    Ok(out)
}

pub(crate) async fn select_redis_db(
    c: &mut redis::aio::MultiplexedConnection,
    ns: &str,
) -> AppResult<()> {
    let trimmed = ns.trim();
    let db_num: i64 = if trimmed.is_empty() {
        0
    } else {
        let raw = trimmed.strip_prefix("db").unwrap_or(trimmed);
        let parsed = raw.parse::<i64>().map_err(|_| {
            AppError::InvalidInput(format!("无效的 Redis 数据库名称：{:?}", ns))
        })?;
        if parsed < 0 {
            return Err(AppError::InvalidInput(format!(
                "无效的 Redis 数据库索引：{:?}",
                ns
            )));
        }
        parsed
    };
    let _: () = redis::cmd("SELECT")
        .arg(db_num)
        .query_async(c)
        .await
        .map_err(|e| AppError::Db(format!("Redis SELECT {} 失败: {}", db_num, e)))?;
    Ok(())
}

pub async fn redis_scan_keys(
    client: &redis::Client,
    namespace: &str,
    pattern: &str,
    limit: usize,
) -> AppResult<Vec<DbObjectItem>> {
    let mut c = client
        .get_multiplexed_async_connection()
        .await
        .map_err(|e| AppError::Db(e.to_string()))?;
    select_redis_db(&mut c, namespace).await?;

    let pat = if pattern.trim().is_empty() {
        "*"
    } else {
        pattern.trim()
    };
    let mut cursor: u64 = 0;
    let mut keys: Vec<String> = Vec::new();
    let cap = limit.clamp(10, 500);

    for _ in 0..20 {
        let (next_cursor, batch): (u64, Vec<String>) = redis::cmd("SCAN")
            .arg(cursor)
            .arg("MATCH")
            .arg(pat)
            .arg("COUNT")
            .arg(100)
            .query_async(&mut c)
            .await
            .map_err(|e| AppError::Db(e.to_string()))?;
        for k in batch {
            keys.push(k);
            if keys.len() >= cap {
                break;
            }
        }
        cursor = next_cursor;
        if cursor == 0 || keys.len() >= cap {
            break;
        }
    }
    keys.sort();

    let mut out = Vec::with_capacity(keys.len());
    for key in keys {
        let ktype: String = redis::cmd("TYPE")
            .arg(&key)
            .query_async(&mut c)
            .await
            .unwrap_or_else(|_| "unknown".to_string());
        out.push(DbObjectItem {
            name: key,
            kind: "key".to_string(),
            namespace: namespace.to_string(),
            row_count: None,
            size_bytes: None,
            extra: Some(ktype),
        });
    }
    Ok(out)
}

pub async fn redis_get_key_detail(
    client: &redis::Client,
    namespace: &str,
    key: &str,
    offset: u64,
    limit: u64,
) -> AppResult<RedisKeyDetail> {
    let mut c = client
        .get_multiplexed_async_connection()
        .await
        .map_err(|e| AppError::Db(e.to_string()))?;
    select_redis_db(&mut c, namespace).await?;

    let page_limit = limit.clamp(1, 5000);
    let key_type: String = redis::cmd("TYPE")
        .arg(key)
        .query_async(&mut c)
        .await
        .map_err(|e| AppError::Db(e.to_string()))?;
    let ttl_secs: i64 = redis::cmd("TTL")
        .arg(key)
        .query_async(&mut c)
        .await
        .unwrap_or(-1);

    let (value, size_hint, total_items, returned_count) = match key_type.as_str() {
        "string" => {
            let v: Option<String> = redis::cmd("GET")
                .arg(key)
                .query_async(&mut c)
                .await
                .map_err(|e| AppError::Db(e.to_string()))?;
            let len = v.as_ref().map(|s| s.len() as u64);
            (v.map(Value::String).unwrap_or(Value::Null), len, None, 0u64)
        }
        "hash" => {
            let total: u64 = redis::cmd("HLEN")
                .arg(key)
                .query_async(&mut c)
                .await
                .unwrap_or(0);
            let mut pairs: Vec<(String, String)> = redis::cmd("HGETALL")
                .arg(key)
                .query_async(&mut c)
                .await
                .map_err(|e| AppError::Db(e.to_string()))?;
            pairs.sort_by(|a, b| a.0.cmp(&b.0));
            let total_actual = total.max(pairs.len() as u64);
            let slice: Vec<(String, String)> = pairs
                .into_iter()
                .skip(offset as usize)
                .take(page_limit as usize)
                .collect();
            let returned = slice.len() as u64;
            let mut map = serde_json::Map::new();
            for (k, v) in slice {
                map.insert(k, Value::String(v));
            }
            (Value::Object(map), Some(total_actual), Some(total_actual), returned)
        }
        "list" => {
            let total: u64 = redis::cmd("LLEN")
                .arg(key)
                .query_async(&mut c)
                .await
                .unwrap_or(0);
            let stop = offset.saturating_add(page_limit).saturating_sub(1);
            let items: Vec<String> = redis::cmd("LRANGE")
                .arg(key)
                .arg(offset as i64)
                .arg(stop as i64)
                .query_async(&mut c)
                .await
                .map_err(|e| AppError::Db(e.to_string()))?;
            let returned = items.len() as u64;
            let total_actual = total.max(offset.saturating_add(returned));
            (
                Value::Array(items.into_iter().map(Value::String).collect()),
                Some(total_actual),
                Some(total_actual),
                returned,
            )
        }
        "set" => {
            let total: u64 = redis::cmd("SCARD")
                .arg(key)
                .query_async(&mut c)
                .await
                .unwrap_or(0);
            let mut items: Vec<String> = redis::cmd("SMEMBERS")
                .arg(key)
                .query_async(&mut c)
                .await
                .map_err(|e| AppError::Db(e.to_string()))?;
            items.sort();
            let total_actual = total.max(items.len() as u64);
            let slice: Vec<String> = items
                .into_iter()
                .skip(offset as usize)
                .take(page_limit as usize)
                .collect();
            let returned = slice.len() as u64;
            (
                Value::Array(slice.into_iter().map(Value::String).collect()),
                Some(total_actual),
                Some(total_actual),
                returned,
            )
        }
        "zset" => {
            let total: u64 = redis::cmd("ZCARD")
                .arg(key)
                .query_async(&mut c)
                .await
                .unwrap_or(0);
            let stop = offset.saturating_add(page_limit).saturating_sub(1);
            let items: Vec<(String, f64)> = redis::cmd("ZRANGE")
                .arg(key)
                .arg(offset as i64)
                .arg(stop as i64)
                .arg("WITHSCORES")
                .query_async(&mut c)
                .await
                .map_err(|e| AppError::Db(e.to_string()))?;
            let returned = items.len() as u64;
            let total_actual = total.max(offset.saturating_add(returned));
            (
                Value::Array(
                    items
                        .into_iter()
                        .map(|(m, s)| json!({ "member": m, "score": s }))
                        .collect(),
                ),
                Some(total_actual),
                Some(total_actual),
                returned,
            )
        }
        _ => (Value::Null, None, None, 0u64),
    };

    let truncated = total_items
        .map(|t| offset.saturating_add(returned_count) < t)
        .unwrap_or(false);

    Ok(RedisKeyDetail {
        key: key.to_string(),
        key_type,
        ttl_secs,
        value,
        size_hint,
        total_items,
        offset,
        limit: page_limit,
        truncated,
    })
}

pub fn build_redis_string_set_args(key: &str, value: &str, preserve_ttl: bool) -> Vec<String> {
    let mut args = vec![key.to_string(), value.to_string()];
    if preserve_ttl {
        // XX prevents silently recreating an already-expired key as persistent (-1);
        // KEEPTTL preserves the exact remaining TTL on Redis >= 6.0 (#13).
        args.push("XX".to_string());
        args.push("KEEPTTL".to_string());
    }
    args
}

pub fn is_redis_keepttl_unsupported_error(err_msg: &str) -> bool {
    let lower = err_msg.to_ascii_lowercase();
    lower.contains("syntax error") || lower.contains("keepttl")
}

pub fn format_redis_expired_key_error(key: &str) -> String {
    format!(
        "Redis 键 \"{}\" 已过期或不存在，已中止保存（不会将其重建为永不过期键）。如需重建请使用新建键功能。",
        key
    )
}

pub async fn redis_set_key(
    client: &redis::Client,
    namespace: &str,
    key: &str,
    key_type: &str,
    value: Value,
    ttl_secs: Option<i64>,
    preserve_ttl: bool,
    overwrite: bool,
) -> AppResult<()> {
    if key.is_empty() {
        return Err(AppError::InvalidInput("Redis key cannot be empty".into()));
    }
    if !preserve_ttl {
        if let Some(ttl) = ttl_secs {
            if ttl == 0 || ttl < -1 {
                return Err(AppError::InvalidInput(
                    "TTL 必须是正整数（>= 1 秒）或 -1（永不过期）。".into(),
                ));
            }
        }
    }

    let mut c = client
        .get_multiplexed_async_connection()
        .await
        .map_err(|e| AppError::Db(e.to_string()))?;
    select_redis_db(&mut c, namespace).await?;

    match key_type {
        "string" => {
            let s = match value {
                Value::String(v) => v,
                other => other.to_string(),
            };
            if preserve_ttl {
                // Atomically verify key still exists AND is still type `string`, then update while
                // preserving remaining PTTL (works on both Redis 3.x and Redis 6/7+) (#5).
                let lua = r#"
                    local t = redis.call('TYPE', KEYS[1]).ok
                    if t == 'none' then
                        return 'NONE'
                    end
                    if t ~= 'string' then
                        return 'TYPE:' .. t
                    end
                    local pttl = redis.call('PTTL', KEYS[1])
                    if pttl > 0 then
                        redis.call('SET', KEYS[1], ARGV[1], 'PX', pttl)
                    else
                        redis.call('SET', KEYS[1], ARGV[1])
                    end
                    return 'OK'
                "#;
                let status: String = redis::cmd("EVAL")
                    .arg(lua)
                    .arg(1)
                    .arg(key)
                    .arg(&s)
                    .query_async(&mut c)
                    .await
                    .map_err(|e| AppError::Db(e.to_string()))?;
                if status == "NONE" {
                    return Err(AppError::NotFound(format_redis_expired_key_error(key)));
                }
                if let Some(actual_type) = status.strip_prefix("TYPE:") {
                    return Err(AppError::InvalidInput(format!(
                        "Redis 键 {:?} 的类型已变更为 {}（不再是 string），已中止保存以防覆盖其他类型数据，请刷新后查看。",
                        key, actual_type
                    )));
                }
            } else {
                let mut cmd = redis::cmd("SET");
                cmd.arg(key).arg(s);
                if !overwrite {
                    cmd.arg("NX");
                }
                if let Some(ttl) = ttl_secs {
                    if ttl > 0 {
                        cmd.arg("EX").arg(ttl);
                    }
                }
                let res: redis::Value = cmd
                    .query_async(&mut c)
                    .await
                    .map_err(|e| AppError::Db(e.to_string()))?;
                if !overwrite && matches!(res, redis::Value::Nil) {
                    return Err(AppError::InvalidInput(format!(
                        "Redis 键 {:?} 已存在，已阻止覆盖。如需替换请先确认覆盖。",
                        key
                    )));
                }
            }
            return Ok(());
        }
        "hash" | "list" | "set" | "zset" => {
            // Validate collection non-emptiness and structure BEFORE touching Redis (#4)
            let tmp_key = format!("__nebula_tmp_{}", uuid::Uuid::new_v4());

            if !overwrite {
                let exists: i64 = redis::cmd("EXISTS")
                    .arg(key)
                    .query_async(&mut c)
                    .await
                    .map_err(|e| AppError::Db(e.to_string()))?;
                if exists > 0 {
                    return Err(AppError::InvalidInput(format!(
                        "Redis 键 {:?} 已存在，已阻止覆盖。如需替换请先确认覆盖。",
                        key
                    )));
                }
            }

            let stage_res: AppResult<()> = match key_type {
                "hash" => {
                    let obj = value.as_object().ok_or_else(|| {
                        AppError::InvalidInput("Hash value must be a JSON object".into())
                    })?;
                    if obj.is_empty() {
                        return Err(AppError::InvalidInput(
                            "Redis 不支持创建空 Hash 集合，请至少提供 1 个字段。".into(),
                        ));
                    }
                    for (f, v) in obj {
                        let s = match v {
                            Value::String(s) => s.clone(),
                            other => other.to_string(),
                        };
                        let _: redis::Value = redis::cmd("HSET")
                            .arg(&tmp_key)
                            .arg(f)
                            .arg(s)
                            .query_async(&mut c)
                            .await
                            .map_err(|e| AppError::Db(e.to_string()))?;
                    }
                    Ok(())
                }
                "list" => {
                    let arr = value.as_array().ok_or_else(|| {
                        AppError::InvalidInput("List value must be a JSON array".into())
                    })?;
                    if arr.is_empty() {
                        return Err(AppError::InvalidInput(
                            "Redis 不支持创建空 List 集合，请至少提供 1 个元素。".into(),
                        ));
                    }
                    let mut cmd = redis::cmd("RPUSH");
                    cmd.arg(&tmp_key);
                    for item in arr {
                        let s = match item {
                            Value::String(s) => s.clone(),
                            other => other.to_string(),
                        };
                        cmd.arg(s);
                    }
                    let _: redis::Value = cmd
                        .query_async(&mut c)
                        .await
                        .map_err(|e| AppError::Db(e.to_string()))?;
                    Ok(())
                }
                "set" => {
                    let arr = value.as_array().ok_or_else(|| {
                        AppError::InvalidInput("Set value must be a JSON array".into())
                    })?;
                    if arr.is_empty() {
                        return Err(AppError::InvalidInput(
                            "Redis 不支持创建空 Set 集合，请至少提供 1 个元素。".into(),
                        ));
                    }
                    let mut cmd = redis::cmd("SADD");
                    cmd.arg(&tmp_key);
                    for item in arr {
                        let s = match item {
                            Value::String(s) => s.clone(),
                            other => other.to_string(),
                        };
                        cmd.arg(s);
                    }
                    let _: redis::Value = cmd
                        .query_async(&mut c)
                        .await
                        .map_err(|e| AppError::Db(e.to_string()))?;
                    Ok(())
                }
                "zset" => {
                    let arr = value.as_array().ok_or_else(|| {
                        AppError::InvalidInput(
                            "ZSet value must be a JSON array of {member, score}".into(),
                        )
                    })?;
                    if arr.is_empty() {
                        return Err(AppError::InvalidInput(
                            "Redis 不支持创建空 ZSet 集合，请至少提供 1 个成员。".into(),
                        ));
                    }
                    let mut entries: Vec<(f64, String)> = Vec::with_capacity(arr.len());
                    for (idx, item) in arr.iter().enumerate() {
                        let score = item
                            .get("score")
                            .and_then(|s| s.as_f64())
                            .filter(|s| s.is_finite())
                            .ok_or_else(|| {
                                AppError::InvalidInput(format!(
                                    "ZSet 第 {} 项缺少有效的数字 score。",
                                    idx + 1
                                ))
                            })?;
                        let member = item
                            .get("member")
                            .map(|m| match m {
                                Value::String(s) => s.clone(),
                                other => other.to_string(),
                            })
                            .ok_or_else(|| {
                                AppError::InvalidInput(format!(
                                    "ZSet 第 {} 项缺少 member 字段。",
                                    idx + 1
                                ))
                            })?;
                        entries.push((score, member));
                    }
                    let mut cmd = redis::cmd("ZADD");
                    cmd.arg(&tmp_key);
                    for (score, member) in entries {
                        cmd.arg(score).arg(member);
                    }
                    let _: redis::Value = cmd
                        .query_async(&mut c)
                        .await
                        .map_err(|e| AppError::Db(e.to_string()))?;
                    Ok(())
                }
                _ => unreachable!(),
            };

            if let Err(e) = stage_res {
                let _: Result<i64, _> = redis::cmd("DEL").arg(&tmp_key).query_async(&mut c).await;
                return Err(e);
            }

            if !preserve_ttl {
                if let Some(ttl) = ttl_secs {
                    if ttl > 0 {
                        if let Err(e) = redis::cmd("EXPIRE")
                            .arg(&tmp_key)
                            .arg(ttl)
                            .query_async::<redis::Value>(&mut c)
                            .await
                        {
                            let _: Result<i64, _> =
                                redis::cmd("DEL").arg(&tmp_key).query_async(&mut c).await;
                            return Err(AppError::Db(e.to_string()));
                        }
                    }
                }
            }

            // Atomically commit staging key into target key via RENAMENX (no overwrite) or RENAME (confirmed overwrite)
            if overwrite {
                if let Err(e) = redis::cmd("RENAME")
                    .arg(&tmp_key)
                    .arg(key)
                    .query_async::<redis::Value>(&mut c)
                    .await
                {
                    let _: Result<i64, _> =
                        redis::cmd("DEL").arg(&tmp_key).query_async(&mut c).await;
                    return Err(AppError::Db(e.to_string()));
                }
            } else {
                let renamed: i64 = redis::cmd("RENAMENX")
                    .arg(&tmp_key)
                    .arg(key)
                    .query_async(&mut c)
                    .await
                    .map_err(|e| AppError::Db(e.to_string()))?;
                if renamed == 0 {
                    let _: Result<i64, _> =
                        redis::cmd("DEL").arg(&tmp_key).query_async(&mut c).await;
                    return Err(AppError::InvalidInput(format!(
                        "Redis 键 {:?} 已存在，已阻止覆盖。如需替换请先确认覆盖。",
                        key
                    )));
                }
            }
            return Ok(());
        }
        other => {
            return Err(AppError::InvalidInput(format!(
                "Unsupported Redis key type: {}",
                other
            )))
        }
    }
}

pub async fn redis_delete_key(
    client: &redis::Client,
    namespace: &str,
    key: &str,
) -> AppResult<u64> {
    let mut c = client
        .get_multiplexed_async_connection()
        .await
        .map_err(|e| AppError::Db(e.to_string()))?;
    select_redis_db(&mut c, namespace).await?;
    let deleted: u64 = redis::cmd("DEL")
        .arg(key)
        .query_async(&mut c)
        .await
        .map_err(|e| AppError::Db(e.to_string()))?;
    Ok(deleted)
}

pub async fn redis_exec_command(
    client: &redis::Client,
    namespace: &str,
    command_line: &str,
) -> AppResult<DbQueryResult> {
    let start = Instant::now();
    let tokens = tokenize_redis_command(command_line);
    if tokens.is_empty() {
        return Err(AppError::InvalidInput("Empty Redis command".into()));
    }
    let mut c = client
        .get_multiplexed_async_connection()
        .await
        .map_err(|e| AppError::Db(e.to_string()))?;
    select_redis_db(&mut c, namespace).await?;

    let mut cmd = redis::cmd(&tokens[0]);
    for arg in &tokens[1..] {
        cmd.arg(arg);
    }
    let raw_val: redis::Value = cmd
        .query_async(&mut c)
        .await
        .map_err(|e| AppError::Db(e.to_string()))?;
    let json_val = redis_value_to_json(raw_val);

    Ok(DbQueryResult {
        columns: vec!["result".to_string()],
        rows: vec![vec![json_val.clone()]],
        affected_rows: 1,
        execution_ms: start.elapsed().as_millis() as u64,
        raw_json: Some(json_val),
        message: None,
        total_rows: None,
    })
}

// ==================== MongoDB ====================

pub fn build_mongo_connection_uri(conn: &DbConnection) -> String {
    if let Some(raw_uri) = conn
        .connection_uri
        .as_deref()
        .map(str::trim)
        .filter(|u| !u.is_empty())
    {
        if let Some(rest) = raw_uri.strip_prefix("mongo://") {
            return format!("mongodb://{}", rest);
        }
        return raw_uri.to_string();
    }
    let trimmed_host = conn.host.trim();
    if trimmed_host.starts_with("mongodb://") || trimmed_host.starts_with("mongodb+srv://") {
        return trimmed_host.to_string();
    }
    if let Some(rest) = trimmed_host.strip_prefix("mongo://") {
        return format!("mongodb://{}", rest);
    }
    let port = if conn.port == 0 { 27017 } else { conn.port };
    let host_part = if trimmed_host.contains(':') && !trimmed_host.starts_with('[') {
        format!("[{}]", trimmed_host)
    } else {
        trimmed_host.to_string()
    };
    format!("mongodb://{}:{}", host_part, port)
}

pub fn rewrite_mongo_uri_for_tunnel(uri: &str, local_port: u16) -> AppResult<String> {
    let trimmed = uri.trim();
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("mongodb+srv://") {
        return Err(AppError::Db(
            "SSH tunnel cannot be combined with a mongodb+srv:// DNS seedlist URI; use a direct mongodb:// host:port address instead"
                .into(),
        ));
    }
    let rest = if let Some(r) = trimmed.strip_prefix("mongodb://") {
        r
    } else if let Some(r) = trimmed.strip_prefix("mongo://") {
        r
    } else {
        return Ok(format!("mongodb://127.0.0.1:{}", local_port));
    };
    let tail_idx = rest.find(['/', '?']).unwrap_or(rest.len());
    let tail = &rest[tail_idx..];
    Ok(format!("mongodb://127.0.0.1:{}{}", local_port, tail))
}

pub async fn connect_mongo_client(
    conn: &DbConnection,
    password: Option<&str>,
) -> AppResult<mongodb::Client> {
    let uri = build_mongo_connection_uri(conn);
    let mut opts = ClientOptions::parse(&uri)
        .await
        .map_err(|e| AppError::Db(format!("Invalid MongoDB URI: {}", e)))?;
    if opts.connect_timeout.is_none() {
        opts.connect_timeout = Some(Duration::from_secs(10));
    }
    if opts.server_selection_timeout.is_none() {
        opts.server_selection_timeout = Some(Duration::from_secs(10));
    }

    if !conn.username.trim().is_empty() {
        let mut cred = opts.credential.take().unwrap_or_default();
        cred.username = Some(conn.username.trim().to_string());
        cred.password = password.filter(|p| !p.is_empty()).map(|s| s.to_string());
        if let Some(src) = conn.auth_source.as_deref().filter(|s| !s.trim().is_empty()) {
            cred.source = Some(src.trim().to_string());
        }
        opts.credential = Some(cred);
    }
    if conn.use_tls {
        if opts.tls.is_none() {
            opts.tls = Some(mongodb::options::Tls::Enabled(
                mongodb::options::TlsOptions::default(),
            ));
        }
    } else if uri.to_ascii_lowercase().starts_with("mongodb+srv://")
        && conn.ssl_mode == Some(DbSslMode::Disabled)
    {
        opts.tls = Some(mongodb::options::Tls::Disabled);
    }

    mongodb::Client::with_options(opts)
        .map_err(|e| AppError::Db(format!("MongoDB client error: {}", e)))
}

pub async fn test_mongo(
    conn: &DbConnection,
    password: Option<&str>,
    via_ssh_tunnel: bool,
) -> DbTestResult {
    let start = Instant::now();
    let mode = resolve_effective_ssl_mode(conn);
    match connect_mongo_client(conn, password).await {
        Ok(client) => {
            let db_name = if conn.database.trim().is_empty() {
                "admin"
            } else {
                conn.database.trim()
            };
            let ping = client.database(db_name).run_command(doc! { "ping": 1 }).await;
            let build = client
                .database("admin")
                .run_command(doc! { "buildInfo": 1 })
                .await
                .ok()
                .and_then(|d| d.get_str("version").ok().map(|v| format!("MongoDB {}", v)));
            let ms = start.elapsed().as_millis() as u64;
            match ping {
                Ok(_) => DbTestResult {
                    ok: true,
                    latency_ms: ms,
                    server_version: build.clone(),
                    message: format!(
                        "Connected ({} ms) — {}",
                        ms,
                        build.unwrap_or_else(|| "MongoDB".to_string())
                    ),
                    tls_info: Some(build_static_tls_info(
                        mode,
                        if conn.use_tls { DbSslMode::Required } else { DbSslMode::Disabled },
                        conn.use_tls,
                        false,
                        via_ssh_tunnel,
                        false,
                        None,
                    )),
                    tls_error_kind: None,
                },
                Err(e) => {
                    let msg = e.to_string();
                    let kind = classify_tls_error_message(&msg, false);
                    DbTestResult {
                        ok: false,
                        latency_ms: ms,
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

pub async fn mongo_server_version(client: &mongodb::Client) -> Option<String> {
    client
        .database("admin")
        .run_command(doc! { "buildInfo": 1 })
        .await
        .ok()
        .and_then(|d| d.get_str("version").ok().map(|v| format!("MongoDB {}", v)))
}

pub async fn mongo_list_namespaces(
    client: &mongodb::Client,
    default_db: &str,
) -> AppResult<Vec<DbNamespace>> {
    match client.list_database_names().await {
        Ok(names) => Ok(names
            .into_iter()
            .map(|name| DbNamespace { name, meta: None })
            .collect()),
        Err(_) if !default_db.trim().is_empty() => Ok(vec![DbNamespace {
            name: default_db.trim().to_string(),
            meta: None,
        }]),
        Err(e) => Err(AppError::Db(e.to_string())),
    }
}

pub async fn mongo_list_collections(
    client: &mongodb::Client,
    db_name: &str,
) -> AppResult<Vec<DbObjectItem>> {
    let names = client
        .database(db_name)
        .list_collection_names()
        .await
        .map_err(|e| AppError::Db(e.to_string()))?;
    Ok(names
        .into_iter()
        .map(|name| DbObjectItem {
            name,
            kind: "collection".to_string(),
            namespace: db_name.to_string(),
            row_count: None,
            size_bytes: None,
            extra: None,
        })
        .collect())
}

pub async fn mongo_find_documents(
    client: &mongodb::Client,
    db_name: &str,
    coll_name: &str,
    filter_json: Option<&str>,
    limit: i64,
    skip: u64,
) -> AppResult<DbQueryResult> {
    let start = Instant::now();
    let filter_doc: Document = match filter_json.filter(|s| !s.trim().is_empty()) {
        Some(raw) => {
            let val: Value = serde_json::from_str(raw)
                .map_err(|e| AppError::InvalidInput(format!("Invalid JSON filter: {}", e)))?;
            bson::to_document(&val)
                .map_err(|e| AppError::InvalidInput(format!("BSON conversion failed: {}", e)))?
        }
        None => doc! {},
    };

    let coll = client.database(db_name).collection::<Document>(coll_name);
    let opts = FindOptions::builder()
        .limit(limit.clamp(1, 500))
        .skip(skip)
        .build();
    let mut cursor = coll
        .find(filter_doc)
        .with_options(opts)
        .await
        .map_err(|e| AppError::Db(e.to_string()))?;

    let mut docs_json: Vec<Value> = Vec::new();
    while let Some(d) = cursor
        .try_next()
        .await
        .map_err(|e| AppError::Db(e.to_string()))?
    {
        let j = serde_json::to_value(&d).unwrap_or(Value::Null);
        docs_json.push(j);
    }

    let columns = collect_json_columns(&docs_json);
    let rows = json_docs_to_rows(&docs_json, &columns);
    let count = docs_json.len() as u64;

    Ok(DbQueryResult {
        columns,
        rows,
        affected_rows: count,
        execution_ms: start.elapsed().as_millis() as u64,
        raw_json: Some(Value::Array(docs_json)),
        message: None,
        total_rows: None,
    })
}

pub async fn mongo_insert_document(
    client: &mongodb::Client,
    db_name: &str,
    coll_name: &str,
    doc_json: &str,
) -> AppResult<Value> {
    let val: Value = serde_json::from_str(doc_json)
        .map_err(|e| AppError::InvalidInput(format!("Invalid JSON document: {}", e)))?;
    let document = bson::to_document(&val)
        .map_err(|e| AppError::InvalidInput(format!("Invalid BSON document: {}", e)))?;
    let res = client
        .database(db_name)
        .collection::<Document>(coll_name)
        .insert_one(document)
        .await
        .map_err(|e| AppError::Db(e.to_string()))?;
    Ok(serde_json::to_value(&res.inserted_id).unwrap_or(Value::Null))
}

pub async fn mongo_update_document(
    client: &mongodb::Client,
    db_name: &str,
    coll_name: &str,
    filter_json: &str,
    replacement_json: &str,
) -> AppResult<u64> {
    let filter_val: Value = serde_json::from_str(filter_json)
        .map_err(|e| AppError::InvalidInput(format!("Invalid filter JSON: {}", e)))?;
    let filter = bson::to_document(&filter_val)
        .map_err(|e| AppError::InvalidInput(format!("Invalid filter BSON: {}", e)))?;

    let repl_val: Value = serde_json::from_str(replacement_json)
        .map_err(|e| AppError::InvalidInput(format!("Invalid document JSON: {}", e)))?;
    let mut repl = bson::to_document(&repl_val)
        .map_err(|e| AppError::InvalidInput(format!("Invalid document BSON: {}", e)))?;
    repl.remove("_id");

    let res = client
        .database(db_name)
        .collection::<Document>(coll_name)
        .replace_one(filter, repl)
        .await
        .map_err(|e| AppError::Db(e.to_string()))?;
    Ok(res.modified_count)
}

pub async fn mongo_delete_document(
    client: &mongodb::Client,
    db_name: &str,
    coll_name: &str,
    filter_json: &str,
) -> AppResult<u64> {
    let filter_val: Value = serde_json::from_str(filter_json)
        .map_err(|e| AppError::InvalidInput(format!("Invalid filter JSON: {}", e)))?;
    let filter = bson::to_document(&filter_val)
        .map_err(|e| AppError::InvalidInput(format!("Invalid filter BSON: {}", e)))?;
    let res = client
        .database(db_name)
        .collection::<Document>(coll_name)
        .delete_one(filter)
        .await
        .map_err(|e| AppError::Db(e.to_string()))?;
    Ok(res.deleted_count)
}

pub async fn mongo_run_query(
    client: &mongodb::Client,
    db_name: &str,
    query_json: &str,
) -> AppResult<DbQueryResult> {
    let start = Instant::now();
    let val: Value = serde_json::from_str(query_json)
        .map_err(|e| AppError::InvalidInput(format!("Invalid JSON command: {}", e)))?;
    let cmd_doc = bson::to_document(&val)
        .map_err(|e| AppError::InvalidInput(format!("Invalid BSON command: {}", e)))?;
    let res = client
        .database(db_name)
        .run_command(cmd_doc)
        .await
        .map_err(|e| AppError::Db(e.to_string()))?;
    let json_res = serde_json::to_value(&res).unwrap_or(Value::Null);
    Ok(DbQueryResult {
        columns: vec!["result".to_string()],
        rows: vec![vec![json_res.clone()]],
        affected_rows: 1,
        execution_ms: start.elapsed().as_millis() as u64,
        raw_json: Some(json_res),
        message: None,
        total_rows: None,
    })
}

// ==================== Elasticsearch / OpenSearch ====================

pub fn es_base_url(conn: &DbConnection) -> String {
    if conn.host.starts_with("http://") || conn.host.starts_with("https://") {
        return conn.host.trim_end_matches('/').to_string();
    }
    let scheme = if conn.use_tls { "https" } else { "http" };
    let port = if conn.port == 0 { 9200 } else { conn.port };
    format!("{}://{}:{}", scheme, conn.host.trim(), port)
}

pub async fn es_send_request(
    client: &reqwest::Client,
    base_url: &str,
    username: &str,
    password: Option<&str>,
    method: &str,
    path: &str,
    body_json: Option<&str>,
) -> AppResult<DbQueryResult> {
    let start = Instant::now();
    let clean_path = if path.starts_with('/') {
        path.to_string()
    } else {
        format!("/{}", path)
    };
    let url = format!("{}{}", base_url.trim_end_matches('/'), clean_path);
    let http_method = reqwest::Method::from_bytes(method.trim().to_ascii_uppercase().as_bytes())
        .map_err(|_| AppError::InvalidInput(format!("Invalid HTTP method: {}", method)))?;

    let mut req = client.request(http_method, &url);
    if !username.trim().is_empty() {
        req = req.basic_auth(username.trim(), password);
    } else if let Some(api_key) = password.filter(|p| !p.is_empty()) {
        req = req.header("Authorization", format!("ApiKey {}", api_key));
    }
    if let Some(body) = body_json.filter(|b| !b.trim().is_empty()) {
        req = req
            .header("Content-Type", "application/json")
            .body(body.to_string());
    }

    let resp = req
        .send()
        .await
        .map_err(|e| AppError::Db(format!("Elasticsearch request failed: {}", e)))?;
    let status = resp.status();
    let text = resp
        .text()
        .await
        .map_err(|e| AppError::Db(e.to_string()))?;
    if !status.is_success() {
        return Err(AppError::Db(format!("HTTP {}: {}", status, text)));
    }

    let parsed: Value = serde_json::from_str(&text).unwrap_or_else(|_| Value::String(text));
    // If this is a standard _search response with hits.hits, also render as table rows!
    if let Some(hits) = parsed
        .get("hits")
        .and_then(|h| h.get("hits"))
        .and_then(|h| h.as_array())
    {
        let flat_docs: Vec<Value> = hits
            .iter()
            .map(|hit| {
                let mut obj = serde_json::Map::new();
                if let Some(id) = hit.get("_id") {
                    obj.insert("_id".to_string(), id.clone());
                }
                if let Some(idx) = hit.get("_index") {
                    obj.insert("_index".to_string(), idx.clone());
                }
                if let Some(src) = hit.get("_source").and_then(|s| s.as_object()) {
                    for (k, v) in src {
                        obj.insert(k.clone(), v.clone());
                    }
                }
                Value::Object(obj)
            })
            .collect();
        let columns = collect_json_columns(&flat_docs);
        let rows = json_docs_to_rows(&flat_docs, &columns);
        let count = flat_docs.len() as u64;
        return Ok(DbQueryResult {
            columns,
            rows,
            affected_rows: count,
            execution_ms: start.elapsed().as_millis() as u64,
            raw_json: Some(parsed),
            message: None,
            total_rows: None,
        });
    }

    Ok(DbQueryResult {
        columns: vec!["response".to_string()],
        rows: vec![vec![parsed.clone()]],
        affected_rows: 1,
        execution_ms: start.elapsed().as_millis() as u64,
        raw_json: Some(parsed),
        message: None,
        total_rows: None,
    })
}

pub async fn test_es(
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
    let base = es_base_url(conn);
    let is_https = base.starts_with("https://");
    match es_send_request(&client, &base, &conn.username, password, "GET", "/", None).await {
        Ok(res) => {
            let ver = res
                .raw_json
                .as_ref()
                .and_then(|v| v.get("version"))
                .and_then(|v| v.get("number"))
                .and_then(|n| n.as_str())
                .map(|n| format!("Elasticsearch {}", n));
            let ms = start.elapsed().as_millis() as u64;
            DbTestResult {
                ok: true,
                latency_ms: ms,
                server_version: ver.clone(),
                message: format!(
                    "Connected ({} ms) — {}",
                    ms,
                    ver.unwrap_or_else(|| "Elasticsearch".to_string())
                ),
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

pub async fn es_list_indices(
    client: &reqwest::Client,
    base_url: &str,
    username: &str,
    password: Option<&str>,
) -> AppResult<Vec<DbObjectItem>> {
    let res = es_send_request(
        client,
        base_url,
        username,
        password,
        "GET",
        "/_cat/indices?format=json&bytes=b",
        None,
    )
    .await?;
    let arr = res
        .raw_json
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default();
    let mut items: Vec<DbObjectItem> = arr
        .into_iter()
        .filter_map(|item| {
            let name = item.get("index")?.as_str()?.to_string();
            let docs = item
                .get("docs.count")
                .and_then(|v| v.as_str())
                .and_then(|s| s.parse::<u64>().ok());
            let size = item
                .get("store.size")
                .and_then(|v| v.as_str())
                .and_then(|s| s.parse::<u64>().ok());
            let health = item.get("health").and_then(|v| v.as_str()).map(String::from);
            Some(DbObjectItem {
                name,
                kind: "index".to_string(),
                namespace: "indices".to_string(),
                row_count: docs,
                size_bytes: size,
                extra: health,
            })
        })
        .collect();
    items.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(items)
}

pub async fn es_describe_index(
    client: &reqwest::Client,
    base_url: &str,
    username: &str,
    password: Option<&str>,
    index: &str,
) -> AppResult<Vec<DbColumnInfo>> {
    let path = format!("/{}/_mapping", index);
    let res = es_send_request(client, base_url, username, password, "GET", &path, None).await?;
    let mut cols = Vec::new();
    if let Some(root) = res.raw_json.as_ref().and_then(|v| v.as_object()) {
        if let Some((_, idx_obj)) = root.iter().next() {
            if let Some(props) = idx_obj
                .get("mappings")
                .and_then(|m| m.get("properties"))
                .and_then(|p| p.as_object())
            {
                for (field, def) in props {
                    let dtype = def
                        .get("type")
                        .and_then(|t| t.as_str())
                        .unwrap_or("object")
                        .to_string();
                    cols.push(DbColumnInfo {
                        name: field.clone(),
                        data_type: dtype,
                        nullable: true,
                        key_kind: None,
                        default_value: None,
                        extra: None,
                    });
                }
            }
        }
    }
    Ok(cols)
}

// ==================== Shared JSON Table Helpers ====================

fn collect_json_columns(docs: &[Value]) -> Vec<String> {
    let mut cols = Vec::new();
    for doc in docs.iter().take(50) {
        if let Some(map) = doc.as_object() {
            for k in map.keys() {
                if !cols.contains(k) {
                    cols.push(k.clone());
                }
            }
        }
    }
    cols
}

fn json_docs_to_rows(docs: &[Value], columns: &[String]) -> Vec<Vec<Value>> {
    docs.iter()
        .map(|doc| {
            columns
                .iter()
                .map(|col| doc.get(col).cloned().unwrap_or(Value::Null))
                .collect()
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokenizes_redis_cli_quotes() {
        assert_eq!(
            tokenize_redis_command("SET \"user:1\" 'hello world' EX 60"),
            vec!["SET", "user:1", "hello world", "EX", "60"]
        );
        assert_eq!(
            tokenize_redis_command("HSET myhash field \"a \\\"quoted\\\" val\""),
            vec!["HSET", "myhash", "field", "a \"quoted\" val"]
        );
    }

    #[test]
    fn preserves_mongodb_srv_uri_and_query_options() {
        let conn = DbConnection {
            id: "quick-mongo".into(),
            name: "MongoDB".into(),
            engine: crate::models::DbEngine::Mongodb,
            host: "cluster.example.net".into(),
            port: 27017,
            username: "app".into(),
            has_password: true,
            database: "shop".into(),
            file_path: None,
            use_tls: true,
            ssl_mode: Some(DbSslMode::Required),
            redis_db: 0,
            auth_source: None,
            connection_uri: Some(
                "mongodb+srv://cluster.example.net/shop?retryWrites=true&w=majority".into(),
            ),
            group_id: None,
            ssh_tunnel_session_id: None,
            environment: None,
            notes: None,
            sort_order: 0,
            created_at: String::new(),
            updated_at: String::new(),
        };

        assert_eq!(
            build_mongo_connection_uri(&conn),
            "mongodb+srv://cluster.example.net/shop?retryWrites=true&w=majority"
        );
        assert!(
            rewrite_mongo_uri_for_tunnel(
                "mongodb+srv://cluster.example.net/shop?retryWrites=true",
                15432
            )
            .is_err()
        );
        assert_eq!(
            rewrite_mongo_uri_for_tunnel(
                "mongodb://db.internal:27017/shop?retryWrites=true&directConnection=true",
                15432
            )
            .unwrap(),
            "mongodb://127.0.0.1:15432/shop?retryWrites=true&directConnection=true"
        );
    }

    #[test]
    fn redis_string_save_preserve_ttl_uses_xx_keepttl() {
        assert_eq!(
            build_redis_string_set_args("session:1", "updated", true),
            vec!["session:1", "updated", "XX", "KEEPTTL"]
        );
        assert_eq!(
            build_redis_string_set_args("session:1", "fresh", false),
            vec!["session:1", "fresh"]
        );
        assert!(is_redis_keepttl_unsupported_error("ERR syntax error"));
        assert!(is_redis_keepttl_unsupported_error("unknown option KEEPTTL"));
        assert!(!is_redis_keepttl_unsupported_error("WRONGTYPE Operation against a key"));
        assert!(format_redis_expired_key_error("session:1").contains("session:1"));
    }
}
