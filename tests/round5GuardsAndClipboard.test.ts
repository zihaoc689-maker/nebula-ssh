import test from "node:test";
import assert from "node:assert/strict";
import {
  clearAllDbTabDirtyGuards,
  evaluateDbTabLifecycleGuard,
  getDbTabDirtyGuard,
  registerDbTabDirtyGuard,
  registerRemoteEditorCloseHandler,
  resolveGlobalShortcutDisposition,
  triggerRemoteEditorClose,
  unregisterDbTabDirtyGuard,
  unregisterRemoteEditorCloseHandler,
} from "../src/lib/dbTabGuards.ts";
import {
  buildGridCopyText,
  buildGridPasteDrafts,
  computeDisplayedGridRows,
  computeVisibleColumnEntries,
} from "../src/lib/gridClipboard.ts";
import { buildGridSavePlan } from "../src/lib/gridMutation.ts";
import {
  shouldAcceptLocalListing,
  shouldRunLocalDeferredRefresh,
} from "../src/lib/sftpGuard.ts";
import {
  allocateDbDraftSlot,
  buildSqlDraftScopeKey,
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

test("DB lifecycle guard enforces grid-edits and manual-tx confirmation for both reconnect and close", () => {
  assert.equal(
    evaluateDbTabLifecycleGuard({ hasPendingGridEdits: true, txActive: false }),
    "confirm_grid_edits"
  );
  assert.equal(
    evaluateDbTabLifecycleGuard({ hasPendingGridEdits: true, txActive: true }),
    "confirm_grid_edits"
  );
  assert.equal(
    evaluateDbTabLifecycleGuard({ hasPendingGridEdits: false, txActive: true }),
    "confirm_tx_rollback"
  );
  assert.equal(
    evaluateDbTabLifecycleGuard({ hasPendingGridEdits: false, txActive: false }),
    "proceed"
  );
  assert.equal(
    evaluateDbTabLifecycleGuard({ hasPendingGridEdits: true, txActive: true, force: true }),
    "proceed"
  );

  // Registry stores and retrieves live workbench dirty guard cleanly
  clearAllDbTabDirtyGuards();
  const guard = {
    getPendingSummary: () => ({
      count: 2,
      tableName: "orders",
      editedCount: 1,
      insertedCount: 1,
      deletedCount: 0,
      statements: ['INSERT INTO "orders" ("name") VALUES (\'x\');'],
    }),
    commitPending: async () => true,
    discardPending: () => {},
  };
  registerDbTabDirtyGuard("tab-1", guard);
  assert.equal(getDbTabDirtyGuard("tab-1")?.getPendingSummary().count, 2);
  unregisterDbTabDirtyGuard("tab-1", guard);
  assert.equal(getDbTabDirtyGuard("tab-1"), undefined);
});

test("headerless grid paste maps by visible column position after hiding or freezing columns", () => {
  const columns = ["id", "name", "city"];

  // Case A: Hide `id`, select `name` (origColIdx = 1), paste "Carol" -> MUST land in `name`, NOT `city`
  const visibleHiddenId = computeVisibleColumnEntries(columns, ["id"], []);
  assert.deepEqual(
    visibleHiddenId.map((c) => c.name),
    ["name", "city"]
  );
  const planA = buildGridPasteDrafts({
    matrix: [["Carol"]],
    allColumns: columns,
    visibleColEntries: visibleHiddenId,
    selectedOrigColIdx: 1,
  });
  assert.equal(planA.error, null);
  assert.equal(planA.overflowCols, 0);
  assert.deepEqual(planA.drafts, [{ name: "Carol" }]);

  // Verify generated SQL targets `"name"`, NOT `"city"`
  const sqlPlan = buildGridSavePlan({
    engine: "sqlite",
    namespace: "main",
    tableName: "demo",
    columns,
    rows: [],
    columnsSchema: [
      { name: "id", dataType: "INTEGER", nullable: true, keyKind: "PRI" },
      { name: "name", dataType: "TEXT", nullable: true, keyKind: null },
      { name: "city", dataType: "TEXT", nullable: true, keyKind: null },
    ],
    candidateKeySets: [["id"]],
    editedCells: {},
    insertedRows: planA.drafts,
    deletedRowIdxs: [],
  });
  assert.deepEqual(sqlPlan.statements, ['INSERT INTO "demo" ("name") VALUES (\'Carol\');']);

  // Case B: Freeze `city` (screen order: city, id, name), select `city` (origColIdx = 2), paste 2 cols
  const visibleFrozenCity = computeVisibleColumnEntries(columns, [], ["city"]);
  assert.deepEqual(
    visibleFrozenCity.map((c) => c.name),
    ["city", "id", "name"]
  );
  const planB = buildGridPasteDrafts({
    matrix: [["Paris", "42"]],
    allColumns: columns,
    visibleColEntries: visibleFrozenCity,
    selectedOrigColIdx: 2,
  });
  assert.equal(planB.error, null);
  assert.deepEqual(planB.drafts, [{ city: "Paris", id: "42" }]);

  // Case C: Selected column is hidden -> block paste with clear diagnostic
  const planHiddenSel = buildGridPasteDrafts({
    matrix: [["Carol"]],
    allColumns: columns,
    visibleColEntries: visibleHiddenId,
    selectedOrigColIdx: 0,
  });
  assert.ok(planHiddenSel.error);
  assert.equal(planHiddenSel.drafts.length, 0);

  // Case D: Overflow columns past visible columns are reported explicitly
  const planOverflow = buildGridPasteDrafts({
    matrix: [["Carol", "Paris", "EXTRA"]],
    allColumns: columns,
    visibleColEntries: visibleHiddenId,
    selectedOrigColIdx: 1,
  });
  assert.equal(planOverflow.overflowCols, 1);
  assert.deepEqual(planOverflow.drafts, [{ name: "Carol", city: "Paris" }]);
});

test("grid copy uses sorted and filtered displayed rows consistently across TSV, CSV, and JSON", () => {
  const columns = ["id", "name"];
  const rawRows = [
    [2, "Bob"],
    [1, "Alice"],
    [3, "Alex"],
  ];

  // Sort by id ascending -> row 0 is [1, "Alice"]
  const sorted = computeDisplayedGridRows(columns, rawRows, "", 0, "asc");
  assert.deepEqual(sorted.displayedRows[0], [1, "Alice"]);

  const sel = { minR: 0, maxR: 0, minC: 1, maxC: 1 };
  assert.equal(
    buildGridCopyText({ columns, displayedRows: sorted.displayedRows, normSel: sel, format: "tsv" }),
    "Alice"
  );
  assert.equal(
    buildGridCopyText({ columns, displayedRows: sorted.displayedRows, normSel: sel, format: "csv" }),
    "name\r\nAlice"
  );
  assert.equal(
    buildGridCopyText({ columns, displayedRows: sorted.displayedRows, normSel: sel, format: "json" }),
    JSON.stringify({ name: "Alice" }, null, 2)
  );

  // Combine filter + descending sort -> "Alex" (id=3) is row 0
  const filteredSorted = computeDisplayedGridRows(columns, rawRows, "al", 0, "desc");
  assert.deepEqual(filteredSorted.displayedRows, [
    [3, "Alex"],
    [1, "Alice"],
  ]);
  assert.equal(
    buildGridCopyText({
      columns,
      displayedRows: filteredSorted.displayedRows,
      normSel: sel,
      format: "tsv",
    }),
    "Alex"
  );
});

test("global Ctrl+W routes to RemoteEditorModal instead of closing underlying SSH tab", () => {
  let editorCloseCalls = 0;
  const handler = () => {
    editorCloseCalls += 1;
  };
  registerRemoteEditorCloseHandler(handler);

  const disp = resolveGlobalShortcutDisposition(
    {
      appLocked: false,
      hasConfirmDialog: false,
      hasRemoteEditor: true,
      hasCommandPalette: false,
      hasOtherModalOpen: false,
    },
    "w"
  );
  assert.equal(disp, "close_remote_editor");
  assert.equal(triggerRemoteEditorClose(), true);
  assert.equal(editorCloseCalls, 1);

  // Other shortcuts while editor is open are suppressed so workspace isn't disturbed
  assert.equal(
    resolveGlobalShortcutDisposition(
      {
        appLocked: false,
        hasConfirmDialog: false,
        hasRemoteEditor: true,
        hasCommandPalette: false,
        hasOtherModalOpen: false,
      },
      "d"
    ),
    "ignore"
  );

  // Confirm dialog suppresses all global shortcuts
  assert.equal(
    resolveGlobalShortcutDisposition(
      {
        appLocked: false,
        hasConfirmDialog: true,
        hasRemoteEditor: true,
        hasCommandPalette: false,
        hasOtherModalOpen: false,
      },
      "w"
    ),
    "ignore"
  );

  // Normal workspace shortcut works when no modal is open
  assert.equal(
    resolveGlobalShortcutDisposition(
      {
        appLocked: false,
        hasConfirmDialog: false,
        hasRemoteEditor: false,
        hasCommandPalette: false,
        hasOtherModalOpen: false,
      },
      "w"
    ),
    "handle_workspace"
  );

  unregisterRemoteEditorCloseHandler(handler);
  assert.equal(triggerRemoteEditorClose(), false);
});

test("duplicate workspace tabs for the same saved DB connection get isolated recoverable draft slots", () => {
  const storage = makeMemoryStorage();
  const baseConn = {
    dbId: "saved-prod-1",
    engine: "postgres" as const,
    host: "db.internal",
    port: 5432,
    username: "postgres",
    database: "app",
  };

  const slot1 = allocateDbDraftSlot([], baseConn);
  assert.equal(slot1, 1);
  const key1 = buildSqlDraftScopeKey({ ...baseConn, draftSlot: slot1 });
  assert.equal(key1, "saved-prod-1"); // Legacy key preserved for slot 1

  const slot2 = allocateDbDraftSlot([{ ...baseConn, draftSlot: slot1 }], baseConn);
  assert.equal(slot2, 2);
  const key2 = buildSqlDraftScopeKey({ ...baseConn, draftSlot: slot2 });
  assert.equal(key2, "saved-prod-1::slot:2");
  assert.notEqual(key1, key2);

  saveSqlDrafts(key1, [{ id: "q-1", title: "Query 1", sql: "SELECT 11;" }], storage);
  saveSqlDrafts(key2, [{ id: "q-1", title: "Query 1", sql: "SELECT 22;" }], storage);

  const r1 = restoreSqlDraftTabs(loadSqlDrafts(key1, storage), "SELECT 0;");
  const r2 = restoreSqlDraftTabs(loadSqlDrafts(key2, storage), "SELECT 0;");
  assert.equal(r1.drafts[0]!.sql, "SELECT 11;");
  assert.equal(r2.drafts[0]!.sql, "SELECT 22;");
});

test("SFTP local refresh guards prevent stale download timers from reverting local directory", () => {
  assert.equal(shouldRunLocalDeferredRefresh("D:/A", "D:/B"), false);
  assert.equal(shouldRunLocalDeferredRefresh("D:\\A\\", "d:/a"), true);
  assert.equal(shouldRunLocalDeferredRefresh("/home/user/dl/", "/home/user/dl"), true);
  assert.equal(shouldRunLocalDeferredRefresh("/home/user/dl", "/home/user/other"), false);
  assert.equal(shouldAcceptLocalListing(1, 2), false);
  assert.equal(shouldAcceptLocalListing(2, 2), true);
});
