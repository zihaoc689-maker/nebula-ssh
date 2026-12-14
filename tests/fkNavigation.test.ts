import test from "node:test";
import assert from "node:assert/strict";
import {
  buildForeignKeyMatchPairs,
  canonicalDecimal,
  cellMatchesValue,
  groupForeignKeysByColumn,
} from "../src/lib/fkNavigation.ts";
import { formatSqlLiteral, quoteSqlIdentifier } from "../src/lib/exportUtils.ts";
import type { DbForeignKeyInfo } from "../src/types/index.ts";

test("cellMatchesValue distinguishes 64-bit integers beyond Number.MAX_SAFE_INTEGER", () => {
  assert.equal(
    cellMatchesValue("9007199254740992", "9007199254740993", { dataType: "bigint" }),
    false
  );
  assert.equal(
    cellMatchesValue("9007199254740993", "9007199254740993", { dataType: "bigint" }),
    true
  );
  assert.equal(
    cellMatchesValue("9223372036854775807", "9223372036854775806", { dataType: "int8" }),
    false
  );
});

test("cellMatchesValue never coerces empty/whitespace/boolean/hex/leading-zero strings via Number()", () => {
  assert.equal(cellMatchesValue("", 0), false);
  assert.equal(cellMatchesValue("   ", 0), false);
  assert.equal(cellMatchesValue(false, 0), false);
  assert.equal(cellMatchesValue(true, 1), false);
  assert.equal(cellMatchesValue("00123", "123", { dataType: "varchar(20)" }), false);
  assert.equal(cellMatchesValue("00123", 123, { dataType: "varchar(20)" }), false);
  assert.equal(cellMatchesValue("0x10", 16), false);
  assert.equal(cellMatchesValue("1e3", 1000), false);
  assert.equal(cellMatchesValue(null, 0), false);
  assert.equal(cellMatchesValue(undefined, ""), false);
});

test("cellMatchesValue supports canonical decimals, UUID case-insensitivity, and explicit booleans", () => {
  assert.equal(canonicalDecimal("0012.300"), "12.3");
  assert.equal(canonicalDecimal("-0.00"), "0");
  assert.equal(canonicalDecimal("0x10"), null);
  assert.equal(canonicalDecimal(" 12 "), null);

  assert.equal(cellMatchesValue("12.30", "12.3", { dataType: "decimal(10,2)" }), true);
  assert.equal(cellMatchesValue(42, "42", { dataType: "int" }), true);
  assert.equal(
    cellMatchesValue(
      "550E8400-E29B-41D4-A716-446655440000",
      "550e8400-e29b-41d4-a716-446655440000",
      { dataType: "uuid" }
    ),
    true
  );
  assert.equal(cellMatchesValue(1, true, { dataType: "tinyint(1)" }), true);
  assert.equal(cellMatchesValue(0, false, { dataType: "boolean" }), true);
});

test("groupForeignKeysByColumn preserves ordinal order, cross-schema refSchema, and multiple FKs on one column", () => {
  const sampleFks: DbForeignKeyInfo[] = [
    {
      name: "fk_order_account",
      table: "orders",
      column: "account_code",
      refSchema: "billing",
      refTable: "accounts",
      refColumn: "code",
      ordinalPosition: 2,
    },
    {
      name: "fk_order_account",
      table: "orders",
      column: "tenant_id",
      refSchema: "billing",
      refTable: "accounts",
      refColumn: "tenant_id",
      ordinalPosition: 1,
    },
    {
      name: "fk_order_tenant",
      table: "orders",
      column: "tenant_id",
      refSchema: "core",
      refTable: "tenants",
      refColumn: "id",
      ordinalPosition: 1,
    },
  ];

  const byCol = groupForeignKeysByColumn(sampleFks);
  assert.equal(byCol.get("tenant_id")?.length, 2);

  const accountGroup = byCol.get("account_code")?.[0];
  assert.ok(accountGroup);
  assert.equal(accountGroup.refSchema, "billing");
  assert.deepEqual(accountGroup.columns, [
    { column: "tenant_id", refColumn: "tenant_id" },
    { column: "account_code", refColumn: "code" },
  ]);

  const pairs = buildForeignKeyMatchPairs(
    accountGroup,
    ["id", "tenant_id", "account_code"],
    [1, 7, "ACC-09"]
  );
  assert.deepEqual(pairs, [
    { column: "tenant_id", value: 7 },
    { column: "code", value: "ACC-09" },
  ]);

  // Any NULL component in composite FK disables jump (SQL MATCH SIMPLE)
  assert.equal(
    buildForeignKeyMatchPairs(accountGroup, ["id", "tenant_id", "account_code"], [1, null, "ACC-09"]),
    null
  );
});

test("quoteSqlIdentifier and formatSqlLiteral handle SQLite double quotes and MySQL backslashes", () => {
  assert.equal(quoteSqlIdentifier("sqlite", 'my"col'), '"my""col"');
  assert.equal(quoteSqlIdentifier("postgres", 'my"col'), '"my""col"');
  assert.equal(quoteSqlIdentifier("mysql", "my`col"), "`my``col`");
  assert.equal(formatSqlLiteral("C:\\temp\\'a'", "mysql"), "'C:\\\\temp\\\\''a'''");
  assert.equal(formatSqlLiteral("a\\b'c", "postgres"), "'a\\b''c'");
});
