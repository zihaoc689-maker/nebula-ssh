export interface RightPanelActivePair<T extends string> {
  activeTop: T | null;
  activeBottom: T | null;
}

export function resolveRightPanelRestore<T extends string>(params: {
  topItems: T[];
  bottomItems: T[];
  lastTop: T | null;
  lastBottom: T | null;
  defaultFallback: T;
}): RightPanelActivePair<T> {
  const { topItems, bottomItems, lastTop, lastBottom, defaultFallback } = params;
  let nextTop: T | null = null;
  let nextBottom: T | null = null;

  const placeSaved = (id: T | null) => {
    if (!id) return;
    if (topItems.includes(id)) {
      if (!nextTop) nextTop = id;
    } else if (bottomItems.includes(id)) {
      if (!nextBottom) nextBottom = id;
    }
  };

  placeSaved(lastTop);
  placeSaved(lastBottom);

  if (nextTop !== null || nextBottom !== null) {
    return { activeTop: nextTop, activeBottom: nextBottom };
  }

  const fallback = topItems[0] ?? bottomItems[0] ?? defaultFallback;
  if (bottomItems.includes(fallback) && !topItems.includes(fallback)) {
    return { activeTop: null, activeBottom: fallback };
  }
  return { activeTop: fallback, activeBottom: null };
}
