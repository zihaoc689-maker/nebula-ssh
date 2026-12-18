import { formatQuickSshTarget } from "./sshTargetParser.ts";
import type { AuthMethod, TerminalPaneModel } from "../types";

/**
 * Non-sensitive quick-connect SSH metadata retained for the lifetime of an open
 * terminal pane so manual disconnect + in-place reconnect works without storing
 * plaintext passwords or passphrases.
 */
export interface QuickSshReconnectMeta {
  target: string;
  authMethod: AuthMethod;
  privateKeyPath?: string;
}

export type PaneReconnectPlan =
  | { kind: "local" }
  | { kind: "saved_session"; sessionId: string }
  | { kind: "quick_direct"; target: string; authMethod: AuthMethod; privateKeyPath?: string }
  | { kind: "quick_needs_password"; target: string; authMethod: "password"; privateKeyPath?: string };

export function buildQuickSshTarget(
  pane: Pick<TerminalPaneModel, "username" | "host" | "port">
): string {
  const user = pane.username.trim() || null;
  const host = pane.host.trim();
  const port = Number.isFinite(pane.port) && pane.port > 0 ? pane.port : 22;
  return formatQuickSshTarget(user, host, port);
}

export function resolvePaneReconnectPlan(
  pane: Pick<TerminalPaneModel, "isLocal" | "sessionId" | "username" | "host" | "port" | "authMethod">,
  savedQuickMeta?: QuickSshReconnectMeta | null
): PaneReconnectPlan {
  if (pane.isLocal) {
    return { kind: "local" };
  }
  if (pane.sessionId) {
    return { kind: "saved_session", sessionId: pane.sessionId };
  }
  const target = savedQuickMeta?.target?.trim() || buildQuickSshTarget(pane);
  const authMethod = savedQuickMeta?.authMethod ?? pane.authMethod;
  const privateKeyPath = savedQuickMeta?.privateKeyPath?.trim() || undefined;
  if (authMethod === "password") {
    return {
      kind: "quick_needs_password",
      target,
      authMethod: "password",
      privateKeyPath,
    };
  }
  return {
    kind: "quick_direct",
    target,
    authMethod,
    privateKeyPath,
  };
}

export function isPassphraseRequiredError(err: unknown): boolean {
  const msg = String(err ?? "").toLowerCase();
  return (
    msg.includes("passphrase") ||
    msg.includes("encrypted") ||
    msg.includes("decryption") ||
    msg.includes("password required for key")
  );
}
