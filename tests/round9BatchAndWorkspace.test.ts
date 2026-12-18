import test from "node:test";
import assert from "node:assert/strict";
import {
  formatBatchExecReportMarkdown,
  formatTruncationNotice,
  resolveBatchResultStatus,
  type BatchExecRunSnapshot,
} from "../src/lib/batchExecReport.ts";
import { createKeyedAsyncQueue } from "../src/lib/dbTabGuards.ts";
import { computeBroadcastPostSendState } from "../src/lib/reconnectSync.ts";
import {
  buildWorkspaceSnapshot,
  MAX_WORKSPACE_SNAPSHOT_TABS,
  planWorkspaceRestoreTabs,
} from "../src/lib/workspaceSnapshot.ts";
import type { BatchExecResult, WorkspaceTab } from "../src/types/index.ts";

test("#7 & #8 batch exec report binds immutable run snapshot, unknown status, signal, and truncation notices", () => {
  const truncatedResult: BatchExecResult = {
    sessionId: "s1",
    sessionName: "Web 1",
    host: "ops@new.example:22",
    ok: true,
    status: "ok",
    exitCode: 0,
    stdout: "first-output",
    stderr: "",
    stdoutTruncated: true,
    stderrTruncated: false,
    stdoutDroppedBytes: 131072,
    stderrDroppedBytes: 0,
    durationMs: 42,
  };
  const unknownResult: BatchExecResult = {
    sessionId: "s2",
    sessionName: "Web 2",
    host: "ops@web2.example:22",
    ok: false,
    status: "unknown",
    exitCode: null,
    stdout: "",
    stderr: "",
    durationMs: 15,
    error: "通道提前关闭，未收到远端退出码（结果未知）",
  };
  const signalResult: BatchExecResult = {
    sessionId: "s3",
    sessionName: "Web 3",
    host: "ops@web3.example:22",
    ok: false,
    status: "failed",
    exitCode: null,
    exitSignal: "KILL",
    stdout: "",
    stderr: "",
    durationMs: 12,
    error: "远端进程被信号终止（signal: KILL）",
  };

  assert.equal(resolveBatchResultStatus(truncatedResult), "ok");
  assert.equal(resolveBatchResultStatus(unknownResult), "unknown");
  assert.equal(resolveBatchResultStatus(signalResult), "failed");
  assert.match(formatTruncationNotice(truncatedResult) ?? "", /131072/);

  const snapshot: BatchExecRunSnapshot = {
    command: "echo first",
    targetSessionIds: ["s1", "s2", "s3"],
    targetLabels: ["Web 1 (ops@new.example:22)", "Web 2", "Web 3"],
    timeoutSecs: 30,
    startedAt: "2026-12-18T10:00:00.000Z",
    finishedAt: "2026-12-18T10:00:01.000Z",
    results: [truncatedResult, unknownResult, signalResult],
  };

  // Report strictly reflects snapshot.command ("echo first") and snapshot timestamps, even if input later changes
  const md = formatBatchExecReportMarkdown(snapshot);
  assert.match(md, /Started At\*\*: 2026-12-18T10:00:00\.000Z/);
  assert.match(md, /Finished At\*\*: 2026-12-18T10:00:01\.000Z/);
  assert.match(md, /Command\*\*: `echo first`/);
  assert.match(md, /Truncated 1/);
  assert.match(md, /Unknown 1/);
  assert.match(md, /Status: \*\*UNKNOWN\*\*/);
  assert.match(md, /Signal: `KILL`/);
  assert.match(md, /131072/);
});

test("#9 KeyedAsyncQueue serializes concurrent reconnect and close on the same DB tab without leaking connections", async () => {
  const queue = createKeyedAsyncQueue();
  const activeConns = new Set<string>(["rt-old"]);
  let tabAlive = true;
  let currentRuntimeId = "rt-old";
  let pendingEdits = 0;
  let promptedOnClose = false;

  // Scenario A: Reconnect starts, close starts immediately after; close waits for reconnect's swap and disconnects the NEW runtimeId
  const reconnectOp = queue.run("tab-1", async () => {
    await new Promise((r) => setTimeout(r, 20));
    if (!tabAlive) return;
    activeConns.delete(currentRuntimeId);
    currentRuntimeId = "rt-new";
    activeConns.add(currentRuntimeId);
  });

  const closeOp = queue.run("tab-1", async () => {
    if (!tabAlive) return;
    tabAlive = false;
    activeConns.delete(currentRuntimeId);
  });

  await Promise.all([reconnectOp, closeOp]);
  assert.equal(tabAlive, false);
  assert.equal(activeConns.size, 0);

  // Scenario B: New edit appears while dbTxStatus is awaiting; re-reading dirty count after await prompts user
  tabAlive = true;
  const closeWithLateEdit = queue.run("tab-2", async () => {
    await new Promise((r) => setTimeout(r, 15));
    if (pendingEdits > 0) {
      promptedOnClose = true;
      return;
    }
    tabAlive = false;
  });
  pendingEdits = 1;
  await closeWithLateEdit;
  assert.equal(promptedOnClose, true);
  assert.equal(tabAlive, true);
});

