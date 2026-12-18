import test from "node:test";
import assert from "node:assert/strict";
import {
  buildGridCopyPayload,
  buildGridPasteDrafts,
  computeVisibleColumnEntries,
  parseClipboardTsv,
  resolveInternalPasteMatrix,
} from "../src/lib/gridClipboard.ts";
import {
  buildGridSavePlan,
  decodeGridDraftValue,
  encodeGridLiteral,
  GRID_NULL_SENTINEL,
} from "../src/lib/gridMutation.ts";
import { mergeEditingCellIntoEditedCells } from "../src/lib/gridCommitCoordinator.ts";
import {
  analyzeTransferBatchConflicts,
  resolveTransferBatchWithStrategy,
} from "../src/lib/sftpConflict.ts";
import {
  canStartLocalDownload,
  shouldRunDeferredRefresh,
} from "../src/lib/sftpGuard.ts";
import { joinLocalPath, joinRemotePath } from "../src/lib/sftpPaths.ts";
import type { DbColumnInfo } from "../src/types/index.ts";

test("#7 Grid paste defaults to positional mapping even when first row resembles column names", () => {
  const columns = ["id", "name", "role"];
  const visible = computeVisibleColumnEntries(columns, [], []);
  const matrix = [
    ["1", "name", "role"],
    ["2", "alice", "admin"],
  ];

  // Default (treatFirstRowAsHeader = false): BOTH rows are pasted positionally; Row 1 is NOT swallowed!
  const positional = buildGridPasteDrafts({
    matrix,
    allColumns: columns,
    visibleColEntries: visible,
    selectedOrigColIdx: 0,
  });
  assert.equal(positional.error, null);
  assert.equal(positional.drafts.length, 2);
  assert.deepEqual(positional.drafts[0], { id: "1", name: "name", role: "role" });
  assert.deepEqual(positional.drafts[1], { id: "2", name: "alice", role: "admin" });

  // Explicit opt-in (treatFirstRowAsHeader = true): reports unmatched header clearly
  const headerPlan = buildGridPasteDrafts({
    matrix: [
      ["role", "name", "unknown_col"],
      ["admin", "Bob", "ignored"],
    ],
    allColumns: columns,
    visibleColEntries: visible,
    selectedOrigColIdx: 0,
    treatFirstRowAsHeader: true,
  });
  assert.equal(headerPlan.error, null);
  assert.deepEqual(headerPlan.unmatchedHeaders, ["unknown_col"]);
  assert.deepEqual(headerPlan.drafts, [{ role: "admin", name: "Bob" }]);

  // Duplicate headers in explicit header mode are blocked
  const dupHeaderPlan = buildGridPasteDrafts({
    matrix: [
      ["name", "NAME"],
      ["a", "b"],
    ],
    allColumns: columns,
    visibleColEntries: visible,
    selectedOrigColIdx: 0,
    treatFirstRowAsHeader: true,
  });
  assert.ok(dupHeaderPlan.error);
  assert.deepEqual(dupHeaderPlan.duplicateHeaders, ["name"]);
});

test("#8 lossless Grid copy-paste and inline edits distinguish DEFAULT, NULL, '', '  ', and literal 'NULL'", () => {
  const columns = ["id", "a_null", "b_empty", "c_spaces", "d_literal_null", "e_default"];
  const visible = computeVisibleColumnEntries(columns, [], []);
  const schema: DbColumnInfo[] = columns.map((name, idx) => ({
    name,
    dataType: idx === 0 ? "INTEGER" : "TEXT",
    nullable: true,
    keyKind: idx === 0 ? "PRI" : null,
  }));

  // Copy first 5 columns of a row containing NULL, "", "  ", and literal "NULL" (leave 6th column e_default unselected)
  const payload = buildGridCopyPayload({
    columns,
    displayedRows: [[10, null, "", "  ", "NULL", "guest"]],
    normSel: { minR: 0, maxR: 0, minC: 0, maxC: 4 },
    visibleColEntries: visible,
  });
  assert.ok(payload);

  const typedMatrix = resolveInternalPasteMatrix(payload!.tsv, payload, payload!.html);
  assert.ok(typedMatrix);

  const pastePlan = buildGridPasteDrafts({
    matrix: [],
    typedMatrix,
    allColumns: columns,
    visibleColEntries: visible,
    selectedOrigColIdx: 0,
  });
  assert.equal(pastePlan.error, null);
  assert.equal(pastePlan.drafts.length, 1);

  const draft = pastePlan.drafts[0]!;
  assert.equal(draft.id, "10");
  assert.equal(draft.a_null, GRID_NULL_SENTINEL);
  assert.equal(draft.b_empty, "");
  assert.equal(draft.c_spaces, "  ");
  assert.equal(draft.d_literal_null, encodeGridLiteral("NULL"));
  assert.equal("e_default" in draft, false); // Omitted so DB DEFAULT applies!

  const savePlan = buildGridSavePlan({
    engine: "sqlite",
    namespace: "main",
    tableName: "t",
    columns,
    rows: [],
    columnsSchema: schema,
    candidateKeySets: [["id"]],
    editedCells: {},
    insertedRows: pastePlan.drafts,
    deletedRowIdxs: [],
  });

  assert.deepEqual(savePlan.statements, [
    `INSERT INTO "t" ("id", "a_null", "b_empty", "c_spaces", "d_literal_null") VALUES (10, NULL, '', '  ', 'NULL');`,
  ]);

  // External TSV paste preserves literal "NULL", "", and "  " without dropping to DEFAULT
  const extMatrix = parseClipboardTsv("11\t\t  \tNULL");
  const extPlan = buildGridPasteDrafts({
    matrix: extMatrix,
    allColumns: columns,
    visibleColEntries: visible,
    selectedOrigColIdx: 0,
  });
  const extSql = buildGridSavePlan({
    engine: "sqlite",
    namespace: "main",
    tableName: "t",
    columns,
    rows: [],
    columnsSchema: schema,
    candidateKeySets: [["id"]],
    editedCells: {},
    insertedRows: extPlan.drafts,
    deletedRowIdxs: [],
  });
  assert.deepEqual(extSql.statements, [
    `INSERT INTO "t" ("id", "a_null", "b_empty", "c_spaces") VALUES (11, '', '  ', 'NULL');`,
  ]);

  // Inline editing: changing NULL -> literal "NULL" and non-null -> SQL NULL work unambiguously
  const rows: unknown[][] = [[1, null, "hello"]];
  const editedLiteralNull = mergeEditingCellIntoEditedCells(
    {},
    { rowOrigIdx: 0, colIdx: 1, value: "NULL", isNull: false },
    rows
  );
  assert.equal(editedLiteralNull["0:1"], encodeGridLiteral("NULL"));
  assert.deepEqual(decodeGridDraftValue(editedLiteralNull["0:1"]!), { isNull: false, text: "NULL" });

  const editedToSqlNull = mergeEditingCellIntoEditedCells(
    editedLiteralNull,
    { rowOrigIdx: 0, colIdx: 2, value: "", isNull: true },
    rows
  );
  assert.equal(editedToSqlNull["0:2"], GRID_NULL_SENTINEL);
  assert.deepEqual(decodeGridDraftValue(editedToSqlNull["0:2"]!), { isNull: true, text: "" });
});

