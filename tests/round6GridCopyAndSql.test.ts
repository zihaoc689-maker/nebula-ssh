import test from "node:test";
import assert from "node:assert/strict";
import {
  buildGridCopyText,
  computeVisibleColumnEntries,
  escapeTsvCell,
  parseClipboardTsv,
} from "../src/lib/gridClipboard.ts";
import {
  createSingleFlightRunner,
  mergeEditingCellIntoEditedCells,
} from "../src/lib/gridCommitCoordinator.ts";
import { buildGridSavePlan } from "../src/lib/gridMutation.ts";
import { formatSql } from "../src/lib/sqlFormatter.ts";
import { setActiveLanguage, translate } from "../src/lib/i18n.ts";

test("#2: single-flight commit runner shares in-flight promise so Save + Save & Close executes batch once", async () => {
  const runner = createSingleFlightRunner<boolean>();
  let batchCalls = 0;

  const slowCommit = async (): Promise<boolean> => {
    batchCalls += 1;
    await new Promise((r) => setTimeout(r, 15));
    return true;
  };

  const p1 = runner.run(slowCommit);
  assert.equal(runner.isInFlight(), true);
  // Concurrent Save & Close while first batch is still in flight
  const p2 = runner.run(slowCommit);

  const [ok1, ok2] = await Promise.all([p1, p2]);
  assert.equal(ok1, true);
  assert.equal(ok2, true);
  assert.equal(batchCalls, 1);
  assert.equal(runner.isInFlight(), false);
});

test("#6: unblurred active cell edit is merged into dirty check and save plan immediately", () => {
  const rows = [
    [1, "Alice"],
    [2, "Bob"],
  ];

  // User typed "Alice2" in cell (0, 1) without blurring -> must immediately show up as dirty
  const merged = mergeEditingCellIntoEditedCells(
    {},
    { rowOrigIdx: 0, colIdx: 1, value: "Alice2" },
    rows
  );
  assert.deepEqual(merged, { "0:1": "Alice2" });

  const plan = buildGridSavePlan({
    engine: "sqlite",
    namespace: "main",
    tableName: "users",
    columns: ["id", "name"],
    rows,
    columnsSchema: [
      { name: "id", dataType: "INTEGER", nullable: false, key: "PRI", defaultValue: null, extra: null },
      { name: "name", dataType: "TEXT", nullable: true, key: null, defaultValue: null, extra: null },
    ],
    candidateKeySets: [["id"]],
    editedCells: merged,
    insertedRows: [],
    deletedRowIdxs: [],
  });
  assert.equal(plan.statements.length, 1);
  assert.match(plan.statements[0]!, /UPDATE "users" SET "name" = 'Alice2' WHERE "id" = 1;/);

  // Typing back the original value clears the dirty entry
  const reverted = mergeEditingCellIntoEditedCells(
    merged,
    { rowOrigIdx: 0, colIdx: 1, value: "Alice" },
    rows
  );
  assert.deepEqual(reverted, {});
});

