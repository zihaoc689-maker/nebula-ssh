use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use serde_json::Value;
use sqlx::{MySqlPool, PgPool, Row};
use tokio::sync::Mutex;

use crate::db::advanced::{mysql_table_metadata, pg_table_metadata, sqlite_table_metadata};
use crate::db::sql_drivers::{
    i64_to_json_safe, mysql_cell_to_json, mysql_execute_query, pg_cell_to_json, pg_execute_query,
    quote_mysql_ident, quote_pg_ident, sqlite_execute_query,
};
use crate::error::{AppError, AppResult};
use crate::models::{DbColumnInfo, DbIndexInfo, DbKeyMatchPair, DbLocateRowResult, DbQueryResult};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SqlDialect {
    Mysql,
    Postgres,
    Sqlite,
    Clickhouse,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrderTerm {
    pub column: String,
    pub desc: bool,
    pub is_rowid_fallback: bool,
}

impl SqlDialect {
    pub fn quote_ident(self, name: &str) -> String {
        match self {
            SqlDialect::Mysql | SqlDialect::Clickhouse => quote_mysql_ident(name),
            SqlDialect::Postgres | SqlDialect::Sqlite => quote_pg_ident(name),
        }
    }

    pub fn qualify_table(self, namespace: &str, table: &str) -> String {
        match self {
            SqlDialect::Sqlite => self.quote_ident(table),
            _ if namespace.trim().is_empty() => self.quote_ident(table),
            _ => format!("{}.{}", self.quote_ident(namespace), self.quote_ident(table)),
        }
    }
}

/// Extract ordered Primary Key columns for a table from metadata.
pub fn extract_pk_columns(indexes: &[DbIndexInfo], columns: &[DbColumnInfo]) -> Vec<String> {
    if let Some(pk_idx) = indexes.iter().find(|idx| idx.primary && !idx.columns.is_empty()) {
        return pk_idx.columns.clone();
    }
    columns
        .iter()
        .filter(|c| {
            c.key_kind
                .as_deref()
                .map_or(false, |k| k.eq_ignore_ascii_case("PRI"))
        })
        .map(|c| c.name.clone())
        .collect()
}

pub fn sqlite_is_without_rowid(conn: &rusqlite::Connection, table: &str) -> bool {
    conn.query_row(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?1",
        [table],
        |r| r.get::<_, Option<String>>(0),
    )
    .ok()
    .flatten()
    .map(|sql| sql.to_ascii_uppercase().contains("WITHOUT ROWID"))
    .unwrap_or(false)
}

/// Resolve deterministic ORDER BY terms shared by BOTH `preview_object` and `locate_foreign_key_row`.
/// - Explicit `order_by` comes first, followed by PK columns (in ordinal order) as tie-breakers.
/// - When `order_by` is empty, uses table PK columns (or `rowid` on SQLite / first column fallback).
pub fn resolve_order_terms(
    dialect: SqlDialect,
    explicit_order_by: Option<&str>,
    explicit_desc: bool,
    pk_columns: &[String],
    all_columns: &[DbColumnInfo],
    sqlite_without_rowid: bool,
) -> Vec<OrderTerm> {
    let mut terms = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    if let Some(col) = explicit_order_by.map(str::trim).filter(|s| !s.is_empty()) {
        seen.insert(col.to_ascii_lowercase());
        terms.push(OrderTerm {
            column: col.to_string(),
            desc: explicit_desc,
            is_rowid_fallback: false,
        });
    }

    for pk in pk_columns {
        let key = pk.to_ascii_lowercase();
        if seen.insert(key) {
            terms.push(OrderTerm {
                column: pk.clone(),
                desc: false,
                is_rowid_fallback: false,
            });
        }
    }

    if terms.is_empty() {
        if dialect == SqlDialect::Sqlite && !sqlite_without_rowid {
            terms.push(OrderTerm {
                column: "rowid".to_string(),
                desc: false,
                is_rowid_fallback: true,
            });
        } else if let Some(first) = all_columns.first() {
            terms.push(OrderTerm {
                column: first.name.clone(),
                desc: false,
                is_rowid_fallback: false,
            });
        }
    }

    terms
}

/// Build an ORDER BY clause with consistent NULLS LAST semantics across all SQL dialects.
pub fn build_order_by_sql(dialect: SqlDialect, terms: &[OrderTerm]) -> String {
    if terms.is_empty() {
        return String::new();
    }
    let parts: Vec<String> = terms
        .iter()
        .map(|t| {
            let ident = if t.is_rowid_fallback {
                "rowid".to_string()
            } else {
                dialect.quote_ident(&t.column)
            };
            let dir = if t.desc { "DESC" } else { "ASC" };
            if t.is_rowid_fallback {
                format!("{} {}", ident, dir)
            } else {
                format!(
                    "(CASE WHEN {} IS NULL THEN 1 ELSE 0 END) ASC, {} {}",
                    ident, ident, dir
                )
            }
        })
        .collect();
    format!(" ORDER BY {}", parts.join(", "))
}

/// Safe PostgreSQL cast suffix derived from `information_schema` / `pg_catalog` data_type.
pub fn pg_cast_suffix(data_type: &str) -> Option<&'static str> {
    let dt = data_type.trim().to_ascii_lowercase();
    if dt == "uuid" {
        Some("uuid")
    } else if dt == "boolean" || dt == "bool" {
        Some("boolean")
    } else if dt == "smallint" || dt == "int2" {
        Some("int2")
    } else if dt == "integer" || dt == "int" || dt == "int4" {
        Some("int4")
    } else if dt == "bigint" || dt == "int8" {
        Some("int8")
    } else if dt.starts_with("numeric") || dt.starts_with("decimal") {
        Some("numeric")
    } else if dt == "real" || dt == "float4" {
        Some("float4")
    } else if dt == "double precision" || dt == "float8" {
        Some("float8")
    } else if dt == "date" {
        Some("date")
    } else if dt.starts_with("timestamp with time zone") || dt == "timestamptz" {
        Some("timestamptz")
    } else if dt.starts_with("timestamp") {
        Some("timestamp")
    } else if dt.starts_with("time") {
        Some("time")
    } else {
        None
    }
}

