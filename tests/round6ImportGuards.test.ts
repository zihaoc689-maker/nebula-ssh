import test from "node:test";
import assert from "node:assert/strict";
import {
  createMonotonicVersionGate,
  createSyncExecutionLock,
  findDuplicateImportTargetColumns,
  makeImportSchemaKey,
  validateImportExecutionPlan,
} from "../src/lib/importGuards.ts";
import {
  buildBatchInsertSqls,
  buildCreateTableSql,
  type ImportColumnSpec,
} from "../src/lib/importUtils.ts";

function makeCol(overrides: Partial<ImportColumnSpec> & { sourceName: string; targetName: string }): ImportColumnSpec {
  return {
    sourceIndex: 0,
    sqlType: "TEXT",
    nullable: true,
    primaryKey: false,
    included: true,
    ...overrides,
  };
}

test("#3: monotonic parse version gate discards slow file A when user switches to fast file B", () => {
  const gate = createMonotonicVersionGate();
  const verA = gate.next(); // A.csv starts parsing (slow)
  const verB = gate.next(); // User switches to B.csv (fast)

  assert.equal(gate.isCurrent(verB), true);
  assert.equal(gate.isCurrent(verA), false); // Late A.csv response is rejected

  // Toggling hasHeader invalidates B.csv's previous parse too
  const verBNoHeader = gate.next();
  assert.equal(gate.isCurrent(verB), false);
  assert.equal(gate.isCurrent(verBNoHeader), true);
});

test("#4: synchronous execution lock blocks double-click during pre-import async tx check", async () => {
  const lock = createSyncExecutionLock();
  let dbCalls = 0;

  const startImport = async () => {
    if (!lock.tryAcquire()) return "blocked";
    try {
      // Simulate async api.dbTxStatus(runtimeId) before importing state flips
      await new Promise((r) => setTimeout(r, 10));
      dbCalls += 1;
      return "started";
    } finally {
      lock.release();
    }
  };

  const [r1, r2] = await Promise.all([startImport(), startImport()]);
  assert.deepEqual([r1, r2], ["started", "blocked"]);
  assert.equal(dbCalls, 1);
  assert.equal(lock.isLocked(), false);

  // Subsequent import after release succeeds cleanly
  const r3 = await startImport();
  assert.equal(r3, "started");
  assert.equal(dbCalls, 2);
});

test("#5: header-only CSV (0 data rows) blocks truncating existing table while allowing create-table", () => {
  const cols = [
    makeCol({ sourceIndex: 0, sourceName: "id", targetName: "id", sqlType: "INTEGER" }),
    makeCol({ sourceIndex: 1, sourceName: "name", targetName: "name", sqlType: "TEXT" }),
  ];
  const schemaKey = makeImportSchemaKey("rt-1", "main", "items");

  const existingTruncateZero = validateImportExecutionPlan({
    hasParsed: true,
    parsing: false,
    importing: false,
    importStarting: false,
    hasParseError: false,
    isSql: true,
    isSqlFormat: false,
    sqlStatementCount: 0,
    hasSheet: true,
    sheetColumnCount: 2,
    dataRowCount: 0,
    targetMode: "existing",
    existingTable: "items",
    newTableName: "",
    truncateBefore: true,
    loadingTargetSchema: false,
    schemaLoadError: null,
    loadedSchemaKey: schemaKey,
    expectedSchemaKey: schemaKey,
    colSpecs: cols,
  });
  assert.equal(existingTruncateZero.ok, false);
  assert.equal(existingTruncateZero.emptyExistingTruncateBlocked, true);

  // Creating a new empty table from CSV header IS allowed
  const createEmpty = validateImportExecutionPlan({
    hasParsed: true,
    parsing: false,
    importing: false,
    importStarting: false,
    hasParseError: false,
    isSql: true,
    isSqlFormat: false,
    sqlStatementCount: 0,
    hasSheet: true,
    sheetColumnCount: 2,
    dataRowCount: 0,
    targetMode: "create",
    existingTable: "",
    newTableName: "empty_from_header",
    truncateBefore: false,
    loadingTargetSchema: false,
    schemaLoadError: null,
    loadedSchemaKey: null,
    expectedSchemaKey: null,
    colSpecs: cols,
  });
  assert.equal(createEmpty.ok, true);

  // Existing table truncate WITH actual data rows IS allowed
  const existingTruncateWithRows = validateImportExecutionPlan({
    hasParsed: true,
    parsing: false,
    importing: false,
    importStarting: false,
    hasParseError: false,
    isSql: true,
    isSqlFormat: false,
    sqlStatementCount: 0,
    hasSheet: true,
    sheetColumnCount: 2,
    dataRowCount: 2,
    targetMode: "existing",
    existingTable: "items",
    newTableName: "",
    truncateBefore: true,
    loadingTargetSchema: false,
    schemaLoadError: null,
    loadedSchemaKey: schemaKey,
    expectedSchemaKey: schemaKey,
    colSpecs: cols,
  });
  assert.equal(existingTruncateWithRows.ok, true);
});

