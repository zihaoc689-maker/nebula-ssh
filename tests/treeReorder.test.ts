import test from "node:test";
import assert from "node:assert/strict";
import { applyTreeDrop, isGroupDescendant } from "../src/lib/treeReorder.ts";

interface Group {
  id: string;
  name: string;
  parentId: string | null;
  sortOrder: number;
  collapsed: boolean;
}

interface Item {
  id: string;
  name: string;
  groupId: string | null;
  sortOrder: number;
}

const sampleGroups = (): Group[] => [
  { id: "g1", name: "Prod", parentId: null, sortOrder: 0, collapsed: true },
  { id: "g2", name: "Staging", parentId: null, sortOrder: 1, collapsed: false },
  { id: "g1-sub", name: "DB", parentId: "g1", sortOrder: 0, collapsed: false },
];

const sampleItems = (): Item[] => [
  { id: "a", name: "A", groupId: null, sortOrder: 0 },
  { id: "b", name: "B", groupId: null, sortOrder: 1 },
  { id: "c", name: "C", groupId: null, sortOrder: 2 },
  { id: "d", name: "D", groupId: "g2", sortOrder: 0 },
];

test("reorders items before and after siblings within root", () => {
  const after = applyTreeDrop(
    sampleGroups(),
    sampleItems(),
    { kind: "item", id: "a" },
    { kind: "item", id: "c", position: "after" }
  );
  assert.equal(after.changed, true);
  const rootOrder = after.items
    .filter((i) => i.groupId === null)
    .sort((x, y) => x.sortOrder - y.sortOrder)
    .map((i) => i.id);
  assert.deepEqual(rootOrder, ["b", "c", "a"]);

  const before = applyTreeDrop(
    sampleGroups(),
    sampleItems(),
    { kind: "item", id: "c" },
    { kind: "item", id: "a", position: "before" }
  );
  const rootOrderBefore = before.items
    .filter((i) => i.groupId === null)
    .sort((x, y) => x.sortOrder - y.sortOrder)
    .map((i) => i.id);
  assert.deepEqual(rootOrderBefore, ["c", "a", "b"]);
});

test("moves item into collapsed group and automatically expands that group", () => {
  const res = applyTreeDrop(
    sampleGroups(),
    sampleItems(),
    { kind: "item", id: "b" },
    { kind: "group", id: "g1", position: "inside" }
  );
  assert.equal(res.changed, true);
  const moved = res.items.find((i) => i.id === "b")!;
  assert.equal(moved.groupId, "g1");
  assert.equal(moved.sortOrder, 0);
  const g1 = res.groups.find((g) => g.id === "g1")!;
  assert.equal(g1.collapsed, false);
});

test("moves item from group back to root or beside another group's item", () => {
  const toRoot = applyTreeDrop(
    sampleGroups(),
    sampleItems(),
    { kind: "item", id: "d" },
    { kind: "root" }
  );
  const d = toRoot.items.find((i) => i.id === "d")!;
  assert.equal(d.groupId, null);
  assert.equal(d.sortOrder, 3);

  const intoG2 = applyTreeDrop(
    sampleGroups(),
    sampleItems(),
    { kind: "item", id: "a" },
    { kind: "item", id: "d", position: "before" }
  );
  const g2Order = intoG2.items
    .filter((i) => i.groupId === "g2")
    .sort((x, y) => x.sortOrder - y.sortOrder)
    .map((i) => i.id);
  assert.deepEqual(g2Order, ["a", "d"]);
});

test("reorders groups and guards against circular nesting into descendant", () => {
  assert.equal(isGroupDescendant(sampleGroups(), "g1-sub", "g1"), true);

  const cycle = applyTreeDrop(
    sampleGroups(),
    sampleItems(),
    { kind: "group", id: "g1" },
    { kind: "group", id: "g1-sub", position: "inside" }
  );
  assert.equal(cycle.changed, false);

  const reorder = applyTreeDrop(
    sampleGroups(),
    sampleItems(),
    { kind: "group", id: "g2" },
    { kind: "group", id: "g1", position: "before" }
  );
  assert.equal(reorder.changed, true);
  const rootGroups = reorder.groups
    .filter((g) => g.parentId === null)
    .sort((x, y) => x.sortOrder - y.sortOrder)
    .map((g) => g.id);
  assert.deepEqual(rootGroups, ["g2", "g1"]);
});