pub fn format_clickhouse_literal(val: &Value) -> String {
    match val {
        Value::Null => "NULL".to_string(),
        Value::Bool(b) => if *b { "1" } else { "0" }.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => format!("'{}'", s.replace('\\', "\\\\").replace('\'', "\\'")),
        other => format!(
            "'{}'",
            other.to_string().replace('\\', "\\\\").replace('\'', "\\'")
        ),
    }
}

/// Build lexicographical "strictly precedes target tuple" WHERE predicate matching `build_order_by_sql`.
pub fn build_preceding_predicate(
    dialect: SqlDialect,
    terms: &[OrderTerm],
    target_sort_vals: &[Value],
    col_types: &[Option<&str>],
) -> (String, Vec<(Value, Option<String>)>) {
    assert_eq!(terms.len(), target_sort_vals.len());
    let mut branches: Vec<String> = Vec::new();
    let mut binds: Vec<(Value, Option<String>)> = Vec::new();

    let next_placeholder = |binds: &mut Vec<(Value, Option<String>)>,
                            val: Value,
                            pg_type: Option<&str>|
     -> String {
        binds.push((val, pg_type.map(String::from)));
        match dialect {
            SqlDialect::Postgres => {
                let idx = binds.len();
                match pg_type.and_then(pg_cast_suffix) {
                    Some(cast) => format!("${}::{}", idx, cast),
                    None => format!("${}", idx),
                }
            }
            SqlDialect::Mysql | SqlDialect::Sqlite => "?".to_string(),
            SqlDialect::Clickhouse => format_clickhouse_literal(&binds.last().unwrap().0),
        }
    };

    for i in 0..terms.len() {
        let mut conj: Vec<String> = Vec::new();

        for j in 0..i {
            let ident = if terms[j].is_rowid_fallback {
                "rowid".to_string()
            } else {
                dialect.quote_ident(&terms[j].column)
            };
            if target_sort_vals[j].is_null() {
                conj.push(format!("{} IS NULL", ident));
            } else {
                let ph = next_placeholder(&mut binds, target_sort_vals[j].clone(), col_types[j]);
                conj.push(format!("{} = {}", ident, ph));
            }
        }

        let ident_i = if terms[i].is_rowid_fallback {
            "rowid".to_string()
        } else {
            dialect.quote_ident(&terms[i].column)
        };
        if target_sort_vals[i].is_null() {
            conj.push(format!("{} IS NOT NULL", ident_i));
        } else {
            let op = if terms[i].desc { ">" } else { "<" };
            let ph = next_placeholder(&mut binds, target_sort_vals[i].clone(), col_types[i]);
            conj.push(format!("({} IS NOT NULL AND {} {} {})", ident_i, ident_i, op, ph));
        }

        branches.push(format!("({})", conj.join(" AND ")));
    }

    if branches.is_empty() {
        ("1 = 0".to_string(), binds)
    } else {
        (branches.join(" OR "), binds)
    }
}

