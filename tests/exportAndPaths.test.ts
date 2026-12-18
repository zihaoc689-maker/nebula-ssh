import test from "node:test";
import assert from "node:assert/strict";
import { buildJsonExportPayload, deduplicateColumnNames } from "../src/lib/exportUtils.ts";
import { joinLocalPath, parentLocalPath, parentRemotePath } from "../src/lib/sftpPaths.ts";

test("deduplicateColumnNames and buildJsonExportPayload never overwrite duplicate column names", () => {
  assert.deepEqual(deduplicateColumnNames(["id", "id"]), ["id", "id_2"]);
  assert.deepEqual(deduplicateColumnNames(["id", "id", "id_2"]), ["id", "id_3", "id_2"]);
  assert.deepEqual(deduplicateColumnNames(["", ""]), ["col_1", "col_2"]);

  // Passing null rawJson (as serialized from Rust Option::None) must NOT short-circuit to null
  const payload = buildJsonExportPayload(["id", "id"], [[10, 22]], null);
  assert.deepEqual(payload, [{ id: 10, id_2: 22 }]);

  // Non-null rawJson (e.g. Redis/MongoDB/ES native JSON) is preserved verbatim
  const nativeRaw = { ok: true, count: 3 };
  assert.deepEqual(buildJsonExportPayload(["raw"], [["ignored"]], nativeRaw), nativeRaw);
});

test("parentLocalPath navigates from top-level POSIX directories to / and handles Windows roots", () => {
  // POSIX paths (macOS / Linux)
  assert.equal(parentLocalPath("/home"), "/");
  assert.equal(parentLocalPath("/tmp"), "/");
  assert.equal(parentLocalPath("/home/"), "/");
  assert.equal(parentLocalPath("/"), "/");
  assert.equal(parentLocalPath("///"), "/");
  assert.equal(parentLocalPath("/home/alice/projects"), "/home/alice");
  assert.equal(parentLocalPath("/home/alice/projects/"), "/home/alice");

  // Windows paths
  assert.equal(parentLocalPath("C:\\Users\\Alice"), "C:\\Users");
  assert.equal(parentLocalPath("C:\\Users"), "C:\\");
  assert.equal(parentLocalPath("C:\\Users\\"), "C:\\");
  assert.equal(parentLocalPath("C:\\"), "C:\\");
  assert.equal(parentLocalPath("C:/Users"), "C:\\");

  // Remote POSIX paths & joinLocalPath
  assert.equal(parentRemotePath("/var"), "/");
  assert.equal(parentRemotePath("/"), "/");
  assert.equal(joinLocalPath("/", "home"), "/home");
  assert.equal(joinLocalPath("C:\\", "Users"), "C:\\Users");
});
