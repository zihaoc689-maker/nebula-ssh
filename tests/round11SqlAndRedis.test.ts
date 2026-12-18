import test from "node:test";
import assert from "node:assert/strict";
import { buildSqlInserts, findDuplicateSqlExportColumns } from "../src/lib/exportUtils.ts";
import { buildGridSavePlan } from "../src/lib/gridMutation.ts";
import {
  findUnsafeJsonIntegerTokens,
  isRedisEditorTargetAligned,
  parseStrictRedisZSetScore,
  validateNewRedisKeyPayload,
} from "../src/lib/redisGuards.ts";

test("R11 #2: isRedisEditorTargetAligned checks runtimeId, namespace, and key together", () => {
  assert.equal(
    isRedisEditorTargetAligned({
      runtimeId: "rt1",
      namespace: "db0",
      key: "profile",
      expectedRuntimeId: "rt1",
      expectedNamespace: "db0",
      expectedKey: "profile",
    }),
    true
  );
  // Switched DB from db0 -> db1 must block writes even if key name matches!
  assert.equal(
    isRedisEditorTargetAligned({
      runtimeId: "rt1",
      namespace: "db0",
      key: "profile",
      expectedRuntimeId: "rt1",
      expectedNamespace: "db1",
      expectedKey: "profile",
    }),
    false
  );
  // Switched runtimeId must block writes!
  assert.equal(
    isRedisEditorTargetAligned({
      runtimeId: "rt1",
      namespace: "db0",
      key: "profile",
      expectedRuntimeId: "rt2",
      expectedNamespace: "db0",
      expectedKey: "profile",
    }),
    false
  );
});

test("R11 #10: validateNewRedisKeyPayload rejects unsafe big integers in JSON collections before precision loss", () => {
  assert.deepEqual(
    findUnsafeJsonIntegerTokens("[9007199254740992, 9007199254740993]"),
    ["9007199254740992", "9007199254740993"]
  );
  // Quoted strings containing huge integer digits are completely safe!
  assert.deepEqual(
    findUnsafeJsonIntegerTokens('["9007199254740992", "9007199254740993"]'),
    []
  );

  const unsafeSet = validateNewRedisKeyPayload({
    key: "ids",
    keyType: "set",
    valueText: "[9007199254740992, 9007199254740993]",
    ttlText: "-1",
  });
  assert.equal(unsafeSet.ok, false);

  const safeSet = validateNewRedisKeyPayload({
    key: "ids",
    keyType: "set",
    valueText: '["9007199254740992", "9007199254740993"]',
    ttlText: "-1",
  });
  assert.equal(safeSet.ok, true);
});

test("R11 #11: ZSet score parser rejects empty strings and new ZSet creation aligns strictly with Rust", () => {
  assert.equal(parseStrictRedisZSetScore("").ok, false);
  assert.equal(parseStrictRedisZSetScore("   ").ok, false);
  assert.equal(parseStrictRedisZSetScore("abc").ok, false);
  assert.equal(parseStrictRedisZSetScore("NaN").ok, false);

  const valid = parseStrictRedisZSetScore(" -3.5 ");
  assert.equal(valid.ok, true);
  if (valid.ok) assert.equal(valid.score, -3.5);

  // Omitted score or string score ("3") must be rejected by frontend before hitting Rust
  assert.equal(
    validateNewRedisKeyPayload({
      key: "board",
      keyType: "zset",
      valueText: '[{"member":"alice"}]',
      ttlText: "-1",
    }).ok,
    false
  );
  assert.equal(
    validateNewRedisKeyPayload({
      key: "board",
      keyType: "zset",
      valueText: '[{"member":"alice","score":"3"}]',
      ttlText: "-1",
    }).ok,
    false
  );
  assert.equal(
    validateNewRedisKeyPayload({
      key: "board",
      keyType: "zset",
      valueText: '[{"member":"alice","score":3}]',
      ttlText: "-1",
    }).ok,
    true
  );
});