/// Normalize a strict decimal string (e.g. "0012.300" -> "12.3", "-0.0" -> "0").
/// Rejects empty strings, whitespace, hex ("0x10"), and scientific notation.
pub fn canonical_decimal(input: &str) -> Option<String> {
    if input.is_empty() || input.trim() != input {
        return None;
    }
    let (neg, rest) = match input.strip_prefix('-') {
        Some(r) => (true, r),
        None => (false, input.strip_prefix('+').unwrap_or(input)),
    };
    if rest.is_empty() {
        return None;
    }
    let mut parts = rest.split('.');
    let int_part = parts.next()?;
    let frac_part = parts.next();
    if parts.next().is_some() {
        return None;
    }
    if int_part.is_empty() && frac_part.map_or(true, str::is_empty) {
        return None;
    }
    if !int_part.bytes().all(|b| b.is_ascii_digit())
        || !frac_part.unwrap_or("").bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let norm_int = int_part.trim_start_matches('0');
    let norm_int = if norm_int.is_empty() { "0" } else { norm_int };
    let norm_frac = frac_part.unwrap_or("").trim_end_matches('0');
    let is_zero = norm_int == "0" && norm_frac.is_empty();
    let sign = if neg && !is_zero { "-" } else { "" };
    if norm_frac.is_empty() {
        Some(format!("{}{}", sign, norm_int))
    } else {
        Some(format!("{}{}.{}", sign, norm_int, norm_frac))
    }
}

/// Exact value equality in Rust (no f64 precision loss for 64-bit ints or leading-zero strings).
pub fn json_values_match(cell: &Value, target: &Value, data_type: Option<&str>) -> bool {
    if cell == target {
        return true;
    }
    if cell.is_null() || target.is_null() {
        return false;
    }
    let dt = data_type.unwrap_or("").to_ascii_lowercase();
    let is_uuid = dt == "uuid";
    let is_numeric_col = dt.contains("int")
        || dt.contains("decimal")
        || dt.contains("numeric")
        || dt.contains("float")
        || dt.contains("double")
        || dt == "real";

    match (cell, target) {
        (Value::String(a), Value::String(b)) => {
            if a == b {
                return true;
            }
            if is_uuid {
                return a.eq_ignore_ascii_case(b);
            }
            if is_numeric_col {
                return canonical_decimal(a).is_some()
                    && canonical_decimal(a) == canonical_decimal(b);
            }
            false
        }
        (Value::Number(n), Value::String(s)) | (Value::String(s), Value::Number(n)) => {
            if !is_numeric_col {
                let trimmed = s.strip_prefix('-').or_else(|| s.strip_prefix('+')).unwrap_or(s);
                if trimmed.len() > 1 && trimmed.starts_with('0') && !trimmed.starts_with("0.") {
                    return false;
                }
            }
            if let (Some(a), Some(b)) = (canonical_decimal(&n.to_string()), canonical_decimal(s)) {
                return a == b;
            }
            false
        }
        (Value::Number(a), Value::Number(b)) => {
            canonical_decimal(&a.to_string()) == canonical_decimal(&b.to_string())
        }
        (Value::Bool(a), Value::Number(b)) | (Value::Number(b), Value::Bool(a)) => {
            (dt.contains("bool") || dt == "tinyint(1)")
                && ((*a && b.as_i64() == Some(1)) || (!*a && b.as_i64() == Some(0)))
        }
        _ => false,
    }
}

fn find_matching_row_in_page(
    res: &DbQueryResult,
    pairs: &[DbKeyMatchPair],
    col_types_by_name: &HashMap<String, String>,
) -> Option<usize> {
    let col_indices: Vec<(usize, &Value, Option<&str>)> = pairs
        .iter()
        .map(|p| {
            let idx = res
                .columns
                .iter()
                .position(|c| c.eq_ignore_ascii_case(&p.column))?;
            let dt = col_types_by_name
                .get(&p.column.to_ascii_lowercase())
                .map(String::as_str);
            Some((idx, &p.value, dt))
        })
        .collect::<Option<Vec<_>>>()?;

    res.rows.iter().position(|row| {
        col_indices.iter().all(|(idx, target, dt)| {
            row.get(*idx)
                .map_or(false, |cell| json_values_match(cell, target, *dt))
        })
    })
}

