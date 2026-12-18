import test from "node:test";
import assert from "node:assert/strict";
import {
  isGridLoadCurrent,
  isGridSourceAligned,
  isSameGridObject,
  type LoadedGridSource,
} from "../src/lib/dbGridState.ts";
import { buildGridSavePlan } from "../src/lib/gridMutation.ts";
import {
  buildSqlDraftScopeKey,
  closeSqlTabEntry,
  createNextSqlDraftTab,
  loadSqlDrafts,
  restoreSqlDraftTabs,
  saveSqlDrafts,
  type StorageLike,
} from "../src/lib/sqlTabsStorage.ts";

function makeMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
  };
}

test("out-of-order table switch discards stale table A load and blocks SQL on failed table C", () => {
  let reqCounter = 0;
  const activeRuntimeId = "rt-1";
  let selectedObj = { namespace: "main", name: "A", kind: "table" };
  let loadedSource: LoadedGridSource | null = null;
  let previewRows: unknown[][] = [];

  // 1) Start loading A (req 1), then immediately switch to B (req 2)
  const reqA = ++reqCounter;
  selectedObj = { namespace: "main", name: "B", kind: "table" };
  const reqB = ++reqCounter;

  // 2) B completes first -> accepted and aligned
  assert.equal(isGridLoadCurrent(reqB, reqCounter, "rt-1", activeRuntimeId), true);
  loadedSource = {
    runtimeId: "rt-1",
    namespace: "main",
    objectName: "B",
    objectKind: "table",
    page: 0,
    pageSize: 100,
    whereClause: "",
    orderBy: "",
    orderDir: "ASC",
    schemaReady: true,
  };
  previewRows = [[1, "row-from-B"]];

  // 3) Stale A completes last -> MUST be rejected, leaving B untouched
  assert.equal(isGridLoadCurrent(reqA, reqCounter, "rt-1", activeRuntimeId), false);
  assert.equal(isGridSourceAligned(loadedSource, activeRuntimeId, selectedObj), true);
  assert.deepEqual(previewRows, [[1, "row-from-B"]]);

  // 4) Even if stale source somehow stayed on A while selectedObj is B, alignment guard blocks edits
  const mismatchedSource: LoadedGridSource = { ...loadedSource, objectName: "A" };
  assert.equal(isGridSourceAligned(mismatchedSource, activeRuntimeId, selectedObj), false);

  // 5) Switch to C and simulate load failure -> loadedSource cleared, editing locked read-only
  selectedObj = { namespace: "main", name: "C", kind: "table" };
  assert.equal(isSameGridObject(loadedSource, activeRuntimeId, selectedObj), false);
  loadedSource = null;
  assert.equal(isGridSourceAligned(loadedSource, activeRuntimeId, selectedObj), false);

  // 6) Same-table pagination check preserves object identity so failure keeps edits intact
  const sourceB: LoadedGridSource = {
    runtimeId: "rt-1",
    namespace: "main",
    objectName: "B",
    objectKind: "table",
    page: 0,
    pageSize: 100,
    whereClause: "",
    orderBy: "",
    orderDir: "ASC",
    schemaReady: true,
  };
  assert.equal(
    isSameGridObject(sourceB, "rt-1", { namespace: "main", name: "B", kind: "table" }),
    true
  );

  // Verify aligned source generates SQL strictly for the loaded table
  const plan = buildGridSavePlan({
    engine: "sqlite",
    namespace: sourceB.namespace,
    tableName: sourceB.objectName,
    columns: ["id", "label"],
    rows: [[1, "row-from-B"]],
    columnsSchema: [
      { name: "id", dataType: "INTEGER", nullable: false, keyKind: "PRI" },
      { name: "label", dataType: "TEXT", nullable: true, keyKind: null },
    ],
    candidateKeySets: [["id"]],
    editedCells: { "0:1": "updated-B" },
    insertedRows: [],
    deletedRowIdxs: [],
  });
  assert.equal(plan.statements.length, 1);
  assert.equal(plan.statements[0], `UPDATE "B" SET "label" = 'updated-B' WHERE "id" = 1;`);
});

