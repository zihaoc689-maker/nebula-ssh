use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use std::time::Instant;

use futures_util::TryStreamExt;
use mongodb::bson::{self, doc, Document};
use mongodb::options::FindOptions;
use serde_json::Value;
use sqlx::{Column, Executor, MySqlPool, PgPool, Row, TypeInfo, ValueRef};
use tokio::sync::Mutex;

use crate::db::nosql_drivers::redis_value_to_json;
use crate::db::sql_drivers::{
    mysql_describe_object, mysql_execute_query, mysql_execute_query_on_conn, mysql_list_objects,
    pg_describe_object, pg_execute_query, pg_execute_query_on_conn, pg_list_objects,
    quote_mysql_ident, quote_mysql_str, quote_pg_ident, sqlite_describe_object,
    sqlite_execute_query, sqlite_list_objects,
};
use crate::error::{AppError, AppResult};
use crate::models::{
    DbColumnInfo, DbDumpResult, DbDumpTableStat, DbErDiagram, DbErTableNode, DbForeignKeyInfo,
    DbIndexInfo, DbQueryResult, DbRoutineItem, DbSearchHit, DbTableMetadata, MongoIndexInfo,
};

fn mysql_str(r: &sqlx::mysql::MySqlRow, idx: usize) -> String {
    if let Ok(s) = r.try_get::<String, _>(idx) {
        return s;
    }
    if let Ok(opt) = r.try_get::<Option<String>, _>(idx) {
        return opt.unwrap_or_default();
    }
    if let Ok(bytes) = r.try_get::<Vec<u8>, _>(idx) {
        return String::from_utf8_lossy(&bytes).to_string();
    }
    if let Ok(Some(bytes)) = r.try_get::<Option<Vec<u8>>, _>(idx) {
        return String::from_utf8_lossy(&bytes).to_string();
    }
    String::new()
}

fn mysql_opt_str(r: &sqlx::mysql::MySqlRow, idx: usize) -> Option<String> {
    if let Ok(opt) = r.try_get::<Option<String>, _>(idx) {
        return opt.filter(|s| !s.is_empty());
    }
    if let Ok(opt) = r.try_get::<Option<Vec<u8>>, _>(idx) {
        return opt
            .map(|b| String::from_utf8_lossy(&b).to_string())
            .filter(|s| !s.is_empty());
    }
    None
}

// ==================== Table Metadata (Columns + Indexes + Foreign Keys) ====================

pub async fn mysql_table_metadata(
    pool: &MySqlPool,
    namespace: &str,
    table: &str,
) -> AppResult<DbTableMetadata> {
    let columns = mysql_describe_object(pool, namespace, table).await?;

    // Indexes (text protocol COM_QUERY for full compatibility with MySQL, MariaDB, Doris, StarRocks, TiDB)
    let idx_sql = format!(
        "SELECT CAST(INDEX_NAME AS CHAR), CAST(COLUMN_NAME AS CHAR), NON_UNIQUE, \
                CAST(INDEX_TYPE AS CHAR), SEQ_IN_INDEX \
         FROM information_schema.STATISTICS \
         WHERE TABLE_SCHEMA = {} AND TABLE_NAME = {} \
         ORDER BY INDEX_NAME, SEQ_IN_INDEX",
        quote_mysql_str(namespace),
        quote_mysql_str(table)
    );
    let idx_rows = sqlx::raw_sql(sqlx::AssertSqlSafe(idx_sql))
        .fetch_all(pool)
        .await
        .unwrap_or_default();

    let mut idx_map: BTreeMap<String, DbIndexInfo> = BTreeMap::new();
    for r in idx_rows {
        let name = mysql_str(&r, 0);
        let col = mysql_str(&r, 1);
        let non_unique: i64 = r
            .try_get::<i64, _>(2)
            .or_else(|_| r.try_get::<u64, _>(2).map(|v| v as i64))
            .unwrap_or(1);
        let index_type = mysql_opt_str(&r, 3);
        let entry = idx_map.entry(name.clone()).or_insert_with(|| DbIndexInfo {
            primary: name.eq_ignore_ascii_case("PRIMARY"),
            unique: non_unique == 0,
            name,
            columns: Vec::new(),
            index_type,
        });
        if !col.is_empty() {
            entry.columns.push(col);
        }
    }

    // Foreign Keys
    let fk_sql = format!(
        "SELECT CAST(kcu.CONSTRAINT_NAME AS CHAR), CAST(kcu.TABLE_NAME AS CHAR), \
                CAST(kcu.COLUMN_NAME AS CHAR), CAST(kcu.REFERENCED_TABLE_SCHEMA AS CHAR), \
                CAST(kcu.REFERENCED_TABLE_NAME AS CHAR), CAST(kcu.REFERENCED_COLUMN_NAME AS CHAR), \
                CAST(kcu.ORDINAL_POSITION AS UNSIGNED), \
                CAST(rc.DELETE_RULE AS CHAR), CAST(rc.UPDATE_RULE AS CHAR) \
         FROM information_schema.KEY_COLUMN_USAGE kcu \
         LEFT JOIN information_schema.REFERENTIAL_CONSTRAINTS rc \
           ON rc.CONSTRAINT_SCHEMA = kcu.CONSTRAINT_SCHEMA \
          AND rc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME \
          AND rc.TABLE_NAME = kcu.TABLE_NAME \
         WHERE kcu.TABLE_SCHEMA = {} AND kcu.TABLE_NAME = {} \
           AND kcu.REFERENCED_TABLE_NAME IS NOT NULL \
         ORDER BY kcu.CONSTRAINT_NAME, kcu.ORDINAL_POSITION",
        quote_mysql_str(namespace),
        quote_mysql_str(table)
    );
    let fk_rows = sqlx::raw_sql(sqlx::AssertSqlSafe(fk_sql))
        .fetch_all(pool)
        .await
        .unwrap_or_default();

    let foreign_keys = fk_rows
        .into_iter()
        .map(|r| DbForeignKeyInfo {
            name: mysql_str(&r, 0),
            table: mysql_str(&r, 1),
            column: mysql_str(&r, 2),
            ref_schema: mysql_opt_str(&r, 3),
            ref_table: mysql_str(&r, 4),
            ref_column: mysql_str(&r, 5),
            ordinal_position: r
                .try_get::<u64, _>(6)
                .or_else(|_| r.try_get::<i64, _>(6).map(|v| v.max(1) as u64))
                .unwrap_or(1) as u32,
            on_delete: mysql_opt_str(&r, 7),
            on_update: mysql_opt_str(&r, 8),
        })
        .collect();

    Ok(DbTableMetadata {
        columns,
        indexes: idx_map.into_values().collect(),
        foreign_keys,
    })
}

pub async fn pg_table_metadata(
    pool: &PgPool,
    namespace: &str,
    table: &str,
) -> AppResult<DbTableMetadata> {
    let columns = pg_describe_object(pool, namespace, table).await?;

    let idx_rows = sqlx::query(
        "SELECT i.relname AS index_name, a.attname AS col_name, ix.indisunique, ix.indisprimary, \
                am.amname AS idx_type, k.ord \
         FROM pg_class t \
         JOIN pg_namespace n ON n.oid = t.relnamespace \
         JOIN pg_index ix ON t.oid = ix.indrelid \
         JOIN pg_class i ON i.oid = ix.indexrelid \
         JOIN pg_am am ON am.oid = i.relam \
         JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY AS k(attnum, ord) ON true \
         JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum \
         WHERE n.nspname = $1 AND t.relname = $2 \
         ORDER BY i.relname, k.ord",
    )
    .bind(namespace)
    .bind(table)
    .fetch_all(pool)
    .await
    .unwrap_or_default();

    let mut idx_map: BTreeMap<String, DbIndexInfo> = BTreeMap::new();
    for r in idx_rows {
        let name: String = r.try_get(0).unwrap_or_default();
        let col: String = r.try_get(1).unwrap_or_default();
        let unique: bool = r.try_get(2).unwrap_or(false);
        let primary: bool = r.try_get(3).unwrap_or(false);
        let idx_type: Option<String> = r.try_get(4).ok();
        let entry = idx_map.entry(name.clone()).or_insert_with(|| DbIndexInfo {
            name,
            columns: Vec::new(),
            unique,
            primary,
            index_type: idx_type,
        });
        if !col.is_empty() && !entry.columns.contains(&col) {
            entry.columns.push(col);
        }
    }

    // Use pg_constraint + unnest(conkey, confkey) WITH ORDINALITY to preserve
    // exact composite key pairing AND cross-schema referenced table namespaces.
    let fk_rows = sqlx::query(
        "SELECT c.conname::text, t.relname::text, la.attname::text, \
                fn.nspname::text AS ref_schema, ft.relname::text AS ref_table, \
                fa.attname::text AS ref_column, cols.ord::int4, \
                CASE c.confdeltype \
                  WHEN 'a' THEN 'NO ACTION' WHEN 'r' THEN 'RESTRICT' \
                  WHEN 'c' THEN 'CASCADE' WHEN 'n' THEN 'SET NULL' WHEN 'd' THEN 'SET DEFAULT' \
                END AS delete_rule, \
                CASE c.confupdtype \
                  WHEN 'a' THEN 'NO ACTION' WHEN 'r' THEN 'RESTRICT' \
                  WHEN 'c' THEN 'CASCADE' WHEN 'n' THEN 'SET NULL' WHEN 'd' THEN 'SET DEFAULT' \
                END AS update_rule \
         FROM pg_constraint c \
         JOIN pg_class t ON t.oid = c.conrelid \
         JOIN pg_namespace n ON n.oid = t.relnamespace \
         JOIN pg_class ft ON ft.oid = c.confrelid \
         JOIN pg_namespace fn ON fn.oid = ft.relnamespace \
         JOIN LATERAL unnest(c.conkey, c.confkey) WITH ORDINALITY AS cols(lnum, fnum, ord) ON true \
         JOIN pg_attribute la ON la.attrelid = t.oid AND la.attnum = cols.lnum \
         JOIN pg_attribute fa ON fa.attrelid = ft.oid AND fa.attnum = cols.fnum \
         WHERE c.contype = 'f' AND n.nspname = $1 AND t.relname = $2 \
         ORDER BY c.conname, cols.ord",
    )
    .bind(namespace)
    .bind(table)
    .fetch_all(pool)
    .await
    .unwrap_or_default();

    let foreign_keys = fk_rows
        .into_iter()
        .map(|r| DbForeignKeyInfo {
            name: r.try_get(0).unwrap_or_default(),
            table: r.try_get(1).unwrap_or_default(),
            column: r.try_get(2).unwrap_or_default(),
            ref_schema: r.try_get::<String, _>(3).ok().filter(|s| !s.is_empty()),
            ref_table: r.try_get(4).unwrap_or_default(),
            ref_column: r.try_get(5).unwrap_or_default(),
            ordinal_position: r.try_get::<i32, _>(6).unwrap_or(1).max(1) as u32,
            on_delete: r.try_get(7).ok(),
            on_update: r.try_get(8).ok(),
        })
        .collect();

    Ok(DbTableMetadata {
        columns,
        indexes: idx_map.into_values().collect(),
        foreign_keys,
    })
}

pub async fn sqlite_table_metadata(
    conn: &Arc<Mutex<rusqlite::Connection>>,
    table: &str,
) -> AppResult<DbTableMetadata> {
    let columns = sqlite_describe_object(conn, table).await?;
    let c = conn.lock().await;
    let q_tbl = quote_pg_ident(table);

    // Indexes via PRAGMA index_list + PRAGMA index_info
    let mut indexes = Vec::new();
    let idx_list_sql = format!("PRAGMA index_list({})", q_tbl);
    if let Ok(mut stmt) = c.prepare(&idx_list_sql) {
        let rows: Vec<(String, i64, String)> = stmt
            .query_map([], |r| Ok((r.get(1)?, r.get(2)?, r.get(3)?)))
            .ok()
            .map(|it| it.filter_map(Result::ok).collect())
            .unwrap_or_default();
        for (name, unique_i, origin) in rows {
            let mut cols = Vec::new();
            let info_sql = format!("PRAGMA index_info({})", quote_pg_ident(&name));
            if let Ok(mut istmt) = c.prepare(&info_sql) {
                if let Ok(mapped) = istmt.query_map([], |r| r.get::<_, String>(2)) {
                    for col in mapped.flatten() {
                        cols.push(col);
                    }
                }
            }
            indexes.push(DbIndexInfo {
                name,
                columns: cols,
                unique: unique_i != 0,
                primary: origin == "pk",
                index_type: Some("BTREE".into()),
            });
        }
    }

    // Foreign keys via PRAGMA foreign_key_list
    let mut foreign_keys = Vec::new();
    let fk_sql = format!("PRAGMA foreign_key_list({})", q_tbl);
    if let Ok(mut stmt) = c.prepare(&fk_sql) {
        let raw_fks: Vec<(i64, i64, String, String, Option<String>, String, String)> = stmt
            .query_map([], |r| {
                let id: i64 = r.get(0)?;
                let seq: i64 = r.get(1)?;
                let ref_table: String = r.get(2)?;
                let from_col: String = r.get(3)?;
                let to_col: Option<String> = r.get(4)?;
                let on_update: String = r.get(5)?;
                let on_delete: String = r.get(6)?;
                Ok((id, seq, ref_table, from_col, to_col, on_update, on_delete))
            })
            .ok()
            .map(|it| it.filter_map(Result::ok).collect())
            .unwrap_or_default();

        // Resolve implicit `REFERENCES parent` (where PRAGMA `to` column is NULL) using parent PK ordinal order
        let mut parent_pk_cache: HashMap<String, Vec<String>> = HashMap::new();
        for (id, seq, ref_table, from_col, to_col_opt, on_update, on_delete) in raw_fks {
            let ref_column = match to_col_opt.filter(|s| !s.is_empty()) {
                Some(col) => col,
                None => {
                    let pks = parent_pk_cache.entry(ref_table.clone()).or_insert_with(|| {
                        let p_sql = format!("PRAGMA table_info({})", quote_pg_ident(&ref_table));
                        let mut pk_cols: Vec<(i64, String)> = c
                            .prepare(&p_sql)
                            .ok()
                            .and_then(|mut s| {
                                s.query_map([], |r| Ok((r.get::<_, i64>(5)?, r.get::<_, String>(1)?)))
                                    .ok()
                                    .map(|it| {
                                        it.filter_map(Result::ok)
                                            .filter(|(pk, _)| *pk > 0)
                                            .collect()
                                    })
                            })
                            .unwrap_or_default();
                        pk_cols.sort_by_key(|(ord, _)| *ord);
                        pk_cols.into_iter().map(|(_, name)| name).collect()
                    });
                    match pks.get(seq.max(0) as usize) {
                        Some(col) => col.clone(),
                        None => continue,
                    }
                }
            };
            foreign_keys.push(DbForeignKeyInfo {
                name: format!("fk_{}_{}", table, id),
                table: table.to_string(),
                column: from_col,
                ref_schema: Some("main".to_string()),
                ref_table,
                ref_column,
                ordinal_position: (seq.max(0) + 1) as u32,
                on_delete: Some(on_delete),
                on_update: Some(on_update),
            });
        }
    }

    Ok(DbTableMetadata {
        columns,
        indexes,
        foreign_keys,
    })
}

