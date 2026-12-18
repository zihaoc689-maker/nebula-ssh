export type AuthMethod = "password" | "publicKey" | "agent";
export type EnvTag = "prod" | "staging" | "test" | "dev";

export interface ProxyJumpHop {
  id: string;
  host: string;
  port: number;
  username: string;
  authMethod: AuthMethod;
  privateKeyPath?: string | null;
  hasPassword: boolean;
  hasPassphrase: boolean;
}

export type PortForwardKind = "local" | "remote" | "dynamic";

export interface PortForwardRule {
  id: string;
  name: string;
  kind: PortForwardKind;
  bindHost: string;
  bindPort: number;
  targetHost: string;
  targetPort: number;
  autoStart: boolean;
}

export type PortForwardRuntimeStatus = "stopped" | "listening" | "error";

export interface PortForwardState {
  rule: PortForwardRule;
  status: PortForwardRuntimeStatus;
  error?: string | null;
}

export interface Session {
  id: string;
  name: string;
  groupId: string | null;
  sortOrder: number;
  host: string;
  port: number;
  username: string;
  authMethod: AuthMethod;
  privateKeyPath?: string | null;
  hasPassword: boolean;
  hasPassphrase: boolean;
  proxyJumps: ProxyJumpHop[];
  portForwards: PortForwardRule[];
  reconnectAttempts: number;
  reconnectIntervalMs: number;
  keepaliveIntervalSec: number;
  environment?: EnvTag | null;
  notes?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface HopSecretInput {
  hopId: string;
  password?: string;
  clearPassword?: boolean;
  passphrase?: string;
  clearPassphrase?: boolean;
}

export interface SessionSecretInput {
  password?: string;
  clearPassword?: boolean;
  passphrase?: string;
  clearPassphrase?: boolean;
  hopSecrets?: HopSecretInput[];
}

export interface SessionGroup {
  id: string;
  name: string;
  parentId: string | null;
  sortOrder: number;
  collapsed: boolean;
}

export type SnippetScope = "global" | "session";

export interface Snippet {
  id: string;
  name: string;
  command: string;
  description?: string | null;
  scope: SnippetScope;
  sessionId?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface HistoryEntry {
  id: number;
  sessionId?: string | null;
  sessionName: string;
  command: string;
  executedAt: string;
}

export type AppTheme =
  | "tokyo-night-dark"
  | "nord-dark"
  | "catppuccin-dark"
  | "one-dark"
  | "github-dark"
  | "solarized-dark"
  | "gruvbox-dark"
  | "rose-pine-dark"
  | "tokyo-night-light"
  | "nord-light"
  | "catppuccin-light"
  | "one-light"
  | "github-light"
  | "solarized-light"
  | "gruvbox-light"
  | "rose-pine-light";
export type AppLanguage = "zh-CN" | "zh-TW" | "en";
export type CursorStyle = "block" | "underline" | "bar";

export interface AppSettings {
  theme: AppTheme;
  terminalScheme: string;
  language: AppLanguage;
  autoCheckUpdates: boolean;
  uiFontFamily: string;
  uiFontSize: number;
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  cursorStyle: CursorStyle;
  cursorBlink: boolean;
  scrollback: number;
  copyOnSelect: boolean;
  webglEnabled: boolean;
  opacity: number;
  blur: number;
  animationsEnabled: boolean;
  animationSpeed: number;
  unifiedTerminalStyle: boolean;
  dbZoom: number;
  dbFontFamily: string;
  rightClickAction: "paste" | "menu";
  logHighlightEnabled: boolean;
  minimizeToTray: boolean;
  restoreWorkspaceOnStartup: boolean;
  appLockEnabled: boolean;
  autoLockMinutes: number;
  defaultReconnectAttempts: number;
  defaultReconnectIntervalMs: number;
}

export interface UpdateCheckResult {
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  releaseName: string;
  releaseNotes: string;
  publishedAt?: string | null;
  releaseUrl: string;
  assetName?: string | null;
  assetSize?: number | null;
  downloadUrl?: string | null;
}

export interface UpdateDownloadProgressEvent {
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  speedBytesPerSec: number;
  status: "downloading" | "completed" | "error";
  filePath?: string | null;
  error?: string | null;
}

export type ConnectionState =
  | "disconnected"
  | "connecting"
  | "authenticating"
  | "connected"
  | "reconnecting";

export interface ConnectionStateEvent {
  connectionId: string;
  state: ConnectionState;
  message?: string | null;
  attempt?: number | null;
  maxAttempts?: number | null;
}

export interface TerminalOutputEvent {
  connectionId: string;
  dataBase64: string;
}

export interface KnownHostEntry {
  hostPort: string;
  keyType: string;
  fingerprint: string;
  publicKeyBase64: string;
  addedAt: string;
}

export interface HostKeyPromptEvent {
  requestId: string;
  connectionId: string;
  host: string;
  port: number;
  hopLabel?: string | null;
  keyType: string;
  fingerprint: string;
  previousFingerprint?: string | null;
  isMismatch: boolean;
}

export interface ConnectionInfo {
  connectionId: string;
  sessionId?: string | null;
  name: string;
  host: string;
  port: number;
  username: string;
  authMethod: AuthMethod;
  state: ConnectionState;
  connectedAt?: string | null;
  proxyJumps: string[];
  serverBanner?: string | null;
}

export interface SftpEntry {
  name: string;
  path: string;
  isDir: boolean;
  isSymlink: boolean;
  size: number;
  permissions: number;
  permissionsStr: string;
  modifiedAt?: number | null;
}

export interface DirListingResponse {
  path: string;
  entries: SftpEntry[];
}

export type TransferDirection = "upload" | "download";
export type TransferStatus =
  | "queued"
  | "running"
  | "paused"
  | "completed"
  | "failed"
  | "cancelled";

export interface TransferTask {
  id: string;
  connectionId: string;
  direction: TransferDirection;
  localPath: string;
  remotePath: string;
  fileName: string;
  totalBytes: number;
  transferredBytes: number;
  speedBytesPerSec: number;
  status: TransferStatus;
  error?: string | null;
}

export interface ParsedSshConfigHost {
  alias: string;
  hostName: string;
  port: number;
  user: string;
  identityFile?: string | null;
  proxyJump?: string | null;
}

export interface TestConnectionResult {
  ok: boolean;
  latencyMs: number;
  message: string;
}

export interface QuickConnectRequest {
  connectionId: string;
  target: string;
  authMethod?: AuthMethod;
  password?: string;
  privateKeyPath?: string;
  passphrase?: string;
  cols: number;
  rows: number;
}

export type SplitDirection = "vertical" | "horizontal";

export interface TerminalPaneModel {
  id: string;
  connectionId: string;
  sessionId: string | null;
  title: string;
  host: string;
  port: number;
  username: string;
  authMethod: AuthMethod;
  proxyJumps: string[];
  state: ConnectionState;
  statusMessage?: string | null;
  reconnectAttempt?: number | null;
  reconnectMax?: number | null;
  connectedAt?: string | null;
  searchOpen: boolean;
  themeOverride?: "dark" | "light" | null;
  currentCwd?: string | null;
  environment?: EnvTag | null;
  isLocal?: boolean;
  localShellId?: string | null;
  localShellName?: string | null;
  closing?: boolean;
}

export interface PendingSplitSlot {
  side: "left" | "right" | "top" | "bottom";
  direction: SplitDirection;
  preferredTabId?: string | null;
}

export interface WorkspaceTab {
  id: string;
  kind?: "ssh" | "database";
  title: string;
  panes: TerminalPaneModel[];
  splitDirection: SplitDirection;
  activePaneId: string;
  broadcastEnabled: boolean;
  broadcastPaneIds: string[];
  colRatio: number;
  rowRatio: number;
  pendingSplit?: PendingSplitSlot | null;
  dbTab?: DatabaseTabModel | null;
  closing?: boolean;
}

// ==================== Database Management Types ====================

export type DbEngine =
  | "mysql"
  | "mariadb"
  | "postgres"
  | "sqlite"
  | "clickhouse"
  | "redis"
  | "mongodb"
  | "elasticsearch";

export type DbSslMode = "disabled" | "preferred" | "required" | "verify_ca" | "verify_identity";

export type DbTlsState =
  | "encrypted"
  | "plaintext"
  | "downgraded_plaintext"
  | "temporary_override"
  | "not_applicable"
  | "unknown";

export type DbTlsErrorKind =
  | "server_unsupported"
  | "certificate_invalid"
  | "handshake_incompatible"
  | "handshake_failed"
  | "not_tls";

export interface DbTlsInfo {
  configuredMode: DbSslMode;
  effectiveMode: DbSslMode;
  active: boolean;
  state: DbTlsState;
  protocolVersion?: string | null;
  cipher?: string | null;
  temporaryOverride: boolean;
  viaSshTunnel: boolean;
  note?: string | null;
}

export interface DbConnection {
  id: string;
  name: string;
  engine: DbEngine;
  host: string;
  port: number;
  username: string;
  hasPassword: boolean;
  database: string;
  filePath?: string | null;
  useTls: boolean;
  sslMode?: DbSslMode | null;
  redisDb: number;
  authSource?: string | null;
  connectionUri?: string | null;
  groupId?: string | null;
  sshTunnelSessionId?: string | null;
  environment?: EnvTag | null;
  notes?: string | null;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export interface DbSecretInput {
  password?: string;
  clearPassword?: boolean;
}

export interface DbTestResult {
  ok: boolean;
  latencyMs: number;
  serverVersion?: string | null;
  message: string;
  tlsInfo?: DbTlsInfo | null;
  tlsErrorKind?: DbTlsErrorKind | null;
}

export interface DbConnectResponse {
  connectionId: string;
  serverVersion?: string | null;
  namespaces: DbNamespace[];
  tlsInfo?: DbTlsInfo | null;
}

export interface DbNamespace {
  name: string;
  meta?: string | null;
}

export interface DbObjectItem {
  name: string;
  kind: "table" | "view" | "collection" | "index" | "key" | string;
  namespace: string;
  rowCount?: number | null;
  sizeBytes?: number | null;
  extra?: string | null;
}

export interface DbColumnInfo {
  name: string;
  dataType: string;
  nullable: boolean;
  keyKind?: string | null;
  defaultValue?: string | null;
  extra?: string | null;
}

export interface DbQueryResult {
  columns: string[];
  rows: unknown[][];
  affectedRows: number;
  executionMs: number;
  rawJson?: unknown;
  message?: string | null;
  totalRows?: number | null;
}

export interface DbIndexInfo {
  name: string;
  columns: string[];
  unique: boolean;
  primary: boolean;
  indexType?: string | null;
}

export interface DbForeignKeyInfo {
  name: string;
  table: string;
  column: string;
  refSchema?: string | null;
  refTable: string;
  refColumn: string;
  ordinalPosition?: number;
  onDelete?: string | null;
  onUpdate?: string | null;
}

export interface DbKeyMatchPair {
  column: string;
  value: unknown;
}

export interface DbLocateRowResult {
  found: boolean;
  page: number;
  rowIndexInPage?: number | null;
  absoluteRowIndex?: number | null;
  data: DbQueryResult;
}

export interface DbTableMetadata {
  columns: DbColumnInfo[];
  indexes: DbIndexInfo[];
  foreignKeys: DbForeignKeyInfo[];
}

export interface DbErTableNode {
  name: string;
  columns: DbColumnInfo[];
}

export interface DbErDiagram {
  tables: DbErTableNode[];
  relations: DbForeignKeyInfo[];
}

export interface DbRoutineItem {
  name: string;
  kind: "view" | "function" | "procedure" | "trigger" | string;
  definition?: string | null;
}

export interface DbDumpTableStat {
  table: string;
  rowsExported: number;
  schemaExported: boolean;
}

export interface DbDumpResult {
  sql: string;
  tableStats: DbDumpTableStat[];
  totalRows: number;
}

export interface MongoIndexInfo {
  name: string;
  keysJson: string;
  unique: boolean;
}

export interface RedisKeyDetail {
  key: string;
  keyType: string;
  ttlSecs: number;
  value: unknown;
  sizeHint?: number | null;
  totalItems?: number | null;
  offset?: number;
  limit?: number;
  truncated?: boolean;
}

export interface RedisPrefixPreview {
  prefix: string;
  count: number;
  sampleKeys: string[];
  capped: boolean;
}

export interface DatabaseTabModel {
  runtimeId: string;
  dbId: string;
  name: string;
  engine: DbEngine;
  host: string;
  port: number;
  username?: string;
  database: string;
  filePath?: string | null;
  draftSlot?: number;
  sshTunnelSessionId?: string | null;
  environment?: EnvTag | null;
  state: "connecting" | "connected" | "error" | "disconnected";
  serverVersion?: string | null;
  errorMessage?: string | null;
  tlsInfo?: DbTlsInfo | null;
  tlsErrorKind?: DbTlsErrorKind | null;
  txActive?: boolean;
  namespaces: DbNamespace[];
}

export interface DbGroup {
  id: string;
  name: string;
  parentId: string | null;
  sortOrder: number;
  collapsed: boolean;
}

export interface LocalShellInfo {
  id: string;
  name: string;
  program: string;
}

export interface DiskMountInfo {
  mount: string;
  usedGb: number;
  totalGb: number;
  percent: number;
}

export interface ProcessInfo {
  pid: number;
  user: string;
  cpuPercent: number;
  memPercent: number;
  command: string;
}

export interface ServerMetrics {
  hostname: string;
  osInfo: string;
  uptimeSecs: number;
  cpuPercent: number;
  memUsedMb: number;
  memTotalMb: number;
  swapUsedMb: number;
  swapTotalMb: number;
  diskUsedGb: number;
  diskTotalGb: number;
  diskPercent: number;
  load1: number;
  load5: number;
  load15: number;
  netRxBytes: number;
  netTxBytes: number;
  sampledAtMs: number;
  disks: DiskMountInfo[];
  topProcesses: ProcessInfo[];
}

export interface SshKeyEntry {
  name: string;
  path: string;
  pubPath?: string | null;
  algorithm: string;
  publicKey?: string | null;
  hasPublicKey: boolean;
  modifiedAt?: string | null;
}

export interface EncryptedBackupSummary {
  sessions: number;
  groups: number;
  dbConnections: number;
  dbGroups: number;
  snippets: number;
  snapshotPath?: string | null;
}

export interface DirDownloadConflict {
  remotePath: string;
  localPath: string;
  kind: "case_collision" | "type_mismatch" | "existing" | string;
  isDir: boolean;
}

export interface DirDownloadConflictReport {
  conflicts: DirDownloadConflict[];
  totalFiles: number;
  totalDirs: number;
}

export interface BatchExecResult {
  sessionId: string;
  sessionName: string;
  host: string;
  ok: boolean;
  /** "ok" | "failed" | "unknown" (#6) */
  status?: "ok" | "failed" | "unknown" | string;
  exitCode?: number | null;
  exitSignal?: string | null;
  stdout: string;
  stderr: string;
  stdoutTruncated?: boolean;
  stderrTruncated?: boolean;
  stdoutDroppedBytes?: number;
  stderrDroppedBytes?: number;
  durationMs: number;
  error?: string | null;
}

export interface DbSearchHit {
  table: string;
  matchedRows: number;
  matchedColumns: string[];
  sampleColumns: string[];
  sampleRows: unknown[][];
}

export interface AppLockStatus {
  enabled: boolean;
  hasPassword: boolean;
  autoLockMinutes: number;
}

export interface SavedSqlQuery {
  id: string;
  name: string;
  sql: string;
  dbId?: string | null;
  engine?: DbEngine | null;
  createdAt: string;
}

export interface QuickConnectHistoryItem {
  id: string;
  protocol: "ssh" | DbEngine;
  target: string;
  label: string;
  usedAt: string;
}

export type SshRightPanelId = "sftp" | "history" | "connectionInfo" | "monitor" | "portForward";
export type DbRightPanelId = "dbSchema" | "dbHistory" | "dbInfo";
export type RightRailZone = "top" | "bottom";
export type RightPanelTab = SshRightPanelId;
export type RightBottomPanelTab = SshRightPanelId;
export type DbRightPanelTab = DbRightPanelId;
export type BottomPanelTab = "broadcast";

export interface DbQueryHistoryItem {
  id: string;
  dbId: string;
  dbName: string;
  engine: DbEngine;
  namespace: string;
  query: string;
  executionMs: number;
  affectedRows: number;
  rowCount: number;
  executedAt: string;
  error?: string | null;
}

export interface DbWorkspaceContext {
  tabId: string;
  selectedNs: string;
  selectedObj: DbObjectItem | null;
  objects: DbObjectItem[];
  columnsSchema: DbColumnInfo[];
  redisDetail: RedisKeyDetail | null;
}

export interface PendingDbQuery {
  tabId: string;
  query: string;
  run?: boolean;
  seq: number;
}

export interface RemoteTextFile {
  content: string;
  truncated: boolean;
  invalidUtf8: boolean;
  readOnly: boolean;
  sizeBytes: number;
  maxBytes: number;
  reason?: string | null;
}

export interface RemoteEditorState {
  connectionId: string;
  remotePath: string;
  fileName: string;
  content: string;
  readOnly?: boolean;
  truncated?: boolean;
  invalidUtf8?: boolean;
  sizeBytes?: number;
  maxBytes?: number;
  readOnlyReason?: string | null;
}

export interface ChmodModalState {
  connectionId: string;
  remotePath: string;
  fileName: string;
  currentMode: number;
}

export interface ConfirmDialogPrompt {
  label: string;
  placeholder?: string;
  type?: "text" | "password";
  defaultValue?: string;
  required?: boolean;
}

export interface ConfirmDialogState {
  title: string;
  message: string;
  detail?: string;
  prompt?: ConfirmDialogPrompt;
  confirmLabel?: string;
  cancelLabel?: string;
  secondaryLabel?: string;
  secondaryTone?: "danger" | "warning" | "neutral";
  tone?: "danger" | "warning" | "info";
  onConfirm: (promptValue?: string) => void | boolean | Promise<void | boolean>;
  onSecondary?: () => void | boolean | Promise<void | boolean>;
}
