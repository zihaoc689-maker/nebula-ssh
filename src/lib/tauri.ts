import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen as tauriListen, type UnlistenFn } from "@tauri-apps/api/event";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import type {
  AppLockStatus,
  AppSettings,
  BatchExecResult,
  ConnectionInfo,
  ConnectionStateEvent,
  DbColumnInfo,
  DbConnectResponse,
  DbConnection,
  DbErDiagram,
  DbGroup,
  DbKeyMatchPair,
  DbLocateRowResult,
  DbNamespace,
  DbObjectItem,
  DbQueryResult,
  DbRoutineItem,
  DbSearchHit,
  DbSecretInput,
  DbTableMetadata,
  DbTestResult,
  DirDownloadConflictReport,
  DirListingResponse,
  EncryptedBackupSummary,
  HistoryEntry,
  HostKeyPromptEvent,
  KnownHostEntry,
  LocalShellInfo,
  MongoIndexInfo,
  ParsedSshConfigHost,
  PortForwardRule,
  PortForwardState,
  QuickConnectRequest,
  RedisKeyDetail,
  RedisPrefixPreview,
  ServerMetrics,
  Session,
  SessionGroup,
  SessionSecretInput,
  Snippet,
  SshKeyEntry,
  TerminalOutputEvent,
  TestConnectionResult,
  TransferTask,
  UpdateCheckResult,
  UpdateDownloadProgressEvent,
} from "../types";

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!isTauriRuntime()) {
    throw new Error(`Tauri runtime unavailable for command: ${cmd}`);
  }
  return tauriInvoke<T>(cmd, args);
}

export async function listenEvent<T>(
  event: string,
  handler: (payload: T) => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) {
    return () => {};
  }
  return tauriListen<T>(event, (e) => handler(e.payload));
}

export function encodeBase64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

