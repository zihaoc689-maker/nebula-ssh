import test from "node:test";
import assert from "node:assert/strict";
import { buildSqlInserts, findDuplicateSqlExportColumns } from "../src/lib/exportUtils.ts";
import { buildGridSavePlan, formatGridCellSqlLiteral } from "../src/lib/gridMutation.ts";
import {
  findDuplicateImportTargetColumns,
  formatDisplayTableIdentifier,
  validateImportExecutionPlan,
} from "../src/lib/importGuards.ts";
import { buildBatchInsertSqls, type ImportColumnSpec } from "../src/lib/importUtils.ts";
import {
  applyQuerySingleResult,
  applyQueryStart,
  resolveActiveQueryView,
  resolveSqlExportTarget,
} from "../src/lib/queryResultState.ts";
import type { DbColumnInfo, DbQueryResult } from "../src/types/index.ts";

test("#6 existing SQL table import preserves trailing-space column names like 'id' vs 'id '", () => {
  const specs: ImportColumnSpec[] = [
    {
      sourceIndex: 0,
      sourceName: "col_a",
      targetName: "id",
      sqlType: "INTEGER",
      nullable: true,
      primaryKey: false,
      included: true,
    },
    {
      sourceIndex: 1,
      sourceName: "col_b",
      targetName: "id ",
      sqlType: "INTEGER",
      nullable: true,
      primaryKey: false,
      included: true,
    },
  ];

  // With preserveExactTargetNames=true (existing SQL table), "id" and "id " are DISTINCT columns
  assert.deepEqual(
    findDuplicateImportTargetColumns(specs, { preserveExactTargetNames: true }),
    []
  );

  // Case-insensitive conflict on the SAME exact trailing-space column ("id " vs "ID ") is still caught
  const caseDup = findDuplicateImportTargetColumns(
    [
      specs[1]!,
      { ...specs[1]!, sourceIndex: 2, sourceName: "col_c", targetName: "ID " },
    ],
    { preserveExactTargetNames: true }
  );
  assert.equal(caseDup.length, 1);
  assert.equal(formatDisplayTableIdentifier(caseDup[0]!.targetName), '"id "');

  // validateImportExecutionPlan permits mapping into "id" and "id " for existing SQL table
  const validation = validateImportExecutionPlan({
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
    existingTable: "weird_cols",
    newTableName: "",
    truncateBefore: false,
    loadingTargetSchema: false,
    schemaLoadError: null,
    loadedSchemaKey: "rt\u0000main\u0000weird_cols",
    expectedSchemaKey: "rt\u0000main\u0000weird_cols",
    colSpecs: specs,
  });
  assert.equal(validation.ok, true);

  // Generated INSERT quotes "id" and "id " verbatim without trimming trailing space
  const sqls = buildBatchInsertSqls("sqlite", "main", "weird_cols", specs, [[1, 2]], 100, {
    preserveExactTargetNames: true,
  });
  assert.equal(sqls.length, 1);
  assert.equal(
    sqls[0],
    `INSERT INTO "weird_cols" ("id", "id ") VALUES\n(1, 2);`
  );
});

test("#9 SQL INSERT export detects duplicate result columns and throws unless disambiguated", () => {
  const dups = findDuplicateSqlExportColumns(["id", "name", "ID"]);
  assert.equal(dups.length, 1);
  assert.deepEqual(dups[0]?.indices, [0, 2]);

  assert.throws(
    () => buildSqlInserts("sqlite", "main", "items", ["id", "id"], [[1, 2]]),
    /重复目标列/
  );

  // Once user renames duplicate column to id_2, export succeeds cleanly
  const sql = buildSqlInserts("sqlite", "main", "items", ["id", "id_2"], [[1, 2]]);
  assert.match(sql, /INSERT INTO "items" \("id", "id_2"\) VALUES \(1, 2\);/);
});

test("#10 single-statement query result stays bound to its executed SQL even after editor edits", () => {
  const executedSql = "SELECT id, name FROM users;";
  const editedSql = "SELECT * FROM orders;";
  const mockRes: DbQueryResult = {
    columns: ["id", "name"],
    rows: [[1, "Alice"]],
    affectedRows: 0,
    executionMs: 3,
    isQuery: true,
  };

  let state = applyQueryStart();
  state = applyQuerySingleResult(state, mockRes, {
    executedSql,
    executedNamespace: "app",
  });

  // Before editing editor text: not stale
  const freshView = resolveActiveQueryView(state, executedSql);
  assert.equal(freshView.executedSql, executedSql);
  assert.equal(freshView.isStale, false);

  // After user edits SQL editor without re-running: bound executedSql is unchanged & flagged stale
  const staleView = resolveActiveQueryView(state, editedSql);
  assert.equal(staleView.executedSql, executedSql);
  assert.equal(staleView.executedNamespace, "app");
  assert.equal(staleView.isStale, true);

  // Export table suggestion uses executedSql ("users"), NOT the unexecuted editor text ("orders")
  const exportTarget = resolveSqlExportTarget({
    sourceKind: "query",
    loadedSourceAligned: false,
    loadedTableName: null,
    executedSql: staleView.executedSql,
  });
  assert.equal(exportTarget.autoExport, false);
  if (!exportTarget.autoExport) {
    assert.equal(exportTarget.suggestedTable, "users");
  }
});

test("#11 Grid UPDATE/INSERT/DELETE escapes backslashes for MySQL and MariaDB while keeping Postgres/SQLite verbatim", () => {
  assert.equal(
    formatGridCellSqlLiteral("C:\\temp\\new", "old", "VARCHAR(255)", "mysql"),
    "'C:\\\\temp\\\\new'"
  );
  assert.equal(
    formatGridCellSqlLiteral("C:\\temp\\new", "old", "VARCHAR(255)", "mariadb"),
    "'C:\\\\temp\\\\new'"
  );
  assert.equal(
    formatGridCellSqlLiteral("C:\\temp\\new", "old", "TEXT", "sqlite"),
    "'C:\\temp\\new'"
  );
  assert.equal(
    formatGridCellSqlLiteral("C:\\temp\\new", "old", "TEXT", "postgres"),
    "'C:\\temp\\new'"
  );

  const schema: DbColumnInfo[] = [
    { name: "path_key", dataType: "VARCHAR(255)", nullable: false, keyKind: "PRI" },
    { name: "note", dataType: "TEXT", nullable: true, keyKind: "" },
  ];

  const mysqlPlan = buildGridSavePlan({
    engine: "mysql",
    namespace: "app",
    tableName: "files",
    columns: ["path_key", "note"],
    rows: [
      ["C:\\old\\a", "before"],
      ["C:\\del\\b", "gone"],
    ],
    columnsSchema: schema,
    candidateKeySets: [["path_key"]],
    editedCells: { "0:1": "C:\\new\\n" },
    insertedRows: [{ path_key: "C:\\ins\\x", note: "C:\\ins\\y" }],
    deletedRowIdxs: [1],
  });

  assert.equal(mysqlPlan.blockedRows.length, 0);
  assert.deepEqual(mysqlPlan.statements, [
    "UPDATE `app`.`files` SET `note` = 'C:\\\\new\\\\n' WHERE `path_key` = 'C:\\\\old\\\\a';",
    "INSERT INTO `app`.`files` (`path_key`, `note`) VALUES ('C:\\\\ins\\\\x', 'C:\\\\ins\\\\y');",
    "DELETE FROM `app`.`files` WHERE `path_key` = 'C:\\\\del\\\\b';",
  ]);
});
