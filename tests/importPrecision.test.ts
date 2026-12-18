import test from "node:test";
import assert from "node:assert/strict";
import {
  buildBatchInsertSqls,
  formatImportPreviewValue,
  inferImportColumns,
  parseImportFile,
} from "../src/lib/importUtils.ts";

test("CSV import preserves exact 64-bit IDs, high-precision decimals, and leading-zero codes", async () => {
  const csv = [
    "id,amount,code",
    "9007199254740993,1234567890123456.78,00123",
    "9007199254740992,9999999999999999.99,00456",
  ].join("\n");

  const parsed = await parseImportFile(new File([csv], "ledger.csv", { type: "text/csv" }));
  assert.equal(parsed.format, "csv");
  const sheet = parsed.sheets[0]!;
  assert.equal(sheet.rows.length, 2);

  // MySQL: id -> BIGINT, amount -> DECIMAL(18,2), code -> VARCHAR(255)
  const mysqlCols = inferImportColumns(sheet.columns, sheet.rows, "mysql");
  assert.equal(mysqlCols[0]!.sqlType, "BIGINT");
  assert.match(mysqlCols[1]!.sqlType, /^DECIMAL\(\d+,2\)$/);
  assert.equal(mysqlCols[2]!.sqlType, "VARCHAR(255)");

  const mysqlSqls = buildBatchInsertSqls("mysql", "app", "ledger", mysqlCols, sheet.rows, 100);
  assert.equal(mysqlSqls.length, 1);
  assert.ok(mysqlSqls[0]!.includes("(9007199254740993, 1234567890123456.78, '00123')"));
  assert.ok(mysqlSqls[0]!.includes("(9007199254740992, 9999999999999999.99, '00456')"));

  // PostgreSQL: id -> BIGINT, amount -> NUMERIC(18,2), code -> TEXT
  const pgCols = inferImportColumns(sheet.columns, sheet.rows, "postgres");
  assert.equal(pgCols[0]!.sqlType, "BIGINT");
  assert.match(pgCols[1]!.sqlType, /^NUMERIC\(\d+,2\)$/);
  assert.equal(pgCols[2]!.sqlType, "VARCHAR(255)");

  const pgSqls = buildBatchInsertSqls("postgres", "public", "ledger", pgCols, sheet.rows, 100);
  assert.ok(pgSqls[0]!.includes("(9007199254740993, 1234567890123456.78, '00123')"));
  assert.ok(pgSqls[0]!.includes("(9007199254740992, 9999999999999999.99, '00456')"));

  // SQLite: id -> INTEGER (exact 64-bit signed), amount -> TEXT (no fixed-point DECIMAL in SQLite), code -> TEXT
  const sqliteCols = inferImportColumns(sheet.columns, sheet.rows, "sqlite");
  assert.equal(sqliteCols[0]!.sqlType, "INTEGER");
  assert.equal(sqliteCols[1]!.sqlType, "TEXT");
  assert.equal(sqliteCols[2]!.sqlType, "TEXT");

  const sqliteSqls = buildBatchInsertSqls("sqlite", "main", "ledger", sqliteCols, sheet.rows, 100);
  assert.ok(sqliteSqls[0]!.includes("(9007199254740993, '1234567890123456.78', '00123')"));
  assert.ok(sqliteSqls[0]!.includes("(9007199254740992, '9999999999999999.99', '00456')"));
});

test("JSON import preserves unquoted 64-bit integers and high-precision decimals verbatim", async () => {
  const json = `[
    {"id": 9007199254740993, "amount": 1234567890123456.78, "code": "00123"},
    {"id": 9007199254740992, "amount": 1234567890123456.79, "code": "00456"}
  ]`;

  const parsed = await parseImportFile(new File([json], "txs.json", { type: "application/json" }));
  assert.equal(parsed.format, "json");
  const sheet = parsed.sheets[0]!;
  assert.equal(sheet.rows.length, 2);
  assert.equal(sheet.rows[0]![0], "9007199254740993");
  assert.equal(sheet.rows[1]![0], "9007199254740992");
  assert.equal(sheet.rows[0]![1], "1234567890123456.78");
  assert.equal(sheet.rows[1]![1], "1234567890123456.79");
  assert.equal(sheet.rows[0]![2], "00123");

  const mysqlCols = inferImportColumns(sheet.columns, sheet.rows, "mysql");
  const sqls = buildBatchInsertSqls("mysql", "app", "txs", mysqlCols, sheet.rows, 100);
  assert.ok(sqls[0]!.includes("(9007199254740993, 1234567890123456.78, '00123')"));
  assert.ok(sqls[0]!.includes("(9007199254740992, 1234567890123456.79, '00456')"));
});