export function decodeBase64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export const api = {
  // Sessions & Groups
  listSessionsAndGroups: () =>
    invoke<{ groups: SessionGroup[]; sessions: Session[] }>("list_sessions_and_groups"),
  saveSession: (session: Session, secrets?: SessionSecretInput) =>
    invoke<Session>("save_session", { session, secrets: secrets ?? null }),
  deleteSession: (sessionId: string) => invoke<void>("delete_session", { sessionId }),
  saveGroup: (group: SessionGroup) => invoke<SessionGroup>("save_group", { group }),
  deleteGroup: (groupId: string) => invoke<void>("delete_group", { groupId }),
  reorderTree: (groups: SessionGroup[], sessions: Session[]) =>
    invoke<void>("reorder_tree", { groups, sessions }),
  exportSessionsJson: () => invoke<string>("export_sessions_json"),
  exportSessionsToFile: (path?: string | null) =>
    invoke<string>("export_sessions_to_file", { path: path ?? null }),
  revealInFolder: (path: string) => invoke<void>("reveal_in_folder", { path }),
  testSessionConnection: (session: Session, secrets?: SessionSecretInput) =>
    invoke<TestConnectionResult>("test_session_connection", {
      session,
      secrets: secrets ?? null,
    }),
  importSessionsJson: (jsonContent: string) =>
    invoke<{ groups: SessionGroup[]; sessions: Session[] }>("import_sessions_json", {
      jsonContent,
    }),
  previewSshConfig: (path?: string) =>
    invoke<ParsedSshConfigHost[]>("preview_ssh_config", { path: path ?? null }),
  importSshConfigHosts: (
    selectedHosts: ParsedSshConfigHost[],
    allHosts: ParsedSshConfigHost[],
    groupId: string | null
  ) =>
    invoke<{ groups: SessionGroup[]; sessions: Session[] }>("import_ssh_config_hosts", {
      selectedHosts,
      allHosts,
      groupId,
    }),

  // Connections
  connectSession: (connectionId: string, sessionId: string, cols: number, rows: number) =>
    invoke<ConnectionInfo>("connect_session", { connectionId, sessionId, cols, rows }),
  connectQuick: (request: QuickConnectRequest) =>
    invoke<ConnectionInfo>("connect_quick", { request }),
  disconnectConnection: (connectionId: string) =>
    invoke<void>("disconnect_connection", { connectionId }),
  reconnectConnection: (connectionId: string) =>
    invoke<ConnectionInfo>("reconnect_connection", { connectionId }),
  sendTerminalInput: (connectionId: string, data: string) =>
    invoke<void>("send_terminal_input", {
      connectionId,
      dataBase64: encodeBase64Utf8(data),
    }),
  resizeTerminal: (connectionId: string, cols: number, rows: number) =>
    invoke<void>("resize_terminal", { connectionId, cols, rows }),
  getConnectionInfo: (connectionId: string) =>
    invoke<ConnectionInfo>("get_connection_info", { connectionId }),
  respondHostKey: (requestId: string, accept: boolean) =>
    invoke<void>("respond_host_key", { requestId, accept }),
  listKnownHosts: () => invoke<KnownHostEntry[]>("list_known_hosts"),
  deleteKnownHost: (hostPort: string) => invoke<void>("delete_known_host", { hostPort }),

  // Port Forwards
  listPortForwards: (connectionId: string) =>
    invoke<PortForwardState[]>("list_port_forwards", { connectionId }),
  startPortForward: (connectionId: string, rule: PortForwardRule) =>
    invoke<PortForwardState>("start_port_forward", { connectionId, rule }),
  stopPortForward: (connectionId: string, ruleId: string) =>
    invoke<void>("stop_port_forward", { connectionId, ruleId }),
  removePortForward: (connectionId: string, ruleId: string) =>
    invoke<void>("remove_port_forward", { connectionId, ruleId }),

  // SFTP
  sftpListLocal: (path?: string) =>
    invoke<DirListingResponse>("sftp_list_local", { path: path ?? null }),
  sftpListRemote: (connectionId: string, path: string) =>
    invoke<DirListingResponse>("sftp_list_remote", { connectionId, path }),
  sftpUpload: (connectionId: string, localPath: string, remotePath: string) =>
    invoke<TransferTask>("sftp_upload", { connectionId, localPath, remotePath }),
  sftpDownload: (connectionId: string, remotePath: string, localPath: string) =>
    invoke<TransferTask>("sftp_download", { connectionId, remotePath, localPath }),
  sftpDeleteRemote: (connectionId: string, path: string, isDir: boolean) =>
    invoke<void>("sftp_delete_remote", { connectionId, path, isDir }),
  sftpRenameRemote: (connectionId: string, oldPath: string, newPath: string) =>
    invoke<void>("sftp_rename_remote", { connectionId, oldPath, newPath }),
  sftpMkdirRemote: (connectionId: string, path: string) =>
    invoke<void>("sftp_mkdir_remote", { connectionId, path }),
  sftpChmodRemote: (connectionId: string, path: string, mode: number) =>
    invoke<void>("sftp_chmod_remote", { connectionId, path, mode }),
  sftpReadText: (connectionId: string, path: string) =>
    invoke<import("../types").RemoteTextFile>("sftp_read_text", { connectionId, path }),
  sftpWriteText: (connectionId: string, path: string, content: string) =>
    invoke<void>("sftp_write_text", { connectionId, path, content }),
  sftpDeleteLocal: (path: string, isDir: boolean) =>
    invoke<void>("sftp_delete_local", { path, isDir }),
  sftpRenameLocal: (oldPath: string, newPath: string) =>
    invoke<void>("sftp_rename_local", { oldPath, newPath }),
  sftpListTransfers: () => invoke<TransferTask[]>("sftp_list_transfers"),
  sftpPauseTransfer: (transferId: string) =>
    invoke<void>("sftp_pause_transfer", { transferId }),
  sftpResumeTransfer: (transferId: string) =>
    invoke<void>("sftp_resume_transfer", { transferId }),
  sftpCancelTransfer: (transferId: string) =>
    invoke<void>("sftp_cancel_transfer", { transferId }),
  sftpClearFinishedTransfers: () => invoke<void>("sftp_clear_finished_transfers"),

  // Snippets & History
  listSnippets: () => invoke<Snippet[]>("list_snippets"),
  saveSnippet: (snippet: Snippet) => invoke<Snippet>("save_snippet", { snippet }),
  deleteSnippet: (snippetId: string) => invoke<void>("delete_snippet", { snippetId }),
  addHistoryEntry: (sessionId: string | null, sessionName: string, command: string) =>
    invoke<HistoryEntry>("add_history_entry", { sessionId, sessionName, command }),
  searchHistory: (sessionId: string | null, query: string, limit = 200) =>
    invoke<HistoryEntry[]>("search_history", { sessionId, query, limit }),
  deleteHistoryEntry: (id: number) => invoke<void>("delete_history_entry", { id }),
  clearHistory: (sessionId: string | null) => invoke<void>("clear_history", { sessionId }),

  // Settings
  getSettings: () => invoke<AppSettings>("get_settings"),
  saveSettings: (settings: AppSettings) => invoke<AppSettings>("save_settings", { settings }),

  // App Updates
  getAppVersion: () => invoke<string>("get_app_version"),
  checkForUpdate: () => invoke<UpdateCheckResult>("check_for_update"),
  downloadUpdate: (downloadUrl: string, assetName: string, launchAfter: boolean) =>
    invoke<string>("download_update", { downloadUrl, assetName, launchAfter }),
  openExternalUrl: (url: string) => invoke<void>("open_external_url", { url }),
  launchDownloadedInstaller: (path: string) =>
    invoke<void>("launch_downloaded_installer", { path }),

  // Database Management
  listDbConnections: () => invoke<DbConnection[]>("list_db_connections"),
  saveDbConnection: (connection: DbConnection, secrets?: DbSecretInput) =>
    invoke<DbConnection>("save_db_connection", { connection, secrets: secrets ?? null }),
  deleteDbConnection: (id: string) => invoke<void>("delete_db_connection", { id }),
  testDbConnection: (connection: DbConnection, secrets?: DbSecretInput) =>
    invoke<DbTestResult>("test_db_connection", { connection, secrets: secrets ?? null }),
  connectDb: (runtimeId: string, dbId: string, sslModeOverride?: import("../types").DbSslMode | null) =>
    invoke<DbConnectResponse>("connect_db", {
      runtimeId,
      dbId,
      sslModeOverride: sslModeOverride ?? null,
    }),
  quickConnectDb: (
    runtimeId: string,
    connection: DbConnection,
    secrets?: DbSecretInput | null,
    sslModeOverride?: import("../types").DbSslMode | null
  ) =>
    invoke<DbConnectResponse>("quick_connect_db", {
      runtimeId,
      connection,
      secrets: secrets ?? null,
      sslModeOverride: sslModeOverride ?? null,
    }),
  disconnectDb: (runtimeId: string) => invoke<void>("disconnect_db", { runtimeId }),
  dbListNamespaces: (runtimeId: string) =>
    invoke<DbNamespace[]>("db_list_namespaces", { runtimeId }),
  dbListObjects: (runtimeId: string, namespace: string, pattern?: string) =>
    invoke<DbObjectItem[]>("db_list_objects", {
      runtimeId,
      namespace,
      pattern: pattern ?? null,
    }),
  dbDescribeObject: (runtimeId: string, namespace: string, object: string) =>
    invoke<DbColumnInfo[]>("db_describe_object", { runtimeId, namespace, object }),
  dbPreviewObject: (
    runtimeId: string,
    namespace: string,
    object: string,
    opts?: {
      limit?: number;
      offset?: number;
      filterJson?: string;
      whereClause?: string;
      orderBy?: string;
      orderDir?: "ASC" | "DESC";
      sortJson?: string;
      projectionJson?: string;
    }
  ) =>
    invoke<DbQueryResult>("db_preview_object", {
      runtimeId,
      namespace,
      object,
      limit: opts?.limit ?? 100,
      offset: opts?.offset ?? 0,
      filterJson: opts?.filterJson ?? null,
      whereClause: opts?.whereClause ?? null,
      orderBy: opts?.orderBy ?? null,
      orderDir: opts?.orderDir ?? null,
      sortJson: opts?.sortJson ?? null,
      projectionJson: opts?.projectionJson ?? null,
    }),
  dbExecuteQuery: (
    runtimeId: string,
    query: string,
    namespace?: string | null,
    queryId?: string | null
  ) =>
    invoke<DbQueryResult>("db_execute_query", {
      runtimeId,
      namespace: namespace ?? null,
      query,
      queryId: queryId ?? null,
    }),
  dbCancelQuery: (runtimeId: string, queryId?: string | null) =>
    invoke<void>("db_cancel_query", { runtimeId, queryId: queryId ?? null }),
  dbTxBegin: (runtimeId: string, namespace?: string | null) =>
    invoke<void>("db_tx_begin", { runtimeId, namespace: namespace ?? null }),
  dbTxCommit: (runtimeId: string) => invoke<void>("db_tx_commit", { runtimeId }),
  dbTxRollback: (runtimeId: string) => invoke<void>("db_tx_rollback", { runtimeId }),
  dbTxStatus: (runtimeId: string) => invoke<boolean>("db_tx_status", { runtimeId }),
  dbGetTableMetadata: (runtimeId: string, namespace: string, table: string) =>
    invoke<DbTableMetadata>("db_get_table_metadata", { runtimeId, namespace, table }),
  dbGetErDiagram: (runtimeId: string, namespace: string) =>
    invoke<DbErDiagram>("db_get_er_diagram", { runtimeId, namespace }),
  dbListRoutines: (runtimeId: string, namespace: string) =>
    invoke<DbRoutineItem[]>("db_list_routines", { runtimeId, namespace }),
  dbGetRoutineDefinition: (
    runtimeId: string,
    namespace: string,
    name: string,
    kind: string
  ) => invoke<string>("db_get_routine_definition", { runtimeId, namespace, name, kind }),
  dbDumpSql: (
    runtimeId: string,
    namespace: string,
    tables: string[],
    includeSchema: boolean,
    includeData: boolean
  ) =>
    invoke<import("../types").DbDumpResult>("db_dump_sql", {
      runtimeId,
      namespace,
      tables,
      includeSchema,
      includeData,
    }),
  dbSplitSqliteStatements: (sql: string) =>
    invoke<string[]>("db_split_sqlite_statements", { sql }),
  dbRedisKeyMemory: (runtimeId: string, namespace: string, key: string) =>
    invoke<number | null>("db_redis_key_memory", { runtimeId, namespace, key }),
  dbRedisPreviewDeletePrefix: (
    runtimeId: string,
    namespace: string,
    literalPrefix: string
  ) =>
    invoke<RedisPrefixPreview>("db_redis_preview_delete_prefix", {
      runtimeId,
      namespace,
      literalPrefix,
    }),
  dbRedisDeletePattern: (
    runtimeId: string,
    namespace: string,
    pattern: string,
    literalPrefix?: string | null
  ) =>
    invoke<number>("db_redis_delete_pattern", {
      runtimeId,
      namespace,
      pattern,
      literalPrefix: literalPrefix ?? null,
    }),
  dbRedisEditCollection: (
    runtimeId: string,
    namespace: string,
    key: string,
    keyType: string,
    action: string,
    field?: string | null,
    value?: string | null,
    score?: number | null
  ) =>
    invoke<void>("db_redis_edit_collection", {
      runtimeId,
      namespace,
      key,
      keyType,
      action,
      field: field ?? null,
      value: value ?? null,
      score: score ?? null,
    }),
  dbMongoAggregate: (
    runtimeId: string,
    namespace: string,
    collection: string,
    pipelineJson: string
  ) =>
    invoke<DbQueryResult>("db_mongo_aggregate", {
      runtimeId,
      namespace,
      collection,
      pipelineJson,
    }),
  dbMongoListIndexes: (runtimeId: string, namespace: string, collection: string) =>
    invoke<MongoIndexInfo[]>("db_mongo_list_indexes", { runtimeId, namespace, collection }),
  dbMongoCreateIndex: (
    runtimeId: string,
    namespace: string,
    collection: string,
    keysJson: string,
    unique: boolean
  ) =>
    invoke<string>("db_mongo_create_index", {
      runtimeId,
      namespace,
      collection,
      keysJson,
      unique,
    }),
  dbRedisGetKey: (
    runtimeId: string,
    namespace: string,
    key: string,
    offset?: number,
    limit?: number
  ) =>
    invoke<RedisKeyDetail>("db_redis_get_key", {
      runtimeId,
      namespace,
      key,
      offset: offset ?? 0,
      limit: limit ?? 500,
    }),
  dbRedisSetKey: (
    runtimeId: string,
    namespace: string,
    key: string,
    keyType: string,
    value: unknown,
    ttlSecs?: number | null,
    options?: { preserveTtl?: boolean; overwrite?: boolean }
  ) =>
    invoke<void>("db_redis_set_key", {
      runtimeId,
      namespace,
      key,
      keyType,
      value,
      ttlSecs: ttlSecs ?? null,
      preserveTtl: options?.preserveTtl ?? false,
      overwrite: options?.overwrite ?? false,
    }),
  dbRedisDeleteKey: (runtimeId: string, namespace: string, key: string) =>
    invoke<number>("db_redis_delete_key", { runtimeId, namespace, key }),
  dbMongoInsertDoc: (
    runtimeId: string,
    namespace: string,
    collection: string,
    docJson: string
  ) =>
    invoke<unknown>("db_mongo_insert_doc", { runtimeId, namespace, collection, docJson }),
  dbMongoUpdateDoc: (
    runtimeId: string,
    namespace: string,
    collection: string,
    filterJson: string,
    replacementJson: string
  ) =>
    invoke<number>("db_mongo_update_doc", {
      runtimeId,
      namespace,
      collection,
      filterJson,
      replacementJson,
    }),
  dbMongoDeleteDoc: (
    runtimeId: string,
    namespace: string,
    collection: string,
    filterJson: string
  ) =>
    invoke<number>("db_mongo_delete_doc", { runtimeId, namespace, collection, filterJson }),
  dbEsRequest: (runtimeId: string, method: string, path: string, bodyJson?: string | null) =>
    invoke<DbQueryResult>("db_es_request", {
      runtimeId,
      method,
      path,
      bodyJson: bodyJson ?? null,
    }),
  dbExecuteBatch: (
    runtimeId: string,
    statements: string[],
    namespace?: string | null,
    maxAffectedPerStatement?: number | null,
    minAffectedPerStatement?: number | null
  ) =>
    invoke<DbQueryResult>("db_execute_batch", {
      runtimeId,
      namespace: namespace ?? null,
      statements,
      maxAffectedPerStatement: maxAffectedPerStatement ?? null,
      minAffectedPerStatement: minAffectedPerStatement ?? null,
    }),

  // Database Groups
  listDbGroups: () => invoke<DbGroup[]>("list_db_groups"),
  saveDbGroup: (group: DbGroup) => invoke<DbGroup>("save_db_group", { group }),
  deleteDbGroup: (groupId: string) => invoke<void>("delete_db_group", { groupId }),
  reorderDbTree: (groups: DbGroup[], connections: DbConnection[]) =>
    invoke<void>("reorder_db_tree", { groups, connections }),

  // Local Terminal PTY
  listLocalShells: () => invoke<LocalShellInfo[]>("list_local_shells"),
  openLocalTerminal: (
    connectionId: string,
    shellId: string | null,
    cwd: string | null,
    cols: number,
    rows: number
  ) =>
    invoke<LocalShellInfo>("open_local_terminal", {
      connectionId,
      shellId,
      cwd,
      cols,
      rows,
    }),
  sendLocalInput: (connectionId: string, data: string) =>
    invoke<void>("send_local_input", { connectionId, data }),
  resizeLocalTerminal: (connectionId: string, cols: number, rows: number) =>
    invoke<void>("resize_local_terminal", { connectionId, cols, rows }),
  closeLocalTerminal: (connectionId: string) =>
    invoke<void>("close_local_terminal", { connectionId }),

  // Server Monitor, Process, SSH Key Manager, Recursive SFTP & Encrypted Backup
  getServerMetrics: (connectionId: string) =>
    invoke<ServerMetrics>("get_server_metrics", { connectionId }),
  killRemoteProcess: (connectionId: string, pid: number, signal = "TERM") =>
    invoke<void>("kill_remote_process", { connectionId, pid, signal }),
  listSshKeys: () => invoke<SshKeyEntry[]>("list_ssh_keys"),
  generateSshKey: (
    name: string,
    algorithm: "ed25519" | "rsa",
    passphrase: string | null,
    comment: string
  ) => invoke<SshKeyEntry>("generate_ssh_key", { name, algorithm, passphrase, comment }),
  deleteSshKey: (path: string) => invoke<void>("delete_ssh_key", { path }),
  deployPublicKey: (connectionId: string, publicKey: string) =>
    invoke<string>("deploy_public_key", { connectionId, publicKey }),
  sftpUploadDir: (connectionId: string, localDir: string, remoteDir: string) =>
    invoke<number>("sftp_upload_dir", { connectionId, localDir, remoteDir }),
  sftpInspectDirDownloadConflicts: (
    connectionId: string,
    remoteDir: string,
    localDir: string
  ) =>
    invoke<DirDownloadConflictReport>("sftp_inspect_dir_download_conflicts", {
      connectionId,
      remoteDir,
      localDir,
    }),
  sftpDownloadDir: (
    connectionId: string,
    remoteDir: string,
    localDir: string,
    conflictStrategy?: "rename" | "skip" | "overwrite" | "error"
  ) =>
    invoke<number>("sftp_download_dir", {
      connectionId,
      remoteDir,
      localDir,
      conflictStrategy: conflictStrategy ?? null,
    }),
  sftpDeleteRemoteRecursive: (connectionId: string, path: string, isDir: boolean) =>
    invoke<void>("sftp_delete_remote_recursive", { connectionId, path, isDir }),
  exportEncryptedBackupToFile: (filePath: string, password: string) =>
    invoke<string>("export_encrypted_backup_to_file", { filePath, password }),
  previewEncryptedBackup: (content: string, password: string) =>
    invoke<EncryptedBackupSummary>("preview_encrypted_backup", { content, password }),
  importEncryptedBackup: (content: string, password: string) =>
    invoke<EncryptedBackupSummary>("import_encrypted_backup", { content, password }),
  saveTextFile: (path: string, content: string) =>
    invoke<string>("save_text_file", { path, content }),

  // Multi-Host Batch Exec, Global DB Search & App Master Lock
  sshBatchExec: (sessionIds: string[], command: string, timeoutSecs = 30) =>
    invoke<BatchExecResult[]>("ssh_batch_exec", { sessionIds, command, timeoutSecs }),
  dbSearchDatabase: (
    runtimeId: string,
    namespace: string,
    keyword: string,
    maxRowsPerTable = 5
  ) =>
    invoke<DbSearchHit[]>("db_search_database", {
      runtimeId,
      namespace,
      keyword,
      maxRowsPerTable,
    }),
  dbLocateFkRow: (
    runtimeId: string,
    namespace: string,
    table: string,
    pairs: DbKeyMatchPair[],
    pageSize: number
  ) =>
    invoke<DbLocateRowResult>("db_locate_fk_row", {
      runtimeId,
      namespace,
      table,
      pairs,
      pageSize,
    }),
  getAppLockStatus: () => invoke<AppLockStatus>("get_app_lock_status"),
  setAppLockPassword: (currentPassword: string | null, newPassword: string) =>
    invoke<AppLockStatus>("set_app_lock_password", { currentPassword, newPassword }),
  verifyAppLockPassword: (password: string) =>
    invoke<boolean>("verify_app_lock_password", { password }),
  clearAppLockPassword: (currentPassword: string) =>
    invoke<AppLockStatus>("clear_app_lock_password", { currentPassword }),
  confirmAppExit: () => invoke<void>("confirm_app_exit"),

  // Native File & Directory Dialogs
  pickFile: async (title: string): Promise<string | null> => {
    if (!isTauriRuntime()) return null;
    const selected = await openDialog({ title, multiple: false, directory: false });
    return typeof selected === "string" ? selected : null;
  },
  pickDirectory: async (title: string): Promise<string | null> => {
    if (!isTauriRuntime()) return null;
    const selected = await openDialog({ title, multiple: false, directory: true });
    return typeof selected === "string" ? selected : null;
  },
  pickSavePath: async (title: string, defaultPath?: string): Promise<string | null> => {
    if (!isTauriRuntime()) return null;
    const selected = await saveDialog({ title, defaultPath });
    return typeof selected === "string" ? selected : null;
  },

  // Event listeners
  onTerminalOutput: (cb: (e: TerminalOutputEvent) => void) =>
    listenEvent<TerminalOutputEvent>("ssh-terminal-output", cb),
  onConnectionState: (cb: (e: ConnectionStateEvent) => void) =>
    listenEvent<ConnectionStateEvent>("ssh-connection-state", cb),
  onHostKeyPrompt: (cb: (e: HostKeyPromptEvent) => void) =>
    listenEvent<HostKeyPromptEvent>("ssh-host-key-prompt", cb),
  onPortForwardStatus: (
    cb: (e: { connectionId: string; forwards: PortForwardState[] }) => void
  ) =>
    listenEvent<{ connectionId: string; forwards: PortForwardState[] }>(
      "port-forward-status",
      cb
    ),
  onTransferUpdate: (cb: (e: TransferTask) => void) =>
    listenEvent<TransferTask>("sftp-transfer-update", cb),
  onUpdateDownloadProgress: (cb: (e: UpdateDownloadProgressEvent) => void) =>
    listenEvent<UpdateDownloadProgressEvent>("update-download-progress", cb),
  onAppExitRequested: (cb: () => void) =>
    listenEvent<unknown>("app-exit-requested", () => cb()),
};
