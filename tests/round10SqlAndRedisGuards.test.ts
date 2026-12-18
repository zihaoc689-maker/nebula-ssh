import test from "node:test";
import assert from "node:assert/strict";
import { classifyConsoleSqlPreviewImpact } from "../src/lib/queryResultState.ts";
import {
  buildRedisKeyTree,
  buildRedisPrefixScanPattern,
  escapeRedisGlobLiteral,
  parseStrictRedisTtlInput,
  validateNewRedisKeyPayload,
  validateRedisHashFieldAdd,
} from "../src/lib/redisGuards.ts";

test("R10 #1: WITH ... UPDATE / DELETE / EXPLAIN ANALYZE / SELECT INTO invalidate open table preview", () => {
  // Writable CTEs must conservatively invalidate table preview even though they start with WITH
  const cteUpdate = classifyConsoleSqlPreviewImpact([
    "WITH target AS (SELECT id FROM items WHERE id = 1) UPDATE items SET id = 99 WHERE id IN (SELECT id FROM target);",
  ]);
  assert.equal(cteUpdate.invalidatesPreview, true);

  const cteDelete = classifyConsoleSqlPreviewImpact([
    "/* comment */ WITH d AS (DELETE FROM items RETURNING id) SELECT * FROM d;",
  ]);
  assert.equal(cteDelete.invalidatesPreview, true);

  // EXPLAIN ANALYZE executes statements and may mutate
  assert.equal(
    classifyConsoleSqlPreviewImpact(["EXPLAIN ANALYZE DELETE FROM items WHERE id = 1;"])
      .invalidatesPreview,
    true
  );

  // SELECT ... INTO writes a table
  assert.equal(
    classifyConsoleSqlPreviewImpact(["SELECT * INTO backup_items FROM items;"]).invalidatesPreview,
    true
  );

  // Mutating PRAGMA invalidates preview, read-only PRAGMA does not
  assert.equal(
    classifyConsoleSqlPreviewImpact(["PRAGMA foreign_keys = ON;"]).invalidatesPreview,
    true
  );
  assert.equal(
    classifyConsoleSqlPreviewImpact(["PRAGMA table_info(items);"]).invalidatesPreview,
    false
  );

  // Pure read-only queries do NOT invalidate preview
  assert.equal(
    classifyConsoleSqlPreviewImpact(["SELECT * FROM items ORDER BY id;"]).invalidatesPreview,
    false
  );
  assert.equal(
    classifyConsoleSqlPreviewImpact(["EXPLAIN SELECT * FROM items;"]).invalidatesPreview,
    false
  );
  assert.equal(classifyConsoleSqlPreviewImpact(["SHOW TABLES;"]).invalidatesPreview, false);
  assert.equal(classifyConsoleSqlPreviewImpact(["DESCRIBE items;"]).invalidatesPreview, false);
});

test("R10 #2: parseStrictRedisTtlInput rejects blank, 0, decimals, and < -1, accepts -1 and positive integers", () => {
  assert.equal(parseStrictRedisTtlInput("").ok, false);
  assert.equal(parseStrictRedisTtlInput("   ").ok, false);
  assert.equal(parseStrictRedisTtlInput("0").ok, false);
  assert.equal(parseStrictRedisTtlInput("0.5").ok, false);
  assert.equal(parseStrictRedisTtlInput("12.3").ok, false);
  assert.equal(parseStrictRedisTtlInput("-2").ok, false);
  assert.equal(parseStrictRedisTtlInput("abc").ok, false);

  const persist = parseStrictRedisTtlInput("-1");
  assert.equal(persist.ok, true);
  assert.equal(persist.ttlSecs, -1);

  const positive = parseStrictRedisTtlInput(" 60 ");
  assert.equal(positive.ok, true);
  assert.equal(positive.ttlSecs, 60);
});

test("R10 #3: buildRedisKeyTree preserves empty colon segments and escapeRedisGlobLiteral escapes glob chars", () => {
  assert.equal(escapeRedisGlobLiteral("job[12]:"), "job\\[12\\]:");
  assert.equal(buildRedisPrefixScanPattern("job[12]:"), "job\\[12\\]:*");
  assert.equal(escapeRedisGlobLiteral("a*b?c\\d:"), "a\\*b\\?c\\\\d:");

  const tree = buildRedisKeyTree([
    { name: "north::sales:one", kind: "key", namespace: "db0" },
    { name: "north:sales:two", kind: "key", namespace: "db0" },
  ]);

  const northNode = tree.children.get("dir:north");
  assert.ok(northNode);
  assert.equal(northNode.fullPath, "north:");
  assert.equal(northNode.count, 2);

  // Empty segment between `north::sales` stays separate from `north:sales:`!
  const emptySegNode = northNode.children.get("dir:");
  assert.ok(emptySegNode);
  assert.equal(emptySegNode.fullPath, "north::");
  assert.equal(emptySegNode.count, 1);

  const directSalesNode = northNode.children.get("dir:sales");
  assert.ok(directSalesNode);
  assert.equal(directSalesNode.fullPath, "north:sales:");
  assert.equal(directSalesNode.count, 1);

  const nestedSalesNode = emptySegNode.children.get("dir:sales");
  assert.ok(nestedSalesNode);
  assert.equal(nestedSalesNode.fullPath, "north::sales:");
  assert.equal(nestedSalesNode.count, 1);
});

test("R10 #4: validateNewRedisKeyPayload preserves outer whitespace on key and rejects empty collections", () => {
  const spacedString = validateNewRedisKeyPayload({
    key: "profile ",
    keyType: "string",
    valueText: "v2",
    ttlText: "-1",
  });
  assert.equal(spacedString.ok, true);
  if (spacedString.ok) {
    assert.equal(spacedString.payload.key, "profile ");
    assert.equal(spacedString.payload.hasOuterWhitespace, true);
    assert.equal(spacedString.payload.ttlSecs, -1);
  }

  assert.equal(
    validateNewRedisKeyPayload({ key: "", keyType: "string", valueText: "v", ttlText: "-1" }).ok,
    false
  );
  assert.equal(
    validateNewRedisKeyPayload({ key: "h", keyType: "hash", valueText: "{}", ttlText: "-1" }).ok,
    false
  );
  assert.equal(
    validateNewRedisKeyPayload({ key: "l", keyType: "list", valueText: "[]", ttlText: "-1" }).ok,
    false
  );
  assert.equal(
    validateNewRedisKeyPayload({ key: "s", keyType: "set", valueText: "[]", ttlText: "-1" }).ok,
    false
  );
  assert.equal(
    validateNewRedisKeyPayload({ key: "z", keyType: "zset", valueText: "[]", ttlText: "-1" }).ok,
    false
  );
  assert.equal(
    validateNewRedisKeyPayload({ key: "k", keyType: "string", valueText: "v", ttlText: "0" }).ok,
    false
  );
});

test("R10 #6: validateRedisHashFieldAdd preserves outer whitespace and detects exact field collisions", () => {
  const spaced = validateRedisHashFieldAdd("tag ", ["tag"]);
  assert.equal(spaced.ok, true);
  assert.equal(spaced.hasOuterWhitespace, true);
  assert.equal(spaced.existsInLoaded, false);

  const duplicate = validateRedisHashFieldAdd("tag ", ["tag", "tag "]);
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.existsInLoaded, true);

  const empty = validateRedisHashFieldAdd("", ["tag"]);
  assert.equal(empty.ok, false);
});
