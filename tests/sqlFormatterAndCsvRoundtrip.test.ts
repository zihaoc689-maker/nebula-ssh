import test from "node:test";
import assert from "node:assert/strict";
import { buildCsvText, escapeCsvCell } from "../src/lib/exportUtils.ts";
import { parseCsvText } from "../src/lib/importUtils.ts";
import { formatSql } from "../src/lib/sqlFormatter.ts";

test("formatSql preserves named/template parameters, shift/compound operators, and prefixed literals", () => {
  // :num parameter must NOT become `: num`
  const formattedParam = formatSql("SELECT :num+1");
  assert.ok(formattedParam.includes(":num + 1"), `unexpected param format: ${formattedParam}`);

  // {{foo}} template placeholder must NOT become `{ { foo } }`
  const formattedTpl = formatSql("SELECT {{foo}} + 1 FROM users WHERE name = :user_name AND id = $1");
  assert.ok(formattedTpl.includes("{{foo}}"), `unexpected template format: ${formattedTpl}`);
  assert.ok(formattedTpl.includes(":user_name"), `unexpected named param format: ${formattedTpl}`);
  assert.ok(formattedTpl.includes("$1"), `unexpected positional param format: ${formattedTpl}`);

  // Bitwise shift operators << and >> must NOT be split into `< <` or `> >`
  const formattedShift = formatSql("SELECT 1<<4, 16>>2");
  assert.ok(formattedShift.includes("1 << 4"), `unexpected << format: ${formattedShift}`);
  assert.ok(formattedShift.includes("16 >> 2"), `unexpected >> format: ${formattedShift}`);

  // Binary / hex / escape / charset prefixed literals must NOT split prefix from quote
  const formattedHex = formatSql("SELECT x'41', X'4243', b'101', e'line1\\nline2', _utf8mb4'ok'");
  assert.ok(formattedHex.includes("x'41'"), `unexpected x'41' format: ${formattedHex}`);
  assert.ok(formattedHex.includes("X'4243'"), `unexpected X'4243' format: ${formattedHex}`);
  assert.ok(formattedHex.includes("b'101'"), `unexpected b'101' format: ${formattedHex}`);
  assert.ok(formattedHex.includes("e'line1\\nline2'"), `unexpected e'' format: ${formattedHex}`);
  assert.ok(formattedHex.includes("_utf8mb4'ok'"), `unexpected _utf8mb4 format: ${formattedHex}`);

  // PostgreSQL :: cast and JSON operators remain intact
  const formattedPg = formatSql("SELECT payload->>'key', val::text, arr@>'{1}'");
  assert.ok(formattedPg.includes("payload ->> 'key'"), `unexpected ->> format: ${formattedPg}`);
  assert.ok(formattedPg.includes("val::text"), `unexpected :: format: ${formattedPg}`);
  assert.ok(formattedPg.includes("@>"), `unexpected @> format: ${formattedPg}`);
});

test("CSV export and re-import round-trip preserves NULL vs empty string, whitespace, bare CR, and single-column rows", () => {
  // Cell escaping rules
  assert.equal(escapeCsvCell(null), "");
  assert.equal(escapeCsvCell(undefined), "");
  assert.equal(escapeCsvCell(""), '""');
  assert.equal(escapeCsvCell(" "), '" "');
  assert.equal(escapeCsvCell("a\rb"), '"a\rb"');
  assert.equal(escapeCsvCell("a\nb"), '"a\nb"');
  assert.equal(escapeCsvCell('a,"b'), '"a,""b"');

  // Multi-column round-trip: distinguishes "", null, " ", bare \r, \n, quotes & commas
  const cols = ["id", "val"];
  const rows: unknown[][] = [
    ["1", ""],
    ["2", null],
    ["3", " "],
    ["4", "line1\rline2"],
    ["5", "line1\nline2"],
    ["6", 'a,"b'],
  ];
  const csv = buildCsvText(cols, rows);
  const parsed = parseCsvText(csv, true);
  assert.deepEqual(parsed.columns, cols);
  assert.deepEqual(parsed.rows, rows);

  // Single-column round-trip: ["", null, "normal"] preserves ALL 3 rows and distinguishes "" from null
  const singleRows: unknown[][] = [[""], [null], ["normal"]];
  const singleCsv = buildCsvText(["val"], singleRows);
  const singleParsed = parseCsvText(singleCsv, true);
  assert.deepEqual(singleParsed.columns, ["val"]);
  assert.deepEqual(singleParsed.rows, singleRows);

  // Single-column with NULL as the LAST row also round-trips without losing the trailing NULL row
  const singleTrailingNull: unknown[][] = [[""], ["normal"], [null]];
  const singleTrailingCsv = buildCsvText(["val"], singleTrailingNull);
  const singleTrailingParsed = parseCsvText(singleTrailingCsv, true);
  assert.deepEqual(singleTrailingParsed.rows, singleTrailingNull);
});
