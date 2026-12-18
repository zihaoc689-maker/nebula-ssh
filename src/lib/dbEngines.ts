import type { DbConnection, DbEngine, DbSslMode } from "../types";

export interface DbEngineMeta {
  id: DbEngine;
  name: string;
  shortName: string;
  category: "sql" | "nosql";
  supportsTransactions: boolean;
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
    supportsTransactions: true,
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
    supportsTransactions: true,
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
    supportsTransactions: true,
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
    supportsTransactions: true,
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
    supportsTransactions: false,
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
    supportsTransactions: false,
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
    supportsTransactions: false,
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
    supportsTransactions: false,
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

export function engineSupportsTransactions(engine: DbEngine): boolean {
  return getDbEngineMeta(engine).supportsTransactions;
}

export interface ParsedDbUri {
  engine?: DbEngine;
  host?: string;
  port?: number;
  username?: string;
  password?: string;
  database?: string;
  authSource?: string;
  connectionUri?: string;
  useTls?: boolean;
  sslMode?: DbSslMode;
  redisDb?: number;
  filePath?: string;
}

function extractRawUriAuthority(rawUri: string): {
  scheme: string;
  authority: string;
  hostPort: string;
  primaryHostPort: string;
  explicitPort?: number;
  pathAndQuery: string;
  isMultiHost: boolean;
} | null {
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/(.*)$/.exec(rawUri);
  if (!m) return null;
  const scheme = m[1]!.toLowerCase();
  const rest = m[2]!;
  let authEnd = rest.length;
  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i];
    if (ch === "/" || ch === "?" || ch === "#") {
      authEnd = i;
      break;
    }
  }
  const authority = rest.slice(0, authEnd);
  const pathAndQuery = rest.slice(authEnd);
  const atIdx = authority.lastIndexOf("@");
  const hostPort = atIdx >= 0 ? authority.slice(atIdx + 1) : authority;
  const isMultiHost = hostPort.includes(",");
  const primaryHostPort = (isMultiHost ? hostPort.split(",")[0]! : hostPort).trim();

  let explicitPort: number | undefined;
  if (primaryHostPort.startsWith("[")) {
    const closeIdx = primaryHostPort.indexOf("]");
    if (closeIdx >= 0) {
      const afterBracket = primaryHostPort.slice(closeIdx + 1);
      const pm = /^:(\d+)$/.exec(afterBracket);
      if (pm) {
        const n = Number(pm[1]);
        if (Number.isInteger(n) && n >= 1 && n <= 65535) explicitPort = n;
      }
    }
  } else {
    const lastColon = primaryHostPort.lastIndexOf(":");
    if (lastColon > 0 && primaryHostPort.indexOf(":") === lastColon) {
      const portText = primaryHostPort.slice(lastColon + 1);
      if (/^\d+$/.test(portText)) {
        const n = Number(portText);
        if (Number.isInteger(n) && n >= 1 && n <= 65535) explicitPort = n;
      }
    }
  }

  return {
    scheme,
    authority,
    hostPort,
    primaryHostPort,
    explicitPort,
    pathAndQuery,
    isMultiHost,
  };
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
    const rawAuth = extractRawUriAuthority(input);
    if (!rawAuth) return null;
    const atIdx = rawAuth.authority.lastIndexOf("@");
    const userInfoPart = atIdx >= 0 ? `${rawAuth.authority.slice(0, atIdx)}@` : "";
    const normalized = `http://${userInfoPart}${rawAuth.primaryHostPort}${rawAuth.pathAndQuery}`;
    const u = new URL(normalized);
    const pathClean = decodeURIComponent(u.pathname.replace(/^\/+/, ""));
    const parsedSsl = parseSslModeQuery(u.searchParams);
    const resolvedUseTls = parsedSsl.useTls !== undefined ? parsedSsl.useTls : useTls;
    const resolvedSslMode: DbSslMode | undefined =
      parsedSsl.sslMode ?? (useTls ? "required" : undefined);
    const resolvedPort =
      rawAuth.explicitPort !== undefined
        ? rawAuth.explicitPort
        : u.port
          ? Number(u.port)
          : engine
            ? getDbEngineMeta(engine).defaultPort
            : undefined;
    const hostClean = u.hostname ? u.hostname.replace(/^\[|\]$/g, "") : undefined;
    const res: ParsedDbUri = {
      engine,
      host: hostClean,
      port: resolvedPort,
      username: u.username ? decodeURIComponent(u.username) : undefined,
      password: u.password ? decodeURIComponent(u.password) : undefined,
      useTls: parsedSsl.useTls !== undefined || useTls ? resolvedUseTls : undefined,
      sslMode: resolvedSslMode,
    };
    if (engine === "mongodb") {
      const authSource = u.searchParams.get("authSource")?.trim();
      if (authSource) res.authSource = authSource;
      const isSrv = rawAuth.scheme === "mongodb+srv";
      const hasQuery = Boolean(u.search);
      if (isSrv || hasQuery || rawAuth.isMultiHost) {
        const canonicalScheme = isSrv ? "mongodb+srv" : "mongodb";
        // Strip embedded credentials so plaintext passwords never travel inside connectionUri
        res.connectionUri = `${canonicalScheme}://${rawAuth.hostPort}${rawAuth.pathAndQuery}`;
      }
    }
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
  let authSource: string | null = null;
  let connectionUri: string | null = null;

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
    if (uriParsed.authSource !== undefined) authSource = uriParsed.authSource;
    if (uriParsed.connectionUri !== undefined) connectionUri = uriParsed.connectionUri;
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
      if (parsedShorthand.authSource !== undefined) authSource = parsedShorthand.authSource;
      if (parsedShorthand.connectionUri !== undefined) {
        connectionUri = parsedShorthand.connectionUri;
      }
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
  const isMongoSrv = Boolean(connectionUri?.startsWith("mongodb+srv://"));
  const displayName =
    engine === "sqlite"
      ? `SQLite (${shortFile || "memory"})`
      : isMongoSrv
        ? `${meta.name} (${host}${database ? `/${database}` : ""})`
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
    authSource,
    connectionUri,
    sortOrder: 0,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  return { connection, password };
}
