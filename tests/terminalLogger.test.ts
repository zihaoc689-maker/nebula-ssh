import test from "node:test";
import assert from "node:assert/strict";
import {
  clearTerminalLog,
  feedTerminalLog,
  stopTerminalRecording,
  startTerminalRecording,
} from "../src/lib/terminalLogger.ts";

test("concurrent recordings decode interleaved split UTF-8 multi-byte sequences independently", () => {
  const connA = "test-conn-a";
  const connB = "test-conn-b";
  clearTerminalLog(connA);
  clearTerminalLog(connB);

  startTerminalRecording(connA);
  startTerminalRecording(connB);

  // "中" = E4 B8 AD, "文" = E6 96 87, "🚀" = F0 9F 9A 80
  const zhong = new TextEncoder().encode("中");
  const wen = new TextEncoder().encode("文");
  const rocket = new TextEncoder().encode("🚀");

  // Interleave split chunks across connA and connB:
  // connA receives byte 0..1 of "中", then connB receives "文" + newline, then connA receives byte 2 of "中" + newline
  feedTerminalLog(connA, zhong.slice(0, 2));
  feedTerminalLog(connB, wen.slice(0, 1));
  feedTerminalLog(connA, zhong.slice(2));
  feedTerminalLog(connB, wen.slice(1));
  feedTerminalLog(connA, rocket.slice(0, 2));
  feedTerminalLog(connB, new TextEncoder().encode(" OK\n"));
  feedTerminalLog(connA, rocket.slice(2));
  feedTerminalLog(connA, new TextEncoder().encode("\n"));

  const logA = stopTerminalRecording(connA);
  const logB = stopTerminalRecording(connB);

  assert.ok(logA.includes("中🚀"), `Expected connA log to contain "中🚀", got:\n${logA}`);
  assert.ok(!logA.includes("\uFFFD"), `connA log must not contain replacement char:\n${logA}`);
  assert.ok(logB.includes("文 OK"), `Expected connB log to contain "文 OK", got:\n${logB}`);
  assert.ok(!logB.includes("\uFFFD"), `connB log must not contain replacement char:\n${logB}`);

  clearTerminalLog(connA);
  clearTerminalLog(connB);
});

test("stopTerminalRecording flushes trailing buffered UTF-8 bytes from the session decoder", () => {
  const conn = "test-conn-flush";
  clearTerminalLog(conn);
  startTerminalRecording(conn);

  // Feed valid ASCII + incomplete lead byte of a 3-byte UTF-8 char without newline
  feedTerminalLog(conn, new Uint8Array([0x68, 0x69, 0x20, 0xe4, 0xb8]));
  const log = stopTerminalRecording(conn);

  assert.ok(log.includes("hi \uFFFD"), `Expected flushed replacement character after "hi ", got:\n${log}`);
  clearTerminalLog(conn);
});