test("buildBatchInsertSqls rejects precision loss or type overflow with exact row and column details", () => {
  // Forcing DOUBLE on high-precision decimal must throw instead of silently rounding .78 -> .8
  assert.throws(
    () =>
      buildBatchInsertSqls(
        "mysql",
        "app",
        "ledger",
        [
          {
            sourceIndex: 0,
            sourceName: "amount",
            targetName: "amount",
            sqlType: "DOUBLE",
            nullable: true,
            primaryKey: false,
            included: true,
          },
        ],
        [["1234567890123456.78"]],
        100
      ),
    (err: unknown) => {
      const msg = String(err);
      return msg.includes("第 1 行") && msg.includes("amount");
    }
  );

  // Forcing SQLite REAL on 1234567890123456.78 must also throw (SQLite stores REAL/NUMERIC as IEEE-754)
  assert.throws(
    () =>
      buildBatchInsertSqls(
        "sqlite",
        "main",
        "ledger",
        [
          {
            sourceIndex: 0,
            sourceName: "amount",
            targetName: "amount",
            sqlType: "REAL",
            nullable: true,
            primaryKey: false,
            included: true,
          },
        ],
        [["1234567890123456.78"]],
        100
      ),
    (err: unknown) => {
      const msg = String(err);
      return msg.includes("第 1 行") && msg.includes("amount");
    }
  );

  // 32-bit INT overflow on row 2 must report row 2 and column name
  assert.throws(
    () =>
      buildBatchInsertSqls(
        "mysql",
        "app",
        "items",
        [
          {
            sourceIndex: 0,
            sourceName: "id",
            targetName: "id",
            sqlType: "INT",
            nullable: false,
            primaryKey: true,
            included: true,
          },
        ],
        [["42"], ["9007199254740993"]],
        100
      ),
    (err: unknown) => {
      const msg = String(err);
      return msg.includes("第 2 行") && msg.includes("id");
    }
  );
});

test("inferred boolean columns from CSV and JSON map true/false to 1/0 on SQLite/MySQL and TRUE/FALSE on PostgreSQL", async () => {
  const csv = ["active", "true", "false"].join("\n");
  const json = JSON.stringify([{ active: true }, { active: false }]);

  for (const [label, file] of [
    ["csv", new File([csv], "flags.csv", { type: "text/csv" })],
    ["json", new File([json], "flags.json", { type: "application/json" })],
  ] as const) {
    const parsed = await parseImportFile(file);
    const sheet = parsed.sheets[0]!;

    // SQLite: INTEGER + isBoolean -> 1 / 0
    const sqliteCols = inferImportColumns(sheet.columns, sheet.rows, "sqlite");
    assert.equal(sqliteCols[0]!.sqlType, "INTEGER", `${label} sqlite type`);
    assert.equal(sqliteCols[0]!.isBoolean, true, `${label} sqlite isBoolean`);
    const sqliteSql = buildBatchInsertSqls("sqlite", "main", "flags", sqliteCols, sheet.rows, 100);
    assert.ok(sqliteSql[0]!.includes("(1),\n(0)"), `${label} sqlite SQL: ${sqliteSql[0]}`);

    // MySQL: TINYINT(1) + isBoolean -> 1 / 0
    const mysqlCols = inferImportColumns(sheet.columns, sheet.rows, "mysql");
    assert.equal(mysqlCols[0]!.sqlType, "TINYINT(1)", `${label} mysql type`);
    assert.equal(mysqlCols[0]!.isBoolean, true, `${label} mysql isBoolean`);
    const mysqlSql = buildBatchInsertSqls("mysql", "app", "flags", mysqlCols, sheet.rows, 100);
    assert.ok(mysqlSql[0]!.includes("(1),\n(0)"), `${label} mysql SQL: ${mysqlSql[0]}`);

    // PostgreSQL: BOOLEAN + isBoolean -> TRUE / FALSE
    const pgCols = inferImportColumns(sheet.columns, sheet.rows, "postgres");
    assert.equal(pgCols[0]!.sqlType, "BOOLEAN", `${label} pg type`);
    assert.equal(pgCols[0]!.isBoolean, true, `${label} pg isBoolean`);
    const pgSql = buildBatchInsertSqls("postgres", "public", "flags", pgCols, sheet.rows, 100);
    assert.ok(pgSql[0]!.includes("(TRUE),\n(FALSE)"), `${label} pg SQL: ${pgSql[0]}`);
  }

  // Ordinary non-boolean integer column must STILL reject boolean values strictly
  assert.throws(
    () =>
      buildBatchInsertSqls(
        "sqlite",
        "main",
        "counts",
        [
          {
            sourceIndex: 0,
            sourceName: "cnt",
            targetName: "cnt",
            sqlType: "INTEGER",
            nullable: true,
            primaryKey: false,
            included: true,
            isBoolean: false,
          },
        ],
        [["true"]],
        100
      ),
    (err: unknown) => String(err).includes("cnt") && String(err).includes("有效整数")
  );
});

