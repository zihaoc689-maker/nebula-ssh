use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use std::time::Instant;

use futures_util::TryStreamExt;
use mongodb::bson::{self, doc, Document};
use mongodb::options::FindOptions;
use serde_json::{json, Value};
use sqlx::{Column, Executor, MySqlPool, PgPool, Row, TypeInfo, ValueRef};
use tokio::sync::Mutex;

use crate::db::nosql_drivers::redis_value_to_json;
use crate::db::sql_drivers::{
    mysql_describe_object, mysql_execute_query, mysql_list_objects, pg_describe_object,
    pg_execute_query, pg_list_objects, quote_mysql_ident, quote_mysql_str, quote_pg_ident,
    sqlite_describe_object, sqlite_execute_query, sqlite_list_objects,
};
use crate::error::{AppError, AppResult};
use crate::models::{
    DbColumnInfo, DbErDiagram, DbErTableNode, DbForeignKeyInfo, DbIndexInfo, DbQueryResult,
    DbRoutineItem, DbSearchHit, DbTableMetadata, MongoIndexInfo,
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
    let idx_rows = pool.fetch_all(idx_sql.as_str()).await.unwrap_or_default();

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
    let fk_rows = pool.fetch_all(fk_sql.as_str()).await.unwrap_or_default();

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
    let col_rows = pool
        .fetch_all(col_sql.as_str())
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
    let fk_rows = pool.fetch_all(fk_sql.as_str()).await.unwrap_or_default();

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
    if let Ok(rows) = pool.fetch_all(rtn_sql.as_str()).await {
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
    if let Ok(rows) = pool.fetch_all(trig_sql.as_str()).await {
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

// ==================== Logical SQL Dump ====================

fn sql_literal(val: &Value) -> String {
    match val {
        Value::Null => "NULL".into(),
        Value::Bool(b) => if *b { "TRUE" } else { "FALSE" }.into(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => format!("'{}'", s.replace('\'', "''")),
        other => format!("'{}'", other.to_string().replace('\'', "''")),
    }
}

fn append_insert_batches(
    out: &mut String,
    qualified_table: &str,
    columns: &[String],
    rows: &[Vec<Value>],
    quote_fn: fn(&str) -> String,
) {
    if columns.is_empty() || rows.is_empty() {
        return;
    }
    let col_list = columns.iter().map(|c| quote_fn(c)).collect::<Vec<_>>().join(", ");
    for chunk in rows.chunks(100) {
        out.push_str(&format!("INSERT INTO {} ({}) VALUES\n", qualified_table, col_list));
        for (i, row) in chunk.iter().enumerate() {
            let vals = (0..columns.len())
                .map(|c| sql_literal(row.get(c).unwrap_or(&Value::Null)))
                .collect::<Vec<_>>()
                .join(", ");
            out.push_str(&format!(
                "  ({}){}\n",
                vals,
                if i + 1 == chunk.len() { ";" } else { "," }
            ));
        }
        out.push('\n');
    }
}

pub async fn mysql_dump_sql(
    pool: &MySqlPool,
    namespace: &str,
    tables: &[String],
    include_schema: bool,
    include_data: bool,
) -> AppResult<String> {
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

    let mut out = format!(
        "-- Nebula SSH SQL Dump (MySQL)\n-- Database: {}\n-- Tables: {}\n\nSET FOREIGN_KEY_CHECKS = 0;\n\n",
        namespace,
        target_tables.len()
    );

    for tbl in target_tables {
        let q_tbl = quote_mysql_ident(&tbl);
        if include_schema {
            if let Ok(ddl) = mysql_routine_definition(pool, namespace, &tbl, "table").await {
                out.push_str(&format!("DROP TABLE IF EXISTS {};\n{};\n\n", q_tbl, ddl));
            }
        }
        if include_data {
            let sql = format!(
                "SELECT * FROM {}.{} LIMIT 50000",
                quote_mysql_ident(namespace),
                q_tbl
            );
            if let Ok(res) = mysql_execute_query(pool, Some(namespace), &sql).await {
                append_insert_batches(&mut out, &q_tbl, &res.columns, &res.rows, quote_mysql_ident);
            }
        }
    }

    out.push_str("SET FOREIGN_KEY_CHECKS = 1;\n");
    Ok(out)
}

pub async fn pg_dump_sql(
    pool: &PgPool,
    namespace: &str,
    tables: &[String],
    include_schema: bool,
    include_data: bool,
) -> AppResult<String> {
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

    let mut out = format!(
        "-- Nebula SSH SQL Dump (PostgreSQL)\n-- Schema: {}\n-- Tables: {}\n\n",
        namespace,
        target_tables.len()
    );

    for tbl in target_tables {
        let q_tbl = format!("{}.{}", quote_pg_ident(namespace), quote_pg_ident(&tbl));
        if include_schema {
            if let Ok(cols) = pg_describe_object(pool, namespace, &tbl).await {
                let defs = cols
                    .iter()
                    .map(|c| {
                        format!(
                            "  {} {}{}",
                            quote_pg_ident(&c.name),
                            c.data_type,
                            if c.nullable { "" } else { " NOT NULL" }
                        )
                    })
                    .collect::<Vec<_>>()
                    .join(",\n");
                out.push_str(&format!(
                    "DROP TABLE IF EXISTS {} CASCADE;\nCREATE TABLE {} (\n{}\n);\n\n",
                    q_tbl, q_tbl, defs
                ));
            }
        }
        if include_data {
            let sql = format!("SELECT * FROM {} LIMIT 50000", q_tbl);
            if let Ok(res) = pg_execute_query(pool, Some(namespace), &sql).await {
                append_insert_batches(&mut out, &q_tbl, &res.columns, &res.rows, quote_pg_ident);
            }
        }
    }
    Ok(out)
}

pub async fn sqlite_dump_sql(
    conn: &Arc<Mutex<rusqlite::Connection>>,
    tables: &[String],
    include_schema: bool,
    include_data: bool,
) -> AppResult<String> {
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

    let mut out = format!(
        "-- Nebula SSH SQL Dump (SQLite)\n-- Tables: {}\n\nPRAGMA foreign_keys = OFF;\nBEGIN TRANSACTION;\n\n",
        target_tables.len()
    );

    for tbl in target_tables {
        let q_tbl = quote_pg_ident(&tbl);
        if include_schema {
            if let Ok(ddl) = sqlite_routine_definition(conn, &tbl).await {
                if !ddl.trim().is_empty() {
                    out.push_str(&format!("DROP TABLE IF EXISTS {};\n{};\n\n", q_tbl, ddl.trim_end_matches(';')));
                }
            }
        }
        if include_data {
            let sql = format!("SELECT * FROM {} LIMIT 50000", q_tbl);
            if let Ok(res) = sqlite_execute_query(conn, &sql).await {
                append_insert_batches(&mut out, &q_tbl, &res.columns, &res.rows, quote_pg_ident);
            }
        }
    }
    out.push_str("COMMIT;\nPRAGMA foreign_keys = ON;\n");
    Ok(out)
}

// ==================== Pinned Transaction Connection Execution ====================

pub async fn mysql_exec_on_conn(
    conn: &mut sqlx::pool::PoolConnection<sqlx::MySql>,
    namespace: Option<&str>,
    query: &str,
) -> AppResult<DbQueryResult> {
    let start = Instant::now();
    if let Some(ns) = namespace.filter(|s| !s.trim().is_empty()) {
        let use_sql = format!("USE {}", quote_mysql_ident(ns));
        let _ = (&mut **conn).execute(use_sql.as_str()).await;
    }
    let upper = query.trim_start().to_ascii_uppercase();
    let returns_rows = upper.starts_with("SELECT")
        || upper.starts_with("SHOW")
        || upper.starts_with("DESCRIBE")
        || upper.starts_with("DESC ")
        || upper.starts_with("EXPLAIN")
        || upper.starts_with("WITH ");

    if returns_rows {
        let rows = (&mut **conn)
            .fetch_all(query)
            .await
            .map_err(|e| AppError::Db(e.to_string()))?;
        let columns: Vec<String> = rows
            .first()
            .map(|r| r.columns().iter().map(|c| c.name().to_string()).collect())
            .unwrap_or_default();
        let data: Vec<Vec<Value>> = rows
            .iter()
            .map(|r| {
                (0..r.len())
                    .map(|i| mysql_generic_cell(r, i))
                    .collect()
            })
            .collect();
        let count = data.len() as u64;
        Ok(DbQueryResult {
            columns,
            rows: data,
            affected_rows: count,
            execution_ms: start.elapsed().as_millis() as u64,
            raw_json: None,
            message: None,
            total_rows: None,
        })
    } else {
        let res = (&mut **conn)
            .execute(query)
            .await
            .map_err(|e| AppError::Db(e.to_string()))?;
        let affected = res.rows_affected();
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

fn mysql_generic_cell(row: &sqlx::mysql::MySqlRow, idx: usize) -> Value {
    if let Ok(raw) = row.try_get_raw(idx) {
        if raw.is_null() {
            return Value::Null;
        }
    }
    let tn = row.column(idx).type_info().name().to_ascii_uppercase();
    if matches!(tn.as_str(), "TINYINT" | "SMALLINT" | "INT" | "MEDIUMINT" | "BIGINT") {
        if let Ok(v) = row.try_get::<i64, _>(idx) {
            return json!(v);
        }
    }
    if matches!(tn.as_str(), "FLOAT" | "DOUBLE" | "DECIMAL") {
        if let Ok(v) = row.try_get::<f64, _>(idx) {
            return json!(v);
        }
    }
    if let Ok(s) = row.try_get::<String, _>(idx) {
        return Value::String(s);
    }
    if let Ok(b) = row.try_get::<Vec<u8>, _>(idx) {
        return Value::String(String::from_utf8_lossy(&b).to_string());
    }
    Value::Null
}

pub async fn pg_exec_on_conn(
    conn: &mut sqlx::pool::PoolConnection<sqlx::Postgres>,
    namespace: Option<&str>,
    query: &str,
) -> AppResult<DbQueryResult> {
    let start = Instant::now();
    if let Some(ns) = namespace.filter(|s| !s.trim().is_empty()) {
        let sp = format!("SET search_path TO {}", quote_pg_ident(ns));
        let _ = (&mut **conn).execute(sp.as_str()).await;
    }
    let upper = query.trim_start().to_ascii_uppercase();
    let returns_rows = upper.starts_with("SELECT")
        || upper.starts_with("SHOW")
        || upper.starts_with("EXPLAIN")
        || upper.starts_with("WITH ")
        || upper.contains("RETURNING");

    if returns_rows {
        let rows = (&mut **conn)
            .fetch_all(query)
            .await
            .map_err(|e| AppError::Db(e.to_string()))?;
        let columns: Vec<String> = rows
            .first()
            .map(|r| r.columns().iter().map(|c| c.name().to_string()).collect())
            .unwrap_or_default();
        let data: Vec<Vec<Value>> = rows
            .iter()
            .map(|r| {
                (0..r.len())
                    .map(|i| {
                        if let Ok(raw) = r.try_get_raw(i) {
                            if raw.is_null() {
                                return Value::Null;
                            }
                        }
                        if let Ok(v) = r.try_get::<i64, _>(i) {
                            return json!(v);
                        }
                        if let Ok(v) = r.try_get::<i32, _>(i) {
                            return json!(v);
                        }
                        if let Ok(v) = r.try_get::<f64, _>(i) {
                            return json!(v);
                        }
                        if let Ok(v) = r.try_get::<bool, _>(i) {
                            return json!(v);
                        }
                        if let Ok(v) = r.try_get::<String, _>(i) {
                            return Value::String(v);
                        }
                        if let Ok(v) = r.try_get::<Value, _>(i) {
                            return v;
                        }
                        Value::Null
                    })
                    .collect()
            })
            .collect();
        let count = data.len() as u64;
        Ok(DbQueryResult {
            columns,
            rows: data,
            affected_rows: count,
            execution_ms: start.elapsed().as_millis() as u64,
            raw_json: None,
            message: None,
            total_rows: None,
        })
    } else {
        let res = (&mut **conn)
            .execute(query)
            .await
            .map_err(|e| AppError::Db(e.to_string()))?;
        let affected = res.rows_affected();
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

// ==================== Redis Structured Operations ====================

async fn redis_conn_select(
    client: &redis::Client,
    namespace: &str,
) -> AppResult<redis::aio::MultiplexedConnection> {
    let mut c = client
        .get_multiplexed_async_connection()
        .await
        .map_err(|e| AppError::Db(e.to_string()))?;
    if let Some(idx_str) = namespace.strip_prefix("db") {
        if let Ok(idx) = idx_str.parse::<i64>() {
            let _: redis::Value = redis::cmd("SELECT")
                .arg(idx)
                .query_async(&mut c)
                .await
                .unwrap_or(redis::Value::Okay);
        }
    }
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

pub async fn redis_delete_pattern(
    client: &redis::Client,
    namespace: &str,
    pattern: &str,
) -> AppResult<u64> {
    let mut c = redis_conn_select(client, namespace).await?;
    let mut cursor: u64 = 0;
    let mut deleted: u64 = 0;
    loop {
        let (next_cursor, keys): (u64, Vec<String>) = redis::cmd("SCAN")
            .arg(cursor)
            .arg("MATCH")
            .arg(pattern)
            .arg("COUNT")
            .arg(200)
            .query_async(&mut c)
            .await
            .map_err(|e| AppError::Db(e.to_string()))?;
        if !keys.is_empty() {
            let n: u64 = redis::cmd("DEL")
                .arg(&keys)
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
    match (key_type.to_ascii_lowercase().as_str(), action.to_ascii_lowercase().as_str()) {
        ("hash", "set") => {
            let f = field.ok_or_else(|| AppError::InvalidInput("Missing hash field".into()))?;
            let v = value.unwrap_or("");
            let _: redis::Value = redis::cmd("HSET")
                .arg(key)
                .arg(f)
                .arg(v)
                .query_async(&mut c)
                .await
                .map_err(|e| AppError::Db(e.to_string()))?;
        }
        ("hash", "del") => {
            let f = field.ok_or_else(|| AppError::InvalidInput("Missing hash field".into()))?;
            let _: redis::Value = redis::cmd("HDEL")
                .arg(key)
                .arg(f)
                .query_async(&mut c)
                .await
                .map_err(|e| AppError::Db(e.to_string()))?;
        }
        ("list", "push") => {
            let v = value.unwrap_or("");
            let _: redis::Value = redis::cmd("RPUSH")
                .arg(key)
                .arg(v)
                .query_async(&mut c)
                .await
                .map_err(|e| AppError::Db(e.to_string()))?;
        }
        ("list", "set") => {
            let idx: i64 = field
                .and_then(|f| f.parse::<i64>().ok())
                .ok_or_else(|| AppError::InvalidInput("Invalid list index".into()))?;
            let v = value.unwrap_or("");
            let _: redis::Value = redis::cmd("LSET")
                .arg(key)
                .arg(idx)
                .arg(v)
                .query_async(&mut c)
                .await
                .map_err(|e| AppError::Db(e.to_string()))?;
        }
        ("list", "del") => {
            let v = value.unwrap_or("");
            let _: redis::Value = redis::cmd("LREM")
                .arg(key)
                .arg(1)
                .arg(v)
                .query_async(&mut c)
                .await
                .map_err(|e| AppError::Db(e.to_string()))?;
        }
        ("set", "add") => {
            let v = value.unwrap_or("");
            let _: redis::Value = redis::cmd("SADD")
                .arg(key)
                .arg(v)
                .query_async(&mut c)
                .await
                .map_err(|e| AppError::Db(e.to_string()))?;
        }
        ("set", "del") => {
            let v = value.unwrap_or("");
            let _: redis::Value = redis::cmd("SREM")
                .arg(key)
                .arg(v)
                .query_async(&mut c)
                .await
                .map_err(|e| AppError::Db(e.to_string()))?;
        }
        ("zset", "add") => {
            let v = value.unwrap_or("");
            let s = score.unwrap_or(0.0);
            let _: redis::Value = redis::cmd("ZADD")
                .arg(key)
                .arg(s)
                .arg(v)
                .query_async(&mut c)
                .await
                .map_err(|e| AppError::Db(e.to_string()))?;
        }
        ("zset", "del") => {
            let v = value.unwrap_or("");
            let _: redis::Value = redis::cmd("ZREM")
                .arg(key)
                .arg(v)
                .query_async(&mut c)
                .await
                .map_err(|e| AppError::Db(e.to_string()))?;
        }
        ("stream", "add") => {
            let f = field.filter(|s| !s.is_empty()).unwrap_or("data");
            let v = value.unwrap_or("");
            let _: redis::Value = redis::cmd("XADD")
                .arg(key)
                .arg("*")
                .arg(f)
                .arg(v)
                .query_async(&mut c)
                .await
                .map_err(|e| AppError::Db(e.to_string()))?;
        }
        ("ttl", "set") => {
            let ttl = score.unwrap_or(-1.0) as i64;
            if ttl < 0 {
                let _: redis::Value = redis::cmd("PERSIST")
                    .arg(key)
                    .query_async(&mut c)
                    .await
                    .map_err(|e| AppError::Db(e.to_string()))?;
            } else {
                let _: redis::Value = redis::cmd("EXPIRE")
                    .arg(key)
                    .arg(ttl)
                    .query_async(&mut c)
                    .await
                    .map_err(|e| AppError::Db(e.to_string()))?;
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
        let matched_rows: u64 = match pool.fetch_one(count_sql.as_str()).await {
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
        let matched_rows: u64 = match sqlx::query_scalar::<_, i64>(&count_sql).fetch_one(pool).await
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
