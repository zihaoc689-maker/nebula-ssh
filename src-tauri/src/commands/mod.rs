use std::fs;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use base64::Engine;
use chrono::Utc;
use serde::Serialize;
use tauri::{AppHandle, State};
use uuid::Uuid;

use crate::db::DbManager;
use crate::error::{AppError, AppResult};
use crate::local_pty::LocalPtyManager;
use crate::models::{
    AppLockStatus, AppSettings, BatchExecResult, ConnectionInfo, DbColumnInfo, DbConnectResponse,
    DbConnection, DbDumpResult, DbErDiagram, DbGroup, DbKeyMatchPair, DbLocateRowResult,
    DbNamespace,
    DbObjectItem, DbQueryResult, DbRoutineItem, DbSearchHit, DbSecretInput, DbSslMode,
    DbTableMetadata, DbTestResult, DirDownloadConflictReport, EncryptedBackupSummary, HistoryEntry,
    KnownHostEntry,
    LocalShellInfo,
    MongoIndexInfo, ParsedSshConfigHost, PortForwardRule, PortForwardState, QuickConnectRequest,
    RedisKeyDetail, RedisPrefixPreview, RemoteTextFile, ServerMetrics, Session, SessionExportBundle, SessionGroup,
    SessionSecretInput,
    SftpEntry, Snippet, SshKeyEntry, TestConnectionResult, TransferTask, UpdateCheckResult,
};
use crate::ssh::config_parser::{hosts_to_sessions, parse_ssh_config_file};
use crate::ssh::host_key::HostKeyVerifier;
use crate::ssh::keys as ssh_keys;
use crate::ssh::manager::ConnectionManager;
use crate::ssh::sftp::{
    chmod_remote, delete_remote_recursive, download_dir_recursive_with_strategy,
    inspect_dir_download_conflicts, list_local_dir, list_remote_dir, read_remote_text,
    upload_dir_recursive, write_remote_text, DirConflictStrategy, TransferManager,
};
use crate::storage::backup;
use crate::storage::history_db::HistoryDb;
use crate::storage::json_store::JsonStore;
use crate::storage::keychain::KeychainStore;

