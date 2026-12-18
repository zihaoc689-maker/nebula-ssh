import test from "node:test";
import assert from "node:assert/strict";
import { engineSupportsTransactions } from "../src/lib/dbEngines.ts";
import { planSqlScriptImport } from "../src/lib/sqlImportPlanner.ts";
import { splitSqlStatements } from "../src/lib/sqlParams.ts";

test("planSqlScriptImport reconciles Nebula SQLite dump with app-owned transaction and hoists PRAGMA foreign_keys", () => {
  const dump = `
    -- Nebula SSH SQL Dump (SQLite)
    PRAGMA foreign_keys = OFF;
    BEGIN TRANSACTION;
    DROP TABLE IF EXISTS "t";
    CREATE TABLE "t" ("id" INTEGER PRIMARY KEY, "v" TEXT);
    INSERT INTO "t" ("id", "v") VALUES (1, 'ok');
    CREATE TRIGGER trg_t AFTER INSERT ON "t"
    BEGIN
      INSERT INTO "t_log" VALUES (NEW.id);
    END;
    COMMIT;
    PRAGMA foreign_keys = ON;
  `;

  const stmts = splitSqlStatements(dump, "sqlite");
  const plan = planSqlScriptImport(stmts, "sqlite", false);

  assert.equal(plan.blockedReason, null);
  assert.equal(plan.useAppTransaction, true);
  assert.equal(plan.strippedTxStatements, 2);
  assert.equal(plan.containsDdl, true);
  assert.deepEqual(plan.preTxStatements, ["PRAGMA foreign_keys = OFF"]);
  assert.deepEqual(plan.postTxStatements, ["PRAGMA foreign_keys = ON"]);
  assert.equal(plan.bodyStatements.length, 4);
  assert.ok(plan.bodyStatements.every((s) => !/^(BEGIN|COMMIT|PRAGMA)/i.test(s.trim())));
  assert.ok(plan.bodyStatements[3]!.includes("CREATE TRIGGER trg_t"));
  assert.ok(plan.bodyStatements[3]!.endsWith("END"));
});

test("planSqlScriptImport always restores SQLite PRAGMA foreign_keys = ON when whole-file dump omitted trailing ON", () => {
  const plan = planSqlScriptImport(
    ["PRAGMA foreign_keys = OFF", "BEGIN TRANSACTION", "INSERT INTO t VALUES (1)", "COMMIT"],
    "sqlite",
    false
  );
  assert.equal(plan.blockedReason, null);
  assert.deepEqual(plan.preTxStatements, ["PRAGMA foreign_keys = OFF"]);
  assert.deepEqual(plan.postTxStatements, ["PRAGMA foreign_keys = ON"]);
  assert.deepEqual(plan.bodyStatements, ["INSERT INTO t VALUES (1)"]);
});

test("planSqlScriptImport blocks scripts containing standalone ROLLBACK before executing any write", () => {
  const script = `
    BEGIN;
    INSERT INTO t VALUES(1);
    ROLLBACK;
    BEGIN;
    INSERT INTO t VALUES(2);
    INSERT INTO t VALUES(2);
    COMMIT;
  `;
  const stmts = splitSqlStatements(script, "sqlite");
  const plan = planSqlScriptImport(stmts, "sqlite", false);

  assert.ok(plan.blockedReason && plan.blockedReason.length > 0);
  assert.equal(plan.useAppTransaction, false);
  assert.deepEqual(plan.bodyStatements, []);
  assert.deepEqual(plan.preTxStatements, []);
  assert.deepEqual(plan.postTxStatements, []);
});

test("planSqlScriptImport blocks multi-transaction scripts and unclosed/mid-script BEGIN or COMMIT", () => {
  const multiTx = planSqlScriptImport(
    ["BEGIN", "INSERT INTO t VALUES (1)", "COMMIT", "BEGIN", "INSERT INTO t VALUES (2)", "COMMIT"],
    "sqlite",
    false
  );
  assert.ok(multiTx.blockedReason);
  assert.deepEqual(multiTx.bodyStatements, []);

  const unclosedBegin = planSqlScriptImport(
    ["PRAGMA foreign_keys = OFF", "BEGIN TRANSACTION", "INSERT INTO t VALUES (1)"],
    "sqlite",
    false
  );
  assert.ok(unclosedBegin.blockedReason);
  assert.deepEqual(unclosedBegin.bodyStatements, []);

  const midCommit = planSqlScriptImport(
    ["BEGIN", "INSERT INTO t VALUES (1)", "COMMIT", "INSERT INTO t VALUES (2)"],
    "postgres",
    false
  );
  assert.ok(midCommit.blockedReason);
  assert.deepEqual(midCommit.bodyStatements, []);
});

test("planSqlScriptImport preserves SAVEPOINT and ROLLBACK TO SAVEPOINT semantics inside atomic import", () => {
  const stmts = [
    "SAVEPOINT sp1",
    "INSERT INTO t VALUES (1)",
    "ROLLBACK TO SAVEPOINT sp1",
    "RELEASE SAVEPOINT sp1",
    "INSERT INTO t VALUES (2)",
  ];
  const plan = planSqlScriptImport(stmts, "sqlite", false);
  assert.equal(plan.blockedReason, null);
  assert.equal(plan.useAppTransaction, true);
  assert.deepEqual(plan.bodyStatements, stmts);
});

test("ClickHouse disables app transactions in capability table and import planner", () => {
  assert.equal(engineSupportsTransactions("clickhouse"), false);
  assert.equal(engineSupportsTransactions("sqlite"), true);
  assert.equal(engineSupportsTransactions("mysql"), true);
  assert.equal(engineSupportsTransactions("postgres"), true);

  const plan = planSqlScriptImport(
    ["CREATE TABLE logs (id UInt64) ENGINE = MergeTree() ORDER BY id", "INSERT INTO logs VALUES (1)"],
    "clickhouse",
    false
  );
  assert.equal(plan.blockedReason, null);
  assert.equal(plan.useAppTransaction, false);
  assert.equal(plan.bodyStatements.length, 2);
});

test("continueOnError disables app transaction and preserves script statements verbatim", () => {
  const raw = ["BEGIN TRANSACTION", "INSERT INTO t VALUES (1)", "COMMIT"];
  const plan = planSqlScriptImport(raw, "sqlite", true);
  assert.equal(plan.blockedReason, null);
  assert.equal(plan.useAppTransaction, false);
  assert.deepEqual(plan.bodyStatements, raw);
});
