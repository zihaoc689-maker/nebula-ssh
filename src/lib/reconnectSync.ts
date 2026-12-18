import { allocateDbDraftSlot, buildBaseSqlDraftScopeKey } from "./sqlTabsStorage.ts";
import type { DatabaseTabModel, DbConnection, Session, TerminalPaneModel, WorkspaceTab } from "../types";

export interface CommandSendFailure {
  paneId: string;
  title: string;
  error: string;
}

export interface CommandSendSkipped {
  paneId: string;
  title: string;
}

export interface CommandSendResult {
  sentCount: number;
  succeededPaneIds: string[];
  failedPanes: CommandSendFailure[];
  skippedPanes: CommandSendSkipped[];
  skippedDisconnectedCount: number;
  abortedNoTargets?: boolean;
  pendingConfirmation?: boolean;
}

export interface BroadcastUnsentTarget {
  paneId: string;
  title: string;
  reason: string;
}

/**
 * Determine post-send broadcast panel UI state:
 * - Preserves command text whenever ANY pane failed OR was skipped offline (#10),
 * - Never clears a newer command typed while an earlier send was in flight OR before retrying an older failed command (#11),
 * - Collects ONLY failed + skipped panes so retry never resends to already-succeeded panes (#10).
 */
export function computeBroadcastPostSendState(input: {
  result: CommandSendResult;
  sentInputVersion: number;
  currentInputVersion: number;
  sentTabId: string;
  currentTabId: string | null;
  sentCommand?: string;
  currentInput?: string;
  isRetry?: boolean;
}): {
  shouldClearInput: boolean;
  unsentTargets: BroadcastUnsentTarget[];
} {
  const {
    result,
    sentInputVersion,
    currentInputVersion,
    sentTabId,
    currentTabId,
    sentCommand,
    currentInput,
  } = input;
  if (result.pendingConfirmation || result.abortedNoTargets) {
    return { shouldClearInput: false, unsentTargets: [] };
  }
  const unsentTargets: BroadcastUnsentTarget[] = [
    ...result.failedPanes.map((f) => ({
      paneId: f.paneId,
      title: f.title,
      reason: f.error,
    })),
    ...result.skippedPanes.map((s) => ({
      paneId: s.paneId,
      title: s.title,
      reason: "未连接",
    })),
  ];
  const commandMatchesCurrentInput =
    sentCommand === undefined || currentInput === undefined
      ? true
      : currentInput.trim() === sentCommand.trim();
  const inputUnchanged =
    sentInputVersion === currentInputVersion &&
    sentTabId === currentTabId &&
    commandMatchesCurrentInput;
  const shouldClearInput = unsentTargets.length === 0 && inputUnchanged;
  return { shouldClearInput, unsentTargets };
}

/**
 * Toggle broadcast mode while ALWAYS preserving explicit pane selection (including an
 * explicit empty selection `[]`) so turning broadcast on never silently selects all panes (#1).
 */
export function toggleBroadcastKeepSelection(tab: WorkspaceTab): WorkspaceTab {
  return {
    ...tab,
    broadcastEnabled: !tab.broadcastEnabled,
  };
}

/**
 * Resolve which panes should receive a command:
 * - explicitPaneIds: exact subset (e.g. retrying only failed panes from a partial broadcast failure)
 * - broadcastOnly or broadcastEnabled: strictly `broadcastPaneIds` (returns [] when 0 panes selected)
 * - otherwise: active focused pane only
 */
export function resolveCommandSendTargets(
  tab: WorkspaceTab,
  opts?: { broadcastOnly?: boolean; explicitPaneIds?: string[] }
): TerminalPaneModel[] {
  if (opts?.explicitPaneIds) {
    const wanted = new Set(opts.explicitPaneIds);
    return tab.panes.filter((p) => wanted.has(p.id));
  }
  if (opts?.broadcastOnly || tab.broadcastEnabled) {
    return tab.panes.filter((p) => tab.broadcastPaneIds.includes(p.id));
  }
  return tab.panes.filter((p) => p.id === tab.activePaneId);
}

/**
 * Compare a live SSH pane against the latest saved Session config to detect whether the
 * connection endpoint or auth changed (requiring a fresh connectSession rather than reusing
 * an older in-memory backend handle) (#2).
 */