test("#14: copying selection after hiding or freezing columns uses exact screen-visible column order", () => {
  const columns = ["id", "note", "name"];
  const rows = [
    [1, "secret-note", "Alice"],
    [2, "hidden-info", "Bob"],
  ];

  // Case A: Hide `note` -> screen columns are [id, name]. Select visual cols 0..1
  const visHidden = computeVisibleColumnEntries(columns, ["note"], []);
  assert.deepEqual(
    visHidden.map((e) => e.name),
    ["id", "name"]
  );
  const tsvHidden = buildGridCopyText({
    columns,
    displayedRows: rows,
    normSel: { minR: 0, maxR: 1, minC: 0, maxC: 1 },
    format: "tsv",
    visibleColEntries: visHidden,
  });
  assert.equal(tsvHidden, "1\tAlice\n2\tBob");

  const csvHidden = buildGridCopyText({
    columns,
    displayedRows: rows,
    normSel: { minR: 0, maxR: 0, minC: 0, maxC: 1 },
    format: "csv",
    visibleColEntries: visHidden,
  });
  assert.equal(csvHidden, "id,name\r\n1,Alice");

  // Case B: Freeze `name` -> screen columns are [name, id, note]. Select visual cols 0..1 -> [name, id] ONLY
  const visFrozen = computeVisibleColumnEntries(columns, [], ["name"]);
  assert.deepEqual(
    visFrozen.map((e) => e.name),
    ["name", "id", "note"]
  );
  const tsvFrozen = buildGridCopyText({
    columns,
    displayedRows: rows,
    normSel: { minR: 0, maxR: 0, minC: 0, maxC: 1 },
    format: "tsv",
    visibleColEntries: visFrozen,
  });
  assert.equal(tsvFrozen, "Alice\t1");

  const jsonFrozen = buildGridCopyText({
    columns,
    displayedRows: rows,
    normSel: { minR: 0, maxR: 0, minC: 0, maxC: 1 },
    format: "json",
    visibleColEntries: visFrozen,
  });
  assert.deepEqual(JSON.parse(jsonFrozen!), { name: "Alice", id: 1 });
});

test("#15: TSV copy escapes tabs, newlines, and quotes so parseClipboardTsv round-trips losslessly", () => {
  const columns = ["id", "name", "bio"];
  const rows = [
    [1, "Ann\tLee", "Line 1\nLine 2"],
    [2, 'She said "Hi"', "Plain"],
  ];

  assert.equal(escapeTsvCell("Ann\tLee"), '"Ann\tLee"');
  assert.equal(escapeTsvCell("Line 1\nLine 2"), '"Line 1\nLine 2"');
  assert.equal(escapeTsvCell('She said "Hi"'), '"She said ""Hi"""');
  assert.equal(escapeTsvCell("Plain"), "Plain");

  const tsv = buildGridCopyText({
    columns,
    displayedRows: rows,
    normSel: { minR: 0, maxR: 1, minC: 0, maxC: 2 },
    format: "tsv",
  });
  assert.ok(tsv !== null);

  const parsed = parseClipboardTsv(tsv!);
  assert.deepEqual(parsed, [
    ["1", "Ann\tLee", "Line 1\nLine 2"],
    ["2", 'She said "Hi"', "Plain"],
  ]);
});

test("#16: clipboard copy failure has dedicated error message distinct from copiedResult in all locales", () => {
  for (const lang of ["zh-CN", "zh-TW", "en"] as const) {
    setActiveLanguage(lang);
    const okMsg = translate("db.copiedResult");
    const errMsg = translate("db.copyFailed");
    assert.ok(errMsg.length > 0);
    assert.notEqual(errMsg, "db.copyFailed");
    assert.notEqual(errMsg, okMsg);
  }
  setActiveLanguage("zh-CN");
});

test("#17: sqlFormatter preserves mandatory newline after -- and # line comments before punctuation", () => {
  const formattedComma = formatSql("SELECT 1 -- Hi\n, 2");
  assert.equal(formattedComma, "SELECT\n  1 -- Hi\n,\n  2\n");
  assert.ok(!formattedComma.includes("-- Hi,"), "comma must not be swallowed into line comment");

  const formattedHash = formatSql("SELECT 1 # note\n, 2");
  assert.ok(!formattedHash.includes("# note,"));
  assert.ok(formattedHash.includes("# note\n,"));

  const formattedParen = formatSql("SELECT (1 -- keep\n)");
  assert.ok(!formattedParen.includes("-- keep)"));
  assert.ok(formattedParen.includes("-- keep\n)"));

  const formattedSemi = formatSql("SELECT 1 -- end\n; SELECT 2");
  assert.ok(!formattedSemi.includes("-- end;"));
  assert.ok(formattedSemi.includes("-- end\n;"));

  const formattedDot = formatSql("SELECT a -- tbl\n.b FROM t");
  assert.ok(!formattedDot.includes("-- tbl."));
  assert.ok(formattedDot.includes("-- tbl\n.b"));
});
