export interface GridObjectIdentity {
  namespace: string;
  name: string;
  kind: string;
}

export interface LoadedGridSource {
  runtimeId: string;
  namespace: string;
  objectName: string;
  objectKind: string;
  page: number;
  pageSize: number;
  whereClause: string;
  orderBy: string;
  orderDir: "ASC" | "DESC";
  schemaReady: boolean;
}

export interface GridLoadRequestGuard {
  reqId: number;
  runtimeId: string;
  target: GridObjectIdentity;
  page: number;
  pageSize: number;
  whereClause: string;
  orderBy: string;
  orderDir: "ASC" | "DESC";
}

/**
 * Check whether an async grid data/metadata load response still corresponds to the
 * latest active request and connection. Any superseded or stale request MUST be discarded.
 */
export function isGridLoadCurrent(
  reqId: number,
  currentReqId: number,
  reqRuntimeId: string,
  currentRuntimeId: string
): boolean {
  return reqId === currentReqId && reqRuntimeId === currentRuntimeId;
}

/**
 * Verify that the rows and column metadata currently rendered in the grid were loaded from
 * the EXACT same connection and table that is currently selected, with schema metadata ready.
 * Prevents generating UPDATE/DELETE SQL against table B from stale rows belonging to table A.
 */
export function isGridSourceAligned(
  loadedSource: LoadedGridSource | null,
  runtimeId: string,
  selectedObj: GridObjectIdentity | null
): boolean {
  if (!loadedSource || !selectedObj) return false;
  if (!loadedSource.schemaReady) return false;
  return (
    loadedSource.runtimeId === runtimeId &&
    loadedSource.namespace === selectedObj.namespace &&
    loadedSource.objectName === selectedObj.name &&
    loadedSource.objectKind === selectedObj.kind
  );
}

/**
 * Determine whether two object identities refer to the same table/object on the same connection.
 */
export function isSameGridObject(
  loadedSource: LoadedGridSource | null,
  runtimeId: string,
  target: GridObjectIdentity
): boolean {
  if (!loadedSource) return false;
  return (
    loadedSource.runtimeId === runtimeId &&
    loadedSource.namespace === target.namespace &&
    loadedSource.objectName === target.name &&
    loadedSource.objectKind === target.kind
  );
}
