import test from "node:test";
import assert from "node:assert/strict";
import { isGridSourceAligned } from "../src/lib/dbGridState.ts";
import { buildGridSavePlan } from "../src/lib/gridMutation.ts";
import {
  formatDisplayTableIdentifier,
  makeImportSchemaKey,
  reconcileImportColumnsOnEmptyNullChange,
  resolveImportTargetTableName,
  shouldAbortImportBeforeCommit,
  validateImportExecutionPlan,
} from "../src/lib/importGuards.ts";
import {
  buildBatchInsertSqls,
  inferImportColumns,
  qualifyTableName,
  type ImportColumnSpec,
} from "../src/lib/importUtils.ts";
import {
  applyQueryBatchResults,
  applyQueryFailure,
  applyQueryStart,
  filterExportColumnsAndRows,
  inferSingleSourceTableFromSql,
  resolveActiveQueryView,
  resolveSqlExportTarget,
} from "../src/lib/queryResultState.ts";
import { buildSqlInserts } from "../src/lib/exportUtils.ts";

test("#1: manual rollback invalidates stale transaction preview so editing is blocked until reload", () => {
  // Immediately after rollback, loadedSource is cleared to null -> gridSourceAligned MUST be false
  assert.equal(
    isGridSourceAligned(null, "rt-1", { name: "A", namespace: "main", kind: "table" }),
    false
  );

  // After reloading rolled-back rows ((1, 'old'), (2, 'second')), editing 'old' targets id = 1, NOT stale id = 2
  const plan = buildGridSavePlan({
    engine: "sqlite",
    namespace: "main",
    tableName: "A",
    columns: ["id", "label"],
    rows: [
      [1, "old"],
      [2, "second"],
    ],
    columnsSchema: [
      { name: "id", dataType: "INTEGER", nullable: false, key: "PRI", defaultValue: null, extra: null },
      { name: "label", dataType: "TEXT", nullable: true, key: null, defaultValue: null, extra: null },
    ],
    candidateKeySets: [["id"]],
    editedCells: { "0:1": "edited old" },
    insertedRows: [],
    deletedRowIdxs: [],
  });
  assert.deepEqual(plan.statements, [
    'UPDATE "A" SET "label" = \'edited old\' WHERE "id" = 1;',
  ]);
});

test("#2: existing table names with trailing spaces are preserved verbatim (never trimmed onto sibling table)", () => {
  const keyPlain = makeImportSchemaKey("rt-1", "main", "sample");
  const keyTrailing = makeImportSchemaKey("rt-1", "main", "sample ");
  assert.notEqual(keyPlain, keyTrailing);

  // Existing table keeps trailing space; create table trims user input
  assert.equal(resolveImportTargetTableName("existing", "sample ", ""), "sample ");
  assert.equal(resolveImportTargetTableName("create", "sample ", "  new_tbl  "), "new_tbl");

  // Visible display formatting highlights trailing space with JSON quotes
  assert.equal(formatDisplayTableIdentifier("sample"), "sample");
  assert.equal(formatDisplayTableIdentifier("sample "), '"sample "');

  // Schema key for "sample" must NOT satisfy expected schema key for "sample "
  const cols: ImportColumnSpec[] = [
    { sourceIndex: 0, sourceName: "v", targetName: "v", sqlType: "INTEGER", nullable: true, primaryKey: false, included: true },
  ];
  const mismatched = validateImportExecutionPlan({
    hasParsed: true,
    parsing: false,
    importing: false,
    importStarting: false,
    hasParseError: false,
    isSql: true,
    isSqlFormat: false,
    sqlStatementCount: 0,
    hasSheet: true,
    sheetColumnCount: 1,
    dataRowCount: 1,
    targetMode: "existing",
    existingTable: "sample ",
    newTableName: "",
    truncateBefore: true,
    loadingTargetSchema: false,
    schemaLoadError: null,
    loadedSchemaKey: keyPlain,
    expectedSchemaKey: keyTrailing,
    colSpecs: cols,
  });
  assert.equal(mismatched.ok, false);
  assert.equal(mismatched.schemaNotReady, true);

  // Generated DELETE / INSERT SQL targets exact `"sample "` identifier
  assert.equal(qualifyTableName("sqlite", "main", "sample "), '"sample "');
  const stmts = buildBatchInsertSqls("sqlite", "main", "sample ", cols, [[2]]);
  assert.equal(stmts.length, 1);
  assert.match(stmts[0]!, /^INSERT INTO "sample " \("v"\) VALUES\n\(2\);$/);
});

