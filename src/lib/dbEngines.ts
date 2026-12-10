import type { DbEngine } from "../types";

export interface DbEngineMeta {
  id: DbEngine;
  name: string;
  shortName: string;
  category: "sql" | "nosql";
  defaultPort: number;
  defaultUser: string;
  defaultDb: string;
  badgeColor: string;
  sampleQuery: string;
}

export const DB_ENGINES: DbEngineMeta[] = [
  {
    id: "mysql",
    name: "MySQL",
    shortName: "MySQL",
    category: "sql",
    defaultPort: 3306,
    defaultUser: "root",
    defaultDb: "",
    badgeColor: "#00758f",
    sampleQuery: "SELECT VERSION() AS version, NOW() AS server_time;",
  },
  {
    id: "mariadb",
    name: "MariaDB",
    shortName: "Maria",
    category: "sql",
    defaultPort: 3306,
    defaultUser: "root",
    defaultDb: "",
    badgeColor: "#c0765a",
    sampleQuery: "SELECT VERSION() AS version, NOW() AS server_time;",
  },
  {
    id: "postgres",
    name: "PostgreSQL",
    shortName: "PG",
    category: "sql",
    defaultPort: 5432,
    defaultUser: "postgres",
    defaultDb: "postgres",
    badgeColor: "#336791",
    sampleQuery: "SELECT version(), current_database(), current_user;",
  },
  {
    id: "sqlite",
    name: "SQLite",
    shortName: "SQLite",
    category: "sql",
    defaultPort: 0,
    defaultUser: "",
    defaultDb: "main",
    badgeColor: "#4f8ec9",
    sampleQuery: "SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view');",
  },
  {
    id: "clickhouse",
    name: "ClickHouse",
    shortName: "CH",
    category: "sql",
    defaultPort: 8123,
    defaultUser: "default",
    defaultDb: "default",
    badgeColor: "#e5a00d",
    sampleQuery: "SELECT version(), currentDatabase(), now();",
  },
  {
    id: "redis",
    name: "Redis",
    shortName: "Redis",
    category: "nosql",
    defaultPort: 6379,
    defaultUser: "",
    defaultDb: "",
    badgeColor: "#dc382d",
    sampleQuery: "INFO server",
  },
  {
    id: "mongodb",
    name: "MongoDB",
    shortName: "Mongo",
    category: "nosql",
    defaultPort: 27017,
    defaultUser: "",
    defaultDb: "admin",
    badgeColor: "#13aa52",
    sampleQuery: '{ "ping": 1 }',
  },
  {
    id: "elasticsearch",
    name: "Elasticsearch",
    shortName: "ES",
    category: "nosql",
    defaultPort: 9200,
    defaultUser: "elastic",
    defaultDb: "",
    badgeColor: "#00bfb3",
    sampleQuery: "GET /_cluster/health?pretty",
  },
];

export function getDbEngineMeta(engine: DbEngine): DbEngineMeta {
  return DB_ENGINES.find((e) => e.id === engine) ?? DB_ENGINES[0]!;
}

export function isSqlEngine(engine: DbEngine): boolean {
  return getDbEngineMeta(engine).category === "sql";
}

export interface ParsedDbUri {
  engine?: DbEngine;
  host?: string;
  port?: number;
  username?: string;
  password?: string;
  database?: string;
  useTls?: boolean;
  redisDb?: number;
  filePath?: string;
}

export function parseDbConnectionUri(raw: string): ParsedDbUri | null {
  const input = raw.trim();
  if (!input.includes("://")) return null;

  const lower = input.toLowerCase();
  if (lower.startsWith("sqlite://")) {
    return { engine: "sqlite", filePath: input.slice("sqlite://".length) };
  }

  let engine: DbEngine | undefined;
  let useTls = false;
  if (lower.startsWith("mysql://")) engine = "mysql";
  else if (lower.startsWith("mariadb://")) engine = "mariadb";
  else if (lower.startsWith("postgres://") || lower.startsWith("postgresql://")) engine = "postgres";
  else if (lower.startsWith("clickhouse://")) engine = "clickhouse";
  else if (lower.startsWith("rediss://")) {
    engine = "redis";
    useTls = true;
  } else if (lower.startsWith("redis://")) engine = "redis";
  else if (lower.startsWith("mongodb+srv://")) {
    engine = "mongodb";
    useTls = true;
  } else if (lower.startsWith("mongodb://")) engine = "mongodb";
  else if (lower.startsWith("https://")) {
    engine = "elasticsearch";
    useTls = true;
  } else if (lower.startsWith("http://")) engine = "elasticsearch";

  try {
    const normalized = input.replace(/^[a-zA-Z0-9+.-]+:\/\//, "http://");
    const u = new URL(normalized);
    const pathClean = decodeURIComponent(u.pathname.replace(/^\/+/, ""));
    const res: ParsedDbUri = {
      engine,
      host: u.hostname || undefined,
      port: u.port ? Number(u.port) : engine ? getDbEngineMeta(engine).defaultPort : undefined,
      username: u.username ? decodeURIComponent(u.username) : undefined,
      password: u.password ? decodeURIComponent(u.password) : undefined,
      useTls: useTls || u.searchParams.get("ssl") === "true" || u.searchParams.get("tls") === "true",
    };
    if (engine === "redis" && pathClean) {
      const idx = Number(pathClean);
      if (Number.isFinite(idx)) res.redisDb = idx;
    } else if (pathClean) {
      res.database = pathClean;
    }
    return res;
  } catch {
    return null;
  }
}
