import test from "node:test";
import assert from "node:assert/strict";
import { shouldCloseConfirmDialog } from "../src/lib/confirmDialogGuard.ts";
import { buildQuickSshTarget } from "../src/lib/quickSshReconnect.ts";
import { computeBroadcastPostSendState } from "../src/lib/reconnectSync.ts";
import {
  formatQuickSshTarget,
  formatQuickSshTitle,
  parseQuickSshTarget,
} from "../src/lib/sshTargetParser.ts";

test("R10 #9: ConfirmModal identity guard does not close a replacement conflict dialog", () => {
  const outerDialog = { title: "外层确认" };
  const innerConflictDialog = { title: "文件夹下载重名冲突" };

  assert.equal(shouldCloseConfirmDialog(outerDialog, outerDialog), true);
  assert.equal(shouldCloseConfirmDialog(innerConflictDialog, outerDialog), false);
  assert.equal(shouldCloseConfirmDialog(null, outerDialog), false);
});

test("R10 #11: Retrying an older failed broadcast command never wipes a newly typed command", () => {
  const okResult = {
    sentCount: 1,
    succeededPaneIds: ["p2"],
    failedPanes: [],
    skippedPanes: [],
    skippedDisconnectedCount: 0,
  };

  // User failed "echo test", then typed "echo next" into the input box, then clicked retry on "echo test":
  // Even though inputVersion didn't change during the retry click, currentInput !== sentCommand!
  const retryWithNewDraft = computeBroadcastPostSendState({
    result: okResult,
    sentInputVersion: 5,
    currentInputVersion: 5,
    sentTabId: "tab-1",
    currentTabId: "tab-1",
    sentCommand: "echo test",
    currentInput: "echo next",
    isRetry: true,
  });
  assert.equal(retryWithNewDraft.shouldClearInput, false);
  assert.equal(retryWithNewDraft.unsentTargets.length, 0);

  // User kept "echo test" in the input box and retried it without editing -> clears cleanly on success
  const retrySameDraft = computeBroadcastPostSendState({
    result: okResult,
    sentInputVersion: 5,
    currentInputVersion: 5,
    sentTabId: "tab-1",
    currentTabId: "tab-1",
    sentCommand: "echo test",
    currentInput: "echo test",
    isRetry: true,
  });
  assert.equal(retrySameDraft.shouldClearInput, true);

  // User edited input while retry was still in flight -> never clears
  const editedInFlight = computeBroadcastPostSendState({
    result: okResult,
    sentInputVersion: 5,
    currentInputVersion: 6,
    sentTabId: "tab-1",
    currentTabId: "tab-1",
    sentCommand: "echo test",
    currentInput: "echo test",
    isRetry: true,
  });
  assert.equal(editedInFlight.shouldClearInput, false);
});

test("R10 #12: parseQuickSshTarget handles omitted username and IPv6 consistently with Rust backend", () => {
  // Omitted username MUST remain null (never fabricated as "root")
  const noUser = parseQuickSshTarget("demo.example");
  assert.deepEqual(noUser, { host: "demo.example", port: 22, username: null });
  assert.equal(formatQuickSshTitle(noUser.username, noUser.host, noUser.port), "demo.example:22");

  // Bracketed IPv6 without explicit port -> unbracketed host + port 22
  const ipv6DefaultPort = parseQuickSshTarget("alice@[2001:db8::1]");
  assert.deepEqual(ipv6DefaultPort, { host: "2001:db8::1", port: 22, username: "alice" });
  assert.equal(
    formatQuickSshTarget(ipv6DefaultPort.username, ipv6DefaultPort.host, ipv6DefaultPort.port),
    "alice@[2001:db8::1]:22"
  );

  // Bracketed IPv6 with explicit port
  const ipv6CustomPort = parseQuickSshTarget("alice@[2001:db8::1]:2222");
  assert.deepEqual(ipv6CustomPort, { host: "2001:db8::1", port: 2222, username: "alice" });

  // Bare IPv6 without brackets must NOT treat trailing `:1` as port 1
  const bareIpv6 = parseQuickSshTarget("2001:db8::1");
  assert.deepEqual(bareIpv6, { host: "2001:db8::1", port: 22, username: null });

  // ssh:// prefix
  const sshUri = parseQuickSshTarget("ssh://ops@10.0.0.5:2200");
  assert.deepEqual(sshUri, { host: "10.0.0.5", port: 2200, username: "ops" });

  // Invalid port rejected
  assert.equal(parseQuickSshTarget("alice@[2001:db8::1]:notaport"), null);
  assert.equal(parseQuickSshTarget("alice@example.com:0"), null);

  // buildQuickSshTarget brackets IPv6 and preserves empty username without injecting "root"
  assert.equal(
    buildQuickSshTarget({ username: "alice", host: "2001:db8::1", port: 2222 }),
    "alice@[2001:db8::1]:2222"
  );
  assert.equal(
    buildQuickSshTarget({ username: "", host: "demo.example", port: 22 }),
    "demo.example:22"
  );
});