// ==================== ER Diagram ====================

pub async fn mysql_er_diagram(pool: &MySqlPool, namespace: &str) -> AppResult<DbErDiagram> {
    let col_sql = format!(
        "SELECT CAST(TABLE_NAME AS CHAR), CAST(COLUMN_NAME AS CHAR), CAST(COLUMN_TYPE AS CHAR), \
                CAST(IS_NULLABLE AS CHAR), CAST(COLUMN_KEY AS CHAR), CAST(COLUMN_DEFAULT AS CHAR), \
                CAST(EXTRA AS CHAR) \
         FROM information_schema.COLUMNS \
         WHERE TABLE_SCHEMA = {} \
         ORDER BY TABLE_NAME, ORDINAL_POSITION",
        quote_mysql_str(namespace)
    );
    let col_rows = sqlx::raw_sql(sqlx::AssertSqlSafe(col_sql))
        .fetch_all(pool)
        .await
        .map_err(|e| AppError::Db(e.to_string()))?;

    let mut tbl_map: BTreeMap<String, Vec<DbColumnInfo>> = BTreeMap::new();
    for r in col_rows {
        let tname = mysql_str(&r, 0);
        let key_str = mysql_str(&r, 4);
        let extra = mysql_str(&r, 6);
        tbl_map.entry(tname).or_default().push(DbColumnInfo {
            name: mysql_str(&r, 1),
            data_type: mysql_str(&r, 2),
            nullable: mysql_str(&r, 3).eq_ignore_ascii_case("YES"),
            key_kind: (!key_str.is_empty()).then_some(key_str),
            default_value: mysql_opt_str(&r, 5),
            extra: (!extra.is_empty()).then_some(extra),
        });
    }

    let fk_sql = format!(
        "SELECT CAST(CONSTRAINT_NAME AS CHAR), CAST(TABLE_NAME AS CHAR), CAST(COLUMN_NAME AS CHAR), \
                CAST(REFERENCED_TABLE_SCHEMA AS CHAR), CAST(REFERENCED_TABLE_NAME AS CHAR), \
                CAST(REFERENCED_COLUMN_NAME AS CHAR), CAST(ORDINAL_POSITION AS UNSIGNED) \
         FROM information_schema.KEY_COLUMN_USAGE \
         WHERE TABLE_SCHEMA = {} AND REFERENCED_TABLE_NAME IS NOT NULL \
         ORDER BY CONSTRAINT_NAME, ORDINAL_POSITION",
        quote_mysql_str(namespace)
    );
    let fk_rows = sqlx::raw_sql(sqlx::AssertSqlSafe(fk_sql))
        .fetch_all(pool)
        .await
        .unwrap_or_default();

    let relations = fk_rows
        .into_iter()
        .map(|r| DbForeignKeyInfo {
            name: mysql_str(&r, 0),
            table: mysql_str(&r, 1),
            column: mysql_str(&r, 2),
            ref_schema: mysql_opt_str(&r, 3),
            ref_table: mysql_str(&r, 4),
            ref_column: mysql_str(&r, 5),
            ordinal_position: r
                .try_get::<u64, _>(6)
                .or_else(|_| r.try_get::<i64, _>(6).map(|v| v.max(1) as u64))
                .unwrap_or(1) as u32,
            on_delete: None,
            on_update: None,
        })
        .collect();

    Ok(DbErDiagram {
        tables: tbl_map
            .into_iter()
            .map(|(name, columns)| DbErTableNode { name, columns })
            .collect(),
        relations,
    })
}

pub async fn pg_er_diagram(pool: &PgPool, namespace: &str) -> AppResult<DbErDiagram> {
    let objs = pg_list_objects(pool, namespace).await?;
    let mut tables = Vec::new();
    let mut relations = Vec::new();
    for o in objs.into_iter().filter(|x| x.kind == "table").take(60) {
        let meta = pg_table_metadata(pool, namespace, &o.name).await?;
        tables.push(DbErTableNode {
            name: o.name,
            columns: meta.columns,
        });
        relations.extend(meta.foreign_keys);
    }
    Ok(DbErDiagram { tables, relations })
}

pub async fn sqlite_er_diagram(
    conn: &Arc<Mutex<rusqlite::Connection>>,
) -> AppResult<DbErDiagram> {
    let objs = sqlite_list_objects(conn).await?;
    let mut tables = Vec::new();
    let mut relations = Vec::new();
    for o in objs.into_iter().filter(|x| x.kind == "table").take(60) {
        let meta = sqlite_table_metadata(conn, &o.name).await?;
        tables.push(DbErTableNode {
            name: o.name,
            columns: meta.columns,
        });
        relations.extend(meta.foreign_keys);
    }
    Ok(DbErDiagram { tables, relations })
}

// ==================== Routines / Views / Triggers ====================

pub async fn mysql_list_routines(
    pool: &MySqlPool,
    namespace: &str,
) -> AppResult<Vec<DbRoutineItem>> {
    let mut out = Vec::new();

    let rtn_sql = format!(
        "SELECT CAST(ROUTINE_NAME AS CHAR), CAST(ROUTINE_TYPE AS CHAR) \
         FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = {} ORDER BY ROUTINE_NAME",
        quote_mysql_str(namespace)
    );
    if let Ok(rows) = sqlx::raw_sql(sqlx::AssertSqlSafe(rtn_sql)).fetch_all(pool).await {
        for r in rows {
            let name = mysql_str(&r, 0);
            let kind = mysql_str(&r, 1).to_ascii_lowercase();
            out.push(DbRoutineItem {
                name,
                kind: if kind == "function" {
                    "function".into()
                } else {
                    "procedure".into()
                },
                definition: None,
            });
        }
    }

    let trig_sql = format!(
        "SELECT CAST(TRIGGER_NAME AS CHAR) FROM information_schema.TRIGGERS \
         WHERE TRIGGER_SCHEMA = {} ORDER BY TRIGGER_NAME",
        quote_mysql_str(namespace)
    );
    if let Ok(rows) = sqlx::raw_sql(sqlx::AssertSqlSafe(trig_sql)).fetch_all(pool).await {
        for r in rows {
            out.push(DbRoutineItem {
                name: mysql_str(&r, 0),
                kind: "trigger".into(),
                definition: None,
            });
        }
    }

    Ok(out)
}

pub async fn mysql_routine_definition(
    pool: &MySqlPool,
    namespace: &str,
    name: &str,
    kind: &str,
) -> AppResult<String> {
    let q_ns = quote_mysql_ident(namespace);
    let q_name = quote_mysql_ident(name);
    let sql = match kind {
        "view" => format!("SHOW CREATE VIEW {}.{}", q_ns, q_name),
        "function" => format!("SHOW CREATE FUNCTION {}.{}", q_ns, q_name),
        "procedure" => format!("SHOW CREATE PROCEDURE {}.{}", q_ns, q_name),
        "trigger" => format!("SHOW CREATE TRIGGER {}.{}", q_ns, q_name),
        _ => format!("SHOW CREATE TABLE {}.{}", q_ns, q_name),
    };
    let res = mysql_execute_query(pool, Some(namespace), &sql).await?;
    // For SHOW CREATE PROCEDURE/FUNCTION/TRIGGER definition is usually col 2; VIEW/TABLE is col 1
    let row = res.rows.first().ok_or_else(|| AppError::NotFound(name.into()))?;
    for idx in [2usize, 1, 0] {
        if let Some(s) = row.get(idx).and_then(|v| v.as_str()) {
            if s.to_ascii_uppercase().contains("CREATE") || s.len() > 24 {
                return Ok(s.to_string());
            }
        }
    }
    Ok(row
        .get(1)
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string())
}

pub async fn pg_list_routines(pool: &PgPool, namespace: &str) -> AppResult<Vec<DbRoutineItem>> {
    let mut out = Vec::new();
    if let Ok(rows) = sqlx::query(
        "SELECT p.proname, p.prokind::text \
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace \
         WHERE n.nspname = $1 ORDER BY p.proname LIMIT 200",
    )
    .bind(namespace)
    .fetch_all(pool)
    .await
    {
        for r in rows {
            let name: String = r.try_get(0).unwrap_or_default();
            let k: String = r.try_get(1).unwrap_or_default();
            out.push(DbRoutineItem {
                name,
                kind: if k == "p" {
                    "procedure".into()
                } else {
                    "function".into()
                },
                definition: None,
            });
        }
    }
    if let Ok(rows) = sqlx::query(
        "SELECT trigger_name FROM information_schema.triggers \
         WHERE trigger_schema = $1 ORDER BY trigger_name LIMIT 200",
    )
    .bind(namespace)
    .fetch_all(pool)
    .await
    {
        for r in rows {
            let name: String = r.try_get(0).unwrap_or_default();
            if !out.iter().any(|x| x.kind == "trigger" && x.name == name) {
                out.push(DbRoutineItem {
                    name,
                    kind: "trigger".into(),
                    definition: None,
                });
            }
        }
    }
    Ok(out)
}

pub async fn pg_routine_definition(
    pool: &PgPool,
    namespace: &str,
    name: &str,
    kind: &str,
) -> AppResult<String> {
    if kind == "view" {
        let row = sqlx::query("SELECT pg_get_viewdef($1::regclass, true)")
            .bind(format!("{}.{}", quote_pg_ident(namespace), quote_pg_ident(name)))
            .fetch_optional(pool)
            .await
            .map_err(|e| AppError::Db(e.to_string()))?;
        let def: String = row.and_then(|r| r.try_get(0).ok()).unwrap_or_default();
        return Ok(format!(
            "CREATE OR REPLACE VIEW {}.{} AS\n{};",
            quote_pg_ident(namespace),
            quote_pg_ident(name),
            def
        ));
    }
    if kind == "trigger" {
        let row = sqlx::query(
            "SELECT pg_get_triggerdef(t.oid) FROM pg_trigger t \
             JOIN pg_class c ON c.oid = t.tgrelid \
             JOIN pg_namespace n ON n.oid = c.relnamespace \
             WHERE n.nspname = $1 AND t.tgname = $2 LIMIT 1",
        )
        .bind(namespace)
        .bind(name)
        .fetch_optional(pool)
        .await
        .map_err(|e| AppError::Db(e.to_string()))?;
        return Ok(row.and_then(|r| r.try_get(0).ok()).unwrap_or_default());
    }
    let row = sqlx::query(
        "SELECT pg_get_functiondef(p.oid) FROM pg_proc p \
         JOIN pg_namespace n ON n.oid = p.pronamespace \
         WHERE n.nspname = $1 AND p.proname = $2 LIMIT 1",
    )
    .bind(namespace)
    .bind(name)
    .fetch_optional(pool)
    .await
    .map_err(|e| AppError::Db(e.to_string()))?;
    Ok(row.and_then(|r| r.try_get(0).ok()).unwrap_or_default())
}

pub async fn sqlite_list_routines(
    conn: &Arc<Mutex<rusqlite::Connection>>,
) -> AppResult<Vec<DbRoutineItem>> {
    let c = conn.lock().await;
    let mut stmt = c
        .prepare("SELECT name, type, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name")
        .map_err(|e| AppError::Db(e.to_string()))?;
    let rows = stmt
        .query_map([], |r| {
            Ok(DbRoutineItem {
                name: r.get(0)?,
                kind: r.get(1)?,
                definition: r.get(2).ok(),
            })
        })
        .map_err(|e| AppError::Db(e.to_string()))?;
    Ok(rows.filter_map(Result::ok).collect())
}

pub async fn sqlite_routine_definition(
    conn: &Arc<Mutex<rusqlite::Connection>>,
    name: &str,
) -> AppResult<String> {
    let c = conn.lock().await;
    let sql: String = c
        .query_row(
            "SELECT COALESCE(sql, '') FROM sqlite_master WHERE name = ?1 LIMIT 1",
            [name],
            |r| r.get(0),
        )
        .map_err(|e| AppError::Db(e.to_string()))?;
    Ok(sql)
}

// ==================== Logical SQL Dump (Snapshot-Consistent & Type-Faithful) ====================

const DUMP_INSERT_BATCH_SIZE: usize = 200;

fn encode_hex_upper(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut s = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        s.push(HEX[(b >> 4) as usize] as char);
        s.push(HEX[(b & 0x0f) as usize] as char);
    }
    s
}

fn quote_mysql_dump_string(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('\'');
    for ch in s.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '\'' => out.push_str("''"),
            '\0' => out.push_str("\\0"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\u{001a}' => out.push_str("\\Z"),
            _ => out.push(ch),
        }
    }
    out.push('\'');
    out
}

fn quote_pg_dump_string(s: &str) -> String {
    if s.contains('\\') || s.contains('\n') || s.contains('\r') || s.contains('\t') {
        let mut out = String::with_capacity(s.len() + 4);
        out.push_str("E'");
        for ch in s.chars() {
            match ch {
                '\\' => out.push_str("\\\\"),
                '\'' => out.push_str("''"),
                '\n' => out.push_str("\\n"),
                '\r' => out.push_str("\\r"),
                '\t' => out.push_str("\\t"),
                _ => out.push(ch),
            }
        }
        out.push('\'');
        out
    } else {
        format!("'{}'", s.replace('\'', "''"))
    }
}

