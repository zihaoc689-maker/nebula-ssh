import type { DatabaseTabModel, DbWorkspaceContext } from "../types";
import { isSqlEngine } from "./dbEngines";

export interface DbQuickTemplate {
  id: string;
  label: string;
  query: string;
  runByDefault: boolean;
}

function quoteSqlIdent(engine: string, name: string): string {
  if (engine === "postgres") return `"${name.replace(/"/g, '""')}"`;
  return `\`${name.replace(/`/g, "``")}\``;
}

export function buildDbQuickTemplates(
  dbTab: DatabaseTabModel,
  ctx?: DbWorkspaceContext
): DbQuickTemplate[] {
  const isSql = isSqlEngine(dbTab.engine);
  const selectedObj = ctx?.selectedObj ?? null;
  const selectedNs = ctx?.selectedNs ?? "";
  const columns = ctx?.columnsSchema ?? [];
  const redisDetail = ctx?.redisDetail ?? null;

  const list: DbQuickTemplate[] = [];

  if (isSql) {
    if (selectedObj) {
      const qTable =
        selectedNs && dbTab.engine !== "sqlite"
          ? `${quoteSqlIdent(dbTab.engine, selectedNs)}.${quoteSqlIdent(dbTab.engine, selectedObj.name)}`
          : quoteSqlIdent(dbTab.engine, selectedObj.name);
      const colNames = columns.slice(0, 6).map((c) => quoteSqlIdent(dbTab.engine, c.name));
      list.push(
        {
          id: "sql-select",
          label: "SELECT * LIMIT 100",
          query: `SELECT *\nFROM ${qTable}\nLIMIT 100;`,
          runByDefault: true,
        },
        {
          id: "sql-count",
          label: "SELECT COUNT(*)",
          query: `SELECT COUNT(*) AS total\nFROM ${qTable};`,
          runByDefault: true,
        }
      );
      if (colNames.length > 0) {
        const placeholders = colNames.map(() => "''").join(", ");
        list.push({
          id: "sql-insert",
          label: "INSERT INTO ...",
          query: `INSERT INTO ${qTable} (${colNames.join(", ")})\nVALUES (${placeholders});`,
          runByDefault: false,
        });
      }
      if (dbTab.engine === "mysql" || dbTab.engine === "mariadb") {
        list.push({
          id: "sql-ddl",
          label: "SHOW CREATE TABLE",
          query: `SHOW CREATE TABLE ${qTable};`,
          runByDefault: true,
        });
      } else if (dbTab.engine === "postgres") {
        list.push({
          id: "sql-explain",
          label: "EXPLAIN ANALYZE",
          query: `EXPLAIN ANALYZE\nSELECT * FROM ${qTable} LIMIT 50;`,
          runByDefault: false,
        });
      } else if (dbTab.engine === "sqlite") {
        list.push({
          id: "sql-pragma",
          label: "PRAGMA table_info",
          query: `PRAGMA table_info(${qTable});`,
          runByDefault: true,
        });
      } else if (dbTab.engine === "clickhouse") {
        list.push({
          id: "sql-ch-ddl",
          label: "SHOW CREATE TABLE",
          query: `SHOW CREATE TABLE ${qTable};`,
          runByDefault: true,
        });
      }
    } else {
      if (dbTab.engine === "mysql" || dbTab.engine === "mariadb") {
        list.push(
          { id: "mysql-dbs", label: "SHOW DATABASES", query: "SHOW DATABASES;", runByDefault: true },
          {
            id: "mysql-proc",
            label: "SHOW PROCESSLIST",
            query: "SHOW PROCESSLIST;",
            runByDefault: true,
          },
          { id: "mysql-ver", label: "SELECT VERSION()", query: "SELECT VERSION();", runByDefault: true }
        );
      } else if (dbTab.engine === "postgres") {
        list.push(
          { id: "pg-ver", label: "SELECT version()", query: "SELECT version();", runByDefault: true },
          {
            id: "pg-act",
            label: "pg_stat_activity",
            query: "SELECT pid, usename, state, query FROM pg_stat_activity LIMIT 20;",
            runByDefault: true,
          }
        );
      } else if (dbTab.engine === "sqlite") {
        list.push({
          id: "sqlite-master",
          label: "sqlite_master",
          query: "SELECT type, name, sql FROM sqlite_master ORDER BY type, name;",
          runByDefault: true,
        });
      } else if (dbTab.engine === "clickhouse") {
        list.push(
          { id: "ch-dbs", label: "SHOW DATABASES", query: "SHOW DATABASES;", runByDefault: true },
          { id: "ch-ver", label: "SELECT version()", query: "SELECT version();", runByDefault: true }
        );
      }
    }
  } else if (dbTab.engine === "redis") {
    if (redisDetail) {
      const k = redisDetail.key;
      list.push(
        { id: "redis-ttl", label: "TTL", query: `TTL ${k}`, runByDefault: true },
        { id: "redis-type", label: "TYPE", query: `TYPE ${k}`, runByDefault: true },
        { id: "redis-expire", label: "EXPIRE 3600s", query: `EXPIRE ${k} 3600`, runByDefault: false },
        { id: "redis-persist", label: "PERSIST", query: `PERSIST ${k}`, runByDefault: false }
      );
    }
    list.push(
      { id: "redis-dbsize", label: "DBSIZE", query: "DBSIZE", runByDefault: true },
      { id: "redis-info-srv", label: "INFO server", query: "INFO server", runByDefault: true },
      { id: "redis-info-mem", label: "INFO memory", query: "INFO memory", runByDefault: true },
      { id: "redis-clients", label: "CLIENT LIST", query: "CLIENT LIST", runByDefault: true }
    );
  } else if (dbTab.engine === "mongodb") {
    if (selectedObj) {
      list.push(
        {
          id: "mongo-collstats",
          label: "collStats",
          query: JSON.stringify({ collStats: selectedObj.name }, null, 2),
          runByDefault: true,
        },
        {
          id: "mongo-indexes",
          label: "listIndexes",
          query: JSON.stringify({ listIndexes: selectedObj.name }, null, 2),
          runByDefault: true,
        },
        {
          id: "mongo-count",
          label: "count",
          query: JSON.stringify({ count: selectedObj.name }, null, 2),
          runByDefault: true,
        }
      );
    }
    list.push(
      {
        id: "mongo-dbstats",
        label: "dbStats",
        query: JSON.stringify({ dbStats: 1 }, null, 2),
        runByDefault: true,
      },
      {
        id: "mongo-status",
        label: "serverStatus",
        query: JSON.stringify({ serverStatus: 1 }, null, 2),
        runByDefault: true,
      }
    );
  } else if (dbTab.engine === "elasticsearch") {
    if (selectedObj) {
      list.push(
        {
          id: "es-mapping",
          label: "GET _mapping",
          query: `GET /${selectedObj.name}/_mapping`,
          runByDefault: true,
        },
        {
          id: "es-count",
          label: "GET _count",
          query: `GET /${selectedObj.name}/_count`,
          runByDefault: true,
        },
        {
          id: "es-search",
          label: "POST _search",
          query: `POST /${selectedObj.name}/_search\n${JSON.stringify({ size: 20, query: { match_all: {} } }, null, 2)}`,
          runByDefault: true,
        }
      );
    }
    list.push(
      {
        id: "es-health",
        label: "GET _cluster/health",
        query: "GET /_cluster/health",
        runByDefault: true,
      },
      {
        id: "es-indices",
        label: "GET _cat/indices",
        query: "GET /_cat/indices?format=json",
        runByDefault: true,
      }
    );
  }

  return list;
}
