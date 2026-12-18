use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum AuthMethod {
    Password,
    PublicKey,
    Agent,
}

impl Default for AuthMethod {
    fn default() -> Self {
        Self::Password
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyJumpHop {
    pub id: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    #[serde(default)]
    pub auth_method: AuthMethod,
    pub private_key_path: Option<String>,
    #[serde(default)]
    pub has_password: bool,
    #[serde(default)]
    pub has_passphrase: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum PortForwardKind {
    Local,
    Remote,
    Dynamic,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortForwardRule {
    pub id: String,
    pub name: String,
    pub kind: PortForwardKind,
    #[serde(default = "default_bind_host")]
    pub bind_host: String,
    pub bind_port: u16,
    #[serde(default)]
    pub target_host: String,
    #[serde(default)]
    pub target_port: u16,
    #[serde(default)]
    pub auto_start: bool,
}

fn default_bind_host() -> String {
    "127.0.0.1".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum PortForwardRuntimeStatus {
    Stopped,
    Listening,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortForwardState {
    pub rule: PortForwardRule,
    pub status: PortForwardRuntimeStatus,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub id: String,
    pub name: String,
    pub group_id: Option<String>,
    #[serde(default)]
    pub sort_order: i32,
    pub host: String,
    #[serde(default = "default_ssh_port")]
    pub port: u16,
    pub username: String,
    #[serde(default)]
    pub auth_method: AuthMethod,
    pub private_key_path: Option<String>,
    #[serde(default)]
    pub has_password: bool,
    #[serde(default)]
    pub has_passphrase: bool,
    #[serde(default)]
    pub proxy_jumps: Vec<ProxyJumpHop>,
    #[serde(default)]
    pub port_forwards: Vec<PortForwardRule>,
    #[serde(default = "default_reconnect_attempts")]
    pub reconnect_attempts: u32,
    #[serde(default = "default_reconnect_interval_ms")]
    pub reconnect_interval_ms: u64,
    #[serde(default = "default_keepalive_sec")]
    pub keepalive_interval_sec: u64,
    #[serde(default)]
    pub environment: Option<String>,
    pub notes: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

fn default_ssh_port() -> u16 {
    22
}
fn default_reconnect_attempts() -> u32 {
    3
}
fn default_reconnect_interval_ms() -> u64 {
    2000
}
fn default_keepalive_sec() -> u64 {
    30
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct HopSecretInput {
    pub hop_id: String,
    pub password: Option<String>,
    #[serde(default)]
    pub clear_password: bool,
    pub passphrase: Option<String>,
    #[serde(default)]
    pub clear_passphrase: bool,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SessionSecretInput {
    pub password: Option<String>,
    #[serde(default)]
    pub clear_password: bool,
    pub passphrase: Option<String>,
    #[serde(default)]
    pub clear_passphrase: bool,
    #[serde(default)]
    pub hop_secrets: Vec<HopSecretInput>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionGroup {
    pub id: String,
    pub name: String,
    pub parent_id: Option<String>,
    #[serde(default)]
    pub sort_order: i32,
    #[serde(default)]
    pub collapsed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionExportBundle {
    pub version: u32,
    pub exported_at: String,
    pub groups: Vec<SessionGroup>,
    pub sessions: Vec<Session>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum SnippetScope {
    Global,
    Session,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Snippet {
    pub id: String,
    pub name: String,
    pub command: String,
    pub description: Option<String>,
    pub scope: SnippetScope,
    pub session_id: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub id: i64,
    pub session_id: Option<String>,
    pub session_name: String,
    pub command: String,
    pub executed_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum CursorStyle {
    Block,
    Underline,
    Bar,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    #[serde(default = "default_ui_theme")]
    pub theme: String,
    pub terminal_scheme: String,
    #[serde(default = "default_ui_font_family")]
    pub ui_font_family: String,
    #[serde(default = "default_ui_font_size")]
    pub ui_font_size: u16,
    pub font_family: String,
    pub font_size: u16,
    pub line_height: f32,
    pub cursor_style: CursorStyle,
    pub cursor_blink: bool,
    pub scrollback: u32,
    pub copy_on_select: bool,
    pub webgl_enabled: bool,
    pub opacity: f32,
    pub blur: u32,
    #[serde(default = "default_animations_enabled")]
    pub animations_enabled: bool,
    #[serde(default = "default_animation_speed")]
    pub animation_speed: f32,
    #[serde(default)]
    pub unified_terminal_style: bool,
    #[serde(default = "default_language")]
    pub language: String,
    #[serde(default = "default_auto_check_updates")]
    pub auto_check_updates: bool,
    #[serde(default = "default_db_zoom")]
    pub db_zoom: f32,
    #[serde(default = "default_db_font_family")]
    pub db_font_family: String,
    #[serde(default = "default_right_click_action")]
    pub right_click_action: String,
    #[serde(default = "default_log_highlight_enabled")]
    pub log_highlight_enabled: bool,
    #[serde(default)]
    pub minimize_to_tray: bool,
    #[serde(default = "default_restore_workspace")]
    pub restore_workspace_on_startup: bool,
    #[serde(default)]
    pub app_lock_enabled: bool,
    #[serde(default)]
    pub auto_lock_minutes: u32,
    pub default_reconnect_attempts: u32,
    pub default_reconnect_interval_ms: u64,
}

fn default_ui_theme() -> String {
    "tokyo-night-dark".to_string()
}

fn default_ui_font_family() -> String {
    "-apple-system, BlinkMacSystemFont, \"Segoe UI\", \"PingFang SC\", \"Microsoft YaHei\", sans-serif"
        .to_string()
}

fn default_ui_font_size() -> u16 {
    13
}

fn default_animations_enabled() -> bool {
    true
}

fn default_animation_speed() -> f32 {
    1.0
}

fn default_language() -> String {
    "zh-CN".to_string()
}

fn default_auto_check_updates() -> bool {
    true
}

fn default_db_zoom() -> f32 {
    1.0
}

fn default_db_font_family() -> String {
    "'JetBrains Mono', 'Fira Code', 'Cascadia Code', Consolas, \"Microsoft YaHei\", monospace"
        .to_string()
}

fn default_right_click_action() -> String {
    "paste".to_string()
}

fn default_log_highlight_enabled() -> bool {
    true
}

fn default_restore_workspace() -> bool {
    true
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            theme: default_ui_theme(),
            terminal_scheme: "tokyo-night-dark".to_string(),
            ui_font_family: default_ui_font_family(),
            ui_font_size: default_ui_font_size(),
            font_family: "'JetBrains Mono', 'Fira Code', 'Cascadia Code', Menlo, Consolas, monospace"
                .to_string(),
            font_size: 14,
            line_height: 1.35,
            cursor_style: CursorStyle::Block,
            cursor_blink: true,
            scrollback: 10000,
            copy_on_select: true,
            webgl_enabled: false,
            opacity: 1.0,
            blur: 0,
            animations_enabled: default_animations_enabled(),
            animation_speed: default_animation_speed(),
            unified_terminal_style: false,
            language: default_language(),
            auto_check_updates: default_auto_check_updates(),
            db_zoom: default_db_zoom(),
            db_font_family: default_db_font_family(),
            right_click_action: default_right_click_action(),
            log_highlight_enabled: default_log_highlight_enabled(),
            minimize_to_tray: false,
            restore_workspace_on_startup: default_restore_workspace(),
            app_lock_enabled: false,
            auto_lock_minutes: 0,
            default_reconnect_attempts: 3,
            default_reconnect_interval_ms: 2000,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ConnectionState {
    Disconnected,
    Connecting,
    Authenticating,
    Connected,
    Reconnecting,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionStateEvent {
    pub connection_id: String,
    pub state: ConnectionState,
    pub message: Option<String>,
    pub attempt: Option<u32>,
    pub max_attempts: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalOutputEvent {
    pub connection_id: String,
    pub data_base64: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnownHostEntry {
    pub host_port: String,
    pub key_type: String,
    pub fingerprint: String,
    pub public_key_base64: String,
    pub added_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostKeyPromptEvent {
    pub request_id: String,
    pub connection_id: String,
    pub host: String,
    pub port: u16,
    pub hop_label: Option<String>,
    pub key_type: String,
    pub fingerprint: String,
    pub previous_fingerprint: Option<String>,
    pub is_mismatch: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionInfo {
    pub connection_id: String,
    pub session_id: Option<String>,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_method: AuthMethod,
    pub state: ConnectionState,
    pub connected_at: Option<String>,
    pub proxy_jumps: Vec<String>,
    pub server_banner: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SftpEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub is_symlink: bool,
    pub size: u64,
    pub permissions: u32,
    pub permissions_str: String,
    pub modified_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteTextFile {
    pub content: String,
    pub truncated: bool,
    pub invalid_utf8: bool,
    pub read_only: bool,
    pub size_bytes: u64,
    pub max_bytes: u64,
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum TransferDirection {
    Upload,
    Download,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum TransferStatus {
    Queued,
    Running,
    Paused,
    Completed,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferTask {
    pub id: String,
    pub connection_id: String,
    pub direction: TransferDirection,
    pub local_path: String,
    pub remote_path: String,
    pub file_name: String,
    pub total_bytes: u64,
    pub transferred_bytes: u64,
    pub speed_bytes_per_sec: u64,
    pub status: TransferStatus,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedSshConfigHost {
    pub alias: String,
    pub host_name: String,
    pub port: u16,
    pub user: String,
    pub identity_file: Option<String>,
    pub proxy_jump: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestConnectionResult {
    pub ok: bool,
    pub latency_ms: u64,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub current_version: String,
    pub latest_version: String,
    pub has_update: bool,
    pub release_name: String,
    pub release_notes: String,
    pub published_at: Option<String>,
    pub release_url: String,
    pub asset_name: Option<String>,
    pub asset_size: Option<u64>,
    pub download_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateDownloadProgressEvent {
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub percent: u8,
    pub speed_bytes_per_sec: u64,
    pub status: String,
    pub file_path: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickConnectRequest {
    pub connection_id: String,
    pub target: String,
    pub auth_method: Option<AuthMethod>,
    pub password: Option<String>,
    pub private_key_path: Option<String>,
    pub passphrase: Option<String>,
    pub cols: u32,
    pub rows: u32,
}

// ==================== Database Management Models ====================

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum DbEngine {
    Mysql,
    Mariadb,
    Postgres,
    Sqlite,
    Clickhouse,
    Redis,
    Mongodb,
    Elasticsearch,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DbSslMode {
    Disabled,
    Preferred,
    Required,
    VerifyCa,
    VerifyIdentity,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DbTlsState {
    Encrypted,
    Plaintext,
    DowngradedPlaintext,
    TemporaryOverride,
    NotApplicable,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DbTlsErrorKind {
    ServerUnsupported,
    CertificateInvalid,
    HandshakeIncompatible,
    HandshakeFailed,
    NotTls,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbTlsInfo {
    pub configured_mode: DbSslMode,
    pub effective_mode: DbSslMode,
    pub active: bool,
    pub state: DbTlsState,
    #[serde(default)]
    pub protocol_version: Option<String>,
    #[serde(default)]
    pub cipher: Option<String>,
    #[serde(default)]
    pub temporary_override: bool,
    #[serde(default)]
    pub via_ssh_tunnel: bool,
    #[serde(default)]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbConnection {
    pub id: String,
    pub name: String,
    pub engine: DbEngine,
    #[serde(default = "default_db_host")]
    pub host: String,
    #[serde(default)]
    pub port: u16,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub has_password: bool,
    #[serde(default)]
    pub database: String,
    #[serde(default)]
    pub file_path: Option<String>,
    #[serde(default)]
    pub use_tls: bool,
    #[serde(default)]
    pub ssl_mode: Option<DbSslMode>,
    #[serde(default)]
    pub redis_db: i64,
    #[serde(default)]
    pub auth_source: Option<String>,
    #[serde(default)]
    pub connection_uri: Option<String>,
    #[serde(default)]
    pub group_id: Option<String>,
    #[serde(default)]
    pub ssh_tunnel_session_id: Option<String>,
    #[serde(default)]
    pub environment: Option<String>,
    #[serde(default)]
    pub notes: Option<String>,
    #[serde(default)]
    pub sort_order: i32,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub updated_at: String,
}

fn default_db_host() -> String {
    "127.0.0.1".to_string()
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbSecretInput {
    pub password: Option<String>,
    #[serde(default)]
    pub clear_password: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbTestResult {
    pub ok: bool,
    pub latency_ms: u64,
    pub server_version: Option<String>,
    pub message: String,
    #[serde(default)]
    pub tls_info: Option<DbTlsInfo>,
    #[serde(default)]
    pub tls_error_kind: Option<DbTlsErrorKind>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbConnectResponse {
    pub connection_id: String,
    pub server_version: Option<String>,
    pub namespaces: Vec<DbNamespace>,
    pub tls_info: DbTlsInfo,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbNamespace {
    pub name: String,
    pub meta: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbObjectItem {
    pub name: String,
    pub kind: String,
    pub namespace: String,
    pub row_count: Option<u64>,
    pub size_bytes: Option<u64>,
    pub extra: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbColumnInfo {
    pub name: String,
    pub data_type: String,
    pub nullable: bool,
    pub key_kind: Option<String>,
    pub default_value: Option<String>,
    pub extra: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbQueryResult {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<serde_json::Value>>,
    pub affected_rows: u64,
    pub execution_ms: u64,
    pub raw_json: Option<serde_json::Value>,
    pub message: Option<String>,
    #[serde(default)]
    pub total_rows: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbIndexInfo {
    pub name: String,
    pub columns: Vec<String>,
    pub unique: bool,
    pub primary: bool,
    pub index_type: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbForeignKeyInfo {
    pub name: String,
    pub table: String,
    pub column: String,
    #[serde(default)]
    pub ref_schema: Option<String>,
    pub ref_table: String,
    pub ref_column: String,
    #[serde(default = "default_fk_ordinal")]
    pub ordinal_position: u32,
    pub on_delete: Option<String>,
    pub on_update: Option<String>,
}

fn default_fk_ordinal() -> u32 {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbKeyMatchPair {
    pub column: String,
    pub value: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbLocateRowResult {
    pub found: bool,
    pub page: u64,
    pub row_index_in_page: Option<usize>,
    pub absolute_row_index: Option<u64>,
    pub data: DbQueryResult,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbTableMetadata {
    pub columns: Vec<DbColumnInfo>,
    pub indexes: Vec<DbIndexInfo>,
    pub foreign_keys: Vec<DbForeignKeyInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbErTableNode {
    pub name: String,
    pub columns: Vec<DbColumnInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbErDiagram {
    pub tables: Vec<DbErTableNode>,
    pub relations: Vec<DbForeignKeyInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbRoutineItem {
    pub name: String,
    pub kind: String,
    pub definition: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbDumpTableStat {
    pub table: String,
    pub rows_exported: u64,
    pub schema_exported: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbDumpResult {
    pub sql: String,
    pub table_stats: Vec<DbDumpTableStat>,
    pub total_rows: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MongoIndexInfo {
    pub name: String,
    pub keys_json: String,
    pub unique: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisKeyDetail {
    pub key: String,
    pub key_type: String,
    pub ttl_secs: i64,
    pub value: serde_json::Value,
    pub size_hint: Option<u64>,
    #[serde(default)]
    pub total_items: Option<u64>,
    #[serde(default)]
    pub offset: u64,
    #[serde(default)]
    pub limit: u64,
    #[serde(default)]
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisPrefixPreview {
    pub prefix: String,
    pub count: u64,
    pub sample_keys: Vec<String>,
    pub capped: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbGroup {
    pub id: String,
    pub name: String,
    pub parent_id: Option<String>,
    #[serde(default)]
    pub sort_order: i32,
    #[serde(default)]
    pub collapsed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalShellInfo {
    pub id: String,
    pub name: String,
    pub program: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskMountInfo {
    pub mount: String,
    pub used_gb: f64,
    pub total_gb: f64,
    pub percent: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessInfo {
    pub pid: u32,
    pub user: String,
    pub cpu_percent: f32,
    pub mem_percent: f32,
    pub command: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerMetrics {
    pub hostname: String,
    pub os_info: String,
    pub uptime_secs: u64,
    pub cpu_percent: f32,
    pub mem_used_mb: f64,
    pub mem_total_mb: f64,
    pub swap_used_mb: f64,
    pub swap_total_mb: f64,
    pub disk_used_gb: f64,
    pub disk_total_gb: f64,
    pub disk_percent: f32,
    pub load_1: f32,
    pub load_5: f32,
    pub load_15: f32,
    pub net_rx_bytes: u64,
    pub net_tx_bytes: u64,
    pub sampled_at_ms: i64,
    #[serde(default)]
    pub disks: Vec<DiskMountInfo>,
    #[serde(default)]
    pub top_processes: Vec<ProcessInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshKeyEntry {
    pub name: String,
    pub path: String,
    pub pub_path: Option<String>,
    pub algorithm: String,
    pub public_key: Option<String>,
    pub has_public_key: bool,
    pub modified_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EncryptedBackupSummary {
    pub sessions: usize,
    pub groups: usize,
    pub db_connections: usize,
    pub db_groups: usize,
    pub snippets: usize,
    #[serde(default)]
    pub snapshot_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirDownloadConflict {
    pub remote_path: String,
    pub local_path: String,
    pub kind: String,
    pub is_dir: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirDownloadConflictReport {
    pub conflicts: Vec<DirDownloadConflict>,
    pub total_files: u64,
    pub total_dirs: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchExecResult {
    pub session_id: String,
    pub session_name: String,
    pub host: String,
    pub ok: bool,
    /// Execution outcome status: "ok", "failed", or "unknown" (e.g. channel closed without exit status) (#6)
    #[serde(default)]
    pub status: String,
    pub exit_code: Option<u32>,
    #[serde(default)]
    pub exit_signal: Option<String>,
    pub stdout: String,
    pub stderr: String,
    #[serde(default)]
    pub stdout_truncated: bool,
    #[serde(default)]
    pub stderr_truncated: bool,
    #[serde(default)]
    pub stdout_dropped_bytes: u64,
    #[serde(default)]
    pub stderr_dropped_bytes: u64,
    pub duration_ms: u64,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbSearchHit {
    pub table: String,
    pub matched_rows: u64,
    pub matched_columns: Vec<String>,
    pub sample_columns: Vec<String>,
    pub sample_rows: Vec<Vec<serde_json::Value>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppLockStatus {
    pub enabled: bool,
    pub has_password: bool,
    pub auto_lock_minutes: u32,
}
