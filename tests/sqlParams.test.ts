import test from "node:test";
import assert from "node:assert/strict";
import {
  extractSqlParams,
  extractStatementAtCursor,
  splitSqlStatements,
  substituteSqlParams,
} from "../src/lib/sqlParams.ts";

test("extractStatementAtCursor selects 2nd statement when cursor sits at start of 2nd statement right after semicolon", () => {
  const sql = "SELECT 1;SELECT 2;";
  // Index 0..8 -> SELECT 1 (index 8 is `;`)
  assert.equal(extractStatementAtCursor(sql, 0), "SELECT 1");
  assert.equal(extractStatementAtCursor(sql, 8), "SELECT 1");
  // Index 9 is immediately after `;` and right before `SELECT 2`
  assert.equal(extractStatementAtCursor(sql, 9), "SELECT 2");
  assert.equal(extractStatementAtCursor(sql, 10), "SELECT 2");
  assert.equal(extractStatementAtCursor(sql, 17), "SELECT 2");
  // EOF right after trailing `;` still selects the last statement
  assert.equal(extractStatementAtCursor(sql, 18), "SELECT 2");
});

test("splitSqlStatements & extractStatementAtCursor respect PostgreSQL dollar-quoted strings", () => {
  const sql = "SELECT $$a;b$$; SELECT $tag$hello; world$tag$;";
  const stmts = splitSqlStatements(sql, "postgres");
  assert.deepEqual(stmts, ["SELECT $$a;b$$", "SELECT $tag$hello; world$tag$"]);

  // Cursor inside $$a;b$$ right on the semicolon still picks statement 1
  const innerSemi = sql.indexOf(";");
  assert.equal(extractStatementAtCursor(sql, innerSemi, "postgres"), "SELECT $$a;b$$");

  // Cursor at start of second statement picks statement 2
  const secondStart = sql.indexOf("SELECT $tag$");
  assert.equal(
    extractStatementAtCursor(sql, secondStart, "postgres"),
    "SELECT $tag$hello; world$tag$"
  );
});

test("dialect-aware quotes, comments, and operators split cleanly", () => {
  // SQLite & PostgreSQL standard strings: backslash is literal, only '' escapes
  assert.deepEqual(splitSqlStatements("SELECT 'C:\\'; SELECT 'it''s;ok';", "sqlite"), [
    "SELECT 'C:\\'",
    "SELECT 'it''s;ok'",
  ]);
  // PostgreSQL E'...' escape string supports \'
  assert.deepEqual(splitSqlStatements("SELECT E'a\\';b'; SELECT 2;", "postgres"), [
    "SELECT E'a\\';b'",
    "SELECT 2",
  ]);
  // PostgreSQL `#>>` JSONB operator is NOT a line comment
  assert.deepEqual(splitSqlStatements("SELECT data #>> '{a}'; SELECT 2;", "postgres"), [
    "SELECT data #>> '{a}'",
    "SELECT 2",
  ]);
  // PostgreSQL nested block comments
  assert.deepEqual(splitSqlStatements("/* outer /* inner ; */ still comment */ SELECT 1; SELECT 2;", "postgres"), [
    "/* outer /* inner ; */ still comment */ SELECT 1",
    "SELECT 2",
  ]);
  // MySQL `#` line comment ignores semicolons until newline
  assert.deepEqual(splitSqlStatements("# comment ; ignored\nSELECT 1; # trailing;", "mysql"), [
    "# comment ; ignored\nSELECT 1",
  ]);
  // Trailing comment-only chunk does not produce an empty statement
  assert.deepEqual(splitSqlStatements("SELECT 1;\n-- end of script", "generic"), ["SELECT 1"]);
});

test("extractSqlParams & substituteSqlParams ignore placeholders inside PostgreSQL dollar quotes", () => {
  const sql = "SELECT $$:ignored {{also_ignored}}$$, :real_param, {{other_param}}";
  assert.deepEqual(extractSqlParams(sql, "postgres"), ["real_param", "other_param"]);
  assert.equal(
    substituteSqlParams(sql, { real_param: "42", other_param: "ok" }, "postgres"),
    "SELECT $$:ignored {{also_ignored}}$$, 42, 'ok'"
  );
});

test("splitSqlStatements keeps SQLite CREATE TRIGGER ... BEGIN ... END intact including nested CASE", () => {
  const script = `
    PRAGMA foreign_keys = OFF;
    BEGIN TRANSACTION;
    CREATE TABLE items (id INTEGER PRIMARY KEY, x INTEGER);
    CREATE TABLE audit (item_id INTEGER, tag TEXT);
    CREATE TRIGGER trg_items_ins AFTER INSERT ON items
    BEGIN
      INSERT INTO audit(item_id, tag) VALUES (NEW.id, CASE WHEN NEW.x > 0 THEN 'pos' ELSE 'neg' END);
      UPDATE items SET x = x + 0 WHERE id = NEW.id;
    END;
    COMMIT;
    PRAGMA foreign_keys = ON;
  `;
  const stmts = splitSqlStatements(script, "sqlite");
  assert.equal(stmts.length, 7);
  assert.equal(stmts[0], "PRAGMA foreign_keys = OFF");
  assert.equal(stmts[1], "BEGIN TRANSACTION");
  assert.ok(stmts[4]!.startsWith("CREATE TRIGGER trg_items_ins"));
  assert.ok(stmts[4]!.includes("UPDATE items SET x = x + 0"));
  assert.ok(stmts[4]!.endsWith("END"));
  assert.equal(stmts[5], "COMMIT");
  assert.equal(stmts[6], "PRAGMA foreign_keys = ON");
});

test("splitSqlStatements handles MySQL DELIMITER and compound IF ... END IF blocks", () => {
  const script = `
    DELIMITER //
    CREATE PROCEDURE demo_proc(IN x INT)
    BEGIN
      IF x > 0 THEN
        SELECT 1;
      END IF;
    END//
    DELIMITER ;
    SELECT 2;
  `;
  const stmts = splitSqlStatements(script, "mysql");
  assert.equal(stmts.length, 2);
  assert.ok(stmts[0]!.includes("CREATE PROCEDURE demo_proc"));
  assert.ok(stmts[0]!.includes("END IF;"));
  assert.equal(stmts[1], "SELECT 2");
});