pub struct AppState {
    pub store: Arc<JsonStore>,
    pub history: Arc<HistoryDb>,
    pub verifier: Arc<HostKeyVerifier>,
    pub connections: Arc<ConnectionManager>,
    pub local_ptys: Arc<LocalPtyManager>,
    pub transfers: Arc<TransferManager>,
    pub databases: Arc<DbManager>,
    pub exit_confirmed: AtomicBool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionsAndGroupsResponse {
    pub groups: Vec<SessionGroup>,
    pub sessions: Vec<Session>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirListingResponse {
    pub path: String,
    pub entries: Vec<SftpEntry>,
}

// ==================== Sessions & Groups ====================

#[tauri::command]
pub fn list_sessions_and_groups(state: State<'_, AppState>) -> AppResult<SessionsAndGroupsResponse> {
    let (groups, sessions) = state.store.load_sessions_and_groups()?;
    Ok(SessionsAndGroupsResponse { groups, sessions })
}

#[tauri::command]
pub fn save_session(
    state: State<'_, AppState>,
    mut session: Session,
    secrets: Option<SessionSecretInput>,
) -> AppResult<Session> {
    let now = Utc::now().to_rfc3339();
    if session.id.trim().is_empty() {
        session.id = Uuid::new_v4().to_string();
        session.created_at = now.clone();
    }
    session.updated_at = now;

    // Ensure every proxy jump hop has an ID
    for hop in &mut session.proxy_jumps {
        if hop.id.trim().is_empty() {
            hop.id = Uuid::new_v4().to_string();
        }
    }

    // Store write-only credentials directly in system Keychain (never stored in JSON or sent back)
    if let Some(sec) = secrets {
        if sec.clear_password {
            KeychainStore::delete_secret(&KeychainStore::session_password_key(&session.id))?;
            session.has_password = false;
        } else if let Some(pw) = sec.password.filter(|p| !p.is_empty()) {
            KeychainStore::set_secret(&KeychainStore::session_password_key(&session.id), &pw)?;
            session.has_password = true;
        }

        if sec.clear_passphrase {
            KeychainStore::delete_secret(&KeychainStore::session_passphrase_key(&session.id))?;
            session.has_passphrase = false;
        } else if let Some(pp) = sec.passphrase.filter(|p| !p.is_empty()) {
            KeychainStore::set_secret(&KeychainStore::session_passphrase_key(&session.id), &pp)?;
            session.has_passphrase = true;
        }

        for hop_sec in sec.hop_secrets {
            if let Some(hop) = session
                .proxy_jumps
                .iter_mut()
                .find(|h| h.id == hop_sec.hop_id)
            {
                if hop_sec.clear_password {
                    KeychainStore::delete_secret(&KeychainStore::hop_password_key(
                        &session.id,
                        &hop.id,
                    ))?;
                    hop.has_password = false;
                } else if let Some(pw) = hop_sec.password.filter(|p| !p.is_empty()) {
                    KeychainStore::set_secret(
                        &KeychainStore::hop_password_key(&session.id, &hop.id),
                        &pw,
                    )?;
                    hop.has_password = true;
                }

                if hop_sec.clear_passphrase {
                    KeychainStore::delete_secret(&KeychainStore::hop_passphrase_key(
                        &session.id,
                        &hop.id,
                    ))?;
                    hop.has_passphrase = false;
                } else if let Some(pp) = hop_sec.passphrase.filter(|p| !p.is_empty()) {
                    KeychainStore::set_secret(
                        &KeychainStore::hop_passphrase_key(&session.id, &hop.id),
                        &pp,
                    )?;
                    hop.has_passphrase = true;
                }
            }
        }
    }

    let (groups, mut sessions) = state.store.load_sessions_and_groups()?;
    if let Some(existing) = sessions.iter_mut().find(|s| s.id == session.id) {
        *existing = session.clone();
    } else {
        sessions.push(session.clone());
    }
    state.store.save_sessions_and_groups(&groups, &sessions)?;
    Ok(session)
}

#[tauri::command]
pub fn delete_session(state: State<'_, AppState>, session_id: String) -> AppResult<()> {
    let (groups, mut sessions) = state.store.load_sessions_and_groups()?;
    if let Some(found) = sessions.iter().find(|s| s.id == session_id) {
        let hop_ids: Vec<String> = found.proxy_jumps.iter().map(|h| h.id.clone()).collect();
        KeychainStore::delete_session_secrets(&session_id, &hop_ids);
    }
    sessions.retain(|s| s.id != session_id);
    state.store.save_sessions_and_groups(&groups, &sessions)?;
    Ok(())
}

#[tauri::command]
pub fn save_group(state: State<'_, AppState>, mut group: SessionGroup) -> AppResult<SessionGroup> {
    if group.id.trim().is_empty() {
        group.id = Uuid::new_v4().to_string();
    }
    let (mut groups, sessions) = state.store.load_sessions_and_groups()?;
    if let Some(existing) = groups.iter_mut().find(|g| g.id == group.id) {
        *existing = group.clone();
    } else {
        groups.push(group.clone());
    }
    state.store.save_sessions_and_groups(&groups, &sessions)?;
    Ok(group)
}

#[tauri::command]
pub fn delete_group(state: State<'_, AppState>, group_id: String) -> AppResult<()> {
    let (mut groups, mut sessions) = state.store.load_sessions_and_groups()?;
    let parent_id = groups
        .iter()
        .find(|g| g.id == group_id)
        .and_then(|g| g.parent_id.clone());

    for g in &mut groups {
        if g.parent_id.as_deref() == Some(group_id.as_str()) {
            g.parent_id = parent_id.clone();
        }
    }
    for s in &mut sessions {
        if s.group_id.as_deref() == Some(group_id.as_str()) {
            s.group_id = parent_id.clone();
        }
    }
    groups.retain(|g| g.id != group_id);
    state.store.save_sessions_and_groups(&groups, &sessions)?;
    Ok(())
}

#[tauri::command]
pub fn reorder_tree(
    state: State<'_, AppState>,
    groups: Vec<SessionGroup>,
    sessions: Vec<Session>,
) -> AppResult<()> {
    state.store.save_sessions_and_groups(&groups, &sessions)
}

#[tauri::command]
pub fn export_sessions_json(state: State<'_, AppState>) -> AppResult<String> {
    let (groups, sessions) = state.store.load_sessions_and_groups()?;
    // Credentials are never stored in Session structs, so exported JSON is always secret-free.
    let bundle = SessionExportBundle {
        version: 1,
        exported_at: Utc::now().to_rfc3339(),
        groups,
        sessions,
    };
    Ok(serde_json::to_string_pretty(&bundle)?)
}

#[tauri::command]
pub fn export_sessions_to_file(
    state: State<'_, AppState>,
    path: Option<String>,
) -> AppResult<String> {
    let json = export_sessions_json(state)?;
    let target = match path.filter(|p| !p.trim().is_empty()) {
        Some(p) => std::path::PathBuf::from(p),
        None => {
            let base = dirs::download_dir()
                .or_else(dirs::desktop_dir)
                .or_else(dirs::home_dir)
                .unwrap_or_else(|| std::path::PathBuf::from("."));
            let stamp = Utc::now().format("%Y-%m-%d_%H%M%S");
            base.join(format!("nebula-ssh-sessions-{}.json", stamp))
        }
    };
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(&target, json)?;
    let canonical = fs::canonicalize(&target).unwrap_or(target);
    let display = canonical
        .to_string_lossy()
        .strip_prefix(r"\\?\")
        .map(|s| s.to_string())
        .unwrap_or_else(|| canonical.to_string_lossy().to_string());
    Ok(display)
}

#[tauri::command]
pub fn reveal_in_folder(path: String) -> AppResult<()> {
    let target = std::path::PathBuf::from(&path);
    #[cfg(target_os = "windows")]
    {
        if target.is_file() {
            std::process::Command::new("explorer")
                .arg(format!("/select,{}", path))
                .spawn()?;
        } else {
            std::process::Command::new("explorer").arg(&path).spawn()?;
        }
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg("-R")
            .arg(&path)
            .spawn()?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let dir = target.parent().unwrap_or(target.as_path());
        std::process::Command::new("xdg-open").arg(dir).spawn()?;
    }
    Ok(())
}

#[tauri::command]
pub async fn test_session_connection(
    app: AppHandle,
    state: State<'_, AppState>,
    session: Session,
    secrets: Option<SessionSecretInput>,
) -> AppResult<TestConnectionResult> {
    state
        .connections
        .test_connection(app, &session, secrets.as_ref())
        .await
}

#[tauri::command]
pub fn import_sessions_json(
    state: State<'_, AppState>,
    json_content: String,
) -> AppResult<SessionsAndGroupsResponse> {
    let bundle: SessionExportBundle = serde_json::from_str(&json_content)?;
    let (mut groups, mut sessions) = state.store.load_sessions_and_groups()?;

    for g in bundle.groups {
        if let Some(existing) = groups.iter_mut().find(|x| x.id == g.id) {
            *existing = g;
        } else {
            groups.push(g);
        }
    }
    for mut s in bundle.sessions {
        // Imported sessions do not carry keychain secrets
        s.has_password = false;
        s.has_passphrase = false;
        for hop in &mut s.proxy_jumps {
            hop.has_password = false;
            hop.has_passphrase = false;
        }
        if let Some(existing) = sessions.iter_mut().find(|x| x.id == s.id) {
            *existing = s;
        } else {
            sessions.push(s);
        }
    }
    state.store.save_sessions_and_groups(&groups, &sessions)?;
    Ok(SessionsAndGroupsResponse { groups, sessions })
}

#[tauri::command]
pub fn preview_ssh_config(path: Option<String>) -> AppResult<Vec<ParsedSshConfigHost>> {
    parse_ssh_config_file(path.as_deref())
}

#[tauri::command]
pub fn import_ssh_config_hosts(
    state: State<'_, AppState>,
    selected_hosts: Vec<ParsedSshConfigHost>,
    all_hosts: Vec<ParsedSshConfigHost>,
    group_id: Option<String>,
) -> AppResult<SessionsAndGroupsResponse> {
    let imported = hosts_to_sessions(&selected_hosts, &all_hosts, group_id);
    let (groups, mut sessions) = state.store.load_sessions_and_groups()?;
    let base_order = sessions.len() as i32;
    for (idx, mut s) in imported.into_iter().enumerate() {
        s.sort_order = base_order + idx as i32;
        sessions.push(s);
    }
    state.store.save_sessions_and_groups(&groups, &sessions)?;
    Ok(SessionsAndGroupsResponse { groups, sessions })
}

// ==================== SSH Connections ====================

#[tauri::command]
pub async fn connect_session(
    app: AppHandle,
    state: State<'_, AppState>,
    connection_id: String,
    session_id: String,
    cols: u32,
    rows: u32,
) -> AppResult<ConnectionInfo> {
    state
        .connections
        .connect_session(app, connection_id, session_id, cols, rows)
        .await
}

#[tauri::command]
pub async fn connect_quick(
    app: AppHandle,
    state: State<'_, AppState>,
    request: QuickConnectRequest,
) -> AppResult<ConnectionInfo> {
    state.connections.connect_quick(app, request).await
}

#[tauri::command]
pub async fn disconnect_connection(
    state: State<'_, AppState>,
    connection_id: String,
) -> AppResult<()> {
    state.connections.disconnect(&connection_id).await
}

#[tauri::command]
pub async fn reconnect_connection(
    app: AppHandle,
    state: State<'_, AppState>,
    connection_id: String,
) -> AppResult<ConnectionInfo> {
    state.connections.reconnect(app, &connection_id).await
}

#[tauri::command]
pub async fn send_terminal_input(
    state: State<'_, AppState>,
    connection_id: String,
    data_base64: String,
) -> AppResult<()> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data_base64)
        .map_err(|e| AppError::InvalidInput(format!("Invalid base64 input: {}", e)))?;
    state.connections.send_input(&connection_id, bytes).await
}

#[tauri::command]
pub async fn resize_terminal(
    state: State<'_, AppState>,
    connection_id: String,
    cols: u32,
    rows: u32,
) -> AppResult<()> {
    state.connections.resize(&connection_id, cols, rows).await
}

#[tauri::command]
pub async fn get_connection_info(
    state: State<'_, AppState>,
    connection_id: String,
) -> AppResult<ConnectionInfo> {
    state.connections.get_info(&connection_id).await
}

#[tauri::command]
pub async fn respond_host_key(
    state: State<'_, AppState>,
    request_id: String,
    accept: bool,
) -> AppResult<()> {
    state.verifier.respond(&request_id, accept).await
}

#[tauri::command]
pub fn list_known_hosts(state: State<'_, AppState>) -> AppResult<Vec<KnownHostEntry>> {
    state.store.load_known_hosts()
}

#[tauri::command]
pub fn delete_known_host(state: State<'_, AppState>, host_port: String) -> AppResult<()> {
    let mut hosts = state.store.load_known_hosts()?;
    hosts.retain(|h| h.host_port != host_port);
    state.store.save_known_hosts(&hosts)
}

// ==================== Port Forwarding ====================

#[tauri::command]
pub async fn list_port_forwards(
    state: State<'_, AppState>,
    connection_id: String,
) -> AppResult<Vec<PortForwardState>> {
    state.connections.list_port_forwards(&connection_id).await
}

#[tauri::command]
pub async fn start_port_forward(
    state: State<'_, AppState>,
    connection_id: String,
    mut rule: PortForwardRule,
) -> AppResult<PortForwardState> {
    if rule.id.trim().is_empty() {
        rule.id = Uuid::new_v4().to_string();
    }
    state
        .connections
        .start_port_forward(&connection_id, rule)
        .await
}

#[tauri::command]
pub async fn stop_port_forward(
    state: State<'_, AppState>,
    connection_id: String,
    rule_id: String,
) -> AppResult<()> {
    state
        .connections
        .stop_port_forward(&connection_id, &rule_id)
        .await
}

#[tauri::command]
pub async fn remove_port_forward(
    state: State<'_, AppState>,
    connection_id: String,
    rule_id: String,
) -> AppResult<()> {
    state
        .connections
        .remove_port_forward(&connection_id, &rule_id)
        .await
}

// ==================== SFTP & Local Filesystem ====================

#[tauri::command]
pub fn sftp_list_local(path: Option<String>) -> AppResult<DirListingResponse> {
    let (resolved, entries) = list_local_dir(path.as_deref())?;
    Ok(DirListingResponse {
        path: resolved,
        entries,
    })
}

#[tauri::command]
pub async fn sftp_list_remote(
    state: State<'_, AppState>,
    connection_id: String,
    path: String,
) -> AppResult<DirListingResponse> {
    let sftp = state.connections.get_or_open_sftp(&connection_id).await?;
    let (resolved, entries) = list_remote_dir(&sftp, &path).await?;
    Ok(DirListingResponse {
        path: resolved,
        entries,
    })
}

#[tauri::command]
pub async fn sftp_upload(
    app: AppHandle,
    state: State<'_, AppState>,
    connection_id: String,
    local_path: String,
    remote_path: String,
) -> AppResult<TransferTask> {
    let sftp = state.connections.get_or_open_sftp(&connection_id).await?;
    state
        .transfers
        .start_upload(app, connection_id, sftp, local_path, remote_path)
        .await
}

#[tauri::command]
pub async fn sftp_download(
    app: AppHandle,
    state: State<'_, AppState>,
    connection_id: String,
    remote_path: String,
    local_path: String,
) -> AppResult<TransferTask> {
    let sftp = state.connections.get_or_open_sftp(&connection_id).await?;
    state
        .transfers
        .start_download(app, connection_id, sftp, remote_path, local_path)
        .await
}

#[tauri::command]
pub async fn sftp_delete_remote(
    state: State<'_, AppState>,
    connection_id: String,
    path: String,
    is_dir: bool,
) -> AppResult<()> {
    let sftp = state.connections.get_or_open_sftp(&connection_id).await?;
    if is_dir {
        sftp.remove_dir(&path)
            .await
            .map_err(|e| AppError::Sftp(e.to_string()))?;
    } else {
        sftp.remove_file(&path)
            .await
            .map_err(|e| AppError::Sftp(e.to_string()))?;
    }
    Ok(())
}

#[tauri::command]
pub async fn sftp_rename_remote(
    state: State<'_, AppState>,
    connection_id: String,
    old_path: String,
    new_path: String,
) -> AppResult<()> {
    let sftp = state.connections.get_or_open_sftp(&connection_id).await?;
    sftp.rename(&old_path, &new_path)
        .await
        .map_err(|e| AppError::Sftp(e.to_string()))
}

#[tauri::command]
pub async fn sftp_mkdir_remote(
    state: State<'_, AppState>,
    connection_id: String,
    path: String,
) -> AppResult<()> {
    let sftp = state.connections.get_or_open_sftp(&connection_id).await?;
    sftp.create_dir(&path)
        .await
        .map_err(|e| AppError::Sftp(e.to_string()))
}

#[tauri::command]
pub async fn sftp_chmod_remote(
    state: State<'_, AppState>,
    connection_id: String,
    path: String,
    mode: u32,
) -> AppResult<()> {
    let sftp = state.connections.get_or_open_sftp(&connection_id).await?;
    chmod_remote(&sftp, &path, mode).await
}

#[tauri::command]
pub async fn sftp_read_text(
    state: State<'_, AppState>,
    connection_id: String,
    path: String,
) -> AppResult<RemoteTextFile> {
    let sftp = state.connections.get_or_open_sftp(&connection_id).await?;
    read_remote_text(&sftp, &path).await
}

#[tauri::command]
pub async fn sftp_write_text(
    state: State<'_, AppState>,
    connection_id: String,
    path: String,
    content: String,
) -> AppResult<()> {
    let sftp = state.connections.get_or_open_sftp(&connection_id).await?;
    write_remote_text(&sftp, &path, &content).await
}

#[tauri::command]
pub fn sftp_delete_local(path: String, is_dir: bool) -> AppResult<()> {
    if is_dir {
        fs::remove_dir_all(&path)?;
    } else {
        fs::remove_file(&path)?;
    }
    Ok(())
}

#[tauri::command]
pub fn sftp_rename_local(old_path: String, new_path: String) -> AppResult<()> {
    fs::rename(&old_path, &new_path)?;
    Ok(())
}

#[tauri::command]
pub async fn sftp_list_transfers(state: State<'_, AppState>) -> AppResult<Vec<TransferTask>> {
    Ok(state.transfers.list().await)
}

#[tauri::command]
pub async fn sftp_pause_transfer(
    app: AppHandle,
    state: State<'_, AppState>,
    transfer_id: String,
) -> AppResult<()> {
    state.transfers.pause(&app, &transfer_id).await
}

#[tauri::command]
pub async fn sftp_resume_transfer(
    app: AppHandle,
    state: State<'_, AppState>,
    transfer_id: String,
) -> AppResult<()> {
    state.transfers.resume(&app, &transfer_id).await
}

#[tauri::command]
pub async fn sftp_cancel_transfer(
    app: AppHandle,
    state: State<'_, AppState>,
    transfer_id: String,
) -> AppResult<()> {
    state.transfers.cancel(&app, &transfer_id).await
}

#[tauri::command]
pub async fn sftp_clear_finished_transfers(state: State<'_, AppState>) -> AppResult<()> {
    state.transfers.clear_finished().await;
    Ok(())
}

// ==================== Snippets & Command History ====================

#[tauri::command]
pub fn list_snippets(state: State<'_, AppState>) -> AppResult<Vec<Snippet>> {
    state.store.load_snippets()
}

#[tauri::command]
pub fn save_snippet(state: State<'_, AppState>, mut snippet: Snippet) -> AppResult<Snippet> {
    let now = Utc::now().to_rfc3339();
    if snippet.id.trim().is_empty() {
        snippet.id = Uuid::new_v4().to_string();
        snippet.created_at = now.clone();
    }
    snippet.updated_at = now;

    let mut snippets = state.store.load_snippets()?;
    if let Some(existing) = snippets.iter_mut().find(|s| s.id == snippet.id) {
        *existing = snippet.clone();
    } else {
        snippets.push(snippet.clone());
    }
    state.store.save_snippets(&snippets)?;
    Ok(snippet)
}

#[tauri::command]
pub fn delete_snippet(state: State<'_, AppState>, snippet_id: String) -> AppResult<()> {
    let mut snippets = state.store.load_snippets()?;
    snippets.retain(|s| s.id != snippet_id);
    state.store.save_snippets(&snippets)
}

#[tauri::command]
pub fn add_history_entry(
    state: State<'_, AppState>,
    session_id: Option<String>,
    session_name: String,
    command: String,
) -> AppResult<HistoryEntry> {
    state
        .history
        .add_entry(session_id.as_deref(), &session_name, &command)
}

#[tauri::command]
pub fn search_history(
    state: State<'_, AppState>,
    session_id: Option<String>,
    query: Option<String>,
    limit: Option<usize>,
) -> AppResult<Vec<HistoryEntry>> {
    state
        .history
        .search(session_id.as_deref(), query.as_deref(), limit.unwrap_or(200))
}

#[tauri::command]
pub fn delete_history_entry(state: State<'_, AppState>, id: i64) -> AppResult<()> {
    state.history.delete_entry(id)
}

#[tauri::command]
pub fn clear_history(state: State<'_, AppState>, session_id: Option<String>) -> AppResult<()> {
    state.history.clear(session_id.as_deref())
}

// ==================== Settings ====================

#[tauri::command]
pub fn get_settings(state: State<'_, AppState>) -> AppResult<AppSettings> {
    state.store.load_settings()
}

#[tauri::command]
pub fn save_settings(state: State<'_, AppState>, settings: AppSettings) -> AppResult<AppSettings> {
    state.store.save_settings(&settings)?;
    Ok(settings)
}

// ==================== App Updates ====================

#[tauri::command]
pub fn get_app_version() -> String {
    crate::updater::current_app_version()
}

#[tauri::command]
pub async fn check_for_update() -> AppResult<UpdateCheckResult> {
    crate::updater::check_github_update().await
}

#[tauri::command]
pub async fn download_update(
    app: AppHandle,
    download_url: String,
    asset_name: String,
    launch_after: bool,
) -> AppResult<String> {
    crate::updater::download_update_asset(&app, &download_url, &asset_name, launch_after).await
}

#[tauri::command]
pub fn open_external_url(url: String) -> AppResult<()> {
    crate::updater::open_external_url(&url)
}

#[tauri::command]
pub fn launch_downloaded_installer(path: String) -> AppResult<()> {
    crate::updater::launch_installer_or_open(&std::path::PathBuf::from(path))
}

// ==================== Database Management ====================

#[tauri::command]
pub fn list_db_connections(state: State<'_, AppState>) -> AppResult<Vec<DbConnection>> {
    state.store.load_db_connections()
}

#[tauri::command]
pub fn save_db_connection(
    state: State<'_, AppState>,
    mut connection: DbConnection,
    secrets: Option<DbSecretInput>,
) -> AppResult<DbConnection> {
    let mut dbs = state.store.load_db_connections()?;
    let now = Utc::now().to_rfc3339();
    if connection.id.is_empty() {
        connection.id = Uuid::new_v4().to_string();
        connection.created_at = now.clone();
        connection.sort_order = dbs.len() as i32;
    }
    connection.updated_at = now;

    if let Some(sec) = secrets {
        if sec.clear_password {
            KeychainStore::delete_secret(&KeychainStore::db_password_key(&connection.id))?;
            connection.has_password = false;
        } else if let Some(pw) = sec.password.as_deref().filter(|p| !p.is_empty()) {
            KeychainStore::set_secret(&KeychainStore::db_password_key(&connection.id), pw)?;
            connection.has_password = true;
        }
    }

    if let Some(existing) = dbs.iter_mut().find(|d| d.id == connection.id) {
        *existing = connection.clone();
    } else {
        dbs.push(connection.clone());
    }
    state.store.save_db_connections(&dbs)?;
    Ok(connection)
}

#[tauri::command]
pub fn delete_db_connection(state: State<'_, AppState>, id: String) -> AppResult<()> {
    let mut dbs = state.store.load_db_connections()?;
    dbs.retain(|d| d.id != id);
    state.store.save_db_connections(&dbs)?;
    KeychainStore::delete_db_secrets(&id);
    Ok(())
}

#[tauri::command]
pub async fn test_db_connection(
    app: AppHandle,
    state: State<'_, AppState>,
    connection: DbConnection,
    secrets: Option<DbSecretInput>,
) -> AppResult<DbTestResult> {
    Ok(state
        .databases
        .test_connection(app, &connection, secrets.as_ref())
        .await)
}

#[tauri::command]
pub async fn connect_db(
    app: AppHandle,
    state: State<'_, AppState>,
    runtime_id: String,
    db_id: String,
    ssl_mode_override: Option<DbSslMode>,
) -> AppResult<DbConnectResponse> {
    state
        .databases
        .connect(app, runtime_id, &db_id, ssl_mode_override)
        .await
}

#[tauri::command]
pub async fn quick_connect_db(
    app: AppHandle,
    state: State<'_, AppState>,
    runtime_id: String,
    connection: DbConnection,
    secrets: Option<DbSecretInput>,
    ssl_mode_override: Option<DbSslMode>,
) -> AppResult<DbConnectResponse> {
    state
        .databases
        .connect_ephemeral(app, runtime_id, connection, secrets, ssl_mode_override)
        .await
}

#[tauri::command]
pub async fn disconnect_db(state: State<'_, AppState>, runtime_id: String) -> AppResult<()> {
    state.databases.disconnect(&runtime_id).await;
    Ok(())
}

#[tauri::command]
pub async fn db_list_namespaces(
    state: State<'_, AppState>,
    runtime_id: String,
) -> AppResult<Vec<DbNamespace>> {
    state.databases.list_namespaces(&runtime_id).await
}

#[tauri::command]
pub async fn db_list_objects(
    state: State<'_, AppState>,
    runtime_id: String,
    namespace: String,
    pattern: Option<String>,
) -> AppResult<Vec<DbObjectItem>> {
    state
        .databases
        .list_objects(&runtime_id, &namespace, pattern.as_deref())
        .await
}

#[tauri::command]
pub async fn db_describe_object(
    state: State<'_, AppState>,
    runtime_id: String,
    namespace: String,
    object: String,
) -> AppResult<Vec<DbColumnInfo>> {
    state
        .databases
        .describe_object(&runtime_id, &namespace, &object)
        .await
}

#[tauri::command]
pub async fn db_preview_object(
    state: State<'_, AppState>,
    runtime_id: String,
    namespace: String,
    object: String,
    limit: Option<u64>,
    offset: Option<u64>,
    filter_json: Option<String>,
    where_clause: Option<String>,
    order_by: Option<String>,
    order_dir: Option<String>,
    sort_json: Option<String>,
    projection_json: Option<String>,
) -> AppResult<DbQueryResult> {
    state
        .databases
        .preview_object(
            &runtime_id,
            &namespace,
            &object,
            limit.unwrap_or(100),
            offset.unwrap_or(0),
            filter_json.as_deref(),
            where_clause.as_deref(),
            order_by.as_deref(),
            order_dir.as_deref(),
            sort_json.as_deref(),
            projection_json.as_deref(),
        )
        .await
}

#[tauri::command]
pub async fn db_cancel_query(
    state: State<'_, AppState>,
    runtime_id: String,
    query_id: Option<String>,
) -> AppResult<()> {
    state
        .databases
        .cancel_query(&runtime_id, query_id.as_deref())
        .await
}

#[tauri::command]
pub async fn db_tx_begin(
    state: State<'_, AppState>,
    runtime_id: String,
    namespace: Option<String>,
) -> AppResult<()> {
    state
        .databases
        .tx_begin(&runtime_id, namespace.as_deref())
        .await
}

#[tauri::command]
pub async fn db_tx_commit(state: State<'_, AppState>, runtime_id: String) -> AppResult<()> {
    state.databases.tx_commit(&runtime_id).await
}

#[tauri::command]
pub async fn db_tx_rollback(state: State<'_, AppState>, runtime_id: String) -> AppResult<()> {
    state.databases.tx_rollback(&runtime_id).await
}

#[tauri::command]
pub async fn db_tx_status(state: State<'_, AppState>, runtime_id: String) -> AppResult<bool> {
    state.databases.has_active_tx(&runtime_id).await
}

#[tauri::command]
pub async fn db_get_table_metadata(
    state: State<'_, AppState>,
    runtime_id: String,
    namespace: String,
    table: String,
) -> AppResult<DbTableMetadata> {
    state
        .databases
        .get_table_metadata(&runtime_id, &namespace, &table)
        .await
}

#[tauri::command]
pub async fn db_get_er_diagram(
    state: State<'_, AppState>,
    runtime_id: String,
    namespace: String,
) -> AppResult<DbErDiagram> {
    state
        .databases
        .get_er_diagram(&runtime_id, &namespace)
        .await
}

#[tauri::command]
pub async fn db_list_routines(
    state: State<'_, AppState>,
    runtime_id: String,
    namespace: String,
) -> AppResult<Vec<DbRoutineItem>> {
    state
        .databases
        .list_routines(&runtime_id, &namespace)
        .await
}

#[tauri::command]
pub async fn db_get_routine_definition(
    state: State<'_, AppState>,
    runtime_id: String,
    namespace: String,
    name: String,
    kind: String,
) -> AppResult<String> {
    state
        .databases
        .get_routine_definition(&runtime_id, &namespace, &name, &kind)
        .await
}

#[tauri::command]
pub async fn db_dump_sql(
    state: State<'_, AppState>,
    runtime_id: String,
    namespace: String,
    tables: Vec<String>,
    include_schema: bool,
    include_data: bool,
) -> AppResult<DbDumpResult> {
    state
        .databases
        .dump_sql(&runtime_id, &namespace, &tables, include_schema, include_data)
        .await
}

#[tauri::command]
pub fn db_split_sqlite_statements(sql: String) -> AppResult<Vec<String>> {
    crate::db::advanced::sqlite_split_statements_native(&sql)
}

#[tauri::command]
pub async fn db_redis_key_memory(
    state: State<'_, AppState>,
    runtime_id: String,
    namespace: String,
    key: String,
) -> AppResult<Option<u64>> {
    state
        .databases
        .redis_key_memory(&runtime_id, &namespace, &key)
        .await
}

#[tauri::command]
pub async fn db_redis_preview_delete_prefix(
    state: State<'_, AppState>,
    runtime_id: String,
    namespace: String,
    literal_prefix: String,
) -> AppResult<RedisPrefixPreview> {
    state
        .databases
        .redis_preview_delete_prefix(&runtime_id, &namespace, &literal_prefix)
        .await
}

#[tauri::command]
pub async fn db_redis_delete_pattern(
    state: State<'_, AppState>,
    runtime_id: String,
    namespace: String,
    pattern: String,
    literal_prefix: Option<String>,
) -> AppResult<u64> {
    state
        .databases
        .redis_delete_pattern(&runtime_id, &namespace, &pattern, literal_prefix.as_deref())
        .await
}

#[tauri::command]
pub async fn db_redis_edit_collection(
    state: State<'_, AppState>,
    runtime_id: String,
    namespace: String,
    key: String,
    key_type: String,
    action: String,
    field: Option<String>,
    value: Option<String>,
    score: Option<f64>,
) -> AppResult<()> {
    state
        .databases
        .redis_edit_collection(
            &runtime_id,
            &namespace,
            &key,
            &key_type,
            &action,
            field.as_deref(),
            value.as_deref(),
            score,
        )
        .await
}

#[tauri::command]
pub async fn db_mongo_aggregate(
    state: State<'_, AppState>,
    runtime_id: String,
    namespace: String,
    collection: String,
    pipeline_json: String,
) -> AppResult<DbQueryResult> {
    state
        .databases
        .mongo_aggregate(&runtime_id, &namespace, &collection, &pipeline_json)
        .await
}

#[tauri::command]
pub async fn db_mongo_list_indexes(
    state: State<'_, AppState>,
    runtime_id: String,
    namespace: String,
    collection: String,
) -> AppResult<Vec<MongoIndexInfo>> {
    state
        .databases
        .mongo_list_indexes(&runtime_id, &namespace, &collection)
        .await
}

#[tauri::command]
pub async fn db_mongo_create_index(
    state: State<'_, AppState>,
    runtime_id: String,
    namespace: String,
    collection: String,
    keys_json: String,
    unique: bool,
) -> AppResult<String> {
    state
        .databases
        .mongo_create_index(&runtime_id, &namespace, &collection, &keys_json, unique)
        .await
}

#[tauri::command]
pub async fn db_execute_query(
    state: State<'_, AppState>,
    runtime_id: String,
    namespace: Option<String>,
    query: String,
    query_id: Option<String>,
) -> AppResult<DbQueryResult> {
    state
        .databases
        .execute_query(&runtime_id, namespace.as_deref(), &query, query_id.as_deref())
        .await
}

#[tauri::command]
pub async fn db_redis_get_key(
    state: State<'_, AppState>,
    runtime_id: String,
    namespace: String,
    key: String,
    offset: Option<u64>,
    limit: Option<u64>,
) -> AppResult<RedisKeyDetail> {
    state
        .databases
        .redis_get_key(
            &runtime_id,
            &namespace,
            &key,
            offset.unwrap_or(0),
            limit.unwrap_or(500),
        )
        .await
}

#[tauri::command]
pub async fn db_redis_set_key(
    state: State<'_, AppState>,
    runtime_id: String,
    namespace: String,
    key: String,
    key_type: String,
    value: serde_json::Value,
    ttl_secs: Option<i64>,
    preserve_ttl: Option<bool>,
    overwrite: Option<bool>,
) -> AppResult<()> {
    state
        .databases
        .redis_set_key_value(
            &runtime_id,
            &namespace,
            &key,
            &key_type,
            value,
            ttl_secs,
            preserve_ttl.unwrap_or(false),
            overwrite.unwrap_or(false),
        )
        .await
}

#[tauri::command]
pub async fn db_redis_delete_key(
    state: State<'_, AppState>,
    runtime_id: String,
    namespace: String,
    key: String,
) -> AppResult<u64> {
    state
        .databases
        .redis_delete_key_item(&runtime_id, &namespace, &key)
        .await
}

#[tauri::command]
pub async fn db_mongo_insert_doc(
    state: State<'_, AppState>,
    runtime_id: String,
    namespace: String,
    collection: String,
    doc_json: String,
) -> AppResult<serde_json::Value> {
    state
        .databases
        .mongo_insert(&runtime_id, &namespace, &collection, &doc_json)
        .await
}

#[tauri::command]
pub async fn db_mongo_update_doc(
    state: State<'_, AppState>,
    runtime_id: String,
    namespace: String,
    collection: String,
    filter_json: String,
    replacement_json: String,
) -> AppResult<u64> {
    state
        .databases
        .mongo_update(
            &runtime_id,
            &namespace,
            &collection,
            &filter_json,
            &replacement_json,
        )
        .await
}

#[tauri::command]
pub async fn db_mongo_delete_doc(
    state: State<'_, AppState>,
    runtime_id: String,
    namespace: String,
    collection: String,
    filter_json: String,
) -> AppResult<u64> {
    state
        .databases
        .mongo_delete(&runtime_id, &namespace, &collection, &filter_json)
        .await
}

#[tauri::command]
pub async fn db_es_request(
    state: State<'_, AppState>,
    runtime_id: String,
    method: String,
    path: String,
    body_json: Option<String>,
) -> AppResult<DbQueryResult> {
    state
        .databases
        .es_request(&runtime_id, &method, &path, body_json.as_deref())
        .await
}

#[tauri::command]
pub async fn db_execute_batch(
    state: State<'_, AppState>,
    runtime_id: String,
    namespace: Option<String>,
    statements: Vec<String>,
    max_affected_per_statement: Option<u64>,
    min_affected_per_statement: Option<u64>,
) -> AppResult<DbQueryResult> {
    state
        .databases
        .execute_batch(
            &runtime_id,
            namespace.as_deref(),
            statements,
            max_affected_per_statement,
            min_affected_per_statement,
        )
        .await
}

// ==================== Database Groups ====================

#[tauri::command]
pub fn list_db_groups(state: State<'_, AppState>) -> AppResult<Vec<DbGroup>> {
    state.store.load_db_groups()
}

#[tauri::command]
pub fn save_db_group(state: State<'_, AppState>, mut group: DbGroup) -> AppResult<DbGroup> {
    let mut groups = state.store.load_db_groups()?;
    if group.id.trim().is_empty() {
        group.id = Uuid::new_v4().to_string();
    }
    if let Some(pos) = groups.iter().position(|g| g.id == group.id) {
        groups[pos] = group.clone();
    } else {
        groups.push(group.clone());
    }
    state.store.save_db_groups(&groups)?;
    Ok(group)
}

#[tauri::command]
pub fn delete_db_group(state: State<'_, AppState>, group_id: String) -> AppResult<()> {
    let mut groups = state.store.load_db_groups()?;
    let parent_id = groups
        .iter()
        .find(|g| g.id == group_id)
        .and_then(|g| g.parent_id.clone());
    groups.retain(|g| g.id != group_id);
    for g in &mut groups {
        if g.parent_id.as_deref() == Some(&group_id) {
            g.parent_id = parent_id.clone();
        }
    }
    state.store.save_db_groups(&groups)?;

    let mut dbs = state.store.load_db_connections()?;
    for d in &mut dbs {
        if d.group_id.as_deref() == Some(&group_id) {
            d.group_id = parent_id.clone();
        }
    }
    state.store.save_db_connections(&dbs)?;
    Ok(())
}

#[tauri::command]
pub fn reorder_db_tree(
    state: State<'_, AppState>,
    groups: Vec<DbGroup>,
    connections: Vec<DbConnection>,
) -> AppResult<()> {
    state.store.save_db_groups(&groups)?;
    state.store.save_db_connections(&connections)?;
    Ok(())
}

// ==================== Local Terminal PTY ====================

#[tauri::command]
pub fn list_local_shells() -> Vec<LocalShellInfo> {
    LocalPtyManager::list_shells()
}

#[tauri::command]
pub async fn open_local_terminal(
    app: AppHandle,
    state: State<'_, AppState>,
    connection_id: String,
    shell_id: Option<String>,
    cwd: Option<String>,
    cols: u16,
    rows: u16,
) -> AppResult<LocalShellInfo> {
    state
        .local_ptys
        .open(app, connection_id, shell_id, cwd, cols, rows)
        .await
}

#[tauri::command]
pub async fn send_local_input(
    state: State<'_, AppState>,
    connection_id: String,
    data: String,
) -> AppResult<()> {
    state.local_ptys.send_input(&connection_id, &data).await
}

#[tauri::command]
pub async fn resize_local_terminal(
    state: State<'_, AppState>,
    connection_id: String,
    cols: u16,
    rows: u16,
) -> AppResult<()> {
    state.local_ptys.resize(&connection_id, cols, rows).await
}

#[tauri::command]
pub async fn close_local_terminal(
    state: State<'_, AppState>,
    connection_id: String,
) -> AppResult<()> {
    state.local_ptys.close(&connection_id).await
}

// ==================== Server Metrics & File Utilities ====================

#[tauri::command]
pub async fn get_server_metrics(
    state: State<'_, AppState>,
    connection_id: String,
) -> AppResult<ServerMetrics> {
    state.connections.get_server_metrics(&connection_id).await
}

#[tauri::command]
pub fn save_text_file(path: String, content: String) -> AppResult<String> {
    let target = std::path::PathBuf::from(path.trim());
    if let Some(parent) = target.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    fs::write(&target, content)?;
    Ok(target.to_string_lossy().to_string())
}

// ==================== SSH Key Manager, Remote Process, Recursive SFTP & Encrypted Backup ====================

#[tauri::command]
pub fn list_ssh_keys() -> AppResult<Vec<SshKeyEntry>> {
    ssh_keys::list_ssh_keys()
}

#[tauri::command]
pub fn generate_ssh_key(
    name: String,
    algorithm: String,
    passphrase: Option<String>,
    comment: String,
) -> AppResult<SshKeyEntry> {
    ssh_keys::generate_ssh_key(&name, &algorithm, passphrase.as_deref(), &comment)
}

#[tauri::command]
pub fn delete_ssh_key(path: String) -> AppResult<()> {
    ssh_keys::delete_ssh_key(&path)
}

#[tauri::command]
pub async fn deploy_public_key(
    state: State<'_, AppState>,
    connection_id: String,
    public_key: String,
) -> AppResult<String> {
    state
        .connections
        .deploy_public_key(&connection_id, &public_key)
        .await
}

#[tauri::command]
pub async fn kill_remote_process(
    state: State<'_, AppState>,
    connection_id: String,
    pid: u32,
    signal: String,
) -> AppResult<()> {
    state
        .connections
        .kill_remote_process(&connection_id, pid, &signal)
        .await
}

#[tauri::command]
pub async fn sftp_upload_dir(
    state: State<'_, AppState>,
    connection_id: String,
    local_dir: String,
    remote_dir: String,
) -> AppResult<u64> {
    let sftp = state.connections.get_or_open_sftp(&connection_id).await?;
    upload_dir_recursive(&sftp, std::path::Path::new(&local_dir), &remote_dir).await
}

#[tauri::command]
pub async fn sftp_inspect_dir_download_conflicts(
    state: State<'_, AppState>,
    connection_id: String,
    remote_dir: String,
    local_dir: String,
) -> AppResult<DirDownloadConflictReport> {
    let sftp = state.connections.get_or_open_sftp(&connection_id).await?;
    inspect_dir_download_conflicts(&sftp, &remote_dir, std::path::Path::new(&local_dir)).await
}

#[tauri::command]
pub async fn sftp_download_dir(
    state: State<'_, AppState>,
    connection_id: String,
    remote_dir: String,
    local_dir: String,
    conflict_strategy: Option<String>,
) -> AppResult<u64> {
    let sftp = state.connections.get_or_open_sftp(&connection_id).await?;
    let strategy = DirConflictStrategy::from_opt_str(conflict_strategy.as_deref());
    download_dir_recursive_with_strategy(
        &sftp,
        &remote_dir,
        std::path::Path::new(&local_dir),
        strategy,
    )
    .await
}

#[tauri::command]
pub async fn sftp_delete_remote_recursive(
    state: State<'_, AppState>,
    connection_id: String,
    path: String,
    is_dir: bool,
) -> AppResult<()> {
    let sftp = state.connections.get_or_open_sftp(&connection_id).await?;
    delete_remote_recursive(&sftp, &path, is_dir).await
}

#[tauri::command]
pub fn export_encrypted_backup_to_file(
    state: State<'_, AppState>,
    file_path: String,
    password: String,
) -> AppResult<String> {
    let encrypted = backup::export_encrypted_backup(&state.store, &password)?;
    let target = std::path::PathBuf::from(file_path.trim());
    if let Some(parent) = target.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    fs::write(&target, encrypted)?;
    Ok(target.to_string_lossy().to_string())
}

#[tauri::command]
pub fn preview_encrypted_backup(
    content: String,
    password: String,
) -> AppResult<EncryptedBackupSummary> {
    backup::preview_encrypted_backup(&content, &password)
}

#[tauri::command]
pub fn import_encrypted_backup(
    state: State<'_, AppState>,
    content: String,
    password: String,
) -> AppResult<EncryptedBackupSummary> {
    backup::import_encrypted_backup(&state.store, &content, &password)
}

// ==================== Multi-Host Batch Exec ====================

#[tauri::command]
pub async fn ssh_batch_exec(
    app: AppHandle,
    state: State<'_, AppState>,
    session_ids: Vec<String>,
    command: String,
    timeout_secs: Option<u64>,
) -> AppResult<Vec<BatchExecResult>> {
    if session_ids.is_empty() {
        return Err(AppError::InvalidInput("Please select at least one SSH session".into()));
    }
    if command.trim().is_empty() {
        return Err(AppError::InvalidInput("Command cannot be empty".into()));
    }
    Ok(state
        .connections
        .batch_exec(app, session_ids, command, timeout_secs.unwrap_or(30))
        .await)
}

// ==================== Global Find in Database ====================

#[tauri::command]
pub async fn db_search_database(
    state: State<'_, AppState>,
    runtime_id: String,
    namespace: String,
    keyword: String,
    max_rows_per_table: Option<u32>,
) -> AppResult<Vec<DbSearchHit>> {
    state
        .databases
        .search_database(
            &runtime_id,
            &namespace,
            &keyword,
            max_rows_per_table.unwrap_or(5),
        )
        .await
}

#[tauri::command]
pub async fn db_locate_fk_row(
    state: State<'_, AppState>,
    runtime_id: String,
    namespace: String,
    table: String,
    pairs: Vec<DbKeyMatchPair>,
    page_size: u64,
) -> AppResult<DbLocateRowResult> {
    state
        .databases
        .locate_foreign_key_row(&runtime_id, &namespace, &table, &pairs, page_size)
        .await
}

// ==================== App Master Lock Password ====================

#[tauri::command]
pub fn get_app_lock_status(state: State<'_, AppState>) -> AppResult<AppLockStatus> {
    let settings = state.store.load_settings().unwrap_or_default();
    let has_password = KeychainStore::get_secret(KeychainStore::app_lock_hash_key())
        .ok()
        .flatten()
        .map(|s| !s.is_empty())
        .unwrap_or(false);
    Ok(AppLockStatus {
        enabled: settings.app_lock_enabled && has_password,
        has_password,
        auto_lock_minutes: settings.auto_lock_minutes,
    })
}

#[tauri::command]
pub fn set_app_lock_password(
    state: State<'_, AppState>,
    current_password: Option<String>,
    new_password: String,
) -> AppResult<AppLockStatus> {
    if new_password.len() < 4 {
        return Err(AppError::InvalidInput(
            "Lock password must be at least 4 characters".into(),
        ));
    }
    if let Some(existing) = KeychainStore::get_secret(KeychainStore::app_lock_hash_key())? {
        if !existing.is_empty() {
            let cur = current_password.unwrap_or_default();
            if !KeychainStore::verify_app_lock_hash(&cur, &existing) {
                return Err(AppError::InvalidInput("Current lock password is incorrect".into()));
            }
        }
    }
    let hashed = KeychainStore::hash_app_lock_password(&new_password);
    KeychainStore::set_secret(KeychainStore::app_lock_hash_key(), &hashed)?;
    let mut settings = state.store.load_settings().unwrap_or_default();
    settings.app_lock_enabled = true;
    state.store.save_settings(&settings)?;
    Ok(AppLockStatus {
        enabled: true,
        has_password: true,
        auto_lock_minutes: settings.auto_lock_minutes,
    })
}

#[tauri::command]
pub fn verify_app_lock_password(password: String) -> AppResult<bool> {
    let Some(stored) = KeychainStore::get_secret(KeychainStore::app_lock_hash_key())? else {
        return Ok(true);
    };
    if stored.is_empty() {
        return Ok(true);
    }
    Ok(KeychainStore::verify_app_lock_hash(&password, &stored))
}

#[tauri::command]
pub fn clear_app_lock_password(
    state: State<'_, AppState>,
    current_password: String,
) -> AppResult<AppLockStatus> {
    if let Some(existing) = KeychainStore::get_secret(KeychainStore::app_lock_hash_key())? {
        if !existing.is_empty() && !KeychainStore::verify_app_lock_hash(&current_password, &existing)
        {
            return Err(AppError::InvalidInput("Current lock password is incorrect".into()));
        }
    }
    KeychainStore::delete_secret(KeychainStore::app_lock_hash_key())?;
    let mut settings = state.store.load_settings().unwrap_or_default();
    settings.app_lock_enabled = false;
    settings.auto_lock_minutes = 0;
    state.store.save_settings(&settings)?;
    Ok(AppLockStatus {
        enabled: false,
        has_password: false,
        auto_lock_minutes: 0,
    })
}

#[tauri::command]
pub fn confirm_app_exit(app: AppHandle, state: State<'_, AppState>) {
    state.exit_confirmed.store(true, Ordering::SeqCst);
    app.exit(0);
}
