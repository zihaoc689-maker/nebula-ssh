import test from "node:test";
import assert from "node:assert/strict";
import {
  isLivePanePresent,
  removePaneFromTabsSafely,
  shouldCloseWholeTabForPaneClose,
} from "../src/lib/paneLifecycle.ts";
import { resolvePaneReconnectPlan } from "../src/lib/quickSshReconnect.ts";
import type { TerminalPaneModel, WorkspaceTab } from "../src/types/index.ts";

function makePane(id: string, connId: string, overrides?: Partial<TerminalPaneModel>): TerminalPaneModel {
  return {
    id,
    connectionId: connId,
    sessionId: null,
    title: id,
    host: "10.0.0.1",
    port: 22,
    username: "root",
    authMethod: "password",
    proxyJumps: [],
    state: "connected",
    searchOpen: false,
    ...overrides,
  };
}

function makeTab(id: string, panes: TerminalPaneModel[]): WorkspaceTab {
  return {
    id,
    title: id,
    panes,
    splitDirection: "vertical",
    activePaneId: panes[0]?.id ?? "",
    broadcastEnabled: false,
    broadcastPaneIds: panes.map((p) => p.id),
    colRatio: 50,
    rowRatio: 50,
  };
}

test("#10: rapidly closing the last two panes in a split tab closes cleanly without empty-array crash", () => {
  const p1 = makePane("p1", "c1");
  const p2 = makePane("p2", "c2");
  const tab = makeTab("t1", [p1, p2]);
  const otherTab = makeTab("t0", [makePane("p0", "c0")]);

  // First pane close starts: p2 is still live -> do not close whole tab yet
  assert.equal(shouldCloseWholeTabForPaneClose(tab, "p1"), false);

  // Pane 1 is marked closing; immediately user clicks close on Pane 2 -> 0 live panes left -> close whole tab!
  const tabWithP1Closing: WorkspaceTab = {
    ...tab,
    panes: [{ ...p1, closing: true }, p2],
  };
  assert.equal(shouldCloseWholeTabForPaneClose(tabWithP1Closing, "p2"), true);

  // Even if both closePane calls reach final state update concurrently, removing p1 then p2 never throws
  const step1 = removePaneFromTabsSafely([otherTab, tabWithP1Closing], "t1", "t1", "p1");
  assert.equal(step1.tabs.length, 2);
  assert.equal(step1.tabs[1]!.panes.length, 1);

  const step2 = removePaneFromTabsSafely(step1.tabs, step1.activeTabId, "t1", "p2");
  assert.equal(step2.tabs.length, 1);
  assert.equal(step2.tabs[0]!.id, "t0");
  assert.equal(step2.activeTabId, "t0");
});

test("#11: post-reconnect liveness check detects closed tabs and preserves panes detached to another tab", () => {
  const localPane = makePane("p-local", "c-local", { isLocal: true });
  const savedPane = makePane("p-ssh", "c-ssh", { sessionId: "sess-1" });
  const tab = makeTab("t1", [localPane, savedPane]);

  assert.equal(isLivePanePresent([tab], "p-local", "c-local"), true);
  assert.equal(isLivePanePresent([tab], "p-ssh", "c-ssh"), true);

  // Tab marked closing while reconnect is in flight -> both panes are no longer live -> late sessions must be released
  const closingTab: WorkspaceTab = { ...tab, closing: true };
  assert.equal(isLivePanePresent([closingTab], "p-local", "c-local"), false);
  assert.equal(isLivePanePresent([closingTab], "p-ssh", "c-ssh"), false);

  // Detached pane moved to another tab during reconnect -> remains live and must NOT be killed
  const detachedTab = makeTab("t2", [savedPane]);
  assert.equal(isLivePanePresent([closingTab, detachedTab], "p-ssh", "c-ssh"), true);
});

test("#13: splitting a password-authenticated quick SSH pane requires password re-auth instead of empty password", () => {
  const quickPwPane = makePane("p-quick", "c-quick", {
    sessionId: null,
    isLocal: false,
    authMethod: "password",
    username: "ops",
    host: "10.0.0.9",
    port: 2222,
  });

  const plan = resolvePaneReconnectPlan(quickPwPane, {
    target: "ops@10.0.0.9:2222",
    authMethod: "password",
  });
  assert.equal(plan.kind, "quick_needs_password");
  assert.equal(plan.target, "ops@10.0.0.9:2222");

  // Agent-based quick SSH split can connect directly without password prompt
  const quickAgentPane = makePane("p-agent", "c-agent", {
    sessionId: null,
    isLocal: false,
    authMethod: "agent",
    username: "ops",
    host: "10.0.0.9",
    port: 22,
  });
  const agentPlan = resolvePaneReconnectPlan(quickAgentPane, {
    target: "ops@10.0.0.9:22",
    authMethod: "agent",
  });
  assert.equal(agentPlan.kind, "quick_direct");
});
