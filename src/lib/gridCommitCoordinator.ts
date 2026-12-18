import { encodeGridLiteral, GRID_NULL_SENTINEL } from "./gridMutation.ts";

export interface EditingCellDraft {
  rowOrigIdx: number;
  colIdx: number;
  value: string;
  /** When explicitly provided (boolean), distinguishes SQL NULL from literal text (including literal "NULL") (#8). */
  isNull?: boolean;
}

function formatOriginalCellForEdit(val: unknown): string {
  if (val === null || val === undefined) return "NULL";
  if (typeof val === "object") return JSON.stringify(val);
  return String(val);
}

function formatOriginalNonNullCell(val: unknown): string {
  if (typeof val === "object") return JSON.stringify(val);
  return String(val);
}

/**
 * Merge a live, unblurred inline cell edit (`editingCell`) into the committed
 * `editedCells` draft map so dirty checks, SQL preview, Ctrl+W tab-close guards,
 * and Save actions never miss edits typed before the input loses focus.
 */
export function mergeEditingCellIntoEditedCells(
  editedCells: Record<string, string>,
  editingCell: EditingCellDraft | null,
  rows: unknown[][]
): Record<string, string> {
  if (!editingCell) return editedCells;
  const row = rows[editingCell.rowOrigIdx];
  if (!row) return editedCells;
  const origCell = row[editingCell.colIdx];
  const editKey = `${editingCell.rowOrigIdx}:${editingCell.colIdx}`;

  if (typeof editingCell.isNull === "boolean") {
    const origIsNull = origCell === null || origCell === undefined;
    if (editingCell.isNull) {
      if (origIsNull) {
        if (editKey in editedCells) {
          const next = { ...editedCells };
          delete next[editKey];
          return next;
        }
        return editedCells;
      }
      if (editedCells[editKey] === GRID_NULL_SENTINEL) return editedCells;
      return {
        ...editedCells,
        [editKey]: GRID_NULL_SENTINEL,
      };
    }

    const encoded =
      editingCell.value.trim().toUpperCase() === "NULL"
        ? encodeGridLiteral(editingCell.value)
        : editingCell.value;
    if (!origIsNull && editingCell.value === formatOriginalNonNullCell(origCell)) {
      if (editKey in editedCells) {
        const next = { ...editedCells };
        delete next[editKey];
        return next;
      }
      return editedCells;
    }
    if (editedCells[editKey] === encoded) return editedCells;
    return {
      ...editedCells,
      [editKey]: encoded,
    };
  }

  const origText = formatOriginalCellForEdit(origCell);
  if (editingCell.value !== origText) {
    if (editedCells[editKey] === editingCell.value) return editedCells;
    return {
      ...editedCells,
      [editKey]: editingCell.value,
    };
  }
  if (editKey in editedCells) {
    const next = { ...editedCells };
    delete next[editKey];
    return next;
  }
  return editedCells;
}

export interface SingleFlightRunner<T> {
  isInFlight(): boolean;
  run(fn: () => Promise<T>): Promise<T>;
}

/**
 * Deduplicates concurrent commit invocations onto a single shared in-flight Promise
 * so clicking Save and then immediately triggering Save & Close / Save & Reconnect
 * never sends duplicate SQL batches.
 */
export function createSingleFlightRunner<T>(): SingleFlightRunner<T> {
  let inFlight: Promise<T> | null = null;
  return {
    isInFlight() {
      return inFlight !== null;
    },
    async run(fn: () => Promise<T>): Promise<T> {
      if (inFlight) {
        return await inFlight;
      }
      const promise = (async () => await fn())();
      inFlight = promise;
      try {
        return await promise;
      } finally {
        if (inFlight === promise) {
          inFlight = null;
        }
      }
    },
  };
}
