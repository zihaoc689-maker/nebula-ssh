import test from "node:test";
import assert from "node:assert/strict";
import {
  applyLatestDbConnectionToTab,
  applySavedSessionMetadataToPane,
  buildDbTargetSignature,
  hasDbConnectionTargetChanged,
  hasSavedSessionTargetChanged,
  resolveCommandSendTargets,
  toggleBroadcastKeepSelection,
} from "../src/lib/reconnectSync.ts";
import {
  buildWorkspaceSnapshot,
  type WorkspaceTabSnapshot,
} from "../src/lib/workspaceSnapshot.ts";
import type {
  DatabaseTabModel,
  DbConnection,
  Session,
  TerminalPaneModel,
  WorkspaceTab,
} from "../src/types/index.ts";

function makePane(overrides: Partial<TerminalPaneModel> = {}): TerminalPaneModel {
  return {
    id: "p1",
    sessionId: "sess-1",
    connectionId: "c1",
    title: "Host 1",
    host: "10.0.0.1",
    port: 22,
    username: "root",
    authMethod: "password",
    proxyJumps: [],
    state: "connected",
    reconnectAttempts: 0,
    ...overrides,
  };
}

function makeTerminalTab(overrides: Partial<WorkspaceTab> = {}): WorkspaceTab {
  return {
    id: "tab-1",
    kind: "terminal",
    title: "Tab 1",
    splitDirection: "vertical",
    activePaneId: "p1",
    broadcastEnabled: false,
    broadcastPaneIds: [],
    panes: [makePane({ id: "p1", connectionId: "c1" }), makePane({ id: "p2", connectionId: "c2" })],
    ...overrides,
  };
}

test("#1 broadcast toggle preserves explicit empty selection and refuses auto-sending to all panes", () => {
  const tab = makeTerminalTab({ broadcastEnabled: false, broadcastPaneIds: [] });

  // User explicitly deselected all panes (broadcastPaneIds = []) and toggles broadcast ON
  const turnedOn = toggleBroadcastKeepSelection(tab);
  assert.equal(turnedOn.broadcastEnabled, true);
  assert.deepEqual(turnedOn.broadcastPaneIds, []);

  // With 0 panes selected, broadcastOnly MUST target 0 panes (never auto-select all)
  const sendTargetsBroadcast = resolveCommandSendTargets(tab, { broadcastOnly: true });
  assert.deepEqual(sendTargetsBroadcast, []);

  // Explicit selection of only p2 targets ONLY p2
  const tabWithP2 = makeTerminalTab({ broadcastEnabled: true, broadcastPaneIds: ["p2"] });
  const sendTargetsSingle = resolveCommandSendTargets(tabWithP2, { broadcastOnly: true });
  assert.deepEqual(
    sendTargetsSingle.map((p) => p.id),
    ["p2"]
  );

  // Explicit retry explicitPaneIds targets ONLY the failed pane(s) (#14)
  const retryTargets = resolveCommandSendTargets(
    makeTerminalTab({ broadcastEnabled: true, broadcastPaneIds: ["p1", "p2"] }),
    { explicitPaneIds: ["p2"] }
  );
  assert.deepEqual(
    retryTargets.map((p) => p.id),
    ["p2"]
  );
});

test("#2 saved SSH session edit syncs pane metadata and flags target change for fresh reconnect", () => {
  const pane = makePane({
    id: "pane-1",
    sessionId: "sess-1",
    connectionId: "conn-old",
    title: "Prod API",
    host: "10.0.0.10",
    port: 22,
    username: "ubuntu",
    authMethod: "password",
    proxyJumps: [],
    environment: "staging",
    state: "disconnected",
  });

  const editedSession: Session = {
    id: "sess-1",
    name: "Prod API (New)",
    groupId: null,
    host: "10.0.0.99",
    port: 2222,
    username: "ops",
    authMethod: "publicKey",
    privateKeyPath: "C:\\keys\\id_ed25519",
    proxyJumps: [],
    environment: "production",
    portForwards: [],
    order: 0,
  };

  assert.equal(hasSavedSessionTargetChanged(pane, editedSession), true);
  const synced = applySavedSessionMetadataToPane(pane, editedSession);
  assert.equal(synced.title, "Prod API (New)");
  assert.equal(synced.host, "10.0.0.99");
  assert.equal(synced.port, 2222);
  assert.equal(synced.username, "ops");
  assert.equal(synced.authMethod, "publicKey");
  assert.equal(synced.environment, "production");

  // No-op check when target matches
  assert.equal(hasSavedSessionTargetChanged(synced, editedSession), false);
});

test("#3 saved DB connection edit syncs filePath/host/environment/name and invalidates target signature", () => {
  const existingDbTab: DatabaseTabModel = {
    dbId: "db-1",
    runtimeId: "rt-1",
    name: "Local Demo",
    engine: "sqlite",
    host: "localhost",
    port: 0,
    username: "",
    database: "",
    filePath: "D:\\data\\alpha.db",
    environment: "dev",
    state: "connected",
    namespaces: ["main"],
  };

  const updatedConn: DbConnection = {
    id: "db-1",
    name: "Prod SQLite",
    groupId: null,
    engine: "sqlite",
    host: "localhost",
    port: 0,
    username: "",
    database: "",
    filePath: "D:\\data\\beta.db",
    environment: "production",
    order: 0,
  };

  assert.equal(hasDbConnectionTargetChanged(existingDbTab, updatedConn), true);
  const oldSig = buildDbTargetSignature(existingDbTab);
  const { dbTab: updated, title, targetChanged } = applyLatestDbConnectionToTab(
    existingDbTab,
    updatedConn,
    "rt-2",
    []
  );
  const newSig = buildDbTargetSignature(updated);

  assert.equal(targetChanged, true);
  assert.equal(title, "Prod SQLite");
  assert.notEqual(oldSig, newSig);
  assert.equal(updated.name, "Prod SQLite");
  assert.equal(updated.filePath, "D:\\data\\beta.db");
  assert.equal(updated.environment, "production");
  assert.deepEqual(updated.namespaces, []);
  assert.equal(hasDbConnectionTargetChanged(updated, updatedConn), false);
});

test("workspace snapshot saves recoverable multi-pane SSH/local tabs even when pane 0 is unsaved quick SSH", () => {
  const snapshot = buildWorkspaceSnapshot([
    makeTerminalTab({
      id: "tab-split",
      title: "Split Tab",
      splitDirection: "vertical",
      activePaneId: "p2",
      panes: [
        makePane({
          id: "p1",
          sessionId: null, // Unsaved quick SSH
          connectionId: "c1",
          title: "root@ephemeral",
          host: "1.2.3.4",
        }),
        makePane({
          id: "p2",
          sessionId: "sess-saved-1",
          connectionId: "c2",
          title: "Saved Prod",
          host: "10.0.0.1",
          authMethod: "publicKey",
        }),
        makePane({
          id: "p3",
          sessionId: null,
          connectionId: "local-1",
          title: "PowerShell",
          host: "localhost",
          port: 0,
          username: "local",
          authMethod: "agent",
          isLocal: true,
          localShellId: "powershell",
        }),
      ],
    }),
  ]);

  assert.equal(snapshot.length, 1);
  const savedTab = snapshot[0] as WorkspaceTabSnapshot;
  assert.equal(savedTab.kind, "ssh");
  assert.equal(savedTab.splitDirection, "vertical");
  assert.equal(savedTab.panes?.length, 2);
  assert.deepEqual(savedTab.panes, [
    { kind: "ssh", sessionId: "sess-saved-1" },
    { kind: "local", shellId: "powershell" },
  ]);
});