test("#10 & #11 broadcast post-send preserves input on offline skips, retries only unsent panes, and never wipes newer typed command", () => {
  // #10a: A online (succeeded), B offline (skipped) -> keep input and expose ONLY B for retry
  const partialSkip = computeBroadcastPostSendState({
    result: {
      sentCount: 1,
      succeededPaneIds: ["pA"],
      failedPanes: [],
      skippedPanes: [{ paneId: "pB", title: "Host B" }],
      skippedDisconnectedCount: 1,
    },
    sentInputVersion: 1,
    currentInputVersion: 1,
    sentTabId: "tab-1",
    currentTabId: "tab-1",
  });
  assert.equal(partialSkip.shouldClearInput, false);
  assert.deepEqual(
    partialSkip.unsentTargets.map((u) => u.paneId),
    ["pB"]
  );

  // #10b: Confirmed dangerous command partially failed on B -> retry targets ONLY B
  const partialFail = computeBroadcastPostSendState({
    result: {
      sentCount: 1,
      succeededPaneIds: ["pA"],
      failedPanes: [{ paneId: "pB", title: "Host B", error: "broken pipe" }],
      skippedPanes: [],
      skippedDisconnectedCount: 0,
    },
    sentInputVersion: 2,
    currentInputVersion: 2,
    sentTabId: "tab-1",
    currentTabId: "tab-1",
  });
  assert.equal(partialFail.shouldClearInput, false);
  assert.deepEqual(
    partialFail.unsentTargets.map((u) => u.paneId),
    ["pB"]
  );

  // #11: User typed "echo next" (version incremented to 4) while version 3 was in flight -> do NOT clear input!
  const newerInput = computeBroadcastPostSendState({
    result: {
      sentCount: 2,
      succeededPaneIds: ["pA", "pB"],
      failedPanes: [],
      skippedPanes: [],
      skippedDisconnectedCount: 0,
    },
    sentInputVersion: 3,
    currentInputVersion: 4,
    sentTabId: "tab-1",
    currentTabId: "tab-1",
  });
  assert.equal(newerInput.shouldClearInput, false);
  assert.deepEqual(newerInput.unsentTargets, []);

  // All succeeded and user did not touch input -> clear cleanly
  const cleanClear = computeBroadcastPostSendState({
    result: {
      sentCount: 2,
      succeededPaneIds: ["pA", "pB"],
      failedPanes: [],
      skippedPanes: [],
      skippedDisconnectedCount: 0,
    },
    sentInputVersion: 5,
    currentInputVersion: 5,
    sentTabId: "tab-1",
    currentTabId: "tab-1",
  });
  assert.equal(cleanClear.shouldClearInput, true);
});

test("#12 restoring 12 tabs with a split tab preserves exact grouping and never drops trailing tab s11 across repeated restarts", () => {
  const makeSshPane = (sessionId: string) => ({
    id: `pane-${sessionId}`,
    connectionId: `conn-${sessionId}`,
    sessionId,
    title: sessionId,
    host: "10.0.0.1",
    port: 22,
    username: "root",
    authMethod: "password" as const,
    proxyJumps: [],
    state: "connected" as const,
  });

  // Tab 0 has 2 split panes (s0a, s0b), tabs 1..11 have s1..s11 -> total 12 tabs, 13 sessions
  const initialTabs: WorkspaceTab[] = [
    {
      id: "tab-0",
      kind: "ssh",
      title: "s0a",
      splitDirection: "horizontal",
      activePaneId: "pane-s0a",
      broadcastEnabled: false,
      broadcastPaneIds: ["pane-s0a", "pane-s0b"],
      panes: [makeSshPane("s0a"), makeSshPane("s0b")],
    },
    ...Array.from({ length: 11 }, (_, idx) => {
      const sid = `s${idx + 1}`;
      return {
        id: `tab-${idx + 1}`,
        kind: "ssh" as const,
        title: sid,
        splitDirection: "vertical" as const,
        activePaneId: `pane-${sid}`,
        broadcastEnabled: false,
        broadcastPaneIds: [`pane-${sid}`],
        panes: [makeSshPane(sid)],
      };
    }),
  ];

  const availableSessions = new Set([
    "s0a",
    "s0b",
    ...Array.from({ length: 11 }, (_, idx) => `s${idx + 1}`),
  ]);
  const emptyDbs = new Set<string>();

  // Simulate TWO consecutive save -> restore cycles
  let tabs = initialTabs;
  for (let cycle = 0; cycle < 2; cycle++) {
    const snap = buildWorkspaceSnapshot(tabs);
    assert.equal(snap.length, MAX_WORKSPACE_SNAPSHOT_TABS);

    const plan = planWorkspaceRestoreTabs(snap, availableSessions, emptyDbs);
    assert.equal(plan.length, MAX_WORKSPACE_SNAPSHOT_TABS);
    assert.equal(plan[0]?.kind, "terminal");
    if (plan[0]?.kind === "terminal") {
      assert.equal(plan[0].splitDirection, "horizontal");
      assert.deepEqual(
        plan[0].panes.map((p) => p.sessionId),
        ["s0a", "s0b"]
      );
    }
    const last = plan[11];
    assert.equal(last?.kind, "terminal");
    if (last?.kind === "terminal") {
      assert.deepEqual(
        last.panes.map((p) => p.sessionId),
        ["s11"]
      );
    }

    // Reconstruct restored tabs for next cycle
    tabs = plan.map((item, i) => {
      if (item.kind !== "terminal") throw new Error("unexpected");
      const restoredPanes = item.panes.map((p) => makeSshPane(p.sessionId!));
      return {
        id: `restored-${cycle}-${i}`,
        kind: "ssh",
        title: restoredPanes[0]!.title,
        splitDirection: item.splitDirection,
        activePaneId: restoredPanes[0]!.id,
        broadcastEnabled: false,
        broadcastPaneIds: restoredPanes.map((p) => p.id),
        panes: restoredPanes,
      };
    });
  }
});
