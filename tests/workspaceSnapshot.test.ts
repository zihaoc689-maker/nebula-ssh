import test from "node:test";
import assert from "node:assert/strict";
import {
  loadWorkspaceSnapshot,
  MAX_WORKSPACE_SNAPSHOT_TABS,
  saveWorkspaceSnapshot,
  WORKSPACE_SNAPSHOT_KEY,
  type StorageLike,
} from "../src/lib/workspaceSnapshot.ts";
import type { WorkspaceTab } from "../src/types/index.ts";

function createMemoryStorage(initial: Record<string, string> = {}): StorageLike & {
  data: Record<string, string>;
} {
  const data: Record<string, string> = { ...initial };
  return {
    data,
    getItem(key: string) {
      return Object.prototype.hasOwnProperty.call(data, key) ? data[key]! : null;
    },
    setItem(key: string, value: string) {
      data[key] = value;
    },
  };
}

function makeSshTab(sessionId: string): WorkspaceTab {
  return {
    id: `tab-${sessionId}`,
    kind: "ssh",
    title: sessionId,
    panes: [
      {
        id: `pane-${sessionId}`,
        connectionId: `conn-${sessionId}`,
        sessionId,
        title: sessionId,
        host: "127.0.0.1",
        port: 22,
        username: "root",
        authMethod: "agent",
        proxyJumps: [],
        state: "connected",
        searchOpen: false,
      },
    ],
    splitDirection: "vertical",
    activePaneId: `pane-${sessionId}`,
    broadcastEnabled: false,
    broadcastPaneIds: [],
    colRatio: 50,
    rowRatio: 50,
  };
}

test("startup save before hydration does NOT clobber existing persisted workspace snapshot", () => {
  const existing = [
    { kind: "ssh", sessionId: "s1" },
    { kind: "database", dbId: "db1" },
    { kind: "local", shellId: "powershell" },
  ];
  const storage = createMemoryStorage({
    [WORKSPACE_SNAPSHOT_KEY]: JSON.stringify(existing),
  });

  // Before bootstrap finishes hydrating, tabs is [] and hydrated is false
  const wroteBeforeHydration = saveWorkspaceSnapshot([], false, storage);
  assert.equal(wroteBeforeHydration, false);
  assert.deepEqual(loadWorkspaceSnapshot(storage), existing);

  // After hydration completes, closing all tabs genuinely persists []
  const wroteAfterHydration = saveWorkspaceSnapshot([], true, storage);
  assert.equal(wroteAfterHydration, true);
  assert.deepEqual(loadWorkspaceSnapshot(storage), []);
});

test("workspace snapshot save & restore share consistent 12-tab cap", () => {
  assert.equal(MAX_WORKSPACE_SNAPSHOT_TABS, 12);
  const storage = createMemoryStorage();
  const tabs = Array.from({ length: 15 }, (_, idx) => makeSshTab(`sess-${idx + 1}`));

  assert.equal(saveWorkspaceSnapshot(tabs, true, storage), true);
  const loaded = loadWorkspaceSnapshot(storage);
  assert.equal(loaded.length, 12);
  assert.equal(loaded[0]?.sessionId, "sess-1");
  assert.equal(loaded[11]?.sessionId, "sess-12");
});