fn sqlite_value_ref_to_sql_literal(v: rusqlite::types::ValueRef<'_>) -> String {
    match v {
        rusqlite::types::ValueRef::Null => "NULL".to_string(),
        rusqlite::types::ValueRef::Integer(i) => i.to_string(),
        rusqlite::types::ValueRef::Real(f) => {
            if f.is_finite() {
                let s = format!("{}", f);
                if !s.contains('.') && !s.contains('e') && !s.contains('E') {
                    format!("{}.0", s)
                } else {
                    s
                }
            } else {
                "NULL".to_string()
            }
        }
        rusqlite::types::ValueRef::Text(bytes) => {
            if bytes.contains(&0) {
                format!("CAST(X'{}' AS TEXT)", encode_hex_upper(bytes))
            } else {
                let text = String::from_utf8_lossy(bytes);
                format!("'{}'", text.replace('\'', "''"))
            }
        }
        rusqlite::types::ValueRef::Blob(bytes) => {
            format!("X'{}'", encode_hex_upper(bytes))
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum MysqlDumpColKind {
    Auto,
    UnquotedNumeric,
    QuotedString,
    BinaryHex,
}

fn mysql_row_cell_to_sql_literal(
    row: &sqlx::mysql::MySqlRow,
    idx: usize,
    kind: MysqlDumpColKind,
    col_name: &str,
) -> AppResult<String> {
    if let Ok(raw) = row.try_get_raw(idx) {
        if raw.is_null() {
            return Ok("NULL".to_string());
        }
    }
    let tn = row.column(idx).type_info().name().to_ascii_uppercase();

    if matches!(kind, MysqlDumpColKind::UnquotedNumeric) {
        if let Ok(s) = row.try_get::<String, _>(idx) {
            let trimmed = s.trim();
            if !trimmed.is_empty()
                && trimmed
                    .chars()
                    .all(|c| c.is_ascii_digit() || matches!(c, '+' | '-' | '.' | 'e' | 'E'))
            {
                return Ok(trimmed.to_string());
            }
        }
        if let Ok(v) = row.try_get::<u64, _>(idx) {
            return Ok(v.to_string());
        }
        if let Ok(v) = row.try_get::<i64, _>(idx) {
            return Ok(v.to_string());
        }
    }

    if matches!(kind, MysqlDumpColKind::QuotedString) {
        if let Ok(s) = row.try_get::<String, _>(idx) {
            return Ok(quote_mysql_dump_string(&s));
        }
    }

    if matches!(kind, MysqlDumpColKind::BinaryHex)
        || matches!(
            tn.as_str(),
            "BINARY" | "VARBINARY" | "TINYBLOB" | "BLOB" | "MEDIUMBLOB" | "LONGBLOB" | "BIT"
        )
    {
        if let Ok(bytes) = row.try_get::<Vec<u8>, _>(idx) {
            return Ok(format!("X'{}'", encode_hex_upper(&bytes)));
        }
        if let Ok(v) = row.try_get::<u64, _>(idx) {
            return Ok(v.to_string());
        }
    }

    if tn.contains("INT") || tn == "YEAR" {
        if tn.contains("UNSIGNED") {
            if let Ok(v) = row.try_get::<u64, _>(idx) {
                return Ok(v.to_string());
            }
        }
        if let Ok(v) = row.try_get::<i64, _>(idx) {
            return Ok(v.to_string());
        }
        if let Ok(v) = row.try_get::<u64, _>(idx) {
            return Ok(v.to_string());
        }
    }

    if matches!(tn.as_str(), "FLOAT" | "DOUBLE" | "DECIMAL" | "NEWDECIMAL") {
        if let Ok(s) = row.try_get::<String, _>(idx) {
            let trimmed = s.trim();
            if !trimmed.is_empty()
                && trimmed
                    .chars()
                    .all(|c| c.is_ascii_digit() || matches!(c, '+' | '-' | '.' | 'e' | 'E'))
            {
                return Ok(trimmed.to_string());
            }
        }
        if let Ok(v) = row.try_get::<f64, _>(idx) {
            if v.is_finite() {
                return Ok(v.to_string());
            }
            return Err(AppError::Db(format!(
                "Cannot losslessly export non-finite floating value in MySQL column '{}'",
                col_name
            )));
        }
    }

    if tn == "JSON" {
        if let Ok(v) = row.try_get::<Value, _>(idx) {
            return Ok(quote_mysql_dump_string(&v.to_string()));
        }
    }

    if tn == "DATE" {
        if let Ok(d) = row.try_get::<chrono::NaiveDate, _>(idx) {
            return Ok(quote_mysql_dump_string(&d.format("%Y-%m-%d").to_string()));
        }
    }
    if tn == "DATETIME" {
        if let Ok(dt) = row.try_get::<chrono::NaiveDateTime, _>(idx) {
            let formatted = if dt.and_utc().timestamp_subsec_micros() > 0 {
                dt.format("%Y-%m-%d %H:%M:%S%.6f").to_string()
            } else {
                dt.format("%Y-%m-%d %H:%M:%S").to_string()
            };
            return Ok(quote_mysql_dump_string(&formatted));
        }
    }
    if tn == "TIMESTAMP" {
        if let Ok(dt) = row.try_get::<chrono::DateTime<chrono::Utc>, _>(idx) {
            let formatted = if dt.timestamp_subsec_micros() > 0 {
                dt.format("%Y-%m-%d %H:%M:%S%.6f").to_string()
            } else {
                dt.format("%Y-%m-%d %H:%M:%S").to_string()
            };
            return Ok(quote_mysql_dump_string(&formatted));
        }
    }
    if tn == "TIME" {
        if let Ok(tm) = row.try_get::<sqlx::mysql::types::MySqlTime, _>(idx) {
            return Ok(quote_mysql_dump_string(&tm.to_string()));
        }
        if let Ok(tm) = row.try_get::<chrono::NaiveTime, _>(idx) {
            return Ok(quote_mysql_dump_string(&tm.format("%H:%M:%S%.f").to_string()));
        }
    }

    if let Ok(s) = row.try_get::<String, _>(idx) {
        return Ok(quote_mysql_dump_string(&s));
    }
    if let Ok(bytes) = row.try_get::<Vec<u8>, _>(idx) {
        if let Ok(s) = String::from_utf8(bytes.clone()) {
            return Ok(quote_mysql_dump_string(&s));
        }
        return Ok(format!("X'{}'", encode_hex_upper(&bytes)));
    }
    if let Ok(v) = row.try_get::<i64, _>(idx) {
        return Ok(v.to_string());
    }
    if let Ok(v) = row.try_get::<u64, _>(idx) {
        return Ok(v.to_string());
    }
    if let Ok(v) = row.try_get::<f64, _>(idx) {
        if v.is_finite() {
            return Ok(v.to_string());
        }
    }

    Err(AppError::Db(format!(
        "Cannot losslessly serialize non-null MySQL column '{}' (type '{}') during SQL dump",
        col_name, tn
    )))
}

fn pg_row_cell_to_sql_literal(
    row: &sqlx::postgres::PgRow,
    idx: usize,
    col_name: &str,
) -> AppResult<String> {
    if let Ok(raw) = row.try_get_raw(idx) {
        if raw.is_null() {
            return Ok("NULL".to_string());
        }
    }
    let tn = row.column(idx).type_info().name().to_ascii_uppercase();
    if tn == "BYTEA" {
        if let Ok(bytes) = row.try_get::<Vec<u8>, _>(idx) {
            return Ok(format!(
                "'\\x{}'::bytea",
                encode_hex_upper(&bytes).to_ascii_lowercase()
            ));
        }
    }
    if tn == "BOOL" {
        if let Ok(b) = row.try_get::<bool, _>(idx) {
            return Ok(if b { "TRUE" } else { "FALSE" }.to_string());
        }
    }
    if matches!(tn.as_str(), "INT2" | "INT4" | "INT8" | "OID") {
        if let Ok(v) = row.try_get::<i64, _>(idx) {
            return Ok(v.to_string());
        }
        if let Ok(v) = row.try_get::<i32, _>(idx) {
            return Ok(v.to_string());
        }
        if let Ok(v) = row.try_get::<i16, _>(idx) {
            return Ok(v.to_string());
        }
    }
    if matches!(tn.as_str(), "FLOAT4" | "FLOAT8") {
        if let Ok(v) = row.try_get::<f64, _>(idx) {
            if v.is_finite() {
                return Ok(v.to_string());
            }
            return Ok(format!("'{}'::double precision", v));
        }
        if let Ok(v) = row.try_get::<f32, _>(idx) {
            if v.is_finite() {
                return Ok(v.to_string());
            }
            return Ok(format!("'{}'::real", v));
        }
    }
    if tn == "JSON" || tn == "JSONB" {
        if let Ok(v) = row.try_get::<Value, _>(idx) {
            return Ok(quote_pg_dump_string(&v.to_string()));
        }
    }
    if tn == "UUID" {
        if let Ok(u) = row.try_get::<uuid::Uuid, _>(idx) {
            return Ok(format!("'{}'", u));
        }
    }
    if let Ok(s) = row.try_get::<String, _>(idx) {
        if tn == "NUMERIC"
            && !s.is_empty()
            && s.chars()
                .all(|c| c.is_ascii_digit() || matches!(c, '+' | '-' | '.' | 'e' | 'E'))
        {
            return Ok(s);
        }
        return Ok(quote_pg_dump_string(&s));
    }
    if let Ok(raw) = row.try_get_raw(idx) {
        if let Ok(text) = raw.as_str() {
            if tn == "NUMERIC"
                && !text.is_empty()
                && text
                    .chars()
                    .all(|c| c.is_ascii_digit() || matches!(c, '+' | '-' | '.' | 'e' | 'E'))
            {
                return Ok(text.to_string());
            }
            return Ok(quote_pg_dump_string(text));
        }
    }
    Err(AppError::Db(format!(
        "Cannot losslessly serialize non-null PostgreSQL column '{}' (type '{}') during SQL dump",
        col_name, tn
    )))
}

fn flush_insert_literal_batch_with_clause(
    out: &mut String,
    qualified_table: &str,
    col_list: &str,
    extra_clause: &str,
    batch: &mut Vec<String>,
) {
    if batch.is_empty() {
        return;
    }
    if extra_clause.is_empty() {
        out.push_str(&format!(
            "INSERT INTO {} ({}) VALUES\n",
            qualified_table, col_list
        ));
    } else {
        out.push_str(&format!(
            "INSERT INTO {} ({}) {} VALUES\n",
            qualified_table, col_list, extra_clause
        ));
    }
    let len = batch.len();
    for (i, row_sql) in batch.drain(..).enumerate() {
        out.push_str(&format!(
            "  ({}){}\n",
            row_sql,
            if i + 1 == len { ";" } else { "," }
        ));
    }
    out.push('\n');
}

fn flush_insert_literal_batch(
    out: &mut String,
    qualified_table: &str,
    col_list: &str,
    batch: &mut Vec<String>,
) {
    flush_insert_literal_batch_with_clause(out, qualified_table, col_list, "", batch);
}

pub async fn mysql_dump_sql(
    pool: &MySqlPool,
    namespace: &str,
    tables: &[String],
    include_schema: bool,
    include_data: bool,
) -> AppResult<DbDumpResult> {
    let target_tables = if tables.is_empty() {
        mysql_list_objects(pool, namespace)
            .await?
            .into_iter()
            .filter(|o| o.kind == "table")
            .map(|o| o.name)
            .collect::<Vec<_>>()
    } else {
        tables.to_vec()
    };

    let mut conn = pool
        .acquire()
        .await
        .map_err(|e| AppError::Db(format!("Failed to acquire MySQL connection for dump: {}", e)))?;

    // Open a consistent snapshot transaction so multi-table exports stay point-in-time consistent
    let _ = (&mut *conn)
        .execute("SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        .await;
    let in_snapshot = (&mut *conn)
        .execute("START TRANSACTION WITH CONSISTENT SNAPSHOT")
        .await
        .is_ok()
        || (&mut *conn).execute("START TRANSACTION").await.is_ok();

    let dump_res: AppResult<DbDumpResult> = async {
        let mut out = format!(
            "-- Nebula SSH SQL Dump (MySQL)\n-- Database: {}\n-- Tables: {}\n\nSET FOREIGN_KEY_CHECKS = 0;\n\n",
            namespace,
            target_tables.len()
        );
        let mut table_stats = Vec::with_capacity(target_tables.len());
        let mut total_rows: u64 = 0;

        for tbl in &target_tables {
            let q_tbl = quote_mysql_ident(tbl);
            let qualified = format!("{}.{}", quote_mysql_ident(namespace), q_tbl);
            let mut schema_exported = false;
            let mut rows_exported: u64 = 0;

            // Validate table exists and fetch DDL when requested (never silently ignore errors)
            if include_schema {
                let ddl_sql = format!("SHOW CREATE TABLE {}", qualified);
                let row = sqlx::raw_sql(sqlx::AssertSqlSafe(ddl_sql))
                    .fetch_one(&mut *conn)
                    .await
                    .map_err(|e| AppError::Db(format!("Failed to dump schema for '{}': {}", tbl, e)))?;
                let ddl = mysql_str(&row, 1);
                if ddl.trim().is_empty() {
                    return Err(AppError::Db(format!(
                        "Empty CREATE TABLE definition returned for '{}'",
                        tbl
                    )));
                }
                out.push_str(&format!("DROP TABLE IF EXISTS {};\n{};\n\n", q_tbl, ddl));
                schema_exported = true;
            }

            if include_data {
                // Discover writable columns (excluding VIRTUAL/STORED generated columns) and
                // build lossless SELECT projections for types like DECIMAL, DATE, DATETIME, TIME, BIT, SET.
                let col_meta_sql = format!(
                    "SELECT COLUMN_NAME, DATA_TYPE, EXTRA, COALESCE(GENERATION_EXPRESSION, '') \
                     FROM information_schema.COLUMNS \
                     WHERE TABLE_SCHEMA = {} AND TABLE_NAME = {} \
                     ORDER BY ORDINAL_POSITION",
                    quote_mysql_str(namespace),
                    quote_mysql_str(tbl)
                );
                let col_meta_rows = sqlx::raw_sql(sqlx::AssertSqlSafe(col_meta_sql))
                    .fetch_all(&mut *conn)
                    .await
                    .unwrap_or_default();

                let mut col_names: Vec<String> = Vec::new();
                let mut select_exprs: Vec<String> = Vec::new();
                let mut col_kinds: Vec<MysqlDumpColKind> = Vec::new();

                if !col_meta_rows.is_empty() {
                    for r in &col_meta_rows {
                        let name = mysql_str(r, 0);
                        let dt = mysql_str(r, 1).to_ascii_lowercase();
                        let extra = mysql_str(r, 2).to_ascii_uppercase();
                        let gen_expr = mysql_str(r, 3);
                        // Skip VIRTUAL / STORED generated columns so restored INSERTs never fail
                        if extra.contains("GENERATED") || !gen_expr.trim().is_empty() {
                            continue;
                        }
                        let q_col = quote_mysql_ident(&name);
                        let (expr, kind) = match dt.as_str() {
                            "decimal" | "numeric" | "dec" | "fixed" => (
                                format!("CAST({} AS CHAR) AS {}", q_col, q_col),
                                MysqlDumpColKind::UnquotedNumeric,
                            ),
                            "bit" => (
                                format!("CAST({} AS UNSIGNED) AS {}", q_col, q_col),
                                MysqlDumpColKind::UnquotedNumeric,
                            ),
                            "date" | "datetime" | "timestamp" | "time" | "year" | "set"
                            | "enum" => (
                                format!("CAST({} AS CHAR) AS {}", q_col, q_col),
                                MysqlDumpColKind::QuotedString,
                            ),
                            "binary" | "varbinary" | "tinyblob" | "blob" | "mediumblob"
                            | "longblob" => (q_col.clone(), MysqlDumpColKind::BinaryHex),
                            _ => (q_col.clone(), MysqlDumpColKind::Auto),
                        };
                        col_names.push(name);
                        select_exprs.push(expr);
                        col_kinds.push(kind);
                    }
                }

                // If information_schema confirmed all columns are generated, skip INSERT data cleanly
                if col_meta_rows.is_empty() || !col_names.is_empty() {
                    let select_sql = if select_exprs.is_empty() {
                        format!("SELECT * FROM {}", qualified)
                    } else {
                        format!("SELECT {} FROM {}", select_exprs.join(", "), qualified)
                    };
                    let mut stream =
                        sqlx::raw_sql(sqlx::AssertSqlSafe(select_sql)).fetch(&mut *conn);
                    let mut col_list: Option<String> = if col_names.is_empty() {
                        None
                    } else {
                        Some(
                            col_names
                                .iter()
                                .map(|c| quote_mysql_ident(c))
                                .collect::<Vec<_>>()
                                .join(", "),
                        )
                    };
                    let mut col_count: usize = col_names.len();
                    let mut batch: Vec<String> = Vec::with_capacity(DUMP_INSERT_BATCH_SIZE);

                    while let Some(row) = stream
                        .try_next()
                        .await
                        .map_err(|e| AppError::Db(format!("Failed to dump rows for '{}': {}", tbl, e)))?
                    {
                        if col_list.is_none() {
                            col_count = row.columns().len();
                            col_names = row
                                .columns()
                                .iter()
                                .map(|c| c.name().to_string())
                                .collect();
                            col_kinds = vec![MysqlDumpColKind::Auto; col_count];
                            col_list = Some(
                                col_names
                                    .iter()
                                    .map(|c| quote_mysql_ident(c))
                                    .collect::<Vec<_>>()
                                    .join(", "),
                            );
                        }
                        let mut vals = Vec::with_capacity(col_count);
                        for i in 0..col_count {
                            let kind = col_kinds.get(i).copied().unwrap_or(MysqlDumpColKind::Auto);
                            let cname = col_names.get(i).map(String::as_str).unwrap_or("?");
                            vals.push(mysql_row_cell_to_sql_literal(&row, i, kind, cname)?);
                        }
                        batch.push(vals.join(", "));
                        rows_exported += 1;
                        if batch.len() >= DUMP_INSERT_BATCH_SIZE {
                            if let Some(ref cols) = col_list {
                                flush_insert_literal_batch(&mut out, &q_tbl, cols, &mut batch);
                            }
                        }
                    }
                    if let Some(ref cols) = col_list {
                        flush_insert_literal_batch(&mut out, &q_tbl, cols, &mut batch);
                    }
                }
            }

            total_rows += rows_exported;
            table_stats.push(DbDumpTableStat {
                table: tbl.clone(),
                rows_exported,
                schema_exported,
            });
        }

        out.push_str("SET FOREIGN_KEY_CHECKS = 1;\n");
        Ok(DbDumpResult {
            sql: out,
            table_stats,
            total_rows,
        })
    }
    .await;

    if in_snapshot {
        let _ = (&mut *conn).execute("ROLLBACK").await;
    }

    dump_res
}

async fn pg_build_full_table_ddl(
    conn: &mut sqlx::pool::PoolConnection<sqlx::Postgres>,
    namespace: &str,
    tbl: &str,
) -> AppResult<(String, Vec<String>, Vec<String>)> {
    let q_tbl = format!("{}.{}", quote_pg_ident(namespace), quote_pg_ident(tbl));

    // Verify table exists in pg_class
    let rel_exists: Option<i64> = sqlx::query_scalar(
        "SELECT c.oid::bigint FROM pg_class c \
         JOIN pg_namespace n ON n.oid = c.relnamespace \
         WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p', 'f')",
    )
    .bind(namespace)
    .bind(tbl)
    .fetch_optional(&mut **conn)
    .await
    .map_err(|e| AppError::Db(format!("Failed to inspect PostgreSQL table '{}': {}", tbl, e)))?;

    if rel_exists.is_none() {
        return Err(AppError::Db(format!(
            "Table '{}.{}' does not exist",
            namespace, tbl
        )));
    }

    // Columns with full type, NOT NULL, DEFAULT, IDENTITY, GENERATED expressions
    let col_rows: Vec<(String, String, bool, Option<String>, String, String)> = sqlx::query_as(
        "SELECT a.attname::text, \
                pg_catalog.format_type(a.atttypid, a.atttypmod)::text, \
                a.attnotnull, \
                pg_catalog.pg_get_expr(ad.adbin, ad.adrelid)::text, \
                a.attidentity::text, \
                a.attgenerated::text \
         FROM pg_catalog.pg_attribute a \
         JOIN pg_catalog.pg_class c ON c.oid = a.attrelid \
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
         LEFT JOIN pg_catalog.pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum \
         WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped \
         ORDER BY a.attnum",
    )
    .bind(namespace)
    .bind(tbl)
    .fetch_all(&mut **conn)
    .await
    .map_err(|e| AppError::Db(format!("Failed to read columns for '{}': {}", tbl, e)))?;

    let mut items: Vec<String> = Vec::new();
    for (name, data_type, not_null, default_expr, identity, generated) in col_rows {
        let mut line = format!("  {} {}", quote_pg_ident(&name), data_type);
        if identity == "a" {
            line.push_str(" GENERATED ALWAYS AS IDENTITY");
        } else if identity == "d" {
            line.push_str(" GENERATED BY DEFAULT AS IDENTITY");
        } else if generated == "s" {
            if let Some(expr) = default_expr {
                line.push_str(&format!(" GENERATED ALWAYS AS ({}) STORED", expr));
            }
        } else if let Some(expr) = default_expr {
            line.push_str(&format!(" DEFAULT {}", expr));
        }
        if not_null && identity.is_empty() {
            line.push_str(" NOT NULL");
        }
        items.push(line);
    }

    // Table constraints (Primary Key, Unique, Check inline; Foreign Keys deferred to post-table ALTER TABLE)
    let con_rows: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT con.conname::text, con.contype::text, pg_catalog.pg_get_constraintdef(con.oid, true)::text \
         FROM pg_catalog.pg_constraint con \
         JOIN pg_catalog.pg_class c ON c.oid = con.conrelid \
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
         WHERE n.nspname = $1 AND c.relname = $2 AND con.contype IN ('p', 'u', 'c', 'f') \
         ORDER BY CASE con.contype WHEN 'p' THEN 1 WHEN 'u' THEN 2 WHEN 'c' THEN 3 ELSE 4 END, con.conname",
    )
    .bind(namespace)
    .bind(tbl)
    .fetch_all(&mut **conn)
    .await
    .map_err(|e| AppError::Db(format!("Failed to read constraints for '{}': {}", tbl, e)))?;

    let mut deferred_fks: Vec<String> = Vec::new();
    for (con_name, con_type, con_def) in con_rows {
        if con_type == "f" {
            deferred_fks.push(format!(
                "ALTER TABLE {} ADD CONSTRAINT {} {};",
                q_tbl,
                quote_pg_ident(&con_name),
                con_def
            ));
        } else {
            items.push(format!(
                "  CONSTRAINT {} {}",
                quote_pg_ident(&con_name),
                con_def
            ));
        }
    }

    // Non-constraint indexes
    let idx_defs: Vec<String> = sqlx::query_scalar(
        "SELECT pg_catalog.pg_get_indexdef(i.indexrelid)::text \
         FROM pg_catalog.pg_index i \
         JOIN pg_catalog.pg_class c ON c.oid = i.indrelid \
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
         WHERE n.nspname = $1 AND c.relname = $2 \
           AND NOT i.indisprimary \
           AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint con WHERE con.conindid = i.indexrelid) \
         ORDER BY i.indexrelid",
    )
    .bind(namespace)
    .bind(tbl)
    .fetch_all(&mut **conn)
    .await
    .map_err(|e| AppError::Db(format!("Failed to read indexes for '{}': {}", tbl, e)))?;

    let create_sql = format!(
        "DROP TABLE IF EXISTS {} CASCADE;\nCREATE TABLE {} (\n{}\n);\n",
        q_tbl,
        q_tbl,
        items.join(",\n")
    );
    Ok((create_sql, idx_defs, deferred_fks))
}

pub async fn pg_dump_sql(
    pool: &PgPool,
    namespace: &str,
    tables: &[String],
    include_schema: bool,
    include_data: bool,
) -> AppResult<DbDumpResult> {
    let target_tables = if tables.is_empty() {
        pg_list_objects(pool, namespace)
            .await?
            .into_iter()
            .filter(|o| o.kind == "table")
            .map(|o| o.name)
            .collect::<Vec<_>>()
    } else {
        tables.to_vec()
    };

    let mut conn = pool
        .acquire()
        .await
        .map_err(|e| AppError::Db(format!("Failed to acquire PostgreSQL connection for dump: {}", e)))?;

    // Consistent read-only repeatable-read snapshot
    (&mut *conn)
        .execute("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        .await
        .map_err(|e| AppError::Db(format!("Failed to begin PostgreSQL dump snapshot: {}", e)))?;

    let dump_res: AppResult<DbDumpResult> = async {
        let mut out = format!(
            "-- Nebula SSH SQL Dump (PostgreSQL)\n-- Schema: {}\n-- Tables: {}\n\nBEGIN;\n\n",
            namespace,
            target_tables.len()
        );
        let mut table_stats = Vec::with_capacity(target_tables.len());
        let mut total_rows: u64 = 0;
        let mut all_deferred_fks: Vec<String> = Vec::new();
        let mut all_indexes: Vec<String> = Vec::new();

        for tbl in &target_tables {
            let q_tbl = format!("{}.{}", quote_pg_ident(namespace), quote_pg_ident(tbl));
            let mut schema_exported = false;
            let mut rows_exported: u64 = 0;

            if include_schema {
                let (ddl, idxs, fks) = pg_build_full_table_ddl(&mut conn, namespace, tbl).await?;
                out.push_str(&ddl);
                out.push('\n');
                all_indexes.extend(idxs);
                all_deferred_fks.extend(fks);
                schema_exported = true;
            }

            if include_data {
                // Exclude generated columns (`attgenerated <> ''`) and detect `GENERATED ALWAYS AS IDENTITY`
                let pg_cols: Vec<(String, String, String)> = sqlx::query_as(
                    "SELECT a.attname::text, a.attgenerated::text, a.attidentity::text \
                     FROM pg_catalog.pg_attribute a \
                     JOIN pg_catalog.pg_class c ON c.oid = a.attrelid \
                     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
                     WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped \
                     ORDER BY a.attnum",
                )
                .bind(namespace)
                .bind(tbl)
                .fetch_all(&mut *conn)
                .await
                .map_err(|e| AppError::Db(format!("Failed to inspect writable columns for '{}': {}", tbl, e)))?;

                if pg_cols.is_empty() && !include_schema {
                    return Err(AppError::Db(format!(
                        "Table '{}.{}' does not exist or has no columns",
                        namespace, tbl
                    )));
                }

                let writable_cols: Vec<(String, String)> = pg_cols
                    .into_iter()
                    .filter(|(_, gen, _)| gen.trim().is_empty())
                    .map(|(name, _, ident)| (name, ident))
                    .collect();

                if !writable_cols.is_empty() {
                    let has_always_identity = writable_cols.iter().any(|(_, id)| id == "a");
                    let extra_insert_clause = if has_always_identity {
                        "OVERRIDING SYSTEM VALUE"
                    } else {
                        ""
                    };
                    let col_names: Vec<String> =
                        writable_cols.iter().map(|(n, _)| n.clone()).collect();
                    let col_list = col_names
                        .iter()
                        .map(|c| quote_pg_ident(c))
                        .collect::<Vec<_>>()
                        .join(", ");
                    let select_sql = format!("SELECT {} FROM {}", col_list, q_tbl);
                    let mut stream =
                        sqlx::raw_sql(sqlx::AssertSqlSafe(select_sql)).fetch(&mut *conn);
                    let col_count = col_names.len();
                    let mut batch: Vec<String> = Vec::with_capacity(DUMP_INSERT_BATCH_SIZE);

                    while let Some(row) = stream
                        .try_next()
                        .await
                        .map_err(|e| AppError::Db(format!("Failed to dump rows for '{}': {}", tbl, e)))?
                    {
                        let mut vals = Vec::with_capacity(col_count);
                        for i in 0..col_count {
                            let cname = col_names.get(i).map(String::as_str).unwrap_or("?");
                            vals.push(pg_row_cell_to_sql_literal(&row, i, cname)?);
                        }
                        batch.push(vals.join(", "));
                        rows_exported += 1;
                        if batch.len() >= DUMP_INSERT_BATCH_SIZE {
                            flush_insert_literal_batch_with_clause(
                                &mut out,
                                &q_tbl,
                                &col_list,
                                extra_insert_clause,
                                &mut batch,
                            );
                        }
                    }
                    flush_insert_literal_batch_with_clause(
                        &mut out,
                        &q_tbl,
                        &col_list,
                        extra_insert_clause,
                        &mut batch,
                    );
                }
            }

            total_rows += rows_exported;
            table_stats.push(DbDumpTableStat {
                table: tbl.clone(),
                rows_exported,
                schema_exported,
            });
        }

        if include_schema && !all_indexes.is_empty() {
            out.push_str("-- Indexes\n");
            for idx_sql in all_indexes {
                out.push_str(&format!("{};\n", idx_sql.trim_end_matches(';')));
            }
            out.push('\n');
        }
        if include_schema && !all_deferred_fks.is_empty() {
            out.push_str("-- Foreign Keys\n");
            for fk_sql in all_deferred_fks {
                out.push_str(&format!("{}\n", fk_sql));
            }
            out.push('\n');
        }

        out.push_str("COMMIT;\n");
        Ok(DbDumpResult {
            sql: out,
            table_stats,
            total_rows,
        })
    }
    .await;

    let _ = (&mut *conn).execute("ROLLBACK").await;
    dump_res
}

pub async fn sqlite_dump_sql(
    conn: &Arc<Mutex<rusqlite::Connection>>,
    tables: &[String],
    include_schema: bool,
    include_data: bool,
) -> AppResult<DbDumpResult> {
    let target_tables = if tables.is_empty() {
        sqlite_list_objects(conn)
            .await?
            .into_iter()
            .filter(|o| o.kind == "table")
            .map(|o| o.name)
            .collect::<Vec<_>>()
    } else {
        tables.to_vec()
    };

    let guard = conn.lock().await;
    let started_tx = if guard.is_autocommit() {
        guard
            .execute_batch("BEGIN DEFERRED;")
            .map_err(|e| AppError::Db(format!("Failed to start SQLite dump snapshot: {}", e)))?;
        true
    } else {
        false
    };

    let dump_res: AppResult<DbDumpResult> = (|| {
        let mut out = format!(
            "-- Nebula SSH SQL Dump (SQLite)\n-- Tables: {}\n\nPRAGMA foreign_keys = OFF;\nBEGIN TRANSACTION;\n\n",
            target_tables.len()
        );
        let mut table_stats = Vec::with_capacity(target_tables.len());
        let mut total_rows: u64 = 0;
        let mut post_objects: Vec<String> = Vec::new();

        for tbl in &target_tables {
            // Verify table exists in sqlite_master so nonexistent tables always fail explicitly
            let table_ddl: Option<String> = guard
                .query_row(
                    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?1 LIMIT 1",
                    [tbl.as_str()],
                    |r| r.get(0),
                )
                .ok()
                .flatten();

            let table_ddl = table_ddl.ok_or_else(|| {
                AppError::Db(format!("Table '{}' does not exist in SQLite database", tbl))
            })?;

            let q_tbl = quote_pg_ident(tbl);
            let mut schema_exported = false;
            let mut rows_exported: u64 = 0;

            if include_schema {
                out.push_str(&format!(
                    "DROP TABLE IF EXISTS {};\n{};\n\n",
                    q_tbl,
                    table_ddl.trim_end_matches(';')
                ));
                schema_exported = true;

                // Collect indexes and triggers associated with this table
                let mut obj_stmt = guard
                    .prepare(
                        "SELECT sql FROM sqlite_master \
                         WHERE type IN ('index', 'trigger') AND tbl_name = ?1 AND sql IS NOT NULL \
                         ORDER BY CASE type WHEN 'index' THEN 1 ELSE 2 END, name",
                    )
                    .map_err(|e| AppError::Db(e.to_string()))?;
                let obj_rows = obj_stmt
                    .query_map([tbl.as_str()], |r| r.get::<_, String>(0))
                    .map_err(|e| AppError::Db(e.to_string()))?;
                for sql_item in obj_rows {
                    let s = sql_item.map_err(|e| AppError::Db(e.to_string()))?;
                    if !s.trim().is_empty() {
                        post_objects.push(format!("{};", s.trim_end_matches(';')));
                    }
                }
            }

            if include_data {
                // Use PRAGMA table_xinfo to exclude virtual/stored generated columns (hidden = 2 or 3)
                let xinfo_sql = format!("PRAGMA table_xinfo({})", q_tbl);
                let writable_cols: Vec<String> = {
                    let mut xstmt = guard
                        .prepare(&xinfo_sql)
                        .map_err(|e| AppError::Db(format!("Failed to inspect columns for '{}': {}", tbl, e)))?;
                    let rows = xstmt
                        .query_map([], |r| {
                            let name: String = r.get(1)?;
                            let hidden: i64 = r.get(6)?;
                            Ok((name, hidden))
                        })
                        .map_err(|e| AppError::Db(format!("Failed to read table_xinfo for '{}': {}", tbl, e)))?;
                    let mut cols = Vec::new();
                    for item in rows {
                        let (name, hidden) = item.map_err(|e| AppError::Db(e.to_string()))?;
                        if hidden == 0 {
                            cols.push(name);
                        }
                    }
                    cols
                };

                if !writable_cols.is_empty() {
                    let col_list = writable_cols
                        .iter()
                        .map(|c| quote_pg_ident(c))
                        .collect::<Vec<_>>()
                        .join(", ");
                    let select_sql = format!("SELECT {} FROM {}", col_list, q_tbl);
                    let mut stmt = guard
                        .prepare(&select_sql)
                        .map_err(|e| AppError::Db(format!("Failed to dump rows for '{}': {}", tbl, e)))?;
                    let col_count = stmt.column_count();

                    let mut rows = stmt
                        .query([])
                        .map_err(|e| AppError::Db(format!("Failed to read rows for '{}': {}", tbl, e)))?;
                    let mut batch: Vec<String> = Vec::with_capacity(DUMP_INSERT_BATCH_SIZE);

                    while let Some(row) = rows
                        .next()
                        .map_err(|e| AppError::Db(format!("Failed to iterate rows for '{}': {}", tbl, e)))?
                    {
                        let mut vals = Vec::with_capacity(col_count);
                        for i in 0..col_count {
                            let vref = row
                                .get_ref(i)
                                .map_err(|e| AppError::Db(format!("Failed to read cell: {}", e)))?;
                            vals.push(sqlite_value_ref_to_sql_literal(vref));
                        }
                        batch.push(vals.join(", "));
                        rows_exported += 1;
                        if batch.len() >= DUMP_INSERT_BATCH_SIZE {
                            flush_insert_literal_batch(&mut out, &q_tbl, &col_list, &mut batch);
                        }
                    }
                    flush_insert_literal_batch(&mut out, &q_tbl, &col_list, &mut batch);
                }
            }

            total_rows += rows_exported;
            table_stats.push(DbDumpTableStat {
                table: tbl.clone(),
                rows_exported,
                schema_exported,
            });
        }

        if include_schema && !post_objects.is_empty() {
            out.push_str("-- Indexes & Triggers\n");
            for obj_sql in post_objects {
                out.push_str(&format!("{}\n", obj_sql));
            }
            out.push('\n');
        }

        // Preserve AUTOINCREMENT sequence ceilings only on complete schema + data dumps,
        // using MAX(seq, N) so restoring never lowers an existing higher sequence.
        if include_schema && include_data {
            let has_seq_table: bool = guard
                .query_row(
                    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence' LIMIT 1",
                    [],
                    |_| Ok(true),
                )
                .unwrap_or(false);
            if has_seq_table {
                let mut seq_entries: Vec<(String, i64)> = Vec::new();
                for tbl in &target_tables {
                    let seq_val: Option<i64> = guard
                        .query_row(
                            "SELECT seq FROM sqlite_sequence WHERE name = ?1 LIMIT 1",
                            [tbl.as_str()],
                            |r| r.get(0),
                        )
                        .ok();
                    if let Some(seq) = seq_val {
                        seq_entries.push((tbl.clone(), seq));
                    }
                }
                if !seq_entries.is_empty() {
                    out.push_str("-- AUTOINCREMENT sequences\n");
                    for (tbl, seq) in seq_entries {
                        let escaped_tbl = tbl.replace('\'', "''");
                        out.push_str(&format!(
                            "UPDATE \"sqlite_sequence\" SET seq = MAX(seq, {}) WHERE name = '{}';\n",
                            seq, escaped_tbl
                        ));
                        out.push_str(&format!(
                            "INSERT INTO \"sqlite_sequence\" (name, seq) SELECT '{}', {} WHERE NOT EXISTS (SELECT 1 FROM \"sqlite_sequence\" WHERE name = '{}');\n",
                            escaped_tbl, seq, escaped_tbl
                        ));
                    }
                    out.push('\n');
                }
            }
        }

        out.push_str("COMMIT;\nPRAGMA foreign_keys = ON;\n");
        Ok(DbDumpResult {
            sql: out,
            table_stats,
            total_rows,
        })
    })();

    if started_tx {
        let _ = guard.execute_batch("ROLLBACK;");
    }

    dump_res
}

/// Split a SQLite SQL script into individual complete statements using SQLite's native
/// `sqlite3_complete()` parser, correctly preserving `CREATE TRIGGER ... BEGIN ...; END;`,
/// `CASE ... END`, quotes, and comments.
pub fn sqlite_split_statements_native(sql: &str) -> AppResult<Vec<String>> {
    let clean = sql.strip_prefix('\u{feff}').unwrap_or(sql);
    let bytes = clean.as_bytes();
    let mut statements = Vec::new();
    let mut start = 0usize;
    let mut in_single = false;
    let mut in_double = false;
    let mut in_backtick = false;
    let mut in_bracket = false;
    let mut in_line_comment = false;
    let mut in_block_comment = false;
    let mut i = 0usize;

    while i < bytes.len() {
        let b = bytes[i];
        let next = if i + 1 < bytes.len() { bytes[i + 1] } else { 0 };

        if in_line_comment {
            if b == b'\n' {
                in_line_comment = false;
            }
            i += 1;
            continue;
        }
        if in_block_comment {
            if b == b'*' && next == b'/' {
                in_block_comment = false;
                i += 2;
            } else {
                i += 1;
            }
            continue;
        }
        if in_single {
            if b == b'\'' {
                if next == b'\'' {
                    i += 2;
                    continue;
                }
                in_single = false;
            }
            i += 1;
            continue;
        }
        if in_double {
            if b == b'"' {
                if next == b'"' {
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
                if next == b'`' {
                    i += 2;
                    continue;
                }
                in_backtick = false;
            }
            i += 1;
            continue;
        }
        if in_bracket {
            if b == b']' {
                in_bracket = false;
            }
            i += 1;
            continue;
        }

        if b == b'-' && next == b'-' {
            in_line_comment = true;
            i += 2;
            continue;
        }
        if b == b'/' && next == b'*' {
            in_block_comment = true;
            i += 2;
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
        if b == b'[' {
            in_bracket = true;
            i += 1;
            continue;
        }

        if b == b';' {
            let candidate_with_semi = &clean[start..=i];
            if candidate_with_semi.contains('\0') {
                return Err(AppError::InvalidInput(
                    "SQL script contains embedded NUL byte".into(),
                ));
            }
            let c_sql = std::ffi::CString::new(candidate_with_semi)
                .map_err(|_| AppError::InvalidInput("SQL script contains embedded NUL byte".into()))?;
            let complete = unsafe { rusqlite::ffi::sqlite3_complete(c_sql.as_ptr()) != 0 };
            if complete {
                let stmt_text = clean[start..i].trim();
                let body = crate::db::sql_drivers::strip_leading_sql_comments(stmt_text);
                if !body.is_empty() {
                    statements.push(stmt_text.to_string());
                }
                start = i + 1;
            }
        }
        i += 1;
    }

    let tail = clean[start..].trim();
    if !crate::db::sql_drivers::strip_leading_sql_comments(tail).is_empty() {
        statements.push(tail.to_string());
    }

    Ok(statements)
}

// ==================== Pinned Transaction Connection Execution ====================

pub async fn mysql_exec_on_conn(
    conn: &mut sqlx::pool::PoolConnection<sqlx::MySql>,
    namespace: Option<&str>,
    query: &str,
) -> AppResult<DbQueryResult> {
    mysql_execute_query_on_conn(&mut **conn, namespace, query).await
}

pub async fn pg_exec_on_conn(
    conn: &mut sqlx::pool::PoolConnection<sqlx::Postgres>,
    namespace: Option<&str>,
    query: &str,
) -> AppResult<DbQueryResult> {
    pg_execute_query_on_conn(&mut **conn, namespace, query).await
}

// ==================== Redis Structured Operations ====================

async fn redis_conn_select(
    client: &redis::Client,
    namespace: &str,
) -> AppResult<redis::aio::MultiplexedConnection> {
    let mut c = client
        .get_multiplexed_async_connection()
        .await
        .map_err(|e| AppError::Db(e.to_string()))?;
    // Strictly propagate SELECT errors so an invalid DB index NEVER silently falls back to db0 (#3)
    crate::db::nosql_drivers::select_redis_db(&mut c, namespace).await?;
    Ok(c)
}

pub async fn redis_key_memory(
    client: &redis::Client,
    namespace: &str,
    key: &str,
) -> AppResult<Option<u64>> {
    let mut c = redis_conn_select(client, namespace).await?;
    let res: Result<Option<u64>, _> = redis::cmd("MEMORY")
        .arg("USAGE")
        .arg(key)
        .query_async(&mut c)
        .await;
    Ok(res.ok().flatten())
}

/// Escape Redis SCAN MATCH glob metacharacters (`\`, `*`, `?`, `[`, `]`) so a literal
/// prefix like `job[12]:` matches ONLY keys literally starting with `job[12]:` (#3).
pub fn escape_redis_glob_literal(prefix: &str) -> String {
    let mut out = String::with_capacity(prefix.len() + 8);
    for ch in prefix.chars() {
        if matches!(ch, '\\' | '*' | '?' | '[' | ']') {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

/// Strictly validate a Redis TTL value (#2):
/// - Accepts ONLY `-1` (persist) or positive integers (`>= 1`).
/// - Rejects `0`, decimals (e.g. `0.5`), `NaN`, `inf`, or `< -1` so `EXPIRE 0` can never silently delete a key.
pub fn validate_redis_ttl_value(score: Option<f64>) -> AppResult<i64> {
    let raw = score.ok_or_else(|| {
        AppError::InvalidInput("TTL 不能为空；请输入正整数（>= 1 秒）或 -1（永不过期）。".into())
    })?;
    if !raw.is_finite() || raw.fract() != 0.0 {
        return Err(AppError::InvalidInput(format!(
            "TTL ({}) 必须是整数（>= 1 秒）或 -1（永不过期），不支持小数或非数字。",
            raw
        )));
    }
    if raw < -1.0 || raw > i64::MAX as f64 {
        return Err(AppError::InvalidInput(
            "TTL 不能小于 -1 或超出整数范围；请输入正整数或 -1。".into(),
        ));
    }
    let ttl = raw as i64;
    if ttl == 0 {
        return Err(AppError::InvalidInput(
            "TTL 不能为 0（EXPIRE 0 会直接删除键）；如需删除请使用删除键按钮，如需永不过期请设为 -1。".into(),
        ));
    }
    Ok(ttl)
}

pub async fn redis_preview_delete_prefix(
    client: &redis::Client,
    namespace: &str,
    literal_prefix: &str,
) -> AppResult<crate::models::RedisPrefixPreview> {
    if literal_prefix.is_empty() {
        return Err(AppError::InvalidInput("Prefix cannot be empty".into()));
    }
    let mut c = redis_conn_select(client, namespace).await?;
    let scan_pattern = format!("{}*", escape_redis_glob_literal(literal_prefix));
    let mut cursor: u64 = 0;
    let mut matched = std::collections::HashSet::<String>::new();
    let mut sample_keys = Vec::<String>::new();
    let mut capped = false;

    loop {
        let (next_cursor, keys): (u64, Vec<String>) = redis::cmd("SCAN")
            .arg(cursor)
            .arg("MATCH")
            .arg(&scan_pattern)
            .arg("COUNT")
            .arg(300)
            .query_async(&mut c)
            .await
            .map_err(|e| AppError::Db(e.to_string()))?;
        for k in keys {
            // Always verify literal prefix match in case server glob semantics differ (#3)
            if k.starts_with(literal_prefix) && matched.insert(k.clone()) {
                if sample_keys.len() < 8 {
                    sample_keys.push(k);
                }
            }
        }
        cursor = next_cursor;
        if cursor == 0 {
            break;
        }
        if matched.len() >= 50_000 {
            capped = true;
            break;
        }
    }
    sample_keys.sort();
    Ok(crate::models::RedisPrefixPreview {
        prefix: literal_prefix.to_string(),
        count: matched.len() as u64,
        sample_keys,
        capped,
    })
}

pub async fn redis_delete_pattern(
    client: &redis::Client,
    namespace: &str,
    pattern: &str,
    literal_prefix: Option<&str>,
) -> AppResult<u64> {
    let mut c = redis_conn_select(client, namespace).await?;
    let scan_pattern = match literal_prefix {
        Some(prefix) => {
            if prefix.is_empty() {
                return Err(AppError::InvalidInput("Prefix cannot be empty".into()));
            }
            format!("{}*", escape_redis_glob_literal(prefix))
        }
        None => pattern.to_string(),
    };
    let mut cursor: u64 = 0;
    let mut deleted: u64 = 0;
    loop {
        let (next_cursor, keys): (u64, Vec<String>) = redis::cmd("SCAN")
            .arg(cursor)
            .arg("MATCH")
            .arg(&scan_pattern)
            .arg("COUNT")
            .arg(200)
            .query_async(&mut c)
            .await
            .map_err(|e| AppError::Db(e.to_string()))?;
        let filtered: Vec<String> = match literal_prefix {
            Some(prefix) => keys.into_iter().filter(|k| k.starts_with(prefix)).collect(),
            None => keys,
        };
        if !filtered.is_empty() {
            let n: u64 = redis::cmd("DEL")
                .arg(&filtered)
                .query_async(&mut c)
                .await
                .map_err(|e| AppError::Db(e.to_string()))?;
            deleted += n;
        }
        cursor = next_cursor;
        if cursor == 0 || deleted >= 50_000 {
            break;
        }
    }
    Ok(deleted)
}

fn interpret_redis_lua_mutation_status(
    status: &str,
    key: &str,
    expected_type: &str,
    exists_error: Option<String>,
) -> AppResult<()> {
    match status {
        "OK" => Ok(()),
        "NONE" => Err(AppError::NotFound(format!(
            "Redis 键 {:?} 已过期或不存在，已中止操作（未重建新键），请刷新后重试。",
            key
        ))),
        "EXISTS" => Err(AppError::InvalidInput(exists_error.unwrap_or_else(|| {
            format!("Redis 键 {:?} 中的目标成员已存在，已阻止隐式覆盖。", key)
        }))),
        "MISMATCH" => Err(AppError::InvalidInput(
            "列表内容已发生变化，目标索引处的元素与预期值不匹配，已中止删除，请刷新列表后重试。"
                .into(),
        )),
        other => {
            if let Some(actual) = other.strip_prefix("TYPE:") {
                Err(AppError::InvalidInput(format!(
                    "Redis 键 {:?} 的类型已变更为 {}（不再是 {}），已中止编辑，请刷新后查看。",
                    key, actual, expected_type
                )))
            } else {
                Err(AppError::Db(format!("Redis 操作返回未知状态：{}", other)))
            }
        }
    }
}

pub async fn redis_edit_collection(
    client: &redis::Client,
    namespace: &str,
    key: &str,
    key_type: &str,
    action: &str,
    field: Option<&str>,
    value: Option<&str>,
    score: Option<f64>,
) -> AppResult<()> {
    let mut c = redis_conn_select(client, namespace).await?;
    match (
        key_type.to_ascii_lowercase().as_str(),
        action.to_ascii_lowercase().as_str(),
    ) {
        ("hash", "add") => {
            let f = field.ok_or_else(|| AppError::InvalidInput("Missing hash field".into()))?;
            if f.is_empty() {
                return Err(AppError::InvalidInput("Hash field cannot be empty".into()));
            }
            let v = value.unwrap_or("");
            // Atomically check key still exists as `hash` AND field does not exist (HSETNX semantics) (#6 / #8)
            let lua = r#"
                local t = redis.call('TYPE', KEYS[1]).ok
                if t == 'none' then return 'NONE' end
                if t ~= 'hash' then return 'TYPE:' .. t end
                if redis.call('HEXISTS', KEYS[1], ARGV[1]) == 1 then return 'EXISTS' end
                redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])
                return 'OK'
            "#;
            let status: String = redis::cmd("EVAL")
                .arg(lua)
                .arg(1)
                .arg(key)
                .arg(f)
                .arg(v)
                .query_async(&mut c)
                .await
                .map_err(|e| AppError::Db(e.to_string()))?;
            interpret_redis_lua_mutation_status(
                &status,
                key,
                "hash",
                Some(format!(
                    "Hash 字段 {:?} 已存在，已阻止隐式覆盖。如需修改请确认覆盖。",
                    f
                )),
            )?;
        }
        ("hash", "set") => {
            let f = field.ok_or_else(|| AppError::InvalidInput("Missing hash field".into()))?;
            if f.is_empty() {
                return Err(AppError::InvalidInput("Hash field cannot be empty".into()));
            }
            let v = value.unwrap_or("");
            let lua = r#"
                local t = redis.call('TYPE', KEYS[1]).ok
                if t == 'none' then return 'NONE' end
                if t ~= 'hash' then return 'TYPE:' .. t end
                redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])
                return 'OK'
            "#;
            let status: String = redis::cmd("EVAL")
                .arg(lua)
                .arg(1)
                .arg(key)
                .arg(f)
                .arg(v)
                .query_async(&mut c)
                .await
                .map_err(|e| AppError::Db(e.to_string()))?;
            interpret_redis_lua_mutation_status(&status, key, "hash", None)?;
        }
        ("hash", "del") => {
            let f = field.ok_or_else(|| AppError::InvalidInput("Missing hash field".into()))?;
            let lua = r#"
                local t = redis.call('TYPE', KEYS[1]).ok
                if t == 'none' then return 'NONE' end
                if t ~= 'hash' then return 'TYPE:' .. t end
                redis.call('HDEL', KEYS[1], ARGV[1])
                return 'OK'
            "#;
            let status: String = redis::cmd("EVAL")
                .arg(lua)
                .arg(1)
                .arg(key)
                .arg(f)
                .query_async(&mut c)
                .await
                .map_err(|e| AppError::Db(e.to_string()))?;
            interpret_redis_lua_mutation_status(&status, key, "hash", None)?;
        }
        ("list", "push") => {
            let v = value.unwrap_or("");
            // Atomically verify key still exists as `list` so pushing to an expired queue NEVER recreates a permanent key (#8)
            let lua = r#"
                local t = redis.call('TYPE', KEYS[1]).ok
                if t == 'none' then return 'NONE' end
                if t ~= 'list' then return 'TYPE:' .. t end
                redis.call('RPUSH', KEYS[1], ARGV[1])
                return 'OK'
            "#;
            let status: String = redis::cmd("EVAL")
                .arg(lua)
                .arg(1)
                .arg(key)
                .arg(v)
                .query_async(&mut c)
                .await
                .map_err(|e| AppError::Db(e.to_string()))?;
            interpret_redis_lua_mutation_status(&status, key, "list", None)?;
        }
        ("list", "set") => {
            let idx: i64 = field
                .and_then(|f| f.parse::<i64>().ok())
                .ok_or_else(|| AppError::InvalidInput("Invalid list index".into()))?;
            let v = value.unwrap_or("");
            let lua = r#"
                local t = redis.call('TYPE', KEYS[1]).ok
                if t == 'none' then return 'NONE' end
                if t ~= 'list' then return 'TYPE:' .. t end
                redis.call('LSET', KEYS[1], tonumber(ARGV[1]), ARGV[2])
                return 'OK'
            "#;
            let status: String = redis::cmd("EVAL")
                .arg(lua)
                .arg(1)
                .arg(key)
                .arg(idx)
                .arg(v)
                .query_async(&mut c)
                .await
                .map_err(|e| AppError::Db(e.to_string()))?;
            interpret_redis_lua_mutation_status(&status, key, "list", None)?;
        }
        ("list", "del") => {
            let idx: i64 = field
                .and_then(|f| f.parse::<i64>().ok())
                .filter(|&n| n >= 0)
                .ok_or_else(|| {
                    AppError::InvalidInput(
                        "删除列表元素需要提供有效的非负索引位置（防止重复值误删首项）。".into(),
                    )
                })?;
            let expected = value.ok_or_else(|| {
                AppError::InvalidInput("删除列表元素需要提供预期元素值以校验并发变更。".into())
            })?;
            // Atomically verify TYPE == list AND LINDEX == expected, replace with unique tombstone, and LREM 1 (#5 / #8)
            let tombstone = format!("__nebula_list_del_{}", uuid::Uuid::new_v4());
            let lua = r#"
                local t = redis.call('TYPE', KEYS[1]).ok
                if t == 'none' then return 'NONE' end
                if t ~= 'list' then return 'TYPE:' .. t end
                local cur = redis.call('LINDEX', KEYS[1], tonumber(ARGV[1]))
                if cur == false or cur ~= ARGV[2] then
                    return 'MISMATCH'
                end
                redis.call('LSET', KEYS[1], tonumber(ARGV[1]), ARGV[3])
                local removed = redis.call('LREM', KEYS[1], 1, ARGV[3])
                if removed == 0 then return 'MISMATCH' end
                return 'OK'
            "#;
            let status: String = redis::cmd("EVAL")
                .arg(lua)
                .arg(1)
                .arg(key)
                .arg(idx)
                .arg(expected)
                .arg(&tombstone)
                .query_async(&mut c)
                .await
                .map_err(|e| AppError::Db(e.to_string()))?;
            interpret_redis_lua_mutation_status(&status, key, "list", None)?;
        }
        ("set", "add") => {
            let v = value.unwrap_or("");
            let lua = r#"
                local t = redis.call('TYPE', KEYS[1]).ok
                if t == 'none' then return 'NONE' end
                if t ~= 'set' then return 'TYPE:' .. t end
                redis.call('SADD', KEYS[1], ARGV[1])
                return 'OK'
            "#;
            let status: String = redis::cmd("EVAL")
                .arg(lua)
                .arg(1)
                .arg(key)
                .arg(v)
                .query_async(&mut c)
                .await
                .map_err(|e| AppError::Db(e.to_string()))?;
            interpret_redis_lua_mutation_status(&status, key, "set", None)?;
        }
        ("set", "del") => {
            let v = value.unwrap_or("");
            let lua = r#"
                local t = redis.call('TYPE', KEYS[1]).ok
                if t == 'none' then return 'NONE' end
                if t ~= 'set' then return 'TYPE:' .. t end
                redis.call('SREM', KEYS[1], ARGV[1])
                return 'OK'
            "#;
            let status: String = redis::cmd("EVAL")
                .arg(lua)
                .arg(1)
                .arg(key)
                .arg(v)
                .query_async(&mut c)
                .await
                .map_err(|e| AppError::Db(e.to_string()))?;
            interpret_redis_lua_mutation_status(&status, key, "set", None)?;
        }
        ("zset", "add") => {
            let v = value.ok_or_else(|| AppError::InvalidInput("Missing ZSet member".into()))?;
            let s = score
                .filter(|x| x.is_finite())
                .ok_or_else(|| AppError::InvalidInput("ZSet 分数不能为空且必须是有效数字。".into()))?;
            // Atomically check key still exists as `zset` AND member does NOT already exist (#8 / #11)
            let lua = r#"
                local t = redis.call('TYPE', KEYS[1]).ok
                if t == 'none' then return 'NONE' end
                if t ~= 'zset' then return 'TYPE:' .. t end
                if redis.call('ZSCORE', KEYS[1], ARGV[2]) ~= false then return 'EXISTS' end
                redis.call('ZADD', KEYS[1], ARGV[1], ARGV[2])
                return 'OK'
            "#;
            let status: String = redis::cmd("EVAL")
                .arg(lua)
                .arg(1)
                .arg(key)
                .arg(s)
                .arg(v)
                .query_async(&mut c)
                .await
                .map_err(|e| AppError::Db(e.to_string()))?;
            interpret_redis_lua_mutation_status(
                &status,
                key,
                "zset",
                Some(format!(
                    "ZSet 成员 {:?} 已存在，已阻止隐式改写分数。如需修改请确认更新分数。",
                    v
                )),
            )?;
        }
        ("zset", "set") => {
            let v = value.ok_or_else(|| AppError::InvalidInput("Missing ZSet member".into()))?;
            let s = score
                .filter(|x| x.is_finite())
                .ok_or_else(|| AppError::InvalidInput("ZSet 分数不能为空且必须是有效数字。".into()))?;
            let lua = r#"
                local t = redis.call('TYPE', KEYS[1]).ok
                if t == 'none' then return 'NONE' end
                if t ~= 'zset' then return 'TYPE:' .. t end
                redis.call('ZADD', KEYS[1], ARGV[1], ARGV[2])
                return 'OK'
            "#;
            let status: String = redis::cmd("EVAL")
                .arg(lua)
                .arg(1)
                .arg(key)
                .arg(s)
                .arg(v)
                .query_async(&mut c)
                .await
                .map_err(|e| AppError::Db(e.to_string()))?;
            interpret_redis_lua_mutation_status(&status, key, "zset", None)?;
        }
        ("zset", "del") => {
            let v = value.unwrap_or("");
            let lua = r#"
                local t = redis.call('TYPE', KEYS[1]).ok
                if t == 'none' then return 'NONE' end
                if t ~= 'zset' then return 'TYPE:' .. t end
                redis.call('ZREM', KEYS[1], ARGV[1])
                return 'OK'
            "#;
            let status: String = redis::cmd("EVAL")
                .arg(lua)
                .arg(1)
                .arg(key)
                .arg(v)
                .query_async(&mut c)
                .await
                .map_err(|e| AppError::Db(e.to_string()))?;
            interpret_redis_lua_mutation_status(&status, key, "zset", None)?;
        }
        ("stream", "add") => {
            let f = field.filter(|s| !s.is_empty()).unwrap_or("data");
            let v = value.unwrap_or("");
            let lua = r#"
                local t = redis.call('TYPE', KEYS[1]).ok
                if t == 'none' then return 'NONE' end
                if t ~= 'stream' then return 'TYPE:' .. t end
                redis.call('XADD', KEYS[1], '*', ARGV[1], ARGV[2])
                return 'OK'
            "#;
            let status: String = redis::cmd("EVAL")
                .arg(lua)
                .arg(1)
                .arg(key)
                .arg(f)
                .arg(v)
                .query_async(&mut c)
                .await
                .map_err(|e| AppError::Db(e.to_string()))?;
            interpret_redis_lua_mutation_status(&status, key, "stream", None)?;
        }
        ("ttl", "set") => {
            let ttl = validate_redis_ttl_value(score)?;
            // Atomically verify key exists before EXPIRE / PERSIST so expired keys NEVER report success (#9)
            let lua = r#"
                if redis.call('EXISTS', KEYS[1]) == 0 then
                    return 'NONE'
                end
                local ttl = tonumber(ARGV[1])
                if ttl == -1 then
                    redis.call('PERSIST', KEYS[1])
                    return 'OK'
                else
                    local ok = redis.call('EXPIRE', KEYS[1], ttl)
                    if ok == 1 then return 'OK' else return 'NONE' end
                end
            "#;
            let status: String = redis::cmd("EVAL")
                .arg(lua)
                .arg(1)
                .arg(key)
                .arg(ttl)
                .query_async(&mut c)
                .await
                .map_err(|e| AppError::Db(e.to_string()))?;
            if status != "OK" {
                return Err(AppError::NotFound(format!(
                    "Redis 键 {:?} 已过期或不存在，无法修改有效期，请刷新列表。",
                    key
                )));
            }
        }
        _ => {
            return Err(AppError::InvalidInput(format!(
                "Unsupported Redis edit: {}/{}",
                key_type, action
            )));
        }
    }
    let _ = redis_value_to_json(redis::Value::Okay);
    Ok(())
}

// ==================== MongoDB Aggregation, Sort/Projection & Indexes ====================

pub async fn mongo_find_advanced(
    client: &mongodb::Client,
    namespace: &str,
    collection: &str,
    filter_json: Option<&str>,
    sort_json: Option<&str>,
    projection_json: Option<&str>,
    limit: i64,
    offset: u64,
) -> AppResult<DbQueryResult> {
    let start = Instant::now();
    let coll = client.database(namespace).collection::<Document>(collection);

    let filter: Document = match filter_json.filter(|s| !s.trim().is_empty()) {
        Some(raw) => {
            let v: Value =
                serde_json::from_str(raw).map_err(|e| AppError::InvalidInput(e.to_string()))?;
            bson::to_document(&v).map_err(|e| AppError::InvalidInput(e.to_string()))?
        }
        None => doc! {},
    };
    let sort_doc: Option<Document> = match sort_json.filter(|s| !s.trim().is_empty()) {
        Some(raw) => {
            let v: Value =
                serde_json::from_str(raw).map_err(|e| AppError::InvalidInput(e.to_string()))?;
            Some(bson::to_document(&v).map_err(|e| AppError::InvalidInput(e.to_string()))?)
        }
        None => None,
    };
    let proj_doc: Option<Document> = match projection_json.filter(|s| !s.trim().is_empty()) {
        Some(raw) => {
            let v: Value =
                serde_json::from_str(raw).map_err(|e| AppError::InvalidInput(e.to_string()))?;
            Some(bson::to_document(&v).map_err(|e| AppError::InvalidInput(e.to_string()))?)
        }
        None => None,
    };

    let total_rows = coll.count_documents(filter.clone()).await.ok();

    let mut opts = FindOptions::builder().limit(limit).skip(offset).build();
    opts.sort = sort_doc;
    opts.projection = proj_doc;

    let mut cursor = coll
        .find(filter)
        .with_options(opts)
        .await
        .map_err(|e| AppError::Db(e.to_string()))?;

    let mut docs_json: Vec<Value> = Vec::new();
    while let Some(d) = cursor
        .try_next()
        .await
        .map_err(|e| AppError::Db(e.to_string()))?
    {
        docs_json.push(bson::Bson::Document(d).into_relaxed_extjson());
    }

    Ok(mongo_docs_to_result(docs_json, start, total_rows))
}

pub async fn mongo_aggregate(
    client: &mongodb::Client,
    namespace: &str,
    collection: &str,
    pipeline_json: &str,
) -> AppResult<DbQueryResult> {
    let start = Instant::now();
    let v: Value =
        serde_json::from_str(pipeline_json).map_err(|e| AppError::InvalidInput(e.to_string()))?;
    let arr = v
        .as_array()
        .ok_or_else(|| AppError::InvalidInput("Aggregation pipeline must be a JSON array".into()))?;
    let mut stages = Vec::with_capacity(arr.len());
    for item in arr {
        let d = bson::to_document(item).map_err(|e| AppError::InvalidInput(e.to_string()))?;
        stages.push(d);
    }

    let coll = client.database(namespace).collection::<Document>(collection);
    let mut cursor = coll
        .aggregate(stages)
        .await
        .map_err(|e| AppError::Db(e.to_string()))?;

    let mut docs_json = Vec::new();
    while let Some(d) = cursor
        .try_next()
        .await
        .map_err(|e| AppError::Db(e.to_string()))?
    {
        docs_json.push(bson::Bson::Document(d).into_relaxed_extjson());
        if docs_json.len() >= 1000 {
            break;
        }
    }
    Ok(mongo_docs_to_result(docs_json, start, None))
}

fn mongo_docs_to_result(
    docs_json: Vec<Value>,
    start: Instant,
    total_rows: Option<u64>,
) -> DbQueryResult {
    let mut key_order: Vec<String> = Vec::new();
    let mut seen: HashMap<String, usize> = HashMap::new();
    for doc_val in &docs_json {
        if let Some(obj) = doc_val.as_object() {
            for k in obj.keys() {
                if !seen.contains_key(k) {
                    seen.insert(k.clone(), key_order.len());
                    key_order.push(k.clone());
                }
            }
        }
    }
    let rows: Vec<Vec<Value>> = docs_json
        .iter()
        .map(|doc_val| {
            let obj = doc_val.as_object();
            key_order
                .iter()
                .map(|k| obj.and_then(|o| o.get(k)).cloned().unwrap_or(Value::Null))
                .collect()
        })
        .collect();
    let affected = rows.len() as u64;
    DbQueryResult {
        columns: key_order,
        rows,
        affected_rows: affected,
        execution_ms: start.elapsed().as_millis() as u64,
        raw_json: Some(Value::Array(docs_json)),
        message: None,
        total_rows,
    }
}

pub async fn mongo_list_indexes(
    client: &mongodb::Client,
    namespace: &str,
    collection: &str,
) -> AppResult<Vec<MongoIndexInfo>> {
    let db = client.database(namespace);
    let res = db
        .run_command(doc! { "listIndexes": collection })
        .await
        .map_err(|e| AppError::Db(e.to_string()))?;
    let mut out = Vec::new();
    if let Ok(cursor) = res.get_document("cursor") {
        if let Ok(batch) = cursor.get_array("firstBatch") {
            for item in batch {
                if let Some(d) = item.as_document() {
                    let name = d.get_str("name").unwrap_or("").to_string();
                    let unique = d.get_bool("unique").unwrap_or(false);
                    let keys_json = d
                        .get_document("key")
                        .ok()
                        .map(|k| bson::Bson::Document(k.clone()).into_relaxed_extjson().to_string())
                        .unwrap_or_else(|| "{}".into());
                    out.push(MongoIndexInfo {
                        name,
                        keys_json,
                        unique,
                    });
                }
            }
        }
    }
    Ok(out)
}

pub async fn mongo_create_index(
    client: &mongodb::Client,
    namespace: &str,
    collection: &str,
    keys_json: &str,
    unique: bool,
) -> AppResult<String> {
    let v: Value =
        serde_json::from_str(keys_json).map_err(|e| AppError::InvalidInput(e.to_string()))?;
    let key_doc = bson::to_document(&v).map_err(|e| AppError::InvalidInput(e.to_string()))?;
    let idx_name = key_doc
        .iter()
        .map(|(k, v)| format!("{}_{}", k, v))
        .collect::<Vec<_>>()
        .join("_");
    let mut spec = doc! { "key": key_doc, "name": &idx_name };
    if unique {
        spec.insert("unique", true);
    }
    client
        .database(namespace)
        .run_command(doc! { "createIndexes": collection, "indexes": [spec] })
        .await
        .map_err(|e| AppError::Db(e.to_string()))?;
    Ok(idx_name)
}

// ==================== Global Find in Database (SQL) ====================

fn escape_like_sql_literal(keyword: &str) -> String {
    keyword
        .replace('\\', "\\\\")
        .replace('\'', "''")
        .replace('%', "\\%")
        .replace('_', "\\_")
}

fn is_searchable_column(data_type: &str) -> bool {
    let lower = data_type.to_lowercase();
    !lower.contains("blob")
        && !lower.contains("binary")
        && !lower.contains("bytea")
        && !lower.contains("geometry")
}

fn detect_matched_columns(
    columns: &[String],
    rows: &[Vec<Value>],
    keyword_lower: &str,
) -> Vec<String> {
    let mut matched = Vec::new();
    for (c_idx, col) in columns.iter().enumerate() {
        let hit = rows.iter().any(|r| {
            r.get(c_idx).map_or(false, |v| match v {
                Value::Null => false,
                Value::String(s) => s.to_lowercase().contains(keyword_lower),
                other => other.to_string().to_lowercase().contains(keyword_lower),
            })
        });
        if hit {
            matched.push(col.clone());
        }
    }
    matched
}

pub async fn mysql_search_database(
    pool: &MySqlPool,
    namespace: &str,
    keyword: &str,
    max_rows_per_table: u32,
) -> AppResult<Vec<DbSearchHit>> {
    let kw = keyword.trim();
    if kw.is_empty() {
        return Ok(Vec::new());
    }
    let kw_lower = kw.to_lowercase();
    let escaped = escape_like_sql_literal(kw);
    let like_pat = format!("'%{}%'", escaped);
    let limit = max_rows_per_table.clamp(1, 20);

    let objects = mysql_list_objects(pool, namespace).await?;
    let mut hits = Vec::new();

    for obj in objects.into_iter().filter(|o| o.kind != "view").take(150) {
        let cols = match mysql_describe_object(pool, namespace, &obj.name).await {
            Ok(c) => c,
            Err(_) => continue,
        };
        let search_cols: Vec<String> = cols
            .iter()
            .filter(|c| is_searchable_column(&c.data_type))
            .map(|c| {
                format!(
                    "LOWER(CAST({} AS CHAR)) LIKE LOWER({}) ESCAPE '\\\\'",
                    quote_mysql_ident(&c.name),
                    like_pat
                )
            })
            .collect();
        if search_cols.is_empty() {
            continue;
        }
        let q_tbl = format!(
            "{}.{}",
            quote_mysql_ident(namespace),
            quote_mysql_ident(&obj.name)
        );
        let where_clause = search_cols.join(" OR ");
        let count_sql = format!("SELECT COUNT(*) FROM {} WHERE {}", q_tbl, where_clause);
        let matched_rows: u64 = match sqlx::raw_sql(sqlx::AssertSqlSafe(count_sql))
            .fetch_one(pool)
            .await
        {
            Ok(row) => {
                let n = row
                    .try_get::<i64, _>(0)
                    .ok()
                    .map(|v| v.max(0) as u64)
                    .or_else(|| row.try_get::<u64, _>(0).ok())
                    .or_else(|| mysql_str(&row, 0).parse::<u64>().ok())
                    .unwrap_or(0);
                if n > 0 { n } else { continue }
            }
            _ => continue,
        };
        let sample_sql = format!(
            "SELECT * FROM {} WHERE {} LIMIT {}",
            q_tbl, where_clause, limit
        );
        if let Ok(res) = mysql_execute_query(pool, Some(namespace), &sample_sql).await {
            let matched_columns = detect_matched_columns(&res.columns, &res.rows, &kw_lower);
            hits.push(DbSearchHit {
                table: obj.name,
                matched_rows,
                matched_columns,
                sample_columns: res.columns,
                sample_rows: res.rows,
            });
        }
    }

    hits.sort_by(|a, b| b.matched_rows.cmp(&a.matched_rows));
    Ok(hits)
}

pub async fn pg_search_database(
    pool: &PgPool,
    namespace: &str,
    keyword: &str,
    max_rows_per_table: u32,
) -> AppResult<Vec<DbSearchHit>> {
    let kw = keyword.trim();
    if kw.is_empty() {
        return Ok(Vec::new());
    }
    let kw_lower = kw.to_lowercase();
    let escaped = escape_like_sql_literal(kw);
    let like_pat = format!("'%{}%'", escaped);
    let limit = max_rows_per_table.clamp(1, 20);

    let objects = pg_list_objects(pool, namespace).await?;
    let mut hits = Vec::new();

    for obj in objects.into_iter().filter(|o| o.kind != "view").take(150) {
        let cols = match pg_describe_object(pool, namespace, &obj.name).await {
            Ok(c) => c,
            Err(_) => continue,
        };
        let search_cols: Vec<String> = cols
            .iter()
            .filter(|c| is_searchable_column(&c.data_type))
            .map(|c| {
                format!(
                    "CAST({} AS TEXT) ILIKE {} ESCAPE '\\'",
                    quote_pg_ident(&c.name),
                    like_pat
                )
            })
            .collect();
        if search_cols.is_empty() {
            continue;
        }
        let q_tbl = format!(
            "{}.{}",
            quote_pg_ident(namespace),
            quote_pg_ident(&obj.name)
        );
        let where_clause = search_cols.join(" OR ");
        let count_sql = format!("SELECT COUNT(*) FROM {} WHERE {}", q_tbl, where_clause);
        let matched_rows: u64 =
            match sqlx::query_scalar::<_, i64>(sqlx::AssertSqlSafe(count_sql))
                .fetch_one(pool)
                .await
        {
            Ok(n) if n > 0 => n as u64,
            _ => continue,
        };
        let sample_sql = format!(
            "SELECT * FROM {} WHERE {} LIMIT {}",
            q_tbl, where_clause, limit
        );
        if let Ok(res) = pg_execute_query(pool, Some(namespace), &sample_sql).await {
            let matched_columns = detect_matched_columns(&res.columns, &res.rows, &kw_lower);
            hits.push(DbSearchHit {
                table: obj.name,
                matched_rows,
                matched_columns,
                sample_columns: res.columns,
                sample_rows: res.rows,
            });
        }
    }

    hits.sort_by(|a, b| b.matched_rows.cmp(&a.matched_rows));
    Ok(hits)
}

pub async fn sqlite_search_database(
    conn: Arc<Mutex<rusqlite::Connection>>,
    keyword: &str,
    max_rows_per_table: u32,
) -> AppResult<Vec<DbSearchHit>> {
    let kw = keyword.trim().to_string();
    if kw.is_empty() {
        return Ok(Vec::new());
    }
    let kw_lower = kw.to_lowercase();
    let escaped = escape_like_sql_literal(&kw);
    let like_pat = format!("'%{}%'", escaped);
    let limit = max_rows_per_table.clamp(1, 20);

    let objects = sqlite_list_objects(&conn).await?;
    let mut hits = Vec::new();

    for obj in objects.into_iter().filter(|o| o.kind != "view").take(150) {
        let cols = match sqlite_describe_object(&conn, &obj.name).await {
            Ok(c) => c,
            Err(_) => continue,
        };
        let search_cols: Vec<String> = cols
            .iter()
            .filter(|c| is_searchable_column(&c.data_type))
            .map(|c| {
                format!(
                    "LOWER(CAST({} AS TEXT)) LIKE LOWER({}) ESCAPE '\\'",
                    quote_pg_ident(&c.name),
                    like_pat
                )
            })
            .collect();
        if search_cols.is_empty() {
            continue;
        }
        let q_tbl = quote_pg_ident(&obj.name);
        let where_clause = search_cols.join(" OR ");
        let count_sql = format!("SELECT COUNT(*) FROM {} WHERE {}", q_tbl, where_clause);
        let matched_rows: u64 = match sqlite_execute_query(&conn, &count_sql).await {
            Ok(r) => r
                .rows
                .first()
                .and_then(|row| row.first())
                .and_then(|v| v.as_u64())
                .unwrap_or(0),
            Err(_) => 0,
        };
        if matched_rows == 0 {
            continue;
        }
        let sample_sql = format!(
            "SELECT * FROM {} WHERE {} LIMIT {}",
            q_tbl, where_clause, limit
        );
        if let Ok(res) = sqlite_execute_query(&conn, &sample_sql).await {
            let matched_columns = detect_matched_columns(&res.columns, &res.rows, &kw_lower);
            hits.push(DbSearchHit {
                table: obj.name,
                matched_rows,
                matched_columns,
                sample_columns: res.columns,
                sample_rows: res.rows,
            });
        }
    }

    hits.sort_by(|a, b| b.matched_rows.cmp(&a.matched_rows));
    Ok(hits)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn sqlite_dump_exports_over_50k_rows_preserves_blobs_and_rejects_missing_tables() {
        let src = rusqlite::Connection::open_in_memory().unwrap();
        src.execute_batch(
            "CREATE TABLE big_tbl (id INTEGER PRIMARY KEY, label TEXT, payload BLOB); \
             CREATE INDEX idx_big_label ON big_tbl(label);",
        )
        .unwrap();

        let blob_45: Vec<u8> = (0u8..45u8).collect();
        src.execute_batch("BEGIN TRANSACTION;").unwrap();
        {
            let mut stmt = src
                .prepare("INSERT INTO big_tbl (id, label, payload) VALUES (?1, ?2, ?3)")
                .unwrap();
            for i in 1..=50_001i64 {
                if i == 1 {
                    stmt.execute(rusqlite::params![i, "first'row", &blob_45]).unwrap();
                } else {
                    stmt.execute(rusqlite::params![i, format!("row_{}", i), Option::<Vec<u8>>::None])
                        .unwrap();
                }
            }
        }
        src.execute_batch("COMMIT;").unwrap();

        let src_arc = Arc::new(Mutex::new(src));

        // Nonexistent table must return an explicit error
        let missing = sqlite_dump_sql(&src_arc, &["does_not_exist".to_string()], true, true).await;
        assert!(missing.is_err());

        // Dump full 50,001-row table with schema + BLOB
        let dumped = sqlite_dump_sql(&src_arc, &["big_tbl".to_string()], true, true)
            .await
            .expect("dump must succeed");
        assert_eq!(dumped.total_rows, 50_001);
        assert_eq!(dumped.table_stats.len(), 1);
        assert_eq!(dumped.table_stats[0].rows_exported, 50_001);
        assert!(dumped.sql.contains("CREATE INDEX idx_big_label"));

        // Restore into a fresh SQLite DB and verify exact row count & exact 45-byte BLOB type/bytes!
        let dst = rusqlite::Connection::open_in_memory().unwrap();
        dst.execute_batch(&dumped.sql).expect("restore must succeed");

        let restored_count: i64 = dst
            .query_row("SELECT COUNT(*) FROM big_tbl", [], |r| r.get(0))
            .unwrap();
        assert_eq!(restored_count, 50_001);

        let (restored_type, restored_blob, restored_label): (String, Vec<u8>, String) = dst
            .query_row(
                "SELECT typeof(payload), payload, label FROM big_tbl WHERE id = 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(restored_type, "blob");
        assert_eq!(restored_blob, blob_45);
        assert_eq!(restored_label, "first'row");
    }

    #[test]
    fn redis_ttl_validation_and_glob_escape_enforce_r10_safety_guards() {
        // R10 #2: Strict TTL validation rejects missing, 0, decimals, NaN, and < -1
        assert!(validate_redis_ttl_value(None).is_err());
        assert!(validate_redis_ttl_value(Some(0.0)).is_err());
        assert!(validate_redis_ttl_value(Some(0.5)).is_err());
        assert!(validate_redis_ttl_value(Some(-2.0)).is_err());
        assert!(validate_redis_ttl_value(Some(f64::NAN)).is_err());
        assert_eq!(validate_redis_ttl_value(Some(-1.0)).unwrap(), -1);
        assert_eq!(validate_redis_ttl_value(Some(60.0)).unwrap(), 60);

        // R10 #3: Glob metacharacters in Redis key prefixes are escaped literally
        assert_eq!(escape_redis_glob_literal("job[12]:"), "job\\[12\\]:");
        assert_eq!(escape_redis_glob_literal("a*b?c\\d:"), "a\\*b\\?c\\\\d:");

        // R11 #5/#8/#11: Atomic Lua mutation status interpreter rejects expired keys, type changes, and duplicates
        assert!(interpret_redis_lua_mutation_status("OK", "k", "list", None).is_ok());
        assert!(interpret_redis_lua_mutation_status("NONE", "k", "list", None).is_err());
        let type_err = interpret_redis_lua_mutation_status("TYPE:hash", "k", "string", None)
            .expect_err("type change must fail");
        assert!(type_err.to_string().contains("hash"));
        assert!(interpret_redis_lua_mutation_status("EXISTS", "k", "zset", None).is_err());
    }

    #[tokio::test]
    async fn live_isolated_redis_verifies_r11_select_type_ttl_overwrite_and_collection_atomicity() {
        let redis_bin = [
            std::path::PathBuf::from(r"C:\Program Files\Redis\redis-server.exe"),
            std::path::PathBuf::from("redis-server"),
        ]
        .into_iter()
        .find(|p| p.exists());
        let Some(bin) = redis_bin else {
            return;
        };

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);

        let work_dir = std::env::temp_dir().join(format!("nebula_redis_r11_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&work_dir).unwrap();

        let mut child = std::process::Command::new(&bin)
            .arg("--bind")
            .arg("127.0.0.1")
            .arg("--port")
            .arg(port.to_string())
            .arg("--databases")
            .arg("1")
            .arg("--save")
            .arg("")
            .arg("--appendonly")
            .arg("no")
            .arg("--dir")
            .arg(&work_dir)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("spawn isolated redis-server");

        let client = redis::Client::open(format!("redis://127.0.0.1:{}/0", port)).unwrap();
        let mut ready = false;
        for _ in 0..40 {
            if let Ok(mut c) = client.get_multiplexed_async_connection().await {
                if redis::cmd("PING").query_async::<String>(&mut c).await.is_ok() {
                    ready = true;
                    break;
                }
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        assert!(ready, "isolated redis-server failed to start");

        let test_res = async {
            // Seed db0 with a string key
            crate::db::nosql_drivers::redis_set_key(
                &client,
                "db0",
                "sample:key",
                "string",
                serde_json::json!("v1"),
                Some(7200),
                false,
                false,
            )
            .await
            .unwrap();

            // R11 #3: SELECT db1 on a 1-DB server MUST fail and NEVER touch db0!
            assert!(
                redis_preview_delete_prefix(&client, "db1", "sample:").await.is_err(),
                "preview on invalid db1 must fail"
            );
            assert!(
                redis_edit_collection(&client, "db1", "sample:key", "ttl", "set", None, None, Some(120.0))
                    .await
                    .is_err(),
                "TTL edit on invalid db1 must fail"
            );
            let d0 = crate::db::nosql_drivers::redis_get_key_detail(&client, "db0", "sample:key", 0, 50)
                .await
                .unwrap();
            assert!(d0.ttl_secs > 6000, "db0 key TTL must remain untouched (~7200), got {}", d0.ttl_secs);

            // R11 #7: Overwrite string with new TTL=60 (preserve_ttl=false, overwrite=true)
            crate::db::nosql_drivers::redis_set_key(
                &client,
                "db0",
                "sample:key",
                "string",
                serde_json::json!("v2"),
                Some(60),
                false,
                true,
            )
            .await
            .unwrap();
            let d0_after =
                crate::db::nosql_drivers::redis_get_key_detail(&client, "db0", "sample:key", 0, 50)
                    .await
                    .unwrap();
            assert_eq!(d0_after.value, serde_json::json!("v2"));
            assert!(d0_after.ttl_secs > 0 && d0_after.ttl_secs <= 60);

            // R11 #5: Replace key with Hash, then attempt preserve_ttl string save -> MUST fail & keep Hash!
            crate::db::nosql_drivers::redis_set_key(
                &client,
                "db0",
                "sample:key",
                "hash",
                serde_json::json!({"f1": "a", "f2": "b"}),
                Some(-1),
                false,
                true,
            )
            .await
            .unwrap();
            let type_mismatch_err = crate::db::nosql_drivers::redis_set_key(
                &client,
                "db0",
                "sample:key",
                "string",
                serde_json::json!("stale string"),
                None,
                true,
                false,
            )
            .await
            .expect_err("saving stale string editor over a Hash must fail");
            assert!(type_mismatch_err.to_string().contains("hash"));
            let still_hash =
                crate::db::nosql_drivers::redis_get_key_detail(&client, "db0", "sample:key", 0, 50)
                    .await
                    .unwrap();
            assert_eq!(still_hash.key_type, "hash");

            // R11 #8 & #9: Operations on nonexistent/expired key MUST fail and NEVER recreate permanent key
            assert!(
                redis_edit_collection(&client, "db0", "expired:list", "list", "push", None, Some("item"), None)
                    .await
                    .is_err()
            );
            assert!(
                redis_edit_collection(&client, "db0", "expired:hash", "hash", "add", Some("f"), Some("v"), None)
                    .await
                    .is_err()
            );
            assert!(
                redis_edit_collection(&client, "db0", "expired:set", "set", "add", None, Some("m"), None)
                    .await
                    .is_err()
            );
            assert!(
                redis_edit_collection(&client, "db0", "expired:zset", "zset", "add", None, Some("m"), Some(1.0))
                    .await
                    .is_err()
            );
            assert!(
                redis_edit_collection(&client, "db0", "expired:key", "ttl", "set", None, None, Some(60.0))
                    .await
                    .is_err()
            );
            assert!(
                redis_edit_collection(&client, "db0", "expired:key", "ttl", "set", None, None, Some(-1.0))
                    .await
                    .is_err()
            );
            let mut raw_c = client.get_multiplexed_async_connection().await.unwrap();
            let recreated: i64 = redis::cmd("EXISTS")
                .arg("expired:list")
                .query_async(&mut raw_c)
                .await
                .unwrap();
            assert_eq!(recreated, 0, "expired list must NOT be recreated");

            // R11 #11: ZSet add rejects existing member alice (score 99) and empty/None score; set updates cleanly
            crate::db::nosql_drivers::redis_set_key(
                &client,
                "db0",
                "board",
                "zset",
                serde_json::json!([{"member": "alice", "score": 99}]),
                Some(-1),
                false,
                false,
            )
            .await
            .unwrap();
            assert!(
                redis_edit_collection(&client, "db0", "board", "zset", "add", None, Some("alice"), None)
                    .await
                    .is_err()
            );
            assert!(
                redis_edit_collection(&client, "db0", "board", "zset", "add", None, Some("alice"), Some(0.0))
                    .await
                    .is_err()
            );
            let score_after_blocked: f64 = redis::cmd("ZSCORE")
                .arg("board")
                .arg("alice")
                .query_async(&mut raw_c)
                .await
                .unwrap();
            assert_eq!(score_after_blocked, 99.0);
            redis_edit_collection(&client, "db0", "board", "zset", "set", None, Some("alice"), Some(150.0))
                .await
                .unwrap();
            let score_after_set: f64 = redis::cmd("ZSCORE")
                .arg("board")
                .arg("alice")
                .query_async(&mut raw_c)
                .await
                .unwrap();
            assert_eq!(score_after_set, 150.0);

            // PERSIST on an already-persistent existing key succeeds cleanly
            redis_edit_collection(&client, "db0", "board", "ttl", "set", None, None, Some(-1.0))
                .await
                .unwrap();
        };

        let res = std::panic::AssertUnwindSafe(test_res);
        let outcome = futures_util::FutureExt::catch_unwind(res).await;
        let _ = child.kill();
        let _ = child.wait();
        let _ = std::fs::remove_dir_all(&work_dir);
        if let Err(p) = outcome {
            std::panic::resume_unwind(p);
        }
    }
}