test("#7: switching existing target table A -> B blocks import until B schema is loaded and matched", () => {
  const cols = [makeCol({ sourceIndex: 0, sourceName: "id", targetName: "id" })];
  const keyA = makeImportSchemaKey("rt-1", "main", "table_a");
  const keyB = makeImportSchemaKey("rt-1", "main", "table_b");

  // While table_b schema is still loading (loadedSchemaKey still table_a or null)
  const pending = validateImportExecutionPlan({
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
    existingTable: "table_b",
    newTableName: "",
    truncateBefore: false,
    loadingTargetSchema: true,
    schemaLoadError: null,
    loadedSchemaKey: keyA,
    expectedSchemaKey: keyB,
    colSpecs: cols,
  });
  assert.equal(pending.ok, false);
  assert.equal(pending.schemaNotReady, true);

  // If schema load failed
  const failed = validateImportExecutionPlan({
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
    existingTable: "table_b",
    newTableName: "",
    truncateBefore: false,
    loadingTargetSchema: false,
    schemaLoadError: "table not found",
    loadedSchemaKey: null,
    expectedSchemaKey: keyB,
    colSpecs: cols,
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.schemaNotReady, true);

  // Once table_b schema matches -> ready
  const ready = validateImportExecutionPlan({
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
    existingTable: "table_b",
    newTableName: "",
    truncateBefore: false,
    loadingTargetSchema: false,
    schemaLoadError: null,
    loadedSchemaKey: keyB,
    expectedSchemaKey: keyB,
    colSpecs: cols,
  });
  assert.equal(ready.ok, true);
});

test("#8: duplicate target column mapping is blocked in SQL, MongoDB, CREATE TABLE, and INSERT builders", () => {
  const dupCols = [
    makeCol({ sourceIndex: 0, sourceName: "first", targetName: "name" }),
    makeCol({ sourceIndex: 1, sourceName: "last", targetName: "NAME" }),
  ];

  const dups = findDuplicateImportTargetColumns(dupCols);
  assert.equal(dups.length, 1);
  assert.deepEqual(dups[0]!.sourceNames, ["first", "last"]);

  const schemaKey = makeImportSchemaKey("rt-1", "main", "users");
  const sqlBlocked = validateImportExecutionPlan({
    hasParsed: true,
    parsing: false,
    importing: false,
    importStarting: false,
    hasParseError: false,
    isSql: true,
    isSqlFormat: false,
    sqlStatementCount: 0,
    hasSheet: true,
    sheetColumnCount: 2,
    dataRowCount: 1,
    targetMode: "existing",
    existingTable: "users",
    newTableName: "",
    truncateBefore: false,
    loadingTargetSchema: false,
    schemaLoadError: null,
    loadedSchemaKey: schemaKey,
    expectedSchemaKey: schemaKey,
    colSpecs: dupCols,
  });
  assert.equal(sqlBlocked.ok, false);
  assert.equal(sqlBlocked.duplicateTargets.length, 1);

  const mongoBlocked = validateImportExecutionPlan({
    hasParsed: true,
    parsing: false,
    importing: false,
    importStarting: false,
    hasParseError: false,
    isSql: false,
    isSqlFormat: false,
    sqlStatementCount: 0,
    hasSheet: true,
    sheetColumnCount: 2,
    dataRowCount: 1,
    targetMode: "existing",
    existingTable: "users",
    newTableName: "",
    truncateBefore: false,
    loadingTargetSchema: false,
    schemaLoadError: null,
    loadedSchemaKey: null,
    expectedSchemaKey: null,
    colSpecs: dupCols,
  });
  assert.equal(mongoBlocked.ok, false);
  assert.equal(mongoBlocked.duplicateTargets.length, 1);

  assert.throws(
    () => buildBatchInsertSqls("sqlite", "", "users", dupCols, [["Ann", "Lee"]]),
    /重复的目标列映射/
  );
  assert.throws(
    () => buildCreateTableSql("sqlite", "", "users", dupCols),
    /重复的目标列映射/
  );

  // Excluding one duplicate column resolves the conflict
  const fixedCols = [
    dupCols[0]!,
    { ...dupCols[1]!, included: false },
  ];
  assert.equal(findDuplicateImportTargetColumns(fixedCols).length, 0);
  const stmts = buildBatchInsertSqls("sqlite", "", "users", fixedCols, [["Ann", "Lee"]]);
  assert.equal(stmts.length, 1);
  assert.match(stmts[0]!, /INSERT INTO "users" \("name"\)/);
});
