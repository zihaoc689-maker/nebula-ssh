import type { DbEngine, EnvTag } from "../types";

export interface EnvMeta {
  id: EnvTag;
  shortLabel: string;
  color: string;
}

export const ENV_OPTIONS: EnvMeta[] = [
  { id: "prod", shortLabel: "PROD", color: "#f7768e" },
  { id: "staging", shortLabel: "STAGE", color: "#e0af68" },
  { id: "test", shortLabel: "TEST", color: "#7aa2f7" },
  { id: "dev", shortLabel: "DEV", color: "#9ece6a" },
];

export function getEnvMeta(env?: string | null): EnvMeta | null {
  if (!env) return null;
  return ENV_OPTIONS.find((e) => e.id === env) ?? null;
}

export interface DangerCheckResult {
  dangerous: boolean;
  reasonKey:
    | "danger.drop"
    | "danger.truncate"
    | "danger.deleteNoWhere"
    | "danger.updateNoWhere"
    | "danger.redisFlush"
    | "danger.sshDestructive"
    | null;
}

/** Strip SQL comments and string literals before scanning for dangerous clauses */
function stripSqlNoise(sql: string): string {
  return sql
    .replace(/--[^\n]*/g, " ")
    .replace(/#[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/'(?:\\.|''|[^'\\])*'/g, "''");
}

export function detectDangerousDbQuery(query: string, engine: DbEngine): DangerCheckResult {
  const trimmed = query.trim();
  if (!trimmed) return { dangerous: false, reasonKey: null };

  if (engine === "redis") {
    const upper = trimmed.toUpperCase();
    if (/^(FLUSHALL|FLUSHDB|SHUTDOWN|DEBUG\s+SEGFAULT)\b/.test(upper)) {
      return { dangerous: true, reasonKey: "danger.redisFlush" };
    }
    return { dangerous: false, reasonKey: null };
  }

  if (engine === "mongodb" || engine === "elasticsearch") {
    const lower = trimmed.toLowerCase();
    if (lower.includes('"drop"') || lower.includes('"dropdatabase"') || /^DELETE\s+\//i.test(trimmed)) {
      return { dangerous: true, reasonKey: "danger.drop" };
    }
    return { dangerous: false, reasonKey: null };
  }

  const cleaned = stripSqlNoise(trimmed);
  const statements = cleaned
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);

  for (const stmt of statements) {
    if (/\bDROP\s+(?:DATABASE|SCHEMA|TABLE|VIEW|INDEX)\b/i.test(stmt)) {
      return { dangerous: true, reasonKey: "danger.drop" };
    }
    if (/\bTRUNCATE\s+(?:TABLE\s+)?\S+/i.test(stmt)) {
      return { dangerous: true, reasonKey: "danger.truncate" };
    }
    if (/\bDELETE\s+FROM\b/i.test(stmt) && !/\bWHERE\b/i.test(stmt)) {
      return { dangerous: true, reasonKey: "danger.deleteNoWhere" };
    }
    if (/\bUPDATE\s+\S+[\s\S]*\bSET\b/i.test(stmt) && !/\bWHERE\b/i.test(stmt)) {
      return { dangerous: true, reasonKey: "danger.updateNoWhere" };
    }
  }

  return { dangerous: false, reasonKey: null };
}

export function detectDangerousSshCommand(command: string): DangerCheckResult {
  const trimmed = command.trim();
  if (!trimmed) return { dangerous: false, reasonKey: null };
  const patterns: RegExp[] = [
    /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+\/(\s|$|\*)/,
    /\brm\s+-[a-zA-Z]*f[a-zA-Z]*r[a-zA-Z]*\s+\/(\s|$|\*)/,
    /\bmkfs(\.[a-z0-9]+)?\b/,
    /\bdd\s+if=.*\bof=\/dev\//,
    /\b(shutdown|poweroff|reboot|halt|init\s+0)\b/,
    />\s*\/dev\/(sd[a-z]|nvme|vd[a-z])/,
    /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
  ];
  for (const re of patterns) {
    if (re.test(trimmed)) {
      return { dangerous: true, reasonKey: "danger.sshDestructive" };
    }
  }
  return { dangerous: false, reasonKey: null };
}
