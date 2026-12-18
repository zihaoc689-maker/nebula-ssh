import test from "node:test";
import assert from "node:assert/strict";
import {
  buildGridSavePlan,
  canLocateGridRow,
  formatGridCellSqlLiteral,
} from "../src/lib/gridMutation.ts";
import type { DbColumnInfo } from "../src/types/index.ts";

test("formatGridCellSqlLiteral preserves 64-bit integers and high-precision decimals without IEEE-754 rounding", () => {
  // 2^53 + 1 must NOT round to 9007199254740992
  assert.equal(
    formatGridCellSqlLiteral("9007199254740993", 1, "BIGINT"),
    "9007199254740993"
  );
  assert.equal(
    formatGridCellSqlLiteral("-9223372036854775808", "1", "INTEGER"),
    "-9223372036854775808"
  );
  assert.equal(
    formatGridCellSqlLiteral("12345678901234567890.123456789", 0, "DECIMAL(30,9)"),
    "12345678901234567890.123456789"
  );
  // Text columns must keep quotes even when content looks numeric
  assert.equal(
    formatGridCellSqlLiteral("9007199254740993", "abc", "VARCHAR(64)"),
    "'9007199254740993'"
  );
  assert.equal(formatGridCellSqlLiteral("007", "001", "TEXT"), "'007'");
  assert.equal(formatGridCellSqlLiteral("NULL", 1, "BIGINT"), "NULL");
});

test("buildGridSavePlan blocks save instead of silently dropping edits on rows with NULL unique keys", () => {
  const schema: DbColumnInfo[] = [
    { name: "email", dataType: "TEXT", nullable: true, keyKind: "UNI" },
    { name: "score", dataType: "BIGINT", nullable: false, keyKind: "" },
  ];
  const columns = ["email", "score"];
  const rows: unknown[][] = [
    [null, 10],
    ["a@example.com", 20],
  ];

  assert.equal(canLocateGridRow(rows[0], columns, [["email"]]), false);
  assert.equal(canLocateGridRow(rows[1], columns, [["email"]]), true);

  const plan = buildGridSavePlan({
    engine: "sqlite",
    tableName: "users",
    columns,
    rows,
    columnsSchema: schema,
    candidateKeySets: [["email"]],
    editedCells: {
      "0:1": "9007199254740993",
      "1:1": "9007199254740993",
    },
    insertedRows: [],
    deletedRowIdxs: [],
  });

  // Row 0 is explicitly reported as blocked so the UI aborts and preserves ALL drafts
  assert.equal(plan.blockedRows.length, 1);
  assert.equal(plan.blockedRows[0]?.rowIdx, 0);
  assert.equal(plan.blockedRows[0]?.kind, "update");
  // Row 1's UPDATE preserves exact 9007199254740993 without rounding to 9007199254740992
  assert.equal(plan.statements.length, 1);
  assert.equal(
    plan.statements[0],
    `UPDATE "users" SET "score" = 9007199254740993 WHERE "email" = 'a@example.com';`
  );
});

test("buildGridSavePlan falls back to secondary non-NULL unique key and formats BIGINT WHERE unquoted", () => {
  const schema: DbColumnInfo[] = [
    { name: "email", dataType: "TEXT", nullable: true, keyKind: "UNI" },
    { name: "ext_id", dataType: "BIGINT", nullable: false, keyKind: "UNI" },
    { name: "name", dataType: "TEXT", nullable: true, keyKind: "" },
  ];
  const columns = ["email", "ext_id", "name"];
  const rows: unknown[][] = [[null, "9007199254740993", "old"]];

  assert.equal(canLocateGridRow(rows[0], columns, [["email"], ["ext_id"]]), true);

  const plan = buildGridSavePlan({
    engine: "postgres",
    namespace: "public",
    tableName: "accounts",
    columns,
    rows,
    columnsSchema: schema,
    candidateKeySets: [["email"], ["ext_id"]],
    editedCells: { "0:2": "new" },
    insertedRows: [{ ext_id: "9007199254740995", name: "added" }],
    deletedRowIdxs: [],
  });

  assert.equal(plan.blockedRows.length, 0);
  assert.deepEqual(plan.statements, [
    `UPDATE "public"."accounts" SET "name" = 'new' WHERE "ext_id" = 9007199254740993;`,
    `INSERT INTO "public"."accounts" ("ext_id", "name") VALUES (9007199254740995, 'added');`,
  ]);
});
