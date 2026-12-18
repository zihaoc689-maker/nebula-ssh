import test from "node:test";
import assert from "node:assert/strict";
import {
  buildGridCopyPayload,
  buildGridPasteDrafts,
  computeVisibleColumnEntries,
  parseClipboardTsv,
  resolveInternalPasteMatrix,
} from "../src/lib/gridClipboard.ts";
import { buildGridSavePlan, GRID_NULL_SENTINEL } from "../src/lib/gridMutation.ts";
import {
  applyQuerySingleResult,
  applyQueryStart,
  classifyConsoleSqlPreviewImpact,
  hydrateEmptyPreviewColumns,
  resolveActiveQueryView,
  resolveQueryResultActionContext,
} from "../src/lib/queryResultState.ts";
import type { DbColumnInfo, DbQueryResult } from "../src/types/index.ts";

test("#2 console hand-typed ROLLBACK / ROLLBACK TO / DML invalidates stale grid preview", () => {
  assert.equal(classifyConsoleSqlPreviewImpact(["ROLLBACK;"]).invalidatesPreview, true);
  assert.equal(classifyConsoleSqlPreviewImpact(["-- undo\nROLLBACK TO SAVEPOINT sp1;"]).invalidatesPreview, true);
  assert.equal(classifyConsoleSqlPreviewImpact(["UPDATE items SET id = 3 WHERE id = 2;"]).invalidatesPreview, true);
  assert.equal(classifyConsoleSqlPreviewImpact(["DELETE FROM items WHERE id = 1;"]).invalidatesPreview, true);
  assert.equal(classifyConsoleSqlPreviewImpact(["SELECT * FROM items;"], false).invalidatesPreview, false);
  // Even a driver-specific statement that transitions txActive true -> false invalidates preview
  assert.equal(classifyConsoleSqlPreviewImpact(["END;"], true).invalidatesPreview, true);
});

test("#4 switching schema/database or reconnecting marks old query results stale and binds original namespace", () => {
  const res: DbQueryResult = {
    columns: ["val"],
    rows: [["fromA"]],
    affectedRows: 0,
    executionMs: 2,
    isQuery: true,
  };

  let tab = applyQueryStart({
    result: null,
    results: [],
    activeResultIdx: 0,
    error: null,
  });
  tab = applyQuerySingleResult(tab, res, {
    executedSql: "SELECT val FROM orders;",
    executedNamespace: "sales_a",
    executedRuntimeId: "rt-1",
  });

  // Same schema & runtime -> fresh
  const fresh = resolveActiveQueryView(tab, "SELECT val FROM orders;", "sales_a", "rt-1");
  assert.equal(fresh.isStale, false);
  assert.equal(fresh.staleReason, null);

  // Switch schema sales_a -> sales_b without editing SQL -> MUST be stale with namespace_changed!
  const switchedNs = resolveActiveQueryView(tab, "SELECT val FROM orders;", "sales_b", "rt-1");
  assert.equal(switchedNs.isStale, true);
  assert.equal(switchedNs.staleReason, "namespace_changed");
  assert.equal(switchedNs.executedNamespace, "sales_a");

  // Action context keeps sourceNamespace & targetNamespace bound to sales_a (NOT silently sales_b)
  const nsCtx = resolveQueryResultActionContext({
    executedNamespace: switchedNs.executedNamespace,
    currentNamespace: "sales_b",
    executedRuntimeId: switchedNs.executedRuntimeId,
    currentRuntimeId: "rt-1",
  });
  assert.equal(nsCtx.ok, true);
  assert.equal(nsCtx.sourceNamespace, "sales_a");
  assert.equal(nsCtx.targetNamespace, "sales_a");
  assert.equal(nsCtx.namespaceChanged, true);

  // Reconnect to a new runtimeId (e.g. another SQLite file or reconnected session) -> blocked until re-run!
  const reconnected = resolveActiveQueryView(tab, "SELECT val FROM orders;", "sales_a", "rt-2");
  assert.equal(reconnected.isStale, true);
  assert.equal(reconnected.staleReason, "runtime_changed");

  const rtCtx = resolveQueryResultActionContext({
    executedNamespace: reconnected.executedNamespace,
    currentNamespace: "sales_a",
    executedRuntimeId: reconnected.executedRuntimeId,
    currentRuntimeId: "rt-2",
  });
  assert.equal(rtCtx.ok, false);
  assert.ok(rtCtx.error);
});

