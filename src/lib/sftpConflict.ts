export type TransferConflictKind = "existing" | "type_mismatch" | "duplicate_in_batch" | "in_flight";

export interface TransferBatchItem<T> {
  item: T;
  name: string;
  destPath: string;
  isDir?: boolean;
}

export interface TransferExistingEntry {
  name: string;
  isDir: boolean;
}

export interface TransferConflictEntry<T> {
  index: number;
  name: string;
  destPath: string;
  kind: TransferConflictKind;
  item: T;
}

export interface TransferBatchAnalysis<T> {
  hasConflicts: boolean;
  existingConflicts: TransferConflictEntry<T>[];
  typeMismatches: TransferConflictEntry<T>[];
  batchDuplicates: TransferConflictEntry<T>[];
  inFlightConflicts: TransferConflictEntry<T>[];
  allConflicts: TransferConflictEntry<T>[];
}

export function isCaseInsensitiveLocalPath(dirPath: string): boolean {
  const trimmed = dirPath.trim();
  if (/^[A-Za-z]:/.test(trimmed) || trimmed.startsWith("\\\\") || trimmed.includes("\\")) {
    return true;
  }
  return false;
}

export function normalizeTransferTargetKey(
  destPath: string,
  caseInsensitive: boolean
): string {
  let norm = destPath.trim().replace(/\\/g, "/");
  const isUnc = norm.startsWith("//");
  norm = (isUnc ? "//" : "") + norm.slice(isUnc ? 2 : 0).replace(/\/+/g, "/");
  if (norm.length > 1 && !/^[A-Za-z]:\/$/.test(norm)) {
    norm = norm.replace(/\/+$/, "");
  }
  return caseInsensitive ? norm.toLowerCase() : norm;
}

export function splitFileNameExt(name: string): { stem: string; ext: string } {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) {
    return { stem: name, ext: "" };
  }
  return { stem: name.slice(0, dot), ext: name.slice(dot) };
}

export function generateUniqueTransferName(
  originalName: string,
  destDir: string,
  occupiedKeys: ReadonlySet<string>,
  joinDest: (dir: string, name: string) => string,
  caseInsensitive: boolean
): { name: string; destPath: string; key: string } {
  const { stem, ext } = splitFileNameExt(originalName);
  let counter = 2;
  while (counter < 10000) {
    const candidateName = `${stem} (${counter})${ext}`;
    const candidateDest = joinDest(destDir, candidateName);
    const key = normalizeTransferTargetKey(candidateDest, caseInsensitive);
    if (!occupiedKeys.has(key)) {
      return { name: candidateName, destPath: candidateDest, key };
    }
    counter += 1;
  }
  const fallbackName = `${stem}_${Date.now()}${ext}`;
  const fallbackDest = joinDest(destDir, fallbackName);
  return {
    name: fallbackName,
    destPath: fallbackDest,
    key: normalizeTransferTargetKey(fallbackDest, caseInsensitive),
  };
}

/**
 * Inspect a batch of upload/download targets before queueing to catch:
 * 1) Conflicts against active queued/running/paused transfers targeting the same destination,
 * 2) In-batch target collisions (including case-insensitive collisions on Windows),
 * 3) Collisions with existing files in the destination directory (#4).
 */