test("#4 SFTP conflict analyzer flags file-vs-directory collisions as hard type_mismatch and never overwrites directories", () => {
  const analysis = analyzeTransferBatchConflicts({
    items: [
      { item: { id: 1 }, name: "photos", destPath: "D:\\dl\\photos", isDir: false },
      { item: { id: 2 }, name: "notes.txt", destPath: "D:\\dl\\notes.txt", isDir: false },
    ],
    destDir: "D:\\dl",
    existingEntries: [
      { name: "photos", isDir: true },
      { name: "notes.txt", isDir: false },
    ],
    activeTransferTargetPaths: [],
    joinDest: joinLocalPath,
    caseInsensitive: true,
  });

  assert.equal(analysis.hasConflicts, true);
  assert.equal(analysis.typeMismatches.length, 1);
  assert.equal(analysis.typeMismatches[0]?.name, "photos");
  assert.equal(analysis.existingConflicts.length, 1);
  assert.equal(analysis.existingConflicts[0]?.name, "notes.txt");

  // Even under strategy="overwrite", file-vs-directory type mismatch is NEVER overwritten — safely auto-renamed
  const resolvedOverwrite = resolveTransferBatchWithStrategy({
    items: [
      { item: { id: 1 }, name: "photos", destPath: "D:\\dl\\photos", isDir: false },
      { item: { id: 2 }, name: "notes.txt", destPath: "D:\\dl\\notes.txt", isDir: false },
    ],
    strategy: "overwrite",
    destDir: "D:\\dl",
    existingEntries: [
      { name: "photos", isDir: true },
      { name: "notes.txt", isDir: false },
    ],
    activeTransferTargetPaths: [],
    joinDest: joinLocalPath,
    caseInsensitive: true,
  });
  assert.equal(resolvedOverwrite[0]?.name, "photos (2)");
  assert.equal(resolvedOverwrite[1]?.name, "notes.txt");

  // Remote file-vs-dir conflict works identically
  const remoteAnalysis = analyzeTransferBatchConflicts({
    items: [{ item: "local.bin", name: "app", destPath: "/srv/app", isDir: false }],
    destDir: "/srv",
    existingEntries: [{ name: "app", isDir: true }],
    activeTransferTargetPaths: [],
    joinDest: joinRemotePath,
    caseInsensitive: false,
  });
  assert.equal(remoteAnalysis.typeMismatches.length, 1);
});

test("#12 SFTP download guard blocks downloads while local dir is loading, failed, or empty", () => {
  assert.equal(
    canStartLocalDownload({ localPath: "", loadingLocal: true, localLoadError: null }).ok,
    false
  );
  assert.equal(
    canStartLocalDownload({ localPath: "", loadingLocal: false, localLoadError: null }).ok,
    false
  );
  assert.equal(
    canStartLocalDownload({
      localPath: "D:\\dl",
      loadingLocal: false,
      localLoadError: "Access denied",
    }).ok,
    false
  );
  assert.equal(
    canStartLocalDownload({
      localPath: "D:\\dl",
      loadingLocal: false,
      localLoadError: null,
      pendingLocalNavPath: "D:\\other",
    }).ok,
    false
  );
  assert.equal(
    canStartLocalDownload({
      localPath: "D:\\dl",
      loadingLocal: false,
      localLoadError: null,
      pendingLocalNavPath: null,
    }).ok,
    true
  );
});

test("#13 SFTP dir upload and remote op refresh is suppressed while explicit remote navigation is in flight", () => {
  // User started folder upload in /A, then clicked /B (pendingRemoteNav is in flight while remotePathRef is still /A)
  assert.equal(
    shouldRunDeferredRefresh("conn-1", "/A", "conn-1", "/A", { connId: "conn-1", path: "/B" }),
    false
  );
  // Once /B finishes loading, remotePathRef is /B -> refresh for /A is still suppressed
  assert.equal(shouldRunDeferredRefresh("conn-1", "/A", "conn-1", "/B", null), false);
  // Only runs when still on conn-1 at /A with no navigation in flight
  assert.equal(shouldRunDeferredRefresh("conn-1", "/A", "conn-1", "/A", null), true);
});