fn value_to_bind_string(val: &Value) -> String {
    match val {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => if *b { "true" } else { "false" }.to_string(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

fn json_to_sqlite_param(val: &Value) -> rusqlite::types::Value {
    match val {
        Value::Null => rusqlite::types::Value::Null,
        Value::Bool(b) => rusqlite::types::Value::Integer(if *b { 1 } else { 0 }),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                rusqlite::types::Value::Integer(i)
            } else if let Some(f) = n.as_f64() {
                rusqlite::types::Value::Real(f)
            } else {
                rusqlite::types::Value::Text(n.to_string())
            }
        }
        Value::String(s) => {
            if let Ok(i) = s.parse::<i64>() {
                if i.to_string() == *s {
                    return rusqlite::types::Value::Integer(i);
                }
            }
            rusqlite::types::Value::Text(s.clone())
        }
        other => rusqlite::types::Value::Text(other.to_string()),
    }
}

/// Exact SQLite row locator using parameterized queries and deterministic ORDER BY.
pub async fn sqlite_locate_row(
    conn: &Arc<Mutex<rusqlite::Connection>>,
    table: &str,
    pairs: &[DbKeyMatchPair],
    page_size: u64,
) -> AppResult<DbLocateRowResult> {
    let lim = page_size.clamp(1, 2000);
    let meta = sqlite_table_metadata(conn, table).await?;
    let pk_cols = extract_pk_columns(&meta.indexes, &meta.columns);
    let without_rowid = {
        let g = conn.lock().await;
        sqlite_is_without_rowid(&g, table)
    };
    let terms = resolve_order_terms(
        SqlDialect::Sqlite,
        None,
        false,
        &pk_cols,
        &meta.columns,
        without_rowid,
    );
    let ord_sql = build_order_by_sql(SqlDialect::Sqlite, &terms);
    let q_tbl = SqlDialect::Sqlite.qualify_table("main", table);

    let col_types_map: HashMap<String, String> = meta
        .columns
        .iter()
        .map(|c| (c.name.to_ascii_lowercase(), c.data_type.clone()))
        .collect();

    let fetch_page = |page_num: u64| {
        let conn = conn.clone();
        let sql = format!(
            "SELECT * FROM {}{} LIMIT {} OFFSET {}",
            q_tbl,
            ord_sql,
            lim,
            page_num * lim
        );
        let count_sql = format!("SELECT COUNT(*) FROM {}", q_tbl);
        async move {
            let mut res = sqlite_execute_query(&conn, &sql).await?;
            let g = conn.lock().await;
            if let Ok(cnt) = g.query_row(&count_sql, [], |r| r.get::<_, i64>(0)) {
                res.total_rows = Some(cnt.max(0) as u64);
            }
            Ok::<DbQueryResult, AppError>(res)
        }
    };

    if pairs.is_empty() {
        let data = fetch_page(0).await?;
        return Ok(DbLocateRowResult {
            found: false,
            page: 0,
            row_index_in_page: None,
            absolute_row_index: None,
            data,
        });
    }

    let select_sort_cols: String = terms
        .iter()
        .map(|t| {
            if t.is_rowid_fallback {
                "rowid".to_string()
            } else {
                quote_pg_ident(&t.column)
            }
        })
        .collect::<Vec<_>>()
        .join(", ");
    let mut where_parts = Vec::with_capacity(pairs.len());
    let mut where_params: Vec<rusqlite::types::Value> = Vec::new();
    for p in pairs {
        let col = quote_pg_ident(&p.column);
        if p.value.is_null() {
            where_parts.push(format!("{} IS NULL", col));
        } else {
            where_parts.push(format!("{} = ?", col));
            where_params.push(json_to_sqlite_param(&p.value));
        }
    }
    let find_sort_sql = format!(
        "SELECT {} FROM {} WHERE {}{} LIMIT 1",
        select_sort_cols,
        q_tbl,
        where_parts.join(" AND "),
        ord_sql
    );

    let target_sort_vals: Option<Vec<Value>> = {
        let g = conn.lock().await;
        let mut stmt = g
            .prepare(&find_sort_sql)
            .map_err(|e| AppError::Db(e.to_string()))?;
        let param_refs: Vec<&dyn rusqlite::ToSql> = where_params
            .iter()
            .map(|v| v as &dyn rusqlite::ToSql)
            .collect();
        let mut rows = stmt
            .query(param_refs.as_slice())
            .map_err(|e| AppError::Db(e.to_string()))?;
        if let Some(row) = rows.next().map_err(|e| AppError::Db(e.to_string()))? {
            let mut vals = Vec::with_capacity(terms.len());
            for i in 0..terms.len() {
                let v = match row.get_ref(i) {
                    Ok(rusqlite::types::ValueRef::Null) => Value::Null,
                    Ok(rusqlite::types::ValueRef::Integer(n)) => i64_to_json_safe(n),
                    Ok(rusqlite::types::ValueRef::Real(f)) => serde_json::json!(f),
                    Ok(rusqlite::types::ValueRef::Text(b)) => {
                        Value::String(String::from_utf8_lossy(b).to_string())
                    }
                    Ok(rusqlite::types::ValueRef::Blob(b)) => Value::String(format!(
                        "0x{}",
                        b.iter().map(|x| format!("{:02x}", x)).collect::<String>()
                    )),
                    Err(_) => Value::Null,
                };
                vals.push(v);
            }
            Some(vals)
        } else {
            None
        }
    };

    let Some(sort_vals) = target_sort_vals else {
        let data = fetch_page(0).await?;
        return Ok(DbLocateRowResult {
            found: false,
            page: 0,
            row_index_in_page: None,
            absolute_row_index: None,
            data,
        });
    };

    let col_types: Vec<Option<&str>> = terms
        .iter()
        .map(|t| {
            col_types_map
                .get(&t.column.to_ascii_lowercase())
                .map(String::as_str)
        })
        .collect();
    let (pred_sql, pred_binds) =
        build_preceding_predicate(SqlDialect::Sqlite, &terms, &sort_vals, &col_types);
    let count_before_sql = format!("SELECT COUNT(*) FROM {} WHERE {}", q_tbl, pred_sql);
    let before_count: u64 = {
        let g = conn.lock().await;
        let sqlite_binds: Vec<rusqlite::types::Value> = pred_binds
            .iter()
            .map(|(v, _)| json_to_sqlite_param(v))
            .collect();
        let refs: Vec<&dyn rusqlite::ToSql> = sqlite_binds
            .iter()
            .map(|v| v as &dyn rusqlite::ToSql)
            .collect();
        g.query_row(&count_before_sql, refs.as_slice(), |r| r.get::<_, i64>(0))
            .map(|v| v.max(0) as u64)
            .map_err(|e| AppError::Db(e.to_string()))?
    };

    let est_page = before_count / lim;
    let mut candidates = vec![est_page];
    if est_page > 0 {
        candidates.push(est_page - 1);
    }
    candidates.push(est_page + 1);

    let mut fallback_data: Option<DbQueryResult> = None;
    for cand in candidates {
        let data = fetch_page(cand).await?;
        if let Some(idx) = find_matching_row_in_page(&data, pairs, &col_types_map) {
            return Ok(DbLocateRowResult {
                found: true,
                page: cand,
                row_index_in_page: Some(idx),
                absolute_row_index: Some(cand * lim + idx as u64),
                data,
            });
        }
        if fallback_data.is_none() {
            fallback_data = Some(data);
        }
    }

    Ok(DbLocateRowResult {
        found: false,
        page: est_page,
        row_index_in_page: None,
        absolute_row_index: None,
        data: fallback_data.unwrap(),
    })
}

/// MySQL / MariaDB locator (identical 2-step parameterized algorithm)
pub async fn mysql_locate_row(
    pool: &MySqlPool,
    namespace: &str,
    table: &str,
    pairs: &[DbKeyMatchPair],
    page_size: u64,
) -> AppResult<DbLocateRowResult> {
    let lim = page_size.clamp(1, 2000);
    let meta = mysql_table_metadata(pool, namespace, table).await?;
    let pk_cols = extract_pk_columns(&meta.indexes, &meta.columns);
    let terms = resolve_order_terms(SqlDialect::Mysql, None, false, &pk_cols, &meta.columns, false);
    let ord_sql = build_order_by_sql(SqlDialect::Mysql, &terms);
    let q_tbl = SqlDialect::Mysql.qualify_table(namespace, table);
    let col_types_map: HashMap<String, String> = meta
        .columns
        .iter()
        .map(|c| (c.name.to_ascii_lowercase(), c.data_type.clone()))
        .collect();

    let fetch_page = |page_num: u64| {
        let sql = format!(
            "SELECT * FROM {}{} LIMIT {} OFFSET {}",
            q_tbl,
            ord_sql,
            lim,
            page_num * lim
        );
        let count_sql = format!("SELECT COUNT(*) FROM {}", q_tbl);
        async move {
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
            Ok::<DbQueryResult, AppError>(res)
        }
    };

    if pairs.is_empty() {
        let data = fetch_page(0).await?;
        return Ok(DbLocateRowResult {
            found: false,
            page: 0,
            row_index_in_page: None,
            absolute_row_index: None,
            data,
        });
    }

    let select_sort_cols: String = terms
        .iter()
        .map(|t| quote_mysql_ident(&t.column))
        .collect::<Vec<_>>()
        .join(", ");
    let mut where_parts = Vec::with_capacity(pairs.len());
    let mut where_binds: Vec<String> = Vec::new();
    for p in pairs {
        let col = quote_mysql_ident(&p.column);
        if p.value.is_null() {
            where_parts.push(format!("{} IS NULL", col));
        } else {
            where_parts.push(format!("{} = ?", col));
            where_binds.push(value_to_bind_string(&p.value));
        }
    }
    let find_sql = format!(
        "SELECT {} FROM {} WHERE {}{} LIMIT 1",
        select_sort_cols,
        q_tbl,
        where_parts.join(" AND "),
        ord_sql
    );
    let mut q = sqlx::query(sqlx::AssertSqlSafe(find_sql));
    for b in &where_binds {
        q = q.bind(b);
    }
    let found_row = q
        .fetch_optional(pool)
        .await
        .map_err(|e| AppError::Db(e.to_string()))?;
    let Some(row) = found_row else {
        let data = fetch_page(0).await?;
        return Ok(DbLocateRowResult {
            found: false,
            page: 0,
            row_index_in_page: None,
            absolute_row_index: None,
            data,
        });
    };

    let sort_vals: Vec<Value> = (0..terms.len())
        .map(|i| mysql_cell_to_json(&row, i))
        .collect();
    let col_types: Vec<Option<&str>> = terms
        .iter()
        .map(|t| {
            col_types_map
                .get(&t.column.to_ascii_lowercase())
                .map(String::as_str)
        })
        .collect();
    let (pred_sql, pred_binds) =
        build_preceding_predicate(SqlDialect::Mysql, &terms, &sort_vals, &col_types);
    let count_sql = format!("SELECT COUNT(*) FROM {} WHERE {}", q_tbl, pred_sql);
    let mut cq = sqlx::query(sqlx::AssertSqlSafe(count_sql));
    for (v, _) in &pred_binds {
        cq = cq.bind(value_to_bind_string(v));
    }
    let cnt_row = cq
        .fetch_one(pool)
        .await
        .map_err(|e| AppError::Db(e.to_string()))?;
    let before_count = cnt_row
        .try_get::<i64, _>(0)
        .ok()
        .map(|v| v.max(0) as u64)
        .or_else(|| cnt_row.try_get::<u64, _>(0).ok())
        .unwrap_or(0);

    let est_page = before_count / lim;
    let mut candidates = vec![est_page];
    if est_page > 0 {
        candidates.push(est_page - 1);
    }
    candidates.push(est_page + 1);

    let mut fallback_data: Option<DbQueryResult> = None;
    for cand in candidates {
        let data = fetch_page(cand).await?;
        if let Some(idx) = find_matching_row_in_page(&data, pairs, &col_types_map) {
            return Ok(DbLocateRowResult {
                found: true,
                page: cand,
                row_index_in_page: Some(idx),
                absolute_row_index: Some(cand * lim + idx as u64),
                data,
            });
        }
        if fallback_data.is_none() {
            fallback_data = Some(data);
        }
    }
    Ok(DbLocateRowResult {
        found: false,
        page: est_page,
        row_index_in_page: None,
        absolute_row_index: None,
        data: fallback_data.unwrap(),
    })
}

/// PostgreSQL locator (parameterized with explicit `::$type` casts for strict typing)
pub async fn pg_locate_row(
    pool: &PgPool,
    namespace: &str,
    table: &str,
    pairs: &[DbKeyMatchPair],
    page_size: u64,
) -> AppResult<DbLocateRowResult> {
    let lim = page_size.clamp(1, 2000);
    let meta = pg_table_metadata(pool, namespace, table).await?;
    let pk_cols = extract_pk_columns(&meta.indexes, &meta.columns);
    let terms = resolve_order_terms(
        SqlDialect::Postgres,
        None,
        false,
        &pk_cols,
        &meta.columns,
        false,
    );
    let ord_sql = build_order_by_sql(SqlDialect::Postgres, &terms);
    let q_tbl = SqlDialect::Postgres.qualify_table(namespace, table);
    let col_types_map: HashMap<String, String> = meta
        .columns
        .iter()
        .map(|c| (c.name.to_ascii_lowercase(), c.data_type.clone()))
        .collect();

    let fetch_page = |page_num: u64| {
        let sql = format!(
            "SELECT * FROM {}{} LIMIT {} OFFSET {}",
            q_tbl,
            ord_sql,
            lim,
            page_num * lim
        );
        let count_sql = format!("SELECT COUNT(*) FROM {}", q_tbl);
        async move {
            let mut res = pg_execute_query(pool, Some(namespace), &sql).await?;
            if let Ok(row) = sqlx::query(sqlx::AssertSqlSafe(count_sql)).fetch_one(pool).await {
                res.total_rows = row.try_get::<i64, _>(0).ok().map(|v| v.max(0) as u64);
            }
            Ok::<DbQueryResult, AppError>(res)
        }
    };

    if pairs.is_empty() {
        let data = fetch_page(0).await?;
        return Ok(DbLocateRowResult {
            found: false,
            page: 0,
            row_index_in_page: None,
            absolute_row_index: None,
            data,
        });
    }

    let select_sort_cols: String = terms
        .iter()
        .map(|t| quote_pg_ident(&t.column))
        .collect::<Vec<_>>()
        .join(", ");
    let mut where_parts = Vec::with_capacity(pairs.len());
    let mut where_binds: Vec<String> = Vec::new();
    for p in pairs {
        let col = quote_pg_ident(&p.column);
        if p.value.is_null() {
            where_parts.push(format!("{} IS NULL", col));
        } else {
            where_binds.push(value_to_bind_string(&p.value));
            let idx = where_binds.len();
            let cast = col_types_map
                .get(&p.column.to_ascii_lowercase())
                .and_then(|dt| pg_cast_suffix(dt));
            let ph = match cast {
                Some(c) => format!("${}::{}", idx, c),
                None => format!("${}", idx),
            };
            where_parts.push(format!("{} = {}", col, ph));
        }
    }
    let find_sql = format!(
        "SELECT {} FROM {} WHERE {}{} LIMIT 1",
        select_sort_cols,
        q_tbl,
        where_parts.join(" AND "),
        ord_sql
    );
    let mut q = sqlx::query(sqlx::AssertSqlSafe(find_sql));
    for b in &where_binds {
        q = q.bind(b);
    }
    let found_row = q
        .fetch_optional(pool)
        .await
        .map_err(|e| AppError::Db(e.to_string()))?;
    let Some(row) = found_row else {
        let data = fetch_page(0).await?;
        return Ok(DbLocateRowResult {
            found: false,
            page: 0,
            row_index_in_page: None,
            absolute_row_index: None,
            data,
        });
    };

    let sort_vals: Vec<Value> = (0..terms.len()).map(|i| pg_cell_to_json(&row, i)).collect();
    let col_types: Vec<Option<&str>> = terms
        .iter()
        .map(|t| {
            col_types_map
                .get(&t.column.to_ascii_lowercase())
                .map(String::as_str)
        })
        .collect();
    let (pred_sql, pred_binds) =
        build_preceding_predicate(SqlDialect::Postgres, &terms, &sort_vals, &col_types);
    let count_sql = format!("SELECT COUNT(*) FROM {} WHERE {}", q_tbl, pred_sql);
    let mut cq = sqlx::query(sqlx::AssertSqlSafe(count_sql));
    for (v, _) in &pred_binds {
        cq = cq.bind(value_to_bind_string(v));
    }
    let cnt_row = cq
        .fetch_one(pool)
        .await
        .map_err(|e| AppError::Db(e.to_string()))?;
    let before_count = cnt_row.try_get::<i64, _>(0).unwrap_or(0).max(0) as u64;

    let est_page = before_count / lim;
    let mut candidates = vec![est_page];
    if est_page > 0 {
        candidates.push(est_page - 1);
    }
    candidates.push(est_page + 1);

    let mut fallback_data: Option<DbQueryResult> = None;
    for cand in candidates {
        let data = fetch_page(cand).await?;
        if let Some(idx) = find_matching_row_in_page(&data, pairs, &col_types_map) {
            return Ok(DbLocateRowResult {
                found: true,
                page: cand,
                row_index_in_page: Some(idx),
                absolute_row_index: Some(cand * lim + idx as u64),
                data,
            });
        }
        if fallback_data.is_none() {
            fallback_data = Some(data);
        }
    }
    Ok(DbLocateRowResult {
        found: false,
        page: est_page,
        row_index_in_page: None,
        absolute_row_index: None,
        data: fallback_data.unwrap(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;
    use serde_json::json;

    fn setup_mem_db() -> Arc<Mutex<Connection>> {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "PRAGMA foreign_keys = ON;
             CREATE TABLE users (
                 id INTEGER PRIMARY KEY,
                 email TEXT UNIQUE
             );
             CREATE TABLE accounts (
                 tenant_id INTEGER NOT NULL,
                 account_code TEXT NOT NULL,
                 label TEXT,
                 PRIMARY KEY (tenant_id, account_code)
             );
             CREATE TABLE orders (
                 id INTEGER PRIMARY KEY,
                 tenant_id INTEGER NOT NULL,
                 account_code TEXT NOT NULL,
                 FOREIGN KEY (tenant_id, account_code) REFERENCES accounts
             );
             CREATE TABLE events (
                 snowflake_id INTEGER PRIMARY KEY,
                 name TEXT NOT NULL
             );
             CREATE TABLE nullable_items (
                 code TEXT,
                 seq INTEGER
             );",
        )
        .unwrap();

        for i in 1..=25i64 {
            let email = if i <= 5 {
                None
            } else {
                Some(format!("u{:03}@example.com", 100 - i))
            };
            conn.execute(
                "INSERT INTO users (id, email) VALUES (?1, ?2)",
                rusqlite::params![i, email],
            )
            .unwrap();
        }

        for t in 1..=3i64 {
            for a in 1..=10i64 {
                conn.execute(
                    "INSERT INTO accounts (tenant_id, account_code, label) VALUES (?1, ?2, ?3)",
                    rusqlite::params![t, format!("ACC-{:02}", a), format!("T{}-A{}", t, a)],
                )
                .unwrap();
            }
        }

        for offset in 0..12i64 {
            let id = 9_007_199_254_740_990i64 + offset;
            conn.execute(
                "INSERT INTO events (snowflake_id, name) VALUES (?1, ?2)",
                rusqlite::params![id, format!("ev-{}", offset)],
            )
            .unwrap();
        }

        for i in 1..=10i64 {
            let code = if i % 2 == 0 {
                None
            } else {
                Some(format!("C{:02}", i))
            };
            conn.execute(
                "INSERT INTO nullable_items (code, seq) VALUES (?1, ?2)",
                rusqlite::params![code, i],
            )
            .unwrap();
        }

        Arc::new(Mutex::new(conn))
    }

    #[tokio::test]
    async fn locates_non_pk_unique_column_consistently_with_pk_order_and_nulls() {
        let db = setup_mem_db();
        let res = sqlite_locate_row(
            &db,
            "users",
            &[DbKeyMatchPair {
                column: "email".into(),
                value: json!("u078@example.com"),
            }],
            5,
        )
        .await
        .unwrap();

        assert!(res.found);
        assert_eq!(res.page, 4);
        assert_eq!(res.row_index_in_page, Some(1));
        assert_eq!(res.absolute_row_index, Some(21));
        assert_eq!(res.data.rows[1][0], json!(22));
    }

    #[tokio::test]
    async fn locates_composite_pk_and_resolves_sqlite_implicit_fk() {
        let db = setup_mem_db();
        let meta = sqlite_table_metadata(&db, "orders").await.unwrap();
        assert_eq!(meta.foreign_keys.len(), 2);
        assert_eq!(meta.foreign_keys[0].column, "tenant_id");
        assert_eq!(meta.foreign_keys[0].ref_column, "tenant_id");
        assert_eq!(meta.foreign_keys[0].ordinal_position, 1);
        assert_eq!(meta.foreign_keys[1].column, "account_code");
        assert_eq!(meta.foreign_keys[1].ref_column, "account_code");
        assert_eq!(meta.foreign_keys[1].ordinal_position, 2);

        let res = sqlite_locate_row(
            &db,
            "accounts",
            &[
                DbKeyMatchPair {
                    column: "tenant_id".into(),
                    value: json!(2),
                },
                DbKeyMatchPair {
                    column: "account_code".into(),
                    value: json!("ACC-07"),
                },
            ],
            7,
        )
        .await
        .unwrap();

        assert!(res.found);
        assert_eq!(res.page, 2);
        assert_eq!(res.row_index_in_page, Some(2));
        assert_eq!(res.data.rows[2][2], json!("T2-A7"));
    }

    #[tokio::test]
    async fn locates_unsafe_64bit_integer_without_precision_loss() {
        let db = setup_mem_db();
        let res = sqlite_locate_row(
            &db,
            "events",
            &[DbKeyMatchPair {
                column: "snowflake_id".into(),
                value: json!("9007199254740993"),
            }],
            2,
        )
        .await
        .unwrap();

        assert!(res.found);
        assert_eq!(res.page, 1);
        assert_eq!(res.row_index_in_page, Some(1));
        assert_eq!(res.data.rows[1][0], json!("9007199254740993"));
        assert_eq!(res.data.rows[1][1], json!("ev-3"));
    }

    #[tokio::test]
    async fn locates_row_in_pkless_table_via_rowid_fallback() {
        let db = setup_mem_db();
        let res = sqlite_locate_row(
            &db,
            "nullable_items",
            &[DbKeyMatchPair {
                column: "code".into(),
                value: json!("C09"),
            }],
            3,
        )
        .await
        .unwrap();

        assert!(res.found);
        assert_eq!(res.page, 2);
        assert_eq!(res.row_index_in_page, Some(2));
        assert_eq!(res.data.rows[2][1], json!(9));
    }

    #[test]
    fn builds_pg_composite_preceding_predicate_with_typed_casts() {
        let terms = vec![
            OrderTerm {
                column: "tenant_id".into(),
                desc: false,
                is_rowid_fallback: false,
            },
            OrderTerm {
                column: "user_uuid".into(),
                desc: false,
                is_rowid_fallback: false,
            },
        ];
        let (sql, binds) = build_preceding_predicate(
            SqlDialect::Postgres,
            &terms,
            &[json!(42), json!("550e8400-e29b-41d4-a716-446655440000")],
            &[Some("bigint"), Some("uuid")],
        );
        assert!(sql.contains("\"tenant_id\" < $1::int8"));
        assert!(sql.contains(
            "\"tenant_id\" = $2::int8 AND (\"user_uuid\" IS NOT NULL AND \"user_uuid\" < $3::uuid)"
        ));
        assert_eq!(binds.len(), 3);
    }

    #[test]
    fn json_value_matching_rejects_precision_loss_and_leading_zero_confusion() {
        assert!(!json_values_match(
            &json!("9007199254740992"),
            &json!("9007199254740993"),
            Some("bigint")
        ));
        assert!(json_values_match(
            &json!("9007199254740993"),
            &json!("9007199254740993"),
            Some("bigint")
        ));
        assert!(!json_values_match(
            &json!("00123"),
            &json!("123"),
            Some("varchar")
        ));
        assert!(!json_values_match(&json!("00123"), &json!(123), Some("varchar")));
        assert!(!json_values_match(&json!(""), &json!(0), None));
        assert!(json_values_match(
            &json!("12.30"),
            &json!("12.3"),
            Some("decimal(10,2)")
        ));
        assert!(json_values_match(
            &json!("550E8400-E29B-41D4-A716-446655440000"),
            &json!("550e8400-e29b-41d4-a716-446655440000"),
            Some("uuid")
        ));
    }
}