export function analyzeTransferBatchConflicts<T>(input: {
  items: TransferBatchItem<T>[];
  destDir: string;
  existingNames?: Iterable<string>;
  existingEntries?: Iterable<TransferExistingEntry>;
  activeTransferTargetPaths: Iterable<string>;
  joinDest: (dir: string, name: string) => string;
  caseInsensitive: boolean;
}): TransferBatchAnalysis<T> {
  const {
    items,
    destDir,
    existingNames,
    existingEntries,
    activeTransferTargetPaths,
    joinDest,
    caseInsensitive,
  } = input;

  const existingKeys = new Set<string>();
  const existingTypeByKey = new Map<string, boolean>();
  if (existingEntries) {
    for (const entry of existingEntries) {
      const k = normalizeTransferTargetKey(joinDest(destDir, entry.name), caseInsensitive);
      existingKeys.add(k);
      existingTypeByKey.set(k, entry.isDir);
    }
  } else if (existingNames) {
    for (const name of existingNames) {
      existingKeys.add(normalizeTransferTargetKey(joinDest(destDir, name), caseInsensitive));
    }
  }

  const activeKeys = new Set<string>();
  for (const p of activeTransferTargetPaths) {
    if (p) activeKeys.add(normalizeTransferTargetKey(p, caseInsensitive));
  }

  const seenInBatch = new Set<string>();
  const existingConflicts: TransferConflictEntry<T>[] = [];
  const typeMismatches: TransferConflictEntry<T>[] = [];
  const batchDuplicates: TransferConflictEntry<T>[] = [];
  const inFlightConflicts: TransferConflictEntry<T>[] = [];
  const allConflicts: TransferConflictEntry<T>[] = [];

  items.forEach((entry, index) => {
    const key = normalizeTransferTargetKey(entry.destPath, caseInsensitive);
    if (activeKeys.has(key)) {
      const c: TransferConflictEntry<T> = {
        index,
        name: entry.name,
        destPath: entry.destPath,
        kind: "in_flight",
        item: entry.item,
      };
      inFlightConflicts.push(c);
      allConflicts.push(c);
    } else if (seenInBatch.has(key)) {
      const c: TransferConflictEntry<T> = {
        index,
        name: entry.name,
        destPath: entry.destPath,
        kind: "duplicate_in_batch",
        item: entry.item,
      };
      batchDuplicates.push(c);
      allConflicts.push(c);
    } else if (existingKeys.has(key)) {
      const existingIsDir = existingTypeByKey.get(key);
      const sourceIsDir = Boolean(entry.isDir);
      if (existingIsDir !== undefined && existingIsDir !== sourceIsDir) {
        const c: TransferConflictEntry<T> = {
          index,
          name: entry.name,
          destPath: entry.destPath,
          kind: "type_mismatch",
          item: entry.item,
        };
        typeMismatches.push(c);
        allConflicts.push(c);
      } else {
        const c: TransferConflictEntry<T> = {
          index,
          name: entry.name,
          destPath: entry.destPath,
          kind: "existing",
          item: entry.item,
        };
        existingConflicts.push(c);
        allConflicts.push(c);
      }
    }
    seenInBatch.add(key);
  });

  return {
    hasConflicts: allConflicts.length > 0,
    existingConflicts,
    typeMismatches,
    batchDuplicates,
    inFlightConflicts,
    allConflicts,
  };
}

/**
 * Produce the final non-colliding transfer plan for a user-selected conflict strategy.
 * File-vs-directory type mismatches are NEVER overwritten even if `strategy === "overwrite"` (#4).
 */
export function resolveTransferBatchWithStrategy<T>(input: {
  items: TransferBatchItem<T>[];
  strategy: "rename" | "skip" | "overwrite";
  destDir: string;
  existingNames?: Iterable<string>;
  existingEntries?: Iterable<TransferExistingEntry>;
  activeTransferTargetPaths: Iterable<string>;
  joinDest: (dir: string, name: string) => string;
  caseInsensitive: boolean;
}): TransferBatchItem<T>[] {
  const {
    items,
    strategy,
    destDir,
    existingNames,
    existingEntries,
    activeTransferTargetPaths,
    joinDest,
    caseInsensitive,
  } = input;

  const existingKeys = new Set<string>();
  const existingTypeByKey = new Map<string, boolean>();
  if (existingEntries) {
    for (const entry of existingEntries) {
      const k = normalizeTransferTargetKey(joinDest(destDir, entry.name), caseInsensitive);
      existingKeys.add(k);
      existingTypeByKey.set(k, entry.isDir);
    }
  } else if (existingNames) {
    for (const name of existingNames) {
      existingKeys.add(normalizeTransferTargetKey(joinDest(destDir, name), caseInsensitive));
    }
  }
  const activeKeys = new Set<string>();
  for (const p of activeTransferTargetPaths) {
    if (p) activeKeys.add(normalizeTransferTargetKey(p, caseInsensitive));
  }

  const allocatedKeys = new Set<string>([...activeKeys]);
  if (strategy !== "overwrite") {
    for (const k of existingKeys) allocatedKeys.add(k);
  }

  const out: TransferBatchItem<T>[] = [];
  for (const entry of items) {
    const key = normalizeTransferTargetKey(entry.destPath, caseInsensitive);
    const existingIsDir = existingTypeByKey.get(key);
    const isTypeMismatch =
      existingIsDir !== undefined && existingIsDir !== Boolean(entry.isDir);
    const hasCollision = allocatedKeys.has(key) || isTypeMismatch;
    if (!hasCollision) {
      allocatedKeys.add(key);
      out.push(entry);
      continue;
    }
    if (strategy === "skip") {
      continue;
    }
    // Both "rename" and safety fallback when overwrite encounters in-batch/in-flight/type-mismatch collision
    const avoidKeys = new Set<string>([...allocatedKeys, ...existingKeys]);
    const unique = generateUniqueTransferName(
      entry.name,
      destDir,
      avoidKeys,
      joinDest,
      caseInsensitive
    );
    allocatedKeys.add(unique.key);
    out.push({
      item: entry.item,
      name: unique.name,
      destPath: unique.destPath,
      isDir: entry.isDir,
    });
  }
  return out;
}
