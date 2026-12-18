import test from "node:test";
import assert from "node:assert/strict";
import {
  canOperateOnRemoteEntry,
  shouldAcceptRemoteListing,
  shouldRunDeferredRefresh,
} from "../src/lib/sftpGuard.ts";
import {
  findLivePaneLocation,
  isLivePanePresent,
  updateLivePaneAcrossTabs,
} from "../src/lib/paneLifecycle.ts";
import { resolveRemoteEditorCloseDecision } from "../src/lib/remoteEditorGuard.ts";
import type { TerminalPaneModel, WorkspaceTab } from "../src/types/index.ts";

function makePane(id: string, connectionId: string, title = "PowerShell", closing = false): TerminalPaneModel {
  return {
    id,
    connectionId,
    sessionId: null,
    title,
    host: "localhost",
    port: 0,
    username: "local",
    authMethod: "agent",
    proxyJumps: [],
    state: "connecting",
    searchOpen: false,
    isLocal: true,
    localShellId: "powershell",
    localShellName: title,
    closing,
  };
}

function makeTab(id: string, panes: TerminalPaneModel[], closing = false): WorkspaceTab {
  return {
    id,
    kind: "ssh",
    title: panes.map((p) => p.title).join(" + "),
    panes,
    splitDirection: "vertical",
    activePaneId: panes[0]?.id ?? "",
    broadcastEnabled: false,
    broadcastPaneIds: panes.map((p) => p.id),
    colRatio: 50,
    rowRatio: 50,
    closing,
  };
}

test("SFTP guards block stale host A timers, listings, and entry operations after switching to host B", () => {
  // Upload started on conn-A in /home/A, user switches to conn-B in /home/B -> timer MUST NOT fire
  assert.equal(shouldRunDeferredRefresh("conn-A", "/home/A", "conn-B", "/home/B"), false);
  // Same host, but user navigated to another directory -> timer MUST NOT overwrite current dir
  assert.equal(shouldRunDeferredRefresh("conn-A", "/home/A", "conn-A", "/var/log"), false);
  // Same host and same directory (ignoring trailing slash) -> allowed
  assert.equal(shouldRunDeferredRefresh("conn-A", "/home/A/", "conn-A", "/home/A"), true);

  // Listing response guard requires BOTH latest sequence AND matching active connection
  assert.equal(shouldAcceptRemoteListing(5, 5, "conn-A", "conn-B"), false);
  assert.equal(shouldAcceptRemoteListing(4, 5, "conn-B", "conn-B"), false);
  assert.equal(shouldAcceptRemoteListing(5, 5, "conn-B", "conn-B"), true);

  // Remote file actions (edit/delete/chmod/download) blocked if loaded list belongs to another host
  assert.equal(canOperateOnRemoteEntry("conn-A", "conn-B"), false);
  assert.equal(canOperateOnRemoteEntry(null, "conn-B"), false);
  assert.equal(canOperateOnRemoteEntry("conn-B", "conn-B"), true);
});

test("paneLifecycle keeps detached local split alive during startup and cleans up when closed early", () => {
  const pane1 = makePane("p-1", "conn-1", "PowerShell");
  const pane2 = makePane("p-2", "conn-2", "PowerShell");

  // Scenario A: pane2 started in tab-1, then detached into tab-2 BEFORE openLocalTerminal resolves
  const tabsAfterDetach = [makeTab("tab-1", [pane1]), makeTab("tab-2", [pane2])];
  assert.equal(isLivePanePresent(tabsAfterDetach, "p-2", "conn-2"), true);
  assert.equal(findLivePaneLocation(tabsAfterDetach, "p-2", "conn-2")?.tabId, "tab-2");

  const updated = updateLivePaneAcrossTabs(tabsAfterDetach, "p-2", "conn-2", {
    title: "Windows PowerShell",
    localShellId: "pwsh",
    localShellName: "Windows PowerShell",
  });
  assert.equal(updated[0]!.title, "PowerShell");
  assert.equal(updated[1]!.title, "Windows PowerShell");
  assert.equal(updated[1]!.panes[0]!.localShellId, "pwsh");

  // Scenario B: tab-2 is marked closing during exit animation -> treated as dead so PTY is released
  const tabsClosingTab = [makeTab("tab-1", [pane1]), makeTab("tab-2", [pane2], true)];
  assert.equal(isLivePanePresent(tabsClosingTab, "p-2", "conn-2"), false);

  // Scenario C: pane2 itself is marked closing inside split tab -> treated as dead
  const tabsClosingPane = [makeTab("tab-1", [pane1, makePane("p-2", "conn-2", "PowerShell", true)])];
  assert.equal(isLivePanePresent(tabsClosingPane, "p-2", "conn-2"), false);

  // Scenario D: pane2 removed completely -> treated as dead
  const tabsRemoved = [makeTab("tab-1", [pane1])];
  assert.equal(isLivePanePresent(tabsRemoved, "p-2", "conn-2"), false);
});

test("RemoteEditorModal close guard blocks during save, prompts when dirty, and closes cleanly otherwise", () => {
  assert.equal(
    resolveRemoteEditorCloseDecision({ dirty: false, readOnly: false, saving: false }),
    "close_immediately"
  );
  assert.equal(
    resolveRemoteEditorCloseDecision({ dirty: true, readOnly: true, saving: false }),
    "close_immediately"
  );
  assert.equal(
    resolveRemoteEditorCloseDecision({ dirty: true, readOnly: false, saving: false }),
    "confirm_unsaved"
  );
  assert.equal(
    resolveRemoteEditorCloseDecision({ dirty: true, readOnly: false, saving: true }),
    "block_saving"
  );
  assert.equal(
    resolveRemoteEditorCloseDecision({ dirty: false, readOnly: false, saving: true }),
    "block_saving"
  );
});