test("R11 #12: SQL grid all-default inserted rows emit dialect default INSERT instead of silently skipping", () => {
  const sqlitePlan = buildGridSavePlan({
    engine: "sqlite",
    tableName: "items",
    columns: ["id", "label"],
    rows: [],
    columnsSchema: [
      { name: "id", dataType: "INTEGER", nullable: false, isPrimaryKey: true },
      { name: "label", dataType: "TEXT", nullable: true, isPrimaryKey: false },
    ],
    candidateKeySets: [["id"]],
    editedCells: {},
    insertedRows: [{}, { label: "custom" }],
    deletedRowIdxs: [],
  });
  assert.equal(sqlitePlan.blockedRows.length, 0);
  assert.deepEqual(sqlitePlan.statements, [
    'INSERT INTO "items" DEFAULT VALUES;',
    'INSERT INTO "items" ("label") VALUES (\'custom\');',
  ]);

  const mysqlPlan = buildGridSavePlan({
    engine: "mysql",
    namespace: "app",
    tableName: "items",
    columns: ["id", "label"],
    rows: [],
    columnsSchema: [
      { name: "id", dataType: "INT", nullable: false, isPrimaryKey: true },
      { name: "label", dataType: "VARCHAR(64)", nullable: true, isPrimaryKey: false },
    ],
    candidateKeySets: [["id"]],
    editedCells: {},
    insertedRows: [{}],
    deletedRowIdxs: [],
  });
  assert.equal(mysqlPlan.blockedRows.length, 0);
  assert.deepEqual(mysqlPlan.statements, ["INSERT INTO `app`.`items` () VALUES ();"]);

  const chPlan = buildGridSavePlan({
    engine: "clickhouse",
    namespace: "default",
    tableName: "events",
    columns: ["id"],
    rows: [],
    columnsSchema: [{ name: "id", dataType: "UInt64", nullable: false, isPrimaryKey: true }],
    candidateKeySets: [["id"]],
    editedCells: {},
    insertedRows: [{}],
    deletedRowIdxs: [],
  });
  assert.equal(chPlan.statements.length, 0);
  assert.equal(chPlan.blockedRows.length, 1);
  assert.equal(chPlan.blockedRows[0]?.kind, "insert");
});

test("R11 #13: PostgreSQL case-sensitive columns keep distinct types and export without false duplicate errors", () => {
  const schema = [
    { name: "id", dataType: "integer", nullable: false, isPrimaryKey: true },
    { name: "code", dataType: "text", nullable: true, isPrimaryKey: false },
    { name: "CODE", dataType: "integer", nullable: true, isPrimaryKey: false },
  ];
  const plan = buildGridSavePlan({
    engine: "postgres",
    namespace: "public",
    tableName: "mixed_case",
    columns: ["id", "code", "CODE"],
    rows: [[1, "0001", 42]],
    columnsSchema: schema,
    candidateKeySets: [["id"]],
    editedCells: { "0:1": "0012" },
    insertedRows: [{ id: "2", code: "0013", CODE: "99" }],
    deletedRowIdxs: [],
  });
  assert.equal(plan.blockedRows.length, 0);
  // Lowercase TEXT column "code" MUST stay quoted ('0012', '0013') to preserve leading zeros,
  // while uppercase INTEGER column "CODE" stays numeric (99)!
  assert.equal(
    plan.statements[0],
    'UPDATE "public"."mixed_case" SET "code" = \'0012\' WHERE "id" = 1;'
  );
  assert.equal(
    plan.statements[1],
    'INSERT INTO "public"."mixed_case" ("id", "code", "CODE") VALUES (2, \'0013\', 99);'
  );

  // PostgreSQL allows "code" and "CODE" as distinct columns in SQL INSERT export,
  // while still catching true exact duplicates ("code" + "code")!
  assert.deepEqual(findDuplicateSqlExportColumns(["id", "code", "CODE"], "postgres"), []);
  assert.equal(findDuplicateSqlExportColumns(["id", "code", "code"], "postgres").length, 1);
  // MySQL remains case-insensitive for duplicate detection
  assert.equal(findDuplicateSqlExportColumns(["id", "code", "CODE"], "mysql").length, 1);

  const exported = buildSqlInserts(
    "postgres",
    "public",
    "mixed_case",
    ["id", "code", "CODE"],
    [[1, "0012", 42]]
  );
  assert.match(exported, /"code", "CODE"/);
  assert.match(exported, /'0012', 42/);
});
