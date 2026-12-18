import test from "node:test";
import assert from "node:assert/strict";
import { createAsyncListenerBinding } from "../src/lib/sftpGuard.ts";
import {
  analyzeTransferBatchConflicts,
  isCaseInsensitiveLocalPath,
  resolveTransferBatchWithStrategy,
} from "../src/lib/sftpConflict.ts";
import {
  collectAppExitBlockers,
  flushAllRegisteredSqlDrafts,
  probeRemoteEditorDirtyState,
  registerRemoteEditorDirtyProbe,
  registerSqlDraftFlusher,
  unregisterRemoteEditorDirtyProbe,
  unregisterSqlDraftFlusher,
} from "../src/lib/appExitGuard.ts";
import type { WorkspaceTab } from "../src/types/index.ts";

const joinRemote = (dir: string, name: string) =>
  dir === "/" ? `/${name}` : `${dir.replace(/\/+$/, "")}/${name}`;
const joinWinLocal = (dir: string, name: string) =>
  `${dir.replace(/[\\/]+$/, "")}\\${name}`;

test("#3: async drag-drop listener binding immediately cleans up late-resolving old listener after directory/host change", async () => {
  const registeredListeners = new Set<string>();
  const uploadedTargets: string[] = [];

  // Simulate delayed registration in /old that resolves AFTER cleanup already ran
  const oldBinding = createAsyncListenerBinding();
  let resolveOldRegister!: (unlisten: () => void) => void;
  const oldRegisterPromise = new Promise<() => void>((r) => {
    resolveOldRegister = r;
  });
  void oldRegisterPromise.then((fn) => oldBinding.attach(fn));

  // User navigates to /new -> old effect cleans up BEFORE oldRegisterPromise resolves
  oldBinding.dispose();
  assert.equal(oldBinding.isDisposed(), true);

  // Register active listener for /new
  const newBinding = createAsyncListenerBinding();
  registeredListeners.add("new-listener");
  newBinding.attach(() => registeredListeners.delete("new-listener"));

  // Late registration for /old finally resolves -> MUST immediately invoke unlisten and stay unregistered
  registeredListeners.add("old-listener");
  resolveOldRegister(() => registeredListeners.delete("old-listener"));
  await oldRegisterPromise;

  assert.deepEqual(Array.from(registeredListeners), ["new-listener"]);
  // Simulate single drop event dispatched to registered listeners
  for (const listener of registeredListeners) {
    if (listener === "old-listener" && !oldBinding.isDisposed()) {
      uploadedTargets.push("/old/f.txt");
    }
    if (listener === "new-listener" && !newBinding.isDisposed()) {
      uploadedTargets.push("/new/f.txt");
    }
  }
  assert.deepEqual(uploadedTargets, ["/new/f.txt"]);
  newBinding.dispose();
  assert.equal(registeredListeners.size, 0);
});

