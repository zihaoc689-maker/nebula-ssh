export interface TreeGroupLike {
  id: string;
  parentId: string | null;
  sortOrder: number;
  collapsed: boolean;
}

export interface TreeItemLike {
  id: string;
  groupId?: string | null;
  sortOrder: number;
}

export interface TreeDragItem {
  kind: "group" | "item";
  id: string;
}

export type TreeDropTarget =
  | { kind: "item"; id: string; position: "before" | "after" }
  | { kind: "group"; id: string; position: "before" | "after" | "inside" }
  | { kind: "root" };

export function isGroupDescendant<G extends TreeGroupLike>(
  groups: G[],
  potentialChildId: string,
  ancestorId: string
): boolean {
  if (potentialChildId === ancestorId) return true;
  let curr = groups.find((g) => g.id === potentialChildId);
  const visited = new Set<string>();
  while (curr?.parentId) {
    if (visited.has(curr.id)) break;
    visited.add(curr.id);
    if (curr.parentId === ancestorId) return true;
    curr = groups.find((g) => g.id === curr!.parentId);
  }
  return false;
}

function normGroupId(id?: string | null): string | null {
  return id ?? null;
}

export function applyTreeDrop<G extends TreeGroupLike, I extends TreeItemLike>(
  groups: G[],
  items: I[],
  drag: TreeDragItem,
  drop: TreeDropTarget
): { groups: G[]; items: I[]; changed: boolean } {
  if (drag.kind === "item") {
    const dragged = items.find((i) => i.id === drag.id);
    if (!dragged) return { groups, items, changed: false };

    let targetGroupId: string | null = null;
    let insertAnchorId: string | null = null;
    let insertPos: "before" | "after" | "end" = "end";
    let expandGroupId: string | null = null;

    if (drop.kind === "item") {
      if (drop.id === dragged.id) return { groups, items, changed: false };
      const target = items.find((i) => i.id === drop.id);
      if (!target) return { groups, items, changed: false };
      targetGroupId = normGroupId(target.groupId);
      insertAnchorId = target.id;
      insertPos = drop.position;
    } else if (drop.kind === "group") {
      const targetGroup = groups.find((g) => g.id === drop.id);
      if (!targetGroup) return { groups, items, changed: false };
      targetGroupId = targetGroup.id;
      insertPos = "end";
      if (targetGroup.collapsed) {
        expandGroupId = targetGroup.id;
      }
    } else {
      targetGroupId = null;
      insertPos = "end";
    }

    const oldGroupId = normGroupId(dragged.groupId);
    const targetSiblings = items
      .filter((i) => normGroupId(i.groupId) === targetGroupId && i.id !== dragged.id)
      .sort((a, b) => a.sortOrder - b.sortOrder);

    let insertIdx = targetSiblings.length;
    if (insertAnchorId !== null) {
      const anchorIdx = targetSiblings.findIndex((i) => i.id === insertAnchorId);
      if (anchorIdx >= 0) {
        insertIdx = insertPos === "before" ? anchorIdx : anchorIdx + 1;
      }
    }

    const updatedDragged: I = { ...dragged, groupId: targetGroupId };
    targetSiblings.splice(insertIdx, 0, updatedDragged);

    const updates = new Map<string, { groupId: string | null; sortOrder: number }>();
    targetSiblings.forEach((item, idx) => {
      updates.set(item.id, { groupId: targetGroupId, sortOrder: idx });
    });

    if (oldGroupId !== targetGroupId) {
      const oldSiblings = items
        .filter((i) => normGroupId(i.groupId) === oldGroupId && i.id !== dragged.id)
        .sort((a, b) => a.sortOrder - b.sortOrder);
      oldSiblings.forEach((item, idx) => {
        updates.set(item.id, { groupId: oldGroupId, sortOrder: idx });
      });
    }

    const nextItems = items.map((item) => {
      const u = updates.get(item.id);
      return u ? ({ ...item, groupId: u.groupId, sortOrder: u.sortOrder } as I) : item;
    });

    const nextGroups = expandGroupId
      ? groups.map((g) => (g.id === expandGroupId ? ({ ...g, collapsed: false } as G) : g))
      : groups;

    const changed =
      nextGroups !== groups ||
      nextItems.some(
        (n, idx) =>
          normGroupId(n.groupId) !== normGroupId(items[idx]!.groupId) ||
          n.sortOrder !== items[idx]!.sortOrder
      );

    return { groups: nextGroups, items: nextItems, changed };
  }

  // drag.kind === "group"
  const draggedGroup = groups.find((g) => g.id === drag.id);
  if (!draggedGroup) return { groups, items, changed: false };

  let targetParentId: string | null = null;
  let insertAnchorId: string | null = null;
  let insertPos: "before" | "after" | "end" = "end";
  let expandGroupId: string | null = null;

  if (drop.kind === "group") {
    if (drop.id === draggedGroup.id) return { groups, items, changed: false };
    if (isGroupDescendant(groups, drop.id, draggedGroup.id)) {
      return { groups, items, changed: false };
    }
    const targetGroup = groups.find((g) => g.id === drop.id);
    if (!targetGroup) return { groups, items, changed: false };

    if (drop.position === "inside") {
      targetParentId = targetGroup.id;
      insertPos = "end";
      if (targetGroup.collapsed) {
        expandGroupId = targetGroup.id;
      }
    } else {
      targetParentId = targetGroup.parentId;
      insertAnchorId = targetGroup.id;
      insertPos = drop.position;
    }
  } else if (drop.kind === "item") {
    const targetItem = items.find((i) => i.id === drop.id);
    const parentId = targetItem ? normGroupId(targetItem.groupId) : null;
    if (parentId && isGroupDescendant(groups, parentId, draggedGroup.id)) {
      return { groups, items, changed: false };
    }
    targetParentId = parentId;
    insertPos = "end";
  } else {
    targetParentId = null;
    insertPos = "end";
  }

  const oldParentId = draggedGroup.parentId;
  const targetSiblings = groups
    .filter((g) => g.parentId === targetParentId && g.id !== draggedGroup.id)
    .sort((a, b) => a.sortOrder - b.sortOrder);

  let insertIdx = targetSiblings.length;
  if (insertAnchorId !== null) {
    const anchorIdx = targetSiblings.findIndex((g) => g.id === insertAnchorId);
    if (anchorIdx >= 0) {
      insertIdx = insertPos === "before" ? anchorIdx : anchorIdx + 1;
    }
  }

  targetSiblings.splice(insertIdx, 0, { ...draggedGroup, parentId: targetParentId });

  const updates = new Map<string, { parentId: string | null; sortOrder: number }>();
  targetSiblings.forEach((g, idx) => {
    updates.set(g.id, { parentId: targetParentId, sortOrder: idx });
  });

  if (oldParentId !== targetParentId) {
    const oldSiblings = groups
      .filter((g) => g.parentId === oldParentId && g.id !== draggedGroup.id)
      .sort((a, b) => a.sortOrder - b.sortOrder);
    oldSiblings.forEach((g, idx) => {
      updates.set(g.id, { parentId: oldParentId, sortOrder: idx });
    });
  }

  const nextGroups = groups.map((g) => {
    const u = updates.get(g.id);
    const shouldExpand = g.id === expandGroupId;
    if (!u && !shouldExpand) return g;
    return {
      ...g,
      parentId: u ? u.parentId : g.parentId,
      sortOrder: u ? u.sortOrder : g.sortOrder,
      collapsed: shouldExpand ? false : g.collapsed,
    } as G;
  });

  const changed = nextGroups.some(
    (n, idx) =>
      n.parentId !== groups[idx]!.parentId ||
      n.sortOrder !== groups[idx]!.sortOrder ||
      n.collapsed !== groups[idx]!.collapsed
  );

  return { groups: nextGroups, items, changed };
}
