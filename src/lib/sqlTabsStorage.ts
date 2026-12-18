import type { DbEngine } from "../types";

export const SQL_DRAFTS_STORAGE_KEY = "nebula_db_sql_drafts_v1";

export interface SqlDraftEntry {
  id: string;
  title: string;
  sql: string;
}

export interface SqlDraftScopeInput {
  dbId: string;
  engine: DbEngine;
  host: string;
  port: number;
  username?: string;
  database: string;
  filePath?: string | null;
  draftSlot?: number;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function normalizeSqliteDraftPath(filePath: string): string {
  const trimmed = filePath.trim();
  if (!trimmed) return "";
  let normalized = trimmed.replace(/\\/g, "/");
  // Collapse duplicate slashes while preserving UNC prefix `//`
  const isUnc = normalized.startsWith("//");
  normalized = (isUnc ? "//" : "") + normalized.slice(isUnc ? 2 : 0).replace(/\/+/g, "/");
  // Remove trailing slash unless root ("/" or "C:/")
  if (normalized.length > 1 && !/^[A-Za-z]:\/$/.test(normalized)) {
    normalized = normalized.replace(/\/+$/, "");
  }
  // Windows drive paths are case-insensitive; normalize to lowercase so D:\a.db and d:/A.db share one scope
  if (/^[A-Za-z]:\//.test(normalized) || /^[A-Za-z]:$/.test(normalized)) {
    normalized = normalized.toLowerCase();
  }
  return normalized;
}

/**
 * Compute the base draft scope key (slot 1 / legacy key) for a DB connection.
 * Never includes passwords or raw URIs containing credentials.
 */
export function buildBaseSqlDraftScopeKey(tab: Omit<SqlDraftScopeInput, "draftSlot">): string {
  if (!tab.dbId.startsWith("quick-")) {
    return tab.dbId;
  }
  if (tab.engine === "sqlite") {
    const normPath = normalizeSqliteDraftPath(tab.filePath ?? "");
    return `sqlite:file:${normPath || ":memory:"}`;
  }
  const host = (tab.host || "").trim().toLowerCase();
  const port = Number.isFinite(tab.port) ? tab.port : 0;
  const username = encodeURIComponent((tab.username ?? "").trim());
  const database = encodeURIComponent((tab.database ?? "").trim());
  return `quick:${tab.engine}:${host}:${port}:${username}:${database}`;
}

/**
 * Allocate the smallest positive slot index (1, 2, 3...) not currently occupied by another
 * open DB tab targeting the same base scope. Slot 1 keeps the legacy key for seamless migration;
 * concurrent duplicate tabs of the same connection get isolated, recoverable slot keys.
 */
export function allocateDbDraftSlot(
  existingDbTabs: SqlDraftScopeInput[],
  candidate: Omit<SqlDraftScopeInput, "draftSlot">,
  preferredSlot?: number | null
): number {
  const targetBase = buildBaseSqlDraftScopeKey(candidate);
  const usedSlots = new Set<number>();
  for (const existing of existingDbTabs) {
    if (buildBaseSqlDraftScopeKey(existing) === targetBase) {
      usedSlots.add(existing.draftSlot && existing.draftSlot > 0 ? existing.draftSlot : 1);
    }
  }
  if (
    typeof preferredSlot === "number" &&
    Number.isInteger(preferredSlot) &&
    preferredSlot >= 1 &&
    !usedSlots.has(preferredSlot)
  ) {
    return preferredSlot;
  }
  let slot = 1;
  while (usedSlots.has(slot)) {
    slot += 1;
  }
  return slot;
}

/**
 * Build a collision-free draft persistence scope key per database connection workspace tab.
 * Slot 1 preserves the exact legacy key; parallel tabs for the same connection use `::slot:N`.
 */
export function buildSqlDraftScopeKey(tab: SqlDraftScopeInput): string {
  const baseKey = buildBaseSqlDraftScopeKey(tab);
  if (tab.draftSlot && tab.draftSlot > 1) {
    return `${baseKey}::slot:${tab.draftSlot}`;
  }
  return baseKey;
}

function extractTrailingNumber(value: string, prefixRe: RegExp): number {
  const m = prefixRe.exec(value.trim());
  if (!m || !m[1]) return 0;
  const n = Number.parseInt(m[1], 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function getMaxTabCounter(items: { id: string; title: string }[]): number {
  let maxNum = 0;
  for (const item of items) {
    maxNum = Math.max(
      maxNum,
      extractTrailingNumber(item.id, /^q-(\d+)$/i),
      extractTrailingNumber(item.title, /^Query\s+(\d+)$/i)
    );
  }
  return maxNum;
}

/**
 * Restore saved SQL console drafts, repairing any duplicate/missing IDs and computing
 * a monotonic counter strictly above all existing numeric suffixes so newly created tabs
 * can never collide with restored tabs after gaps (e.g. closing q-1 then restoring q-2).
 */
export function restoreSqlDraftTabs(
  saved: SqlDraftEntry[] | null | undefined,
  defaultSql: string
): { drafts: SqlDraftEntry[]; nextCounter: number } {
  if (!Array.isArray(saved) || saved.length === 0) {
    return {
      drafts: [{ id: "q-1", title: "Query 1", sql: defaultSql }],
      nextCounter: 1,
    };
  }

  let counter = Math.max(getMaxTabCounter(saved), saved.length);
  const usedIds = new Set<string>();
  const repaired: SqlDraftEntry[] = [];

  for (const item of saved) {
    const rawId = typeof item?.id === "string" ? item.id.trim() : "";
    const rawTitle = typeof item?.title === "string" ? item.title.trim() : "";
    const rawSql = typeof item?.sql === "string" ? item.sql : "";

    let id = rawId;
    let title = rawTitle;
    if (!id || usedIds.has(id)) {
      do {
        counter += 1;
        id = `q-${counter}`;
      } while (usedIds.has(id));
      if (!title || /^Query\s+\d+$/i.test(title)) {
        title = `Query ${counter}`;
      }
    }
    usedIds.add(id);
    if (!title) {
      title = `Query ${repaired.length + 1}`;
    }
    repaired.push({ id, title, sql: rawSql });
  }

  return {
    drafts: repaired,
    nextCounter: Math.max(counter, getMaxTabCounter(repaired), repaired.length),
  };
}

export function createNextSqlDraftTab(
  existing: { id: string; title: string }[],
  currentCounter: number
): { draft: SqlDraftEntry; nextCounter: number } {
  const usedIds = new Set(existing.map((e) => e.id));
  let nextNum = Math.max(currentCounter, getMaxTabCounter(existing), existing.length) + 1;
  while (usedIds.has(`q-${nextNum}`)) {
    nextNum += 1;
  }
  return {
    draft: {
      id: `q-${nextNum}`,
      title: `Query ${nextNum}`,
      sql: "",
    },
    nextCounter: nextNum,
  };
}

/**
 * Safely close a SQL tab by ID (removing only a single matching entry if duplicates ever
 * existed) and guarantee at least one valid tab + valid activeId remain.
 */
export function closeSqlTabEntry<T extends { id: string }>(
  tabs: T[],
  activeId: string,
  targetId: string,
  createFallback: () => T
): { tabs: T[]; activeId: string } {
  if (tabs.length <= 1) {
    const only = tabs[0] ?? createFallback();
    return { tabs: [only], activeId: only.id };
  }
  const idx = tabs.findIndex((t) => t.id === targetId);
  if (idx < 0) {
    const validActive = tabs.some((t) => t.id === activeId) ? activeId : tabs[0]!.id;
    return { tabs, activeId: validActive };
  }
  const nextTabs = [...tabs.slice(0, idx), ...tabs.slice(idx + 1)];
  if (nextTabs.length === 0) {
    const fallback = createFallback();
    return { tabs: [fallback], activeId: fallback.id };
  }
  const nextActiveId =
    activeId === targetId || !nextTabs.some((t) => t.id === activeId)
      ? nextTabs[Math.min(idx, nextTabs.length - 1)]!.id
      : activeId;
  return { tabs: nextTabs, activeId: nextActiveId };
}

function getDefaultStorage(): StorageLike | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

export function loadSqlDrafts(
  scopeKey: string,
  storage: StorageLike | null = getDefaultStorage()
): SqlDraftEntry[] | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(SQL_DRAFTS_STORAGE_KEY);
    if (!raw) return null;
    const all = JSON.parse(raw) as Record<string, SqlDraftEntry[]>;
    const list = all[scopeKey];
    return Array.isArray(list) && list.length > 0 ? list : null;
  } catch {
    return null;
  }
}

/**
 * Persist ALL SQL console drafts for a scope without truncating tab count.
 */
export function saveSqlDrafts(
  scopeKey: string,
  tabs: SqlDraftEntry[],
  storage: StorageLike | null = getDefaultStorage()
): void {
  if (!storage) return;
  try {
    const raw = storage.getItem(SQL_DRAFTS_STORAGE_KEY);
    const all = raw ? (JSON.parse(raw) as Record<string, SqlDraftEntry[]>) : {};
    all[scopeKey] = tabs.map(({ id, title, sql }) => ({ id, title, sql }));
    storage.setItem(SQL_DRAFTS_STORAGE_KEY, JSON.stringify(all));
  } catch {
    // ignore quota error
  }
}