test("#4: batch upload & Windows case-insensitive download detect in-batch and in-flight target collisions", () => {
  // Case A: Two local files from different folders both named doc.txt dropped into empty /target
  const uploadItems = [
    { item: "C:\\a\\doc.txt", name: "doc.txt", destPath: "/target/doc.txt" },
    { item: "C:\\b\\doc.txt", name: "doc.txt", destPath: "/target/doc.txt" },
  ];
  const uploadAnalysis = analyzeTransferBatchConflicts({
    items: uploadItems,
    destDir: "/target",
    existingNames: [],
    activeTransferTargetPaths: [],
    joinDest: joinRemote,
    caseInsensitive: false,
  });
  assert.equal(uploadAnalysis.hasConflicts, true);
  assert.equal(uploadAnalysis.batchDuplicates.length, 1);
  assert.equal(uploadAnalysis.batchDuplicates[0]!.index, 1);

  const renamedUpload = resolveTransferBatchWithStrategy({
    items: uploadItems,
    strategy: "rename",
    destDir: "/target",
    existingNames: [],
    activeTransferTargetPaths: [],
    joinDest: joinRemote,
    caseInsensitive: false,
  });
  assert.deepEqual(
    renamedUpload.map((x) => x.destPath),
    ["/target/doc.txt", "/target/doc (2).txt"]
  );

  const skippedUpload = resolveTransferBatchWithStrategy({
    items: uploadItems,
    strategy: "skip",
    destDir: "/target",
    existingNames: [],
    activeTransferTargetPaths: [],
    joinDest: joinRemote,
    caseInsensitive: false,
  });
  assert.deepEqual(
    skippedUpload.map((x) => x.item),
    ["C:\\a\\doc.txt"]
  );

  // Case B: Batch download report.txt and REPORT.txt into empty Windows directory D:\out
  assert.equal(isCaseInsensitiveLocalPath("D:\\out"), true);
  assert.equal(isCaseInsensitiveLocalPath("/tmp/out"), false);
  const dlItems = [
    { item: "/remote/report.txt", name: "report.txt", destPath: "D:\\out\\report.txt" },
    { item: "/remote/REPORT.txt", name: "REPORT.txt", destPath: "D:\\out\\REPORT.txt" },
  ];
  const dlAnalysis = analyzeTransferBatchConflicts({
    items: dlItems,
    destDir: "D:\\out",
    existingNames: [],
    activeTransferTargetPaths: [],
    joinDest: joinWinLocal,
    caseInsensitive: true,
  });
  assert.equal(dlAnalysis.hasConflicts, true);
  assert.equal(dlAnalysis.batchDuplicates.length, 1);

  const renamedDl = resolveTransferBatchWithStrategy({
    items: dlItems,
    strategy: "rename",
    destDir: "D:\\out",
    existingNames: [],
    activeTransferTargetPaths: [],
    joinDest: joinWinLocal,
    caseInsensitive: true,
  });
  assert.deepEqual(
    renamedDl.map((x) => x.destPath),
    ["D:\\out\\report.txt", "D:\\out\\REPORT (2).txt"]
  );

  // Case C: Active in-flight transfer already writing to /target/doc.txt
  const inFlightAnalysis = analyzeTransferBatchConflicts({
    items: [uploadItems[0]!],
    destDir: "/target",
    existingNames: [],
    activeTransferTargetPaths: ["/target/doc.txt"],
    joinDest: joinRemote,
    caseInsensitive: false,
  });
  assert.equal(inFlightAnalysis.hasConflicts, true);
  assert.equal(inFlightAnalysis.inFlightConflicts.length, 1);
});

test("#5: unified app-exit guard collects dirty grid edits, active manual tx, dirty remote editor, and flushes SQL drafts", () => {
  const dbTab: WorkspaceTab = {
    id: "tab-db-1",
    kind: "database",
    title: "Local SQLite",
    panes: [],
    splitDirection: "vertical",
    activePaneId: "",
    broadcastEnabled: false,
    broadcastPaneIds: [],
    colRatio: 50,
    rowRatio: 50,
    dbTab: {
      runtimeId: "rt-1",
      dbId: "db-1",
      name: "Local SQLite",
      engine: "sqlite",
      host: "",
      port: 0,
      username: "",
      database: "",
      state: "connected",
      namespaces: [],
      txActive: true,
    },
  };

  // Clean case (no tx, no dirty edits, no dirty editor)
  const cleanRes = collectAppExitBlockers({
    tabs: [{ ...dbTab, dbTab: { ...dbTab.dbTab!, txActive: false } }],
    getDbGuard: () => undefined,
    remoteEditorState: null,
  });
  assert.equal(cleanRes.hasBlockers, false);

  // Dirty case: grid edits + active manual tx + dirty remote editor
  const probe = () => ({
    dirty: true,
    saving: false,
    fileName: "nginx.conf",
    remotePath: "/etc/nginx/nginx.conf",
  });
  registerRemoteEditorDirtyProbe(probe);
  const blockers = collectAppExitBlockers({
    tabs: [dbTab],
    getDbGuard: (id) =>
      id === "tab-db-1"
        ? {
            getPendingSummary: () => ({
              count: 2,
              tableName: "users",
              editedCount: 1,
              insertedCount: 1,
              deletedCount: 0,
              statements: [],
            }),
            commitPending: async () => true,
            discardPending: () => {},
          }
        : undefined,
    remoteEditorState: probeRemoteEditorDirtyState(),
  });
  assert.equal(blockers.hasBlockers, true);
  assert.equal(blockers.dirtyGridTabs.length, 1);
  assert.equal(blockers.activeTxTabs.length, 1);
  assert.equal(blockers.dirtyRemoteEditor?.fileName, "nginx.conf");
  assert.equal(blockers.summaryLines.length, 3);
  unregisterRemoteEditorDirtyProbe(probe);

  // SQL draft flushers are invoked on exit
  let flushed = 0;
  const flusher = () => {
    flushed += 1;
  };
  registerSqlDraftFlusher(flusher);
  flushAllRegisteredSqlDrafts();
  assert.equal(flushed, 1);
  unregisterSqlDraftFlusher(flusher);
});
