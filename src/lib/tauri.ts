import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen as tauriListen, type UnlistenFn } from "@tauri-apps/api/event";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import type {
  AppSettings,
  ConnectionInfo,
  ConnectionStateEvent,
  DirListingResponse,
  HistoryEntry,
  HostKeyPromptEvent,
  KnownHostEntry,
  ParsedSshConfigHost,
  PortForwardRule,
  PortForwardState,
  QuickConnectRequest,
  Session,
  SessionGroup,
  SessionSecretInput,
  Snippet,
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
    invoke<string>("sftp_read_text", { connectionId, path }),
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

  // Native File Dialogs
  pickFile: async (title: string): Promise<string | null> => {
    if (!isTauriRuntime()) return null;
    const selected = await openDialog({ title, multiple: false, directory: false });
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
};
