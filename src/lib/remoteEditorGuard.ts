export type RemoteEditorCloseDecision = "block_saving" | "close_immediately" | "confirm_unsaved";

/**
 * Unified close decision for RemoteEditorModal (backdrop click, close button, Escape key).
 */
export function resolveRemoteEditorCloseDecision(state: {
  dirty: boolean;
  readOnly: boolean;
  saving: boolean;
}): RemoteEditorCloseDecision {
  if (state.saving) return "block_saving";
  if (state.dirty && !state.readOnly) return "confirm_unsaved";
  return "close_immediately";
}