export function hasSavedSessionTargetChanged(
  pane: Pick<TerminalPaneModel, "host" | "port" | "username" | "authMethod" | "proxyJumps">,
  session: Session
): boolean {
  const nextJumps = session.proxyJumps.map((j) => `${j.username}@${j.host}:${j.port}`);
  if (
    pane.host !== session.host ||
    pane.port !== session.port ||
    pane.username !== session.username ||
    pane.authMethod !== session.authMethod
  ) {
    return true;
  }
  if (pane.proxyJumps.length !== nextJumps.length) return true;
  return pane.proxyJumps.some((j, i) => j !== nextJumps[i]);
}

/**
 * Synchronize a live SSH pane's visible metadata (title, host, port, username, authMethod,
 * proxyJumps, environment) with the latest saved Session configuration (#2).
 */
export function applySavedSessionMetadataToPane(
  pane: TerminalPaneModel,
  session: Session
): TerminalPaneModel {
  return {
    ...pane,
    title: session.name,
    host: session.host,
    port: session.port,
    username: session.username,
    authMethod: session.authMethod,
    proxyJumps: session.proxyJumps.map((j) => `${j.username}@${j.host}:${j.port}`),
    environment: session.environment ?? null,
  };
}

export function buildDbTargetSignature(
  tab: Pick<DatabaseTabModel, "engine" | "host" | "port" | "username" | "database" | "filePath">
): string {
  return [
    tab.engine,
    tab.host,
    String(tab.port),
    tab.username,
    tab.database,
    tab.filePath ?? "",
  ].join("\u0000");
}

export function hasDbConnectionTargetChanged(
  prevTab: DatabaseTabModel,
  latestConn: DbConnection
): boolean {
  return (
    prevTab.engine !== latestConn.engine ||
    prevTab.host !== latestConn.host ||
    prevTab.port !== latestConn.port ||
    prevTab.username !== latestConn.username ||
    prevTab.database !== latestConn.database ||
    (prevTab.filePath ?? null) !== (latestConn.filePath ?? null) ||
    (prevTab.sshTunnelSessionId ?? null) !== (latestConn.sshTunnelSessionId ?? null)
  );
}

/**
 * Rebuild a reconnecting DB tab's metadata from the latest saved DbConnection so path/host/
 * name/environment/draft-scope stay synchronized with the actual reconnected target (#3).
 */
export function applyLatestDbConnectionToTab(
  prevTab: DatabaseTabModel,
  latestConn: DbConnection | undefined,
  nextRuntimeId: string,
  otherOpenDbTabs: DatabaseTabModel[]
): { dbTab: DatabaseTabModel; title: string; targetChanged: boolean } {
  if (!latestConn) {
    return {
      dbTab: {
        ...prevTab,
        runtimeId: nextRuntimeId,
        state: "connecting",
        tlsInfo: null,
        tlsErrorKind: null,
        txActive: false,
        errorMessage: null,
      },
      title: prevTab.name,
      targetChanged: false,
    };
  }

  const targetChanged = hasDbConnectionTargetChanged(prevTab, latestConn);
  const nextScopeCandidate = {
    dbId: latestConn.id,
    engine: latestConn.engine,
    host: latestConn.host,
    port: latestConn.port,
    username: latestConn.username,
    database: latestConn.database,
    filePath: latestConn.filePath ?? null,
  };
  const prevBaseScope = buildBaseSqlDraftScopeKey(prevTab);
  const nextBaseScope = buildBaseSqlDraftScopeKey(nextScopeCandidate);
  const nextDraftSlot =
    prevBaseScope === nextBaseScope && !targetChanged
      ? prevTab.draftSlot
      : allocateDbDraftSlot(otherOpenDbTabs, nextScopeCandidate, prevTab.draftSlot);

  return {
    dbTab: {
      ...prevTab,
      runtimeId: nextRuntimeId,
      dbId: latestConn.id,
      name: latestConn.name,
      engine: latestConn.engine,
      host: latestConn.host,
      port: latestConn.port,
      username: latestConn.username,
      database: latestConn.database,
      filePath: latestConn.filePath ?? null,
      draftSlot: nextDraftSlot,
      sshTunnelSessionId: latestConn.sshTunnelSessionId ?? null,
      environment: latestConn.environment ?? null,
      state: "connecting",
      namespaces: targetChanged ? [] : prevTab.namespaces,
      tlsInfo: null,
      tlsErrorKind: null,
      txActive: false,
      errorMessage: null,
    },
    title: latestConn.name,
    targetChanged,
  };
}
