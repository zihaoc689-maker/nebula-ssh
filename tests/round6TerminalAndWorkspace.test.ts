import test from "node:test";
import assert from "node:assert/strict";
import {
  clearTerminalBufferCore,
  getTerminalSize,
  pushTerminalOutputBytes,
  recordTerminalSize,
  resetTerminalBufferOutputCore,
  subscribeTerminalOutputCore,
} from "../src/lib/terminalBufferCore.ts";
import {
  isPassphraseRequiredError,
  resolvePaneReconnectPlan,
} from "../src/lib/quickSshReconnect.ts";
import { allocateDbDraftSlot, buildSqlDraftScopeKey } from "../src/lib/sqlTabsStorage.ts";
import {
  buildWorkspaceSnapshot,
  loadWorkspaceSnapshot,
  saveWorkspaceSnapshot,
  WORKSPACE_SNAPSHOT_KEY,
} from "../src/lib/workspaceSnapshot.ts";
import {
  shouldRunDeferredRefresh,
  shouldRunLocalDeferredRefresh,
} from "../src/lib/sftpGuard.ts";
import type { WorkspaceTab } from "../src/types/index.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

test("#1: manual disconnect resets replay chunks while preserving live subscribers & size for reconnect", () => {
  const connId = "test-conn-reconnect-1";
  const received: string[] = [];

  recordTerminalSize(connId, 120, 40);
  const unsub = subscribeTerminalOutputCore(connId, (bytes) => {
    received.push(dec.decode(bytes));
  });

  // 1) Initial session output
  pushTerminalOutputBytes(connId, enc.encode("before-disconnect\r\n"));
  assert.deepEqual(received, ["before-disconnect\r\n"]);

  // 2) Manual disconnect: clears buffered chunks but keeps mounted xterm subscriber + measured size
  resetTerminalBufferOutputCore(connId);
  assert.deepEqual(getTerminalSize(connId), { cols: 120, rows: 40 });

  // 3) Reconnect on same connectionId: new output arrives immediately once, no duplicate, no stale replay
  pushTerminalOutputBytes(connId, enc.encode("after-reconnect-1\r\n"));
  assert.deepEqual(received, ["before-disconnect\r\n", "after-reconnect-1\r\n"]);

  // 4) Second consecutive disconnect -> reconnect cycle
  resetTerminalBufferOutputCore(connId);
  pushTerminalOutputBytes(connId, enc.encode("after-reconnect-2\r\n"));
  assert.deepEqual(received, [
    "before-disconnect\r\n",
    "after-reconnect-1\r\n",
    "after-reconnect-2\r\n",
  ]);

  // 5) Late remount after reset only replays post-reconnect output, not pre-disconnect chunks
  const remounted: string[] = [];
  const unsub2 = subscribeTerminalOutputCore(connId, (bytes) => {
    remounted.push(dec.decode(bytes));
  });
  assert.deepEqual(remounted, ["after-reconnect-2\r\n"]);

  // 6) Closing the pane calls clearTerminalBufferCore which removes subscribers and measured size
  unsub();
  unsub2();
  clearTerminalBufferCore(connId);
  assert.equal(getTerminalSize(connId), null);
});

test("#9: unsaved quick SSH connection resolves in-place reconnect plan without storing secrets", () => {
  // Local pane
  assert.deepEqual(
    resolvePaneReconnectPlan({
      isLocal: true,
      sessionId: null,
      username: "local",
      host: "localhost",
      port: 0,
      authMethod: "agent",
    }),
    { kind: "local" }
  );

  // Saved SSH session pane
  assert.deepEqual(
    resolvePaneReconnectPlan({
      isLocal: false,
      sessionId: "sess-1",
      username: "root",
      host: "10.0.0.1",
      port: 22,
      authMethod: "password",
    }),
    { kind: "saved_session", sessionId: "sess-1" }
  );

  // Unsaved quick SSH with agent / publicKey reconnects directly using preserved non-sensitive meta
  assert.deepEqual(
    resolvePaneReconnectPlan(
      {
        isLocal: false,
        sessionId: null,
        username: "ops",
        host: "10.0.0.2",
        port: 2222,
        authMethod: "publicKey",
      },
      {
        target: "ops@10.0.0.2:2222",
        authMethod: "publicKey",
        privateKeyPath: "C:/Users/me/.ssh/id_ed25519",
      }
    ),
    {
      kind: "quick_direct",
      target: "ops@10.0.0.2:2222",
      authMethod: "publicKey",
      privateKeyPath: "C:/Users/me/.ssh/id_ed25519",
    }
  );

  // Unsaved quick SSH with password prompts for re-auth instead of failing with "Connection not found"
  assert.deepEqual(
    resolvePaneReconnectPlan(
      {
        isLocal: false,
        sessionId: null,
        username: "root",
        host: "10.0.0.3",
        port: 22,
        authMethod: "password",
      },
      {
        target: "root@10.0.0.3:22",
        authMethod: "password",
      }
    ),
    {
      kind: "quick_needs_password",
      target: "root@10.0.0.3:22",
      authMethod: "password",
      privateKeyPath: undefined,
    }
  );

  assert.equal(isPassphraseRequiredError("Failed to decrypt key: passphrase required"), true);
  assert.equal(isPassphraseRequiredError("Connection refused"), false);
});

