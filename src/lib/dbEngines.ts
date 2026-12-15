import type { DbConnection, DbEngine, DbSslMode } from "../types";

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
  sslMode?: DbSslMode;
  redisDb?: number;
  filePath?: string;
}

function parseSslModeQuery(params: URLSearchParams): { sslMode?: DbSslMode; useTls?: boolean } {
  const rawMode = (
    params.get("ssl-mode") ??
    params.get("sslMode") ??
    params.get("sslmode") ??
    ""
  )
    .trim()
    .toLowerCase();
  if (rawMode) {
    if (rawMode === "disabled" || rawMode === "disable" || rawMode === "off" || rawMode === "false") {
      return { sslMode: "disabled", useTls: false };
    }
    if (rawMode === "preferred" || rawMode === "prefer" || rawMode === "allow") {
      return { sslMode: "preferred", useTls: true };
    }
    if (rawMode === "required" || rawMode === "require") {
      return { sslMode: "required", useTls: true };
    }
    if (rawMode === "verify_ca" || rawMode === "verify-ca") {
      return { sslMode: "verify_ca", useTls: true };
    }
    if (
      rawMode === "verify_identity" ||
      rawMode === "verify-identity" ||
      rawMode === "verify-full" ||
      rawMode === "verify_full"
    ) {
      return { sslMode: "verify_identity", useTls: true };
    }
  }
  const rawBool = (
    params.get("useSSL") ??
    params.get("usessl") ??
    params.get("ssl") ??
    params.get("tls") ??
    ""
  )
    .trim()
    .toLowerCase();
  if (rawBool === "false" || rawBool === "0" || rawBool === "no" || rawBool === "off") {
    return { sslMode: "disabled", useTls: false };
  }
  if (rawBool === "true" || rawBool === "1" || rawBool === "yes" || rawBool === "on") {
    return { sslMode: "preferred", useTls: true };
  }
  return {};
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
  else if (
    lower.startsWith("postgres://") ||
    lower.startsWith("postgresql://") ||
    lower.startsWith("pg://")
  )
    engine = "postgres";
  else if (lower.startsWith("clickhouse://") || lower.startsWith("ch://")) engine = "clickhouse";
  else if (lower.startsWith("rediss://")) {
    engine = "redis";
    useTls = true;
  } else if (lower.startsWith("redis://")) engine = "redis";
  else if (lower.startsWith("mongodb+srv://")) {
    engine = "mongodb";
    useTls = true;
  } else if (lower.startsWith("mongodb://") || lower.startsWith("mongo://")) engine = "mongodb";
  else if (lower.startsWith("es://") || lower.startsWith("elasticsearch://")) engine = "elasticsearch";
  else if (lower.startsWith("https://")) {
    engine = "elasticsearch";
    useTls = true;
  } else if (lower.startsWith("http://")) engine = "elasticsearch";

  if (!engine) return null;

  try {
    const normalized = input.replace(/^[a-zA-Z0-9+.-]+:\/\//, "http://");
    const u = new URL(normalized);
    const pathClean = decodeURIComponent(u.pathname.replace(/^\/+/, ""));
    const parsedSsl = parseSslModeQuery(u.searchParams);
    const resolvedUseTls = parsedSsl.useTls !== undefined ? parsedSsl.useTls : useTls;
    const resolvedSslMode: DbSslMode | undefined =
      parsedSsl.sslMode ?? (useTls ? "required" : undefined);
    const res: ParsedDbUri = {
      engine,
      host: u.hostname || undefined,
      port: u.port ? Number(u.port) : engine ? getDbEngineMeta(engine).defaultPort : undefined,
      username: u.username ? decodeURIComponent(u.username) : undefined,
      password: u.password ? decodeURIComponent(u.password) : undefined,
      useTls: parsedSsl.useTls !== undefined || useTls ? resolvedUseTls : undefined,
      sslMode: resolvedSslMode,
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

export function buildQuickDbConnection(
  rawInput: string,
  selectedEngine: DbEngine,
  opts?: { password?: string; useTls?: boolean; sslMode?: DbSslMode }
): { connection: DbConnection; password?: string } {
  const input = rawInput.trim();
  const uriParsed = parseDbConnectionUri(input);
  const engine: DbEngine = uriParsed?.engine ?? selectedEngine;
  const meta = getDbEngineMeta(engine);

  let host = "127.0.0.1";
  let port = meta.defaultPort;
  let username = meta.defaultUser;
  let password = opts?.password?.trim() ? opts.password : undefined;
  let database = meta.defaultDb;
  let sslMode: DbSslMode = opts?.sslMode ?? (opts?.useTls ? "preferred" : "disabled");
  let useTls = sslMode !== "disabled";
  let redisDb = 0;
  let filePath: string | null = null;

  if (engine === "sqlite") {
    filePath = uriParsed?.filePath ?? input.replace(/^sqlite:\/\//i, "").trim();
    database = "main";
    host = "";
    port = 0;
    username = "";
    sslMode = "disabled";
    useTls = false;
  } else if (uriParsed) {
    host = uriParsed.host || "127.0.0.1";
    port = uriParsed.port ?? meta.defaultPort;
    if (uriParsed.username !== undefined) username = uriParsed.username;
    if (uriParsed.password !== undefined) password = uriParsed.password;
    if (uriParsed.database !== undefined) database = uriParsed.database;
    if (uriParsed.sslMode !== undefined) {
      sslMode = uriParsed.sslMode;
      useTls = sslMode !== "disabled";
    } else if (uriParsed.useTls !== undefined) {
      useTls = uriParsed.useTls;
      sslMode = useTls ? "preferred" : "disabled";
    }
    if (uriParsed.redisDb !== undefined) redisDb = uriParsed.redisDb;
  } else {
    // Parse shorthand: [user[:pass]@]host[:port][/db]
    const fakeUrl = `${engine}://${input}`;
    const parsedShorthand = parseDbConnectionUri(fakeUrl);
    if (parsedShorthand) {
      host = parsedShorthand.host || "127.0.0.1";
      port = parsedShorthand.port ?? meta.defaultPort;
      if (parsedShorthand.username !== undefined) username = parsedShorthand.username;
      if (parsedShorthand.password !== undefined) password = parsedShorthand.password;
      if (parsedShorthand.database !== undefined) database = parsedShorthand.database;
      if (parsedShorthand.sslMode !== undefined) {
        sslMode = parsedShorthand.sslMode;
        useTls = sslMode !== "disabled";
      } else if (parsedShorthand.useTls !== undefined) {
        useTls = parsedShorthand.useTls;
        sslMode = useTls ? "preferred" : "disabled";
      }
      if (parsedShorthand.redisDb !== undefined) redisDb = parsedShorthand.redisDb;
    } else {
      host = input || "127.0.0.1";
    }
  }

  const shortFile = filePath ? filePath.split(/[\\/]/).pop() || filePath : "";
  const displayName =
    engine === "sqlite"
      ? `SQLite (${shortFile || "memory"})`
      : `${meta.name} (${host}:${port}${database ? `/${database}` : ""})`;

  const nowIso = new Date().toISOString();
  const connection: DbConnection = {
    id: `quick-${Date.now().toString(36)}`,
    name: displayName,
    engine,
    host,
    port,
    username,
    database,
    useTls,
    sslMode,
    hasPassword: Boolean(password),
    filePath,
    redisDb,
    sortOrder: 0,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  return { connection, password };
}
