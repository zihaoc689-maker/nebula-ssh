import test from "node:test";
import assert from "node:assert/strict";
import { resolveRightPanelRestore } from "../src/lib/rightPanelState.ts";

test("restores exact top+bottom panels active before collapsing", () => {
  const restored = resolveRightPanelRestore({
    topItems: ["sftp", "history", "connectionInfo"],
    bottomItems: ["monitor", "portForward"],
    lastTop: "connectionInfo",
    lastBottom: "portForward",
    defaultFallback: "sftp",
  });
  assert.deepEqual(restored, {
    activeTop: "connectionInfo",
    activeBottom: "portForward",
  });
});

test("restores only bottom panel when only bottom was open before collapse", () => {
  const restored = resolveRightPanelRestore({
    topItems: ["sftp", "history", "connectionInfo"],
    bottomItems: ["monitor", "portForward"],
    lastTop: null,
    lastBottom: "monitor",
    defaultFallback: "sftp",
  });
  assert.deepEqual(restored, {
    activeTop: null,
    activeBottom: "monitor",
  });
});

test("tracks moved panel if user dragged saved panel to the other zone while collapsed", () => {
  const restored = resolveRightPanelRestore({
    topItems: ["sftp", "connectionInfo"],
    bottomItems: ["history", "monitor", "portForward"],
    lastTop: "history",
    lastBottom: null,
    defaultFallback: "sftp",
  });
  assert.deepEqual(restored, {
    activeTop: null,
    activeBottom: "history",
  });
});

test("falls back to first rail item only when no previous state was saved", () => {
  const restored = resolveRightPanelRestore({
    topItems: ["dbSchema", "dbHistory"],
    bottomItems: ["dbInfo"],
    lastTop: null,
    lastBottom: null,
    defaultFallback: "dbSchema",
  });
  assert.deepEqual(restored, {
    activeTop: "dbSchema",
    activeBottom: null,
  });
});