test("#10: workspace snapshot preserves and restores DB draftSlot without clobbering slot 1", () => {
  const mem = new Map<string, string>();
  const storage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => {
      mem.set(k, v);
    },
  };

  // User opened db-1 twice (slots 1 & 2), closed slot 1, kept slot 2 ("SELECT 22")
  const keptSlot2Tab: WorkspaceTab = {
    id: "tab-2",
    kind: "database",
    title: "Prod SQLite",
    panes: [],
    splitDirection: "vertical",
    activePaneId: "",
    broadcastEnabled: false,
    broadcastPaneIds: [],
    colRatio: 50,
    rowRatio: 50,
    dbTab: {
      runtimeId: "rt-2",
      dbId: "db-1",
      name: "Prod SQLite",
      engine: "sqlite",
      host: "",
      port: 0,
      username: "",
      database: "",
      filePath: "D:/demo.db",
      draftSlot: 2,
      state: "connected",
      namespaces: [],
    },
  };

  const snap = buildWorkspaceSnapshot([keptSlot2Tab]);
  assert.deepEqual(snap, [{ kind: "database", dbId: "db-1", draftSlot: 2 }]);
  assert.equal(saveWorkspaceSnapshot([keptSlot2Tab], true, storage), true);

  const loaded = loadWorkspaceSnapshot(storage);
  assert.deepEqual(loaded, [{ kind: "database", dbId: "db-1", draftSlot: 2 }]);

  // Restore uses preferredSlot = 2 so scope key resolves to db-1::slot:2
  const candidate = {
    dbId: "db-1",
    engine: "sqlite" as const,
    host: "",
    port: 0,
    username: "",
    database: "",
    filePath: "D:/demo.db",
  };
  const restoredSlot = allocateDbDraftSlot([], candidate, loaded[0]!.draftSlot);
  assert.equal(restoredSlot, 2);
  assert.equal(buildSqlDraftScopeKey({ ...candidate, draftSlot: restoredSlot }), "db-1::slot:2");

  // Duplicate snapshot entry with same slot 2 falls back to lowest unused slot (1)
  const secondSlot = allocateDbDraftSlot(
    [{ ...candidate, draftSlot: restoredSlot }],
    candidate,
    2
  );
  assert.equal(secondSlot, 1);

  // Legacy snapshot without draftSlot stays backward compatible (allocates slot 1)
  storage.setItem(WORKSPACE_SNAPSHOT_KEY, JSON.stringify([{ kind: "database", dbId: "db-1" }]));
  const legacy = loadWorkspaceSnapshot(storage);
  assert.equal(legacy[0]!.draftSlot, undefined);
  assert.equal(allocateDbDraftSlot([], candidate, legacy[0]!.draftSlot), 1);
});

test("#11: SFTP transfer completion refresh is suppressed while user directory navigation is in flight", () => {
  // User is viewing D:/A and started navigating to D:/B (localPathRef is still D:/A while D:/B loads)
  assert.equal(shouldRunLocalDeferredRefresh("D:/A", "D:/A", "D:/B"), false);
  // Once D:/B finishes and no navigation is pending, D:/A refresh is still rejected because active is D:/B
  assert.equal(shouldRunLocalDeferredRefresh("D:/A", "D:/B", null), false);
  // If user stayed in D:/A and no nav is in flight, refresh is allowed
  assert.equal(shouldRunLocalDeferredRefresh("D:/A", "D:/A", null), true);

  // Remote side: viewing /dirA, user initiated navigation to /dirB on same host
  assert.equal(
    shouldRunDeferredRefresh("conn-1", "/dirA", "conn-1", "/dirA", {
      connId: "conn-1",
      path: "/dirB",
    }),
    false
  );
  // Once settled on /dirB, upload completion for /dirA is rejected
  assert.equal(shouldRunDeferredRefresh("conn-1", "/dirA", "conn-1", "/dirB", null), false);
  // Still on /dirA with no navigation in flight -> refresh allowed
  assert.equal(shouldRunDeferredRefresh("conn-1", "/dirA", "conn-1", "/dirA", null), true);
});