test("text columns preserve empty strings and whitespace by default, and convert to NULL only when opted in", async () => {
  // 1) JSON with "", " ", "hello", null
  const json = JSON.stringify([
    { val: "" },
    { val: " " },
    { val: "hello" },
    { val: null },
  ]);
  const jsonParsed = await parseImportFile(new File([json], "texts.json", { type: "application/json" }));
  const jsonSheet = jsonParsed.sheets[0]!;

  for (const engine of ["sqlite", "mysql", "postgres"] as const) {
    const cols = inferImportColumns(jsonSheet.columns, jsonSheet.rows, engine);
    const preservedSql = buildBatchInsertSqls(engine, "app", "texts", cols, jsonSheet.rows, 100);
    assert.ok(
      preservedSql[0]!.includes("(''),\n(' '),\n('hello'),\n(NULL)"),
      `${engine} preserved SQL: ${preservedSql[0]}`
    );

    const blankAsNullSql = buildBatchInsertSqls(engine, "app", "texts", cols, jsonSheet.rows, 100, {
      emptyStringAsNull: true,
    });
    assert.ok(
      blankAsNullSql[0]!.includes("(NULL),\n(NULL),\n('hello'),\n(NULL)"),
      `${engine} blankAsNull SQL: ${blankAsNullSql[0]}`
    );
  }

  // 2) CSV distinguishing quoted "", quoted " ", unquoted missing cell, and text
  const csv = ['id,val', '1,""', '2," "', '3,', '4,hello'].join("\n");
  const csvParsed = await parseImportFile(new File([csv], "texts.csv", { type: "text/csv" }));
  const csvSheet = csvParsed.sheets[0]!;
  assert.equal(csvSheet.rows.length, 4);
  assert.equal(csvSheet.rows[0]![1], "");
  assert.equal(csvSheet.rows[1]![1], " ");
  assert.equal(csvSheet.rows[2]![1], null);
  assert.equal(csvSheet.rows[3]![1], "hello");

  const csvCols = inferImportColumns(csvSheet.columns, csvSheet.rows, "sqlite");
  const csvSql = buildBatchInsertSqls("sqlite", "main", "texts", csvCols, csvSheet.rows, 100);
  assert.ok(csvSql[0]!.includes("(1, '')"));
  assert.ok(csvSql[0]!.includes("(2, ' ')"));
  assert.ok(csvSql[0]!.includes("(3, NULL)"));
  assert.ok(csvSql[0]!.includes("(4, 'hello')"));

  // Single-column CSV with quoted empty string row must not be dropped
  const singleColCsv = ['val', '""', '" "', 'hello'].join("\n");
  const singleParsed = await parseImportFile(new File([singleColCsv], "single.csv", { type: "text/csv" }));
  assert.equal(singleParsed.sheets[0]!.rows.length, 3);
  assert.equal(singleParsed.sheets[0]!.rows[0]![0], "");
  assert.equal(singleParsed.sheets[0]!.rows[1]![0], " ");
  assert.equal(singleParsed.sheets[0]!.rows[2]![0], "hello");

  // Preview helper matches final written value
  assert.deepEqual(formatImportPreviewValue("", csvCols[1], false), { text: '""', kind: "empty" });
  assert.deepEqual(formatImportPreviewValue(" ", csvCols[1], false), { text: '" "', kind: "whitespace" });
  assert.deepEqual(formatImportPreviewValue("", csvCols[1], true), { text: "NULL", kind: "null" });
  assert.deepEqual(formatImportPreviewValue(null, csvCols[1], false), { text: "NULL", kind: "null" });
});