test("#6: query console SQL export requires explicit target confirmation instead of silently using left-tree table A", () => {
  // Query console executed SELECT * FROM B while left tree still has A selected
  const queryDecision = resolveSqlExportTarget({
    sourceKind: "query",
    loadedSourceAligned: true,
    loadedTableName: "A",
    executedSql: "SELECT id, title FROM B WHERE id > 0;",
  });
  assert.deepEqual(queryDecision, { autoExport: false, suggestedTable: "B" });

  // JOIN query gives empty suggestion so user explicitly chooses target table
  const joinDecision = resolveSqlExportTarget({
    sourceKind: "query",
    loadedSourceAligned: true,
    loadedTableName: "A",
    executedSql: "SELECT a.id, b.name FROM A a JOIN B b ON a.id = b.a_id",
  });
  assert.deepEqual(joinDecision, { autoExport: false, suggestedTable: "" });
  assert.equal(inferSingleSourceTableFromSql("SELECT * FROM `orders`, `items`"), null);

  // Confirmed table preview export auto-uses loadedSource table name
  const previewDecision = resolveSqlExportTarget({
    sourceKind: "preview",
    loadedSourceAligned: true,
    loadedTableName: "A",
  });
  assert.deepEqual(previewDecision, { autoExport: true, targetTable: "A" });

  // Filtered columns export generates INSERT only for user-selected columns & confirmed table
  const filtered = filterExportColumnsAndRows(["id", "secret", "val"], [[1, "x", "fromB"]], [0, 2]);
  const sql = buildSqlInserts("sqlite", "", "B", filtered.columns, filtered.rows);
  assert.match(sql, /INSERT INTO "B" \("id", "val"\) VALUES \(1, 'fromB'\);/);
  assert.ok(!sql.includes('"A"'));
  assert.ok(!sql.includes('"secret"'));
});

test("#7: failed single query after multi-statement execution clears stale results and exposes current error", () => {
  const initial = {
    result: null,
    results: [] as { sql: string; result?: any; error?: string | null }[],
    activeResultIdx: 0,
    error: null as string | null,
  };

  // Step 1: multi-statement query succeeds with 2 results
  const afterMulti = applyQueryBatchResults(initial, [
    { sql: "SELECT 1", result: { columns: ["1"], rows: [[1]], affectedRows: 1, executionMs: 1 } },
    { sql: "SELECT 2", result: { columns: ["2"], rows: [[2]], affectedRows: 1, executionMs: 1 } },
  ]);
  const view1 = resolveActiveQueryView(afterMulti);
  assert.equal(view1.queryError, null);
  assert.deepEqual(view1.queryResult?.rows, [[1]]);

  // Step 2: subsequent single query fails with "no such table: missing_tbl"
  const started = applyQueryStart(afterMulti);
  const failed = applyQueryFailure(started, "Database error: no such table: missing_tbl");
  const view2 = resolveActiveQueryView(failed);
  assert.equal(view2.queryError, "Database error: no such table: missing_tbl");
  assert.equal(view2.queryResult, null);
  assert.equal(failed.results.length, 0);

  // Even calling applyQueryFailure directly without applyQueryStart still clears stale multiResults
  const directFail = applyQueryFailure(afterMulti, "no such table");
  const view3 = resolveActiveQueryView(directFail);
  assert.equal(view3.queryError, "no such table");
  assert.equal(view3.queryResult, null);
});

test("#8: cancellation flag checked after final batch prevents transaction commit", () => {
  assert.equal(shouldAbortImportBeforeCommit(true), true);
  assert.equal(shouldAbortImportBeforeCommit(false), false);
});

test("#9: toggling emptyStringAsNull preserves manual target column mapping, exclusions, PK, and custom types", () => {
  const columns = ["id", "amount", "note"];
  const rows = [
    ["1", "", "hello"],
    ["2", "42", ""],
  ];

  // Existing SQL table mode: user manually mapped `id` -> `code` and excluded `note`
  const manualExisting: ImportColumnSpec[] = [
    { sourceIndex: 0, sourceName: "id", targetName: "code", sqlType: "VARCHAR(64)", nullable: true, primaryKey: false, included: true },
    { sourceIndex: 1, sourceName: "amount", targetName: "amount", sqlType: "INTEGER", nullable: true, primaryKey: false, included: true },
    { sourceIndex: 2, sourceName: "note", targetName: "", sqlType: "TEXT", nullable: true, primaryKey: false, included: false },
  ];
  const freshInferred = inferImportColumns(columns, rows, "sqlite", { emptyStringAsNull: true });
  const reconciledExisting = reconcileImportColumnsOnEmptyNullChange(
    manualExisting,
    freshInferred,
    "existing",
    true,
    new Set()
  );
  assert.deepEqual(reconciledExisting, manualExisting);
  assert.equal(reconciledExisting[0]!.targetName, "code");
  assert.equal(reconciledExisting[2]!.included, false);

  // Create-table mode: preserves manual targetName/PK/included/customType while updating non-custom inferred type
  const manualCreate: ImportColumnSpec[] = [
    { sourceIndex: 0, sourceName: "id", targetName: "code", sqlType: "TEXT", nullable: false, primaryKey: true, included: true },
    { sourceIndex: 1, sourceName: "amount", targetName: "amt", sqlType: "TEXT", nullable: true, primaryKey: false, included: true },
    { sourceIndex: 2, sourceName: "note", targetName: "note", sqlType: "TEXT", nullable: true, primaryKey: false, included: false },
  ];
  const reconciledCreate = reconcileImportColumnsOnEmptyNullChange(
    manualCreate,
    freshInferred,
    "sqlite" === "sqlite" ? "create" : "create",
    true,
    new Set([0]) // user manually edited column 0's sqlType to TEXT
  );
  assert.equal(reconciledCreate[0]!.targetName, "code");
  assert.equal(reconciledCreate[0]!.sqlType, "TEXT"); // custom type preserved
  assert.equal(reconciledCreate[0]!.primaryKey, true);
  assert.equal(reconciledCreate[1]!.targetName, "amt"); // manual target name preserved
  assert.equal(reconciledCreate[1]!.sqlType, "INTEGER"); // non-custom type refreshed for empty->NULL
  assert.equal(reconciledCreate[2]!.included, false); // exclusion preserved
});