test("SQL console tab restore avoids duplicate IDs after closing q-1 and repairs corrupted duplicate drafts", () => {
  const storage = makeMemoryStorage();
  const scope = "conn-1";

  // Create q-1 & q-2, close q-1, save only q-2
  const initial = [{ id: "q-1", title: "Query 1", sql: "SELECT 1" }];
  const added = createNextSqlDraftTab(initial, 1);
  assert.equal(added.draft.id, "q-2");
  const afterClose = closeSqlTabEntry(
    [...initial, { ...added.draft, sql: "SELECT 2" }],
    "q-2",
    "q-1",
    () => ({ id: "q-fallback", title: "Query 1", sql: "" })
  );
  assert.deepEqual(
    afterClose.tabs.map((t) => t.id),
    ["q-2"]
  );
  saveSqlDrafts(scope, afterClose.tabs, storage);

  // Reopen connection and add a new tab -> MUST become q-3, NEVER duplicate q-2
  const restored = restoreSqlDraftTabs(loadSqlDrafts(scope, storage), "SELECT 0");
  assert.equal(restored.nextCounter, 2);
  const nextTab = createNextSqlDraftTab(restored.drafts, restored.nextCounter);
  assert.equal(nextTab.draft.id, "q-3");
  assert.equal(nextTab.draft.title, "Query 3");

  // Corrupted storage containing duplicate q-2 entries -> repaired on restore
  const corrupted = [
    { id: "q-2", title: "Query 2", sql: "SELECT 11" },
    { id: "q-2", title: "Query 2", sql: "SELECT 22" },
  ];
  const repaired = restoreSqlDraftTabs(corrupted, "SELECT 0");
  assert.equal(repaired.drafts.length, 2);
  assert.notEqual(repaired.drafts[0]!.id, repaired.drafts[1]!.id);
  assert.equal(repaired.drafts[0]!.sql, "SELECT 11");
  assert.equal(repaired.drafts[1]!.sql, "SELECT 22");

  // Even if duplicate IDs were passed directly to closeSqlTabEntry, closing one removes only one and never throws
  const safeClose = closeSqlTabEntry(corrupted, "q-2", "q-2", () => ({
    id: "q-fallback",
    title: "Query 1",
    sql: "",
  }));
  assert.equal(safeClose.tabs.length, 1);
  assert.ok(safeClose.activeId);
});

test("quick-connect SQLite files and other quick connections get isolated draft scope keys without passwords", () => {
  const firstSqlite = buildSqlDraftScopeKey({
    dbId: "quick-1",
    engine: "sqlite",
    host: "",
    port: 0,
    database: "main",
    filePath: "D:/first.db",
  });
  const secondSqlite = buildSqlDraftScopeKey({
    dbId: "quick-2",
    engine: "sqlite",
    host: "",
    port: 0,
    database: "main",
    filePath: "D:/second.db",
  });
  const firstSqliteAltSlash = buildSqlDraftScopeKey({
    dbId: "quick-3",
    engine: "sqlite",
    host: "",
    port: 0,
    database: "main",
    filePath: "d:\\first.db",
  });

  assert.notEqual(firstSqlite, secondSqlite);
  assert.equal(firstSqlite, firstSqliteAltSlash);

  const pgUserA = buildSqlDraftScopeKey({
    dbId: "quick-4",
    engine: "postgres",
    host: "db.local",
    port: 5432,
    username: "alice",
    database: "shop",
  });
  const pgUserB = buildSqlDraftScopeKey({
    dbId: "quick-5",
    engine: "postgres",
    host: "db.local",
    port: 5432,
    username: "bob",
    database: "shop",
  });
  const pgDbB = buildSqlDraftScopeKey({
    dbId: "quick-6",
    engine: "postgres",
    host: "db.local",
    port: 5432,
    username: "alice",
    database: "analytics",
  });
  assert.notEqual(pgUserA, pgUserB);
  assert.notEqual(pgUserA, pgDbB);
});

test("SQL console saves and restores more than 12 tabs without silent truncation", () => {
  const storage = makeMemoryStorage();
  const scope = "conn-many-tabs";
  const tabs = Array.from({ length: 15 }, (_, idx) => ({
    id: `q-${idx + 1}`,
    title: `Query ${idx + 1}`,
    sql: `SELECT ${idx + 1};`,
  }));

  saveSqlDrafts(scope, tabs, storage);
  const restored = restoreSqlDraftTabs(loadSqlDrafts(scope, storage), "SELECT 0");
  assert.equal(restored.drafts.length, 15);
  assert.equal(restored.drafts[12]!.id, "q-13");
  assert.equal(restored.drafts[12]!.sql, "SELECT 13;");
  assert.equal(restored.drafts[14]!.id, "q-15");
  assert.equal(restored.drafts[14]!.sql, "SELECT 15;");
});