test("#13 hydrateEmptyPreviewColumns backfills columns from table schema on 0-row MySQL/Postgres previews", () => {
  const emptyMysqlPreview: DbQueryResult = {
    columns: [],
    rows: [],
    affectedRows: 0,
    executionMs: 1,
    isQuery: true,
    totalRows: 0,
  };
  const schema: DbColumnInfo[] = [
    { name: "id", dataType: "INT", nullable: false, keyKind: "PRI" },
    { name: "title", dataType: "VARCHAR(255)", nullable: true, keyKind: null },
  ];

  const hydrated = hydrateEmptyPreviewColumns(emptyMysqlPreview, schema);
  assert.deepEqual(hydrated.columns, ["id", "title"]);
  assert.deepEqual(hydrated.rows, []);

  // Non-empty column list is returned untouched
  const alreadyPopulated = hydrateEmptyPreviewColumns(
    { ...emptyMysqlPreview, columns: ["custom"] },
    schema
  );
  assert.deepEqual(alreadyPopulated.columns, ["custom"]);
});

test("#15 external paste with identical TSV text never inherits stale in-app NULL cache", () => {
  const columns = ["id", "note", "tag"];
  const visible = computeVisibleColumnEntries(columns, [], []);
  const schema: DbColumnInfo[] = [
    { name: "id", dataType: "INTEGER", nullable: false, keyKind: "PRI" },
    { name: "note", dataType: "TEXT", nullable: true, keyKind: null },
    { name: "tag", dataType: "TEXT", nullable: true, keyKind: null },
  ];

  // Step 1: In-app copy of [1, null, "ok"] produces TSV "1\t\tok" AND origin-tagged HTML
  const internalPayload = buildGridCopyPayload({
    columns,
    displayedRows: [[1, null, "ok"]],
    normSel: { minR: 0, maxR: 0, minC: 0, maxC: 2 },
    visibleColEntries: visible,
  });
  assert.ok(internalPayload);
  assert.equal(internalPayload!.tsv, "1\t\tok");

  // Step 2: In-app paste (has matching origin HTML token) -> preserves SQL NULL
  const inAppMatrix = resolveInternalPasteMatrix(
    internalPayload!.tsv,
    internalPayload,
    internalPayload!.html
  );
  assert.ok(inAppMatrix);
  assert.equal(inAppMatrix![0]![1]!.isNull, true);

  // Step 3: External app copies IDENTICAL plain text "1\t\tok" (no HTML token or foreign HTML)
  assert.equal(resolveInternalPasteMatrix("1\t\tok", internalPayload, ""), undefined);
  assert.equal(
    resolveInternalPasteMatrix("1\t\tok", internalPayload, "<table><tr><td>1</td><td></td><td>ok</td></tr></table>"),
    undefined
  );

  // External paste writes empty string '' by default (NEVER silently inheriting stale NULL)
  const extPlanDefault = buildGridPasteDrafts({
    matrix: parseClipboardTsv("1\t\tok"),
    typedMatrix: undefined,
    allColumns: columns,
    visibleColEntries: visible,
    selectedOrigColIdx: 0,
    emptyExternalAsNull: false,
  });
  const sqlDefault = buildGridSavePlan({
    engine: "sqlite",
    namespace: "main",
    tableName: "t",
    columns,
    rows: [],
    columnsSchema: schema,
    candidateKeySets: [["id"]],
    editedCells: {},
    insertedRows: extPlanDefault.drafts,
    deletedRowIdxs: [],
  });
  assert.deepEqual(sqlDefault.statements, [
    `INSERT INTO "t" ("id", "note", "tag") VALUES (1, '', 'ok');`,
  ]);

  // Explicit opt-in emptyExternalAsNull=true writes SQL NULL
  const extPlanNull = buildGridPasteDrafts({
    matrix: parseClipboardTsv("1\t\tok"),
    typedMatrix: undefined,
    allColumns: columns,
    visibleColEntries: visible,
    selectedOrigColIdx: 0,
    emptyExternalAsNull: true,
  });
  assert.equal(extPlanNull.drafts[0]?.note, GRID_NULL_SENTINEL);
});
