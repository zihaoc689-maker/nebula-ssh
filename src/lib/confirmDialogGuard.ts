/**
 * Pure guard for ConfirmModal dismissal (#9):
 * When an `onConfirm` or `onSecondary` callback opens a NEW confirm dialog
 * (e.g., SFTP directory conflict prompt chained after an earlier dialog),
 * finishing the outer callback MUST NOT close the newly opened dialog.
 */
export function shouldCloseConfirmDialog<T>(
  currentDialog: T | null | undefined,
  submittedDialog: T | null | undefined
): boolean {
  if (!currentDialog || !submittedDialog) return false;
  return currentDialog === submittedDialog;
}
