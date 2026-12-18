use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use base64::Engine;
use chrono::Utc;
use russh::ChannelMsg;
use russh_sftp::client::SftpSession;
use tauri::{AppHandle, Emitter};
use tokio::net::TcpListener;
use tokio::sync::{mpsc, oneshot, watch, Mutex, RwLock};

use crate::error::{AppError, AppResult};
use crate::models::{
    AuthMethod, BatchExecResult, ConnectionInfo, ConnectionState, ConnectionStateEvent,
    PortForwardRule, PortForwardState, QuickConnectRequest, Session, TerminalOutputEvent,
};
use crate::ssh::client::{
    connect_with_proxy_jumps, AuthCredentials, ConnectedChain, HopSpec, RemoteForwardMap,
    SharedSshHandle,
};
use crate::ssh::config_parser::parse_user_host_port;
use crate::ssh::host_key::HostKeyVerifier;
use crate::ssh::monitor::fetch_server_metrics;
use crate::ssh::port_forward::PortForwardManager;
use crate::ssh::sftp::open_sftp_session;
use crate::storage::json_store::JsonStore;
use crate::storage::keychain::KeychainStore;

pub struct SshTunnelHandle {
    pub local_port: u16,
    stop_tx: Option<oneshot::Sender<()>>,
    _chain: ConnectedChain,
}

impl Drop for SshTunnelHandle {
    fn drop(&mut self) {
        if let Some(tx) = self.stop_tx.take() {
            let _ = tx.send(());
        }
    }
}

pub enum ShellCommand {
    Input(Vec<u8>),
    Resize(u32, u32),
    Close,
}

#[derive(Clone)]
pub struct ConnectionProfile {
    pub session_id: Option<String>,
    pub name: String,
    pub target: HopSpec,
    pub jumps: Vec<HopSpec>,
    pub port_forwards: Vec<PortForwardRule>,
    pub reconnect_attempts: u32,
    pub reconnect_interval_ms: u64,
    pub keepalive_interval_sec: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ShellTermination {
    ManualDisconnect,
    RemoteExitStatus(u32),
    RemoteExitSignal(String),
    UnexpectedDrop,
}

fn classify_shell_termination(
    manual_disconnect: bool,
    remote_exit_status: Option<u32>,
    remote_exit_signal: Option<String>,
) -> ShellTermination {
    if manual_disconnect {
        ShellTermination::ManualDisconnect
    } else if let Some(code) = remote_exit_status {
        ShellTermination::RemoteExitStatus(code)
    } else if let Some(sig) = remote_exit_signal {
        ShellTermination::RemoteExitSignal(sig)
    } else {
        ShellTermination::UnexpectedDrop
    }
}

fn should_auto_reconnect(termination: &ShellTermination, max_attempts: u32) -> bool {
    matches!(termination, ShellTermination::UnexpectedDrop) && max_attempts > 0
}

async fn disconnect_chain(chain: ConnectedChain) {
    {
        let guard = chain.target_handle.read().await;
        let _ = guard
            .disconnect(russh::Disconnect::ByApplication, "User disconnected", "en")
            .await;
    }
    for jump in chain._jump_handles.into_iter().rev() {
        let _ = jump
            .disconnect(russh::Disconnect::ByApplication, "User disconnected", "en")
            .await;
    }
}

struct ActiveConnection {
    connection_id: String,
    profile: ConnectionProfile,
    state: Mutex<ConnectionState>,
    connected_at: Mutex<Option<String>>,
    shell_tx: Mutex<Option<mpsc::UnboundedSender<ShellCommand>>>,
    chain: Mutex<Option<ConnectedChain>>,
    sftp: Mutex<Option<Arc<SftpSession>>>,
    port_forwards: Arc<PortForwardManager>,
    remote_forwards: RemoteForwardMap,
    manual_disconnect: Arc<AtomicBool>,
    cancel_tx: watch::Sender<bool>,
    cancel_rx: watch::Receiver<bool>,
    last_size: Mutex<(u32, u32)>,
}

impl ActiveConnection {
    fn is_cancelled(&self) -> bool {
        self.manual_disconnect.load(Ordering::SeqCst) || *self.cancel_rx.borrow()
    }

    fn trigger_cancel(&self) {
        self.manual_disconnect.store(true, Ordering::SeqCst);
        let _ = self.cancel_tx.send(true);
    }

    async fn wait_cancelled(&self) {
        let mut rx = self.cancel_rx.clone();
        if *rx.borrow() || self.manual_disconnect.load(Ordering::SeqCst) {
            return;
        }
        while rx.changed().await.is_ok() {
            if *rx.borrow() || self.manual_disconnect.load(Ordering::SeqCst) {
                return;
            }
        }
    }
}

pub struct ConnectionManager {
    store: Arc<JsonStore>,
    verifier: Arc<HostKeyVerifier>,
    connections: RwLock<HashMap<String, Arc<ActiveConnection>>>,
}

impl ConnectionManager {
    pub fn new(store: Arc<JsonStore>, verifier: Arc<HostKeyVerifier>) -> Self {
        Self {
            store,
            verifier,
            connections: RwLock::new(HashMap::new()),
        }
    }

    pub async fn connect_session(
        self: &Arc<Self>,
        app: AppHandle,
        connection_id: String,
        session_id: String,
        cols: u32,
        rows: u32,
    ) -> AppResult<ConnectionInfo> {
        let session = self
            .store
            .get_session(&session_id)?
            .ok_or_else(|| AppError::NotFound(format!("Session {} not found", session_id)))?;
        let profile = self.profile_from_session(&session)?;
        self.start_connection(app, connection_id, profile, cols, rows)
            .await
    }

    pub async fn connect_quick(
        self: &Arc<Self>,
        app: AppHandle,
        req: QuickConnectRequest,
    ) -> AppResult<ConnectionInfo> {
        let (username, host, port) = parse_user_host_port(&req.target).ok_or_else(|| {
            AppError::InvalidInput("Invalid quick connect format. Expected user@host:port".into())
        })?;
        let settings = self.store.load_settings().unwrap_or_default();
        let auth_method = req.auth_method.unwrap_or_else(|| {
            if req.password.is_some() {
                AuthMethod::Password
            } else if req.private_key_path.is_some() {
                AuthMethod::PublicKey
            } else {
                AuthMethod::Agent
            }
        });
        let formatted_host = if host.contains(':') {
            format!("[{}]", host)
        } else {
            host.clone()
        };
        let name = format!("{}@{}:{}", username, formatted_host, port);
        let profile = ConnectionProfile {
            session_id: None,
            name,
            target: HopSpec {
                host,
                port,
                label: None,
                auth: AuthCredentials {
                    username,
                    auth_method,
                    password: req.password,
                    private_key_path: req.private_key_path,
                    passphrase: req.passphrase,
                },
            },
            jumps: Vec::new(),
            port_forwards: Vec::new(),
            reconnect_attempts: settings.default_reconnect_attempts,
            reconnect_interval_ms: settings.default_reconnect_interval_ms,
            keepalive_interval_sec: 30,
        };
        self.start_connection(app, req.connection_id, profile, req.cols, req.rows)
            .await
    }

    async fn start_connection(
        self: &Arc<Self>,
        app: AppHandle,
        connection_id: String,
        profile: ConnectionProfile,
        cols: u32,
        rows: u32,
    ) -> AppResult<ConnectionInfo> {
        // Tear down existing connection with same id if reconnecting manually
        let _ = self.disconnect(&connection_id).await;

        let remote_forwards: RemoteForwardMap = Arc::new(RwLock::new(HashMap::new()));
        let pf_manager = Arc::new(PortForwardManager::new(
            connection_id.clone(),
            app.clone(),
            remote_forwards.clone(),
        ));
        pf_manager.sync_rules(profile.port_forwards.clone()).await;

        let (cancel_tx, cancel_rx) = watch::channel(false);
        let active = Arc::new(ActiveConnection {
            connection_id: connection_id.clone(),
            profile: profile.clone(),
            state: Mutex::new(ConnectionState::Connecting),
            connected_at: Mutex::new(None),
            shell_tx: Mutex::new(None),
            chain: Mutex::new(None),
            sftp: Mutex::new(None),
            port_forwards: pf_manager,
            remote_forwards,
            manual_disconnect: Arc::new(AtomicBool::new(false)),
            cancel_tx,
            cancel_rx,
            last_size: Mutex::new((cols.max(20), rows.max(5))),
        });

        let superseded = {
            let mut map = self.connections.write().await;
            map.insert(connection_id.clone(), active.clone())
        };
        if let Some(old) = superseded {
            old.trigger_cancel();
            self.cleanup_active_resources(&old).await;
        }

        let info = self.build_info(&active).await;
        let manager = self.clone();
        tokio::spawn(async move {
            manager.connection_lifecycle(app, active).await;
        });

        Ok(info)
    }

    async fn is_active_valid(&self, active: &Arc<ActiveConnection>) -> bool {
        if active.is_cancelled() {
            return false;
        }
        let map = self.connections.read().await;
        map.get(&active.connection_id)
            .map(|curr| Arc::ptr_eq(curr, active))
            .unwrap_or(false)
    }

    async fn cleanup_active_resources(&self, active: &ActiveConnection) {
        if let Some(tx) = active.shell_tx.lock().await.take() {
            let _ = tx.send(ShellCommand::Close);
        }
        {
            let mut sftp_guard = active.sftp.lock().await;
            *sftp_guard = None;
        }
        let chain = active.chain.lock().await.take();
        let target_handle = chain.as_ref().map(|c| c.target_handle.clone());
        active.port_forwards.stop_all(target_handle).await;
        if let Some(c) = chain {
            disconnect_chain(c).await;
        }
    }

    async fn connection_lifecycle(
        self: Arc<Self>,
        app: AppHandle,
        active: Arc<ActiveConnection>,
    ) {
        let max_attempts = active.profile.reconnect_attempts;
        let interval = Duration::from_millis(active.profile.reconnect_interval_ms.max(500));
        let mut attempt: u32 = 0;

        loop {
            if !self.is_active_valid(&active).await {
                self.cleanup_active_resources(&active).await;
                self.set_state(&app, &active, ConnectionState::Disconnected, None, None, None)
                    .await;
                break;
            }

            if attempt == 0 {
                self.set_state(&app, &active, ConnectionState::Connecting, None, None, None)
                    .await;
            } else {
                self.set_state(
                    &app,
                    &active,
                    ConnectionState::Reconnecting,
                    Some(format!("Reconnecting ({}/{})...", attempt, max_attempts)),
                    Some(attempt),
                    Some(max_attempts),
                )
                .await;
                tokio::select! {
                    biased;
                    _ = active.wait_cancelled() => {
                        self.cleanup_active_resources(&active).await;
                        self.set_state(
                            &app,
                            &active,
                            ConnectionState::Disconnected,
                            None,
                            None,
                            None,
                        )
                        .await;
                        break;
                    }
                    _ = tokio::time::sleep(interval) => {}
                }
                if !self.is_active_valid(&active).await {
                    self.cleanup_active_resources(&active).await;
                    self.set_state(
                        &app,
                        &active,
                        ConnectionState::Disconnected,
                        None,
                        None,
                        None,
                    )
                    .await;
                    break;
                }
            }

            let app_auth = app.clone();
            let cid = active.connection_id.clone();
            let active_auth = active.clone();
            let connect_fut = connect_with_proxy_jumps(
                &app,
                &active.connection_id,
                self.verifier.clone(),
                active.remote_forwards.clone(),
                &active.profile.jumps,
                &active.profile.target,
                active.profile.keepalive_interval_sec,
                move || {
                    if !active_auth.is_cancelled() {
                        let _ = app_auth.emit(
                            "ssh-connection-state",
                            ConnectionStateEvent {
                                connection_id: cid.clone(),
                                state: ConnectionState::Authenticating,
                                message: None,
                                attempt: None,
                                max_attempts: None,
                            },
                        );
                    }
                },
            );

            let connect_res = tokio::select! {
                biased;
                _ = active.wait_cancelled() => {
                    self.cleanup_active_resources(&active).await;
                    self.set_state(
                        &app,
                        &active,
                        ConnectionState::Disconnected,
                        None,
                        None,
                        None,
                    )
                    .await;
                    break;
                }
                res = connect_fut => res,
            };

            match connect_res {
                Ok(chain) => {
                    // Guard against disconnect/replacement that raced with handshake completion.
                    if !self.is_active_valid(&active).await {
                        disconnect_chain(chain).await;
                        self.set_state(
                            &app,
                            &active,
                            ConnectionState::Disconnected,
                            None,
                            None,
                            None,
                        )
                        .await;
                        break;
                    }

                    let handle = chain.target_handle.clone();
                    {
                        let mut c = active.chain.lock().await;
                        *c = Some(chain);
                    }
                    {
                        let mut sftp_guard = active.sftp.lock().await;
                        *sftp_guard = None;
                    }

                    // Re-check after installing chain in case disconnect raced right before lock.
                    if !self.is_active_valid(&active).await {
                        self.cleanup_active_resources(&active).await;
                        self.set_state(
                            &app,
                            &active,
                            ConnectionState::Disconnected,
                            None,
                            None,
                            None,
                        )
                        .await;
                        break;
                    }

                    // Open PTY + shell (cancellable while awaiting remote channel setup)
                    let (cols, rows) = *active.last_size.lock().await;
                    let shell_res = tokio::select! {
                        biased;
                        _ = active.wait_cancelled() => {
                            self.cleanup_active_resources(&active).await;
                            self.set_state(
                                &app,
                                &active,
                                ConnectionState::Disconnected,
                                None,
                                None,
                                None,
                            )
                            .await;
                            break;
                        }
                        res = self.open_shell_channel(&handle, cols, rows) => res,
                    };

                    match shell_res {
                        Ok(mut channel) => {
                            if !self.is_active_valid(&active).await {
                                let _ = channel.eof().await;
                                let _ = channel.close().await;
                                self.cleanup_active_resources(&active).await;
                                self.set_state(
                                    &app,
                                    &active,
                                    ConnectionState::Disconnected,
                                    None,
                                    None,
                                    None,
                                )
                                .await;
                                break;
                            }

                            let (tx, mut rx) = mpsc::unbounded_channel::<ShellCommand>();
                            let unified_style = self
                                .store
                                .load_settings()
                                .map(|s| s.unified_terminal_style)
                                .unwrap_or(false);
                            if unified_style {
                                let tx_init = tx.clone();
                                let active_init = active.clone();
                                tokio::spawn(async move {
                                    tokio::select! {
                                        biased;
                                        _ = active_init.wait_cancelled() => {}
                                        _ = tokio::time::sleep(Duration::from_millis(380)) => {
                                            if !active_init.is_cancelled() {
                                                let _ = tx_init.send(ShellCommand::Input(
                                                    UNIFIED_SHELL_INIT_SCRIPT.as_bytes().to_vec(),
                                                ));
                                            }
                                        }
                                    }
                                });
                            }
                            {
                                let mut shell_guard = active.shell_tx.lock().await;
                                *shell_guard = Some(tx);
                            }
                            {
                                let mut ts = active.connected_at.lock().await;
                                *ts = Some(Utc::now().to_rfc3339());
                            }

                            self.set_state(
                                &app,
                                &active,
                                ConnectionState::Connected,
                                None,
                                None,
                                None,
                            )
                            .await;

                            // Start auto-start port forward rules, stopping immediately if cancelled mid-way
                            let mut cancelled_during_pf = false;
                            for rule in &active.profile.port_forwards {
                                if !self.is_active_valid(&active).await {
                                    cancelled_during_pf = true;
                                    break;
                                }
                                if rule.auto_start {
                                    let _ = active
                                        .port_forwards
                                        .start_rule(handle.clone(), rule.clone())
                                        .await;
                                }
                            }
                            if cancelled_during_pf || !self.is_active_valid(&active).await {
                                let _ = channel.eof().await;
                                let _ = channel.close().await;
                                self.cleanup_active_resources(&active).await;
                                self.set_state(
                                    &app,
                                    &active,
                                    ConnectionState::Disconnected,
                                    None,
                                    None,
                                    None,
                                )
                                .await;
                                break;
                            }

                            // Run interactive shell loop
                            let mut remote_exit_status: Option<u32> = None;
                            let mut remote_exit_signal: Option<String> = None;
                            let mut saw_eof = false;
                            let eof_grace = tokio::time::sleep(Duration::from_secs(86400));
                            tokio::pin!(eof_grace);

                            loop {
                                tokio::select! {
                                    biased;
                                    _ = active.wait_cancelled() => {
                                        let _ = channel.eof().await;
                                        let _ = channel.close().await;
                                        break;
                                    }
                                    _ = &mut eof_grace, if saw_eof => {
                                        break;
                                    }
                                    cmd = rx.recv() => {
                                        match cmd {
                                            Some(ShellCommand::Input(bytes)) => {
                                                if channel.data(&bytes[..]).await.is_err() {
                                                    break;
                                                }
                                            }
                                            Some(ShellCommand::Resize(c, r)) => {
                                                let _ = channel.window_change(c, r, 0, 0).await;
                                            }
                                            Some(ShellCommand::Close) | None => {
                                                let _ = channel.eof().await;
                                                let _ = channel.close().await;
                                                break;
                                            }
                                        }
                                    }
                                    msg = channel.wait() => {
                                        match msg {
                                            Some(ChannelMsg::Data { data }) => {
                                                emit_terminal_bytes(&app, &active.connection_id, data.as_ref());
                                            }
                                            Some(ChannelMsg::ExtendedData { data, .. }) => {
                                                emit_terminal_bytes(&app, &active.connection_id, data.as_ref());
                                            }
                                            Some(ChannelMsg::ExitStatus { exit_status }) => {
                                                remote_exit_status = Some(exit_status);
                                            }
                                            Some(ChannelMsg::ExitSignal { signal_name, .. }) => {
                                                remote_exit_signal = Some(format!("{:?}", signal_name));
                                            }
                                            Some(ChannelMsg::Eof) => {
                                                // RFC 4254 servers (e.g. OpenSSH) often send EOF before exit-status + Close;
                                                // give a short grace period so ExitStatus is captured before breaking.
                                                if !saw_eof {
                                                    saw_eof = true;
                                                    eof_grace.as_mut().reset(
                                                        tokio::time::Instant::now() + Duration::from_millis(250)
                                                    );
                                                }
                                            }
                                            Some(ChannelMsg::Close) | None => {
                                                break;
                                            }
                                            _ => {}
                                        }
                                    }
                                }
                            }

                            // Shell ended: clean up port forwards, SFTP, shell channel, and SSH transport
                            self.cleanup_active_resources(&active).await;

                            let termination = classify_shell_termination(
                                !self.is_active_valid(&active).await,
                                remote_exit_status,
                                remote_exit_signal,
                            );

                            match termination {
                                ShellTermination::ManualDisconnect => {
                                    self.set_state(
                                        &app,
                                        &active,
                                        ConnectionState::Disconnected,
                                        Some("Disconnected".into()),
                                        None,
                                        None,
                                    )
                                    .await;
                                    break;
                                }
                                ShellTermination::RemoteExitStatus(code) => {
                                    let msg = format!("Remote shell exited (status {})", code);
                                    emit_terminal_bytes(
                                        &app,
                                        &active.connection_id,
                                        format!("\r\n\x1b[90m[Nebula SSH] {}.\x1b[0m\r\n", msg)
                                            .as_bytes(),
                                    );
                                    self.set_state(
                                        &app,
                                        &active,
                                        ConnectionState::Disconnected,
                                        Some(msg),
                                        None,
                                        None,
                                    )
                                    .await;
                                    break;
                                }
                                ShellTermination::RemoteExitSignal(sig) => {
                                    let msg =
                                        format!("Remote shell terminated by signal ({})", sig);
                                    emit_terminal_bytes(
                                        &app,
                                        &active.connection_id,
                                        format!("\r\n\x1b[90m[Nebula SSH] {}.\x1b[0m\r\n", msg)
                                            .as_bytes(),
                                    );
                                    self.set_state(
                                        &app,
                                        &active,
                                        ConnectionState::Disconnected,
                                        Some(msg),
                                        None,
                                        None,
                                    )
                                    .await;
                                    break;
                                }
                                ShellTermination::UnexpectedDrop => {
                                    if !should_auto_reconnect(&termination, max_attempts) {
                                        self.set_state(
                                            &app,
                                            &active,
                                            ConnectionState::Disconnected,
                                            Some("Connection closed by remote host".into()),
                                            None,
                                            None,
                                        )
                                        .await;
                                        break;
                                    }
                                    emit_terminal_bytes(
                                        &app,
                                        &active.connection_id,
                                        b"\r\n\x1b[33m[Nebula SSH] Connection lost. Attempting to reconnect...\x1b[0m\r\n",
                                    );
                                    attempt = 1;
                                }
                            }
                        }
                        Err(e) => {
                            self.cleanup_active_resources(&active).await;
                            if !self.is_active_valid(&active).await {
                                self.set_state(
                                    &app,
                                    &active,
                                    ConnectionState::Disconnected,
                                    None,
                                    None,
                                    None,
                                )
                                .await;
                                break;
                            }
                            let err_msg = e.to_string();
                            if attempt < max_attempts {
                                attempt += 1;
                            } else {
                                self.set_state(
                                    &app,
                                    &active,
                                    ConnectionState::Disconnected,
                                    Some(err_msg),
                                    None,
                                    None,
                                )
                                .await;
                                break;
                            }
                        }
                    }
                }
                Err(e) => {
                    if !self.is_active_valid(&active).await {
                        self.set_state(
                            &app,
                            &active,
                            ConnectionState::Disconnected,
                            None,
                            None,
                            None,
                        )
                        .await;
                        break;
                    }
                    let err_msg = e.to_string();
                    // Do not auto-retry if host key was explicitly rejected or auth failed on initial try
                    let is_fatal = err_msg.contains("rejected") || err_msg.contains("Host key");
                    if !is_fatal && attempt < max_attempts {
                        attempt += 1;
                    } else {
                        emit_terminal_bytes(
                            &app,
                            &active.connection_id,
                            format!("\r\n\x1b[31m[Nebula SSH] {}\x1b[0m\r\n", err_msg).as_bytes(),
                        );
                        self.set_state(
                            &app,
                            &active,
                            ConnectionState::Disconnected,
                            Some(err_msg),
                            None,
                            None,
                        )
                        .await;
                        break;
                    }
                }
            }
        }
    }

    async fn open_shell_channel(
        &self,
        handle: &SharedSshHandle,
        cols: u32,
        rows: u32,
    ) -> AppResult<russh::Channel<russh::client::Msg>> {
        let channel = {
            let guard = handle.read().await;
            guard
                .channel_open_session()
                .await
                .map_err(|e| AppError::Ssh(format!("Failed to open shell channel: {}", e)))?
        };
        channel
            .request_pty(false, "xterm-256color", cols, rows, 0, 0, &[])
            .await
            .map_err(|e| AppError::Ssh(format!("PTY request failed: {}", e)))?;
        channel
            .request_shell(false)
            .await
            .map_err(|e| AppError::Ssh(format!("Shell request failed: {}", e)))?;
        Ok(channel)
    }

    pub async fn send_input(&self, connection_id: &str, data: Vec<u8>) -> AppResult<()> {
        let active = self.get_active(connection_id).await?;
        let tx = active.shell_tx.lock().await.clone();
        if let Some(tx) = tx {
            tx.send(ShellCommand::Input(data))
                .map_err(|_| AppError::Ssh("Shell channel is closed".into()))?;
            Ok(())
        } else {
            Err(AppError::Ssh("Connection is not active".into()))
        }
    }

    pub async fn resize(&self, connection_id: &str, cols: u32, rows: u32) -> AppResult<()> {
        let active = self.get_active(connection_id).await?;
        {
            let mut sz = active.last_size.lock().await;
            *sz = (cols.max(20), rows.max(5));
        }
        let tx = active.shell_tx.lock().await.clone();
        if let Some(tx) = tx {
            let _ = tx.send(ShellCommand::Resize(cols.max(20), rows.max(5)));
        }
        Ok(())
    }

    pub async fn disconnect(&self, connection_id: &str) -> AppResult<()> {
        self.verifier.cancel_for_connection(connection_id).await;
        let active = {
            let mut map = self.connections.write().await;
            map.remove(connection_id)
        };
        if let Some(active) = active {
            active.trigger_cancel();
            self.cleanup_active_resources(&active).await;
        }
        Ok(())
    }

    pub async fn reconnect(
        self: &Arc<Self>,
        app: AppHandle,
        connection_id: &str,
    ) -> AppResult<ConnectionInfo> {
        let (profile, (cols, rows)) = {
            let active = self.get_active(connection_id).await?;
            let sz = *active.last_size.lock().await;
            (active.profile.clone(), sz)
        };
        self.start_connection(app, connection_id.to_string(), profile, cols, rows)
            .await
    }

    pub async fn get_info(&self, connection_id: &str) -> AppResult<ConnectionInfo> {
        let active = self.get_active(connection_id).await?;
        Ok(self.build_info(&active).await)
    }

    pub async fn get_or_open_sftp(&self, connection_id: &str) -> AppResult<Arc<SftpSession>> {
        let active = self.get_active(connection_id).await?;
        {
            let guard = active.sftp.lock().await;
            if let Some(sftp) = guard.as_ref() {
                return Ok(sftp.clone());
            }
        }
        let handle = {
            let guard = active.chain.lock().await;
            guard
                .as_ref()
                .map(|c| c.target_handle.clone())
                .ok_or_else(|| AppError::Sftp("SSH connection is not established".into()))?
        };
        let sftp = {
            let guard = handle.read().await;
            open_sftp_session(&guard).await?
        };
        let mut guard = active.sftp.lock().await;
        *guard = Some(sftp.clone());
        Ok(sftp)
    }

    pub async fn list_port_forwards(&self, connection_id: &str) -> AppResult<Vec<PortForwardState>> {
        let active = self.get_active(connection_id).await?;
        Ok(active.port_forwards.list_states().await)
    }

    pub async fn start_port_forward(
        &self,
        connection_id: &str,
        rule: PortForwardRule,
    ) -> AppResult<PortForwardState> {
        let active = self.get_active(connection_id).await?;
        let handle = {
            let guard = active.chain.lock().await;
            guard
                .as_ref()
                .map(|c| c.target_handle.clone())
                .ok_or_else(|| AppError::Ssh("SSH connection is not established".into()))?
        };
        active.port_forwards.start_rule(handle, rule).await
    }

    pub async fn stop_port_forward(&self, connection_id: &str, rule_id: &str) -> AppResult<()> {
        let active = self.get_active(connection_id).await?;
        let handle = active
            .chain
            .lock()
            .await
            .as_ref()
            .map(|c| c.target_handle.clone());
        active.port_forwards.stop_rule(handle, rule_id).await
    }

    pub async fn remove_port_forward(&self, connection_id: &str, rule_id: &str) -> AppResult<()> {
        let active = self.get_active(connection_id).await?;
        let handle = active
            .chain
            .lock()
            .await
            .as_ref()
            .map(|c| c.target_handle.clone());
        active.port_forwards.remove_rule(handle, rule_id).await
    }

    async fn get_active(&self, connection_id: &str) -> AppResult<Arc<ActiveConnection>> {
        let map = self.connections.read().await;
        map.get(connection_id)
            .cloned()
            .ok_or_else(|| AppError::NotFound(format!("Connection {} not found", connection_id)))
    }

    async fn build_info(&self, active: &ActiveConnection) -> ConnectionInfo {
        ConnectionInfo {
            connection_id: active.connection_id.clone(),
            session_id: active.profile.session_id.clone(),
            name: active.profile.name.clone(),
            host: active.profile.target.host.clone(),
            port: active.profile.target.port,
            username: active.profile.target.auth.username.clone(),
            auth_method: active.profile.target.auth.auth_method.clone(),
            state: active.state.lock().await.clone(),
            connected_at: active.connected_at.lock().await.clone(),
            proxy_jumps: active
                .profile
                .jumps
                .iter()
                .map(|j| format!("{}@{}:{}", j.auth.username, j.host, j.port))
                .collect(),
            server_banner: None,
        }
    }

    async fn set_state(
        &self,
        app: &AppHandle,
        active: &Arc<ActiveConnection>,
        state: ConnectionState,
        message: Option<String>,
        attempt: Option<u32>,
        max_attempts: Option<u32>,
    ) {
        {
            let mut s = active.state.lock().await;
            *s = state.clone();
        }
        // Avoid emitting stale state events if a newer connection has already replaced this id
        let superseded = {
            let map = self.connections.read().await;
            map.get(&active.connection_id)
                .map(|curr| !Arc::ptr_eq(curr, active))
                .unwrap_or(false)
        };
        if superseded {
            return;
        }
        let _ = app.emit(
            "ssh-connection-state",
            ConnectionStateEvent {
                connection_id: active.connection_id.clone(),
                state,
                message,
                attempt,
                max_attempts,
            },
        );
    }

    pub async fn get_server_metrics(
        &self,
        connection_id: &str,
    ) -> AppResult<crate::models::ServerMetrics> {
        let handle = self.get_target_handle(connection_id).await?;
        fetch_server_metrics(handle).await
    }

    pub async fn kill_remote_process(
        &self,
        connection_id: &str,
        pid: u32,
        signal: &str,
    ) -> AppResult<()> {
        let handle = self.get_target_handle(connection_id).await?;
        crate::ssh::monitor::kill_remote_process(handle, pid, signal).await
    }

    pub async fn deploy_public_key(
        &self,
        connection_id: &str,
        public_key: &str,
    ) -> AppResult<String> {
        let handle = self.get_target_handle(connection_id).await?;
        crate::ssh::monitor::deploy_public_key_on_host(handle, public_key).await
    }

    async fn get_target_handle(
        &self,
        connection_id: &str,
    ) -> AppResult<crate::ssh::client::SharedSshHandle> {
        let active = self.get_active(connection_id).await?;
        let guard = active.chain.lock().await;
        guard
            .as_ref()
            .map(|c| c.target_handle.clone())
            .ok_or_else(|| AppError::Ssh("SSH session is not connected".into()))
    }

    pub async fn open_db_ssh_tunnel(
        &self,
        app: AppHandle,
        ssh_session_id: &str,
        target_host: &str,
        target_port: u16,
    ) -> AppResult<SshTunnelHandle> {
        let session = self
            .store
            .get_session(ssh_session_id)?
            .ok_or_else(|| AppError::NotFound(format!("SSH tunnel session {} not found", ssh_session_id)))?;
        let profile = self.profile_from_session(&session)?;
        let tunnel_conn_id = format!("db-tunnel-{}", uuid::Uuid::new_v4());
        let remote_forwards: RemoteForwardMap = Arc::new(RwLock::new(HashMap::new()));

        let connect_fut = connect_with_proxy_jumps(
            &app,
            &tunnel_conn_id,
            self.verifier.clone(),
            remote_forwards,
            &profile.jumps,
            &profile.target,
            profile.keepalive_interval_sec,
            || {},
        );
        let chain = tokio::time::timeout(Duration::from_secs(20), connect_fut)
            .await
            .map_err(|_| AppError::Ssh("SSH tunnel connection timed out (20s)".into()))??;

        let listener = TcpListener::bind(("127.0.0.1", 0))
            .await
            .map_err(|e| AppError::Ssh(format!("Failed to bind local tunnel port: {}", e)))?;
        let local_port = listener
            .local_addr()
            .map_err(|e| AppError::Ssh(format!("Failed to read local tunnel addr: {}", e)))?
            .port();

        let (stop_tx, mut stop_rx) = oneshot::channel::<()>();
        let handle = chain.target_handle.clone();
        let th = target_host.to_string();
        let tp = target_port as u32;

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut stop_rx => break,
                    accept_res = listener.accept() => {
                        match accept_res {
                            Ok((mut socket, peer)) => {
                                let h = handle.clone();
                                let host_clone = th.clone();
                                tokio::spawn(async move {
                                    let channel_res = {
                                        let guard = h.read().await;
                                        guard.channel_open_direct_tcpip(
                                            host_clone,
                                            tp,
                                            peer.ip().to_string(),
                                            peer.port() as u32,
                                        ).await
                                    };
                                    if let Ok(ch) = channel_res {
                                        let mut ssh_stream = ch.into_stream();
                                        let _ = tokio::io::copy_bidirectional(&mut socket, &mut ssh_stream).await;
                                    }
                                });
                            }
                            Err(_) => break,
                        }
                    }
                }
            }
        });

        Ok(SshTunnelHandle {
            local_port,
            stop_tx: Some(stop_tx),
            _chain: chain,
        })
    }

    pub async fn test_connection(
        &self,
        app: AppHandle,
        session: &Session,
        secrets: Option<&crate::models::SessionSecretInput>,
    ) -> AppResult<crate::models::TestConnectionResult> {
        let profile = self.profile_from_session_with_override(session, secrets)?;
        let test_conn_id = format!("test-{}", uuid::Uuid::new_v4());
        let remote_forwards: RemoteForwardMap = Arc::new(RwLock::new(HashMap::new()));
        let started = std::time::Instant::now();

        let connect_future = connect_with_proxy_jumps(
            &app,
            &test_conn_id,
            self.verifier.clone(),
            remote_forwards,
            &profile.jumps,
            &profile.target,
            0,
            || {},
        );

        let chain = tokio::time::timeout(Duration::from_secs(15), connect_future)
            .await
            .map_err(|_| AppError::Ssh("连接测试超时 (15s)".to_string()))??;

        let latency_ms = started.elapsed().as_millis() as u64;
        {
            let guard = chain.target_handle.read().await;
            let _ = guard
                .disconnect(russh::Disconnect::ByApplication, "Connection test completed", "en")
                .await;
        }

        let hop_info = if profile.jumps.is_empty() {
            String::new()
        } else {
            format!("（经 {} 级跳板机）", profile.jumps.len())
        };
        Ok(crate::models::TestConnectionResult {
            ok: true,
            latency_ms,
            message: format!(
                "连接成功{}，耗时 {} ms",
                hop_info, latency_ms
            ),
        })
    }

    fn profile_from_session_with_override(
        &self,
        session: &Session,
        secrets: Option<&crate::models::SessionSecretInput>,
    ) -> AppResult<ConnectionProfile> {
        let password = if let Some(pw) = secrets
            .and_then(|s| s.password.as_ref())
            .filter(|p| !p.is_empty())
        {
            Some(pw.clone())
        } else if secrets.map(|s| s.clear_password).unwrap_or(false) {
            None
        } else if !session.id.trim().is_empty() && session.has_password {
            KeychainStore::get_secret(&KeychainStore::session_password_key(&session.id))?
        } else {
            None
        };

        let passphrase = if let Some(pp) = secrets
            .and_then(|s| s.passphrase.as_ref())
            .filter(|p| !p.is_empty())
        {
            Some(pp.clone())
        } else if secrets.map(|s| s.clear_passphrase).unwrap_or(false) {
            None
        } else if !session.id.trim().is_empty() && session.has_passphrase {
            KeychainStore::get_secret(&KeychainStore::session_passphrase_key(&session.id))?
        } else {
            None
        };

        let mut jumps = Vec::with_capacity(session.proxy_jumps.len());
        for hop in &session.proxy_jumps {
            let hop_sec = secrets.and_then(|s| s.hop_secrets.iter().find(|h| h.hop_id == hop.id));
            let hop_pw = if let Some(pw) = hop_sec
                .and_then(|h| h.password.as_ref())
                .filter(|p| !p.is_empty())
            {
                Some(pw.clone())
            } else if hop_sec.map(|h| h.clear_password).unwrap_or(false) {
                None
            } else if !session.id.trim().is_empty() && hop.has_password {
                KeychainStore::get_secret(&KeychainStore::hop_password_key(&session.id, &hop.id))?
            } else {
                None
            };

            let hop_pp = if let Some(pp) = hop_sec
                .and_then(|h| h.passphrase.as_ref())
                .filter(|p| !p.is_empty())
            {
                Some(pp.clone())
            } else if hop_sec.map(|h| h.clear_passphrase).unwrap_or(false) {
                None
            } else if !session.id.trim().is_empty() && hop.has_passphrase {
                KeychainStore::get_secret(&KeychainStore::hop_passphrase_key(
                    &session.id,
                    &hop.id,
                ))?
            } else {
                None
            };

            jumps.push(HopSpec {
                host: hop.host.clone(),
                port: hop.port,
                label: None,
                auth: AuthCredentials {
                    username: hop.username.clone(),
                    auth_method: hop.auth_method.clone(),
                    password: hop_pw,
                    private_key_path: hop.private_key_path.clone(),
                    passphrase: hop_pp,
                },
            });
        }

        Ok(ConnectionProfile {
            session_id: if session.id.trim().is_empty() {
                None
            } else {
                Some(session.id.clone())
            },
            name: session.name.clone(),
            target: HopSpec {
                host: session.host.clone(),
                port: session.port,
                label: None,
                auth: AuthCredentials {
                    username: session.username.clone(),
                    auth_method: session.auth_method.clone(),
                    password,
                    private_key_path: session.private_key_path.clone(),
                    passphrase,
                },
            },
            jumps,
            port_forwards: session.port_forwards.clone(),
            reconnect_attempts: session.reconnect_attempts,
            reconnect_interval_ms: session.reconnect_interval_ms,
            keepalive_interval_sec: session.keepalive_interval_sec,
        })
    }

    pub async fn batch_exec(
        self: &Arc<Self>,
        app: AppHandle,
        session_ids: Vec<String>,
        command: String,
        timeout_secs: u64,
    ) -> Vec<BatchExecResult> {
        let timeout = Duration::from_secs(timeout_secs.clamp(5, 300));
        let mut join_set = tokio::task::JoinSet::new();

        for (idx, sid) in session_ids.into_iter().enumerate() {
            let mgr = self.clone();
            let app_clone = app.clone();
            let cmd_clone = command.clone();
            join_set.spawn(async move {
                let res = mgr.exec_single_session(&app_clone, &sid, &cmd_clone, timeout).await;
                (idx, res)
            });
        }

        let mut indexed: Vec<(usize, BatchExecResult)> = Vec::new();
        while let Some(joined) = join_set.join_next().await {
            if let Ok(item) = joined {
                indexed.push(item);
            }
        }
        indexed.sort_by_key(|(idx, _)| *idx);
        indexed.into_iter().map(|(_, r)| r).collect()
    }

    async fn exec_single_session(
        &self,
        app: &AppHandle,
        session_id: &str,
        command: &str,
        timeout: Duration,
    ) -> BatchExecResult {
        let start = std::time::Instant::now();
        let session = match self.store.get_session(session_id) {
            Ok(Some(s)) => s,
            Ok(None) => {
                return BatchExecResult {
                    session_id: session_id.to_string(),
                    session_name: session_id.to_string(),
                    host: String::new(),
                    ok: false,
                    status: "failed".into(),
                    exit_code: None,
                    exit_signal: None,
                    stdout: String::new(),
                    stderr: String::new(),
                    stdout_truncated: false,
                    stderr_truncated: false,
                    stdout_dropped_bytes: 0,
                    stderr_dropped_bytes: 0,
                    duration_ms: start.elapsed().as_millis() as u64,
                    error: Some("Session not found".into()),
                };
            }
            Err(e) => {
                return BatchExecResult {
                    session_id: session_id.to_string(),
                    session_name: session_id.to_string(),
                    host: String::new(),
                    ok: false,
                    status: "failed".into(),
                    exit_code: None,
                    exit_signal: None,
                    stdout: String::new(),
                    stderr: String::new(),
                    stdout_truncated: false,
                    stderr_truncated: false,
                    stdout_dropped_bytes: 0,
                    stderr_dropped_bytes: 0,
                    duration_ms: start.elapsed().as_millis() as u64,
                    error: Some(e.to_string()),
                };
            }
        };

        let mut actual_host_label = format!("{}@{}:{}", session.username, session.host, session.port);

        // Reuse an already-connected handle ONLY if its live target endpoint, auth, and proxy-jump chain
        // still match the latest saved Session configuration (#1).
        let existing_handle: Option<(SharedSshHandle, String)> = {
            let conns = self.connections.read().await;
            let mut found = None;
            for conn in conns.values() {
                if profile_matches_session(&conn.profile, &session) {
                    let chain_guard = conn.chain.lock().await;
                    if let Some(ch) = chain_guard.as_ref() {
                        let label = format!(
                            "{}@{}:{}",
                            conn.profile.target.auth.username,
                            conn.profile.target.host,
                            conn.profile.target.port
                        );
                        found = Some((ch.target_handle.clone(), label));
                        break;
                    }
                }
            }
            found
        };

        let mut temp_chain: Option<ConnectedChain> = None;
        let handle = if let Some((h, label)) = existing_handle {
            actual_host_label = label;
            h
        } else {
            let profile = match self.profile_from_session(&session) {
                Ok(p) => p,
                Err(e) => {
                    return BatchExecResult {
                        session_id: session.id,
                        session_name: session.name,
                        host: actual_host_label,
                        ok: false,
                        status: "failed".into(),
                        exit_code: None,
                        exit_signal: None,
                        stdout: String::new(),
                        stderr: String::new(),
                        stdout_truncated: false,
                        stderr_truncated: false,
                        stdout_dropped_bytes: 0,
                        stderr_dropped_bytes: 0,
                        duration_ms: start.elapsed().as_millis() as u64,
                        error: Some(e.to_string()),
                    };
                }
            };
            actual_host_label = format!(
                "{}@{}:{}",
                profile.target.auth.username, profile.target.host, profile.target.port
            );
            let remote_map: RemoteForwardMap = Arc::new(RwLock::new(HashMap::new()));
            let temp_conn_id = format!("batch-{}", session.id);
            let connect_res = tokio::time::timeout(
                Duration::from_secs(20),
                connect_with_proxy_jumps(
                    app,
                    &temp_conn_id,
                    self.verifier.clone(),
                    remote_map,
                    &profile.jumps,
                    &profile.target,
                    profile.keepalive_interval_sec,
                    || {},
                ),
            )
            .await;

            match connect_res {
                Ok(Ok(chain)) => {
                    let h = chain.target_handle.clone();
                    temp_chain = Some(chain);
                    h
                }
                Ok(Err(e)) => {
                    return BatchExecResult {
                        session_id: session.id,
                        session_name: session.name,
                        host: actual_host_label,
                        ok: false,
                        status: "failed".into(),
                        exit_code: None,
                        exit_signal: None,
                        stdout: String::new(),
                        stderr: String::new(),
                        stdout_truncated: false,
                        stderr_truncated: false,
                        stdout_dropped_bytes: 0,
                        stderr_dropped_bytes: 0,
                        duration_ms: start.elapsed().as_millis() as u64,
                        error: Some(e.to_string()),
                    };
                }
                Err(_) => {
                    return BatchExecResult {
                        session_id: session.id,
                        session_name: session.name,
                        host: actual_host_label,
                        ok: false,
                        status: "failed".into(),
                        exit_code: None,
                        exit_signal: None,
                        stdout: String::new(),
                        stderr: String::new(),
                        stdout_truncated: false,
                        stderr_truncated: false,
                        stdout_dropped_bytes: 0,
                        stderr_dropped_bytes: 0,
                        duration_ms: start.elapsed().as_millis() as u64,
                        error: Some("SSH connection timed out".into()),
                    };
                }
            }
        };

        let exec_res = run_exec_on_handle(handle, command, timeout).await;
        drop(temp_chain);

        match exec_res {
            Ok(outcome) => BatchExecResult {
                session_id: session.id,
                session_name: session.name,
                host: actual_host_label,
                ok: outcome.ok,
                status: outcome.status,
                exit_code: outcome.exit_code,
                exit_signal: outcome.exit_signal,
                stdout: outcome.stdout,
                stderr: outcome.stderr,
                stdout_truncated: outcome.stdout_truncated,
                stderr_truncated: outcome.stderr_truncated,
                stdout_dropped_bytes: outcome.stdout_dropped_bytes,
                stderr_dropped_bytes: outcome.stderr_dropped_bytes,
                duration_ms: start.elapsed().as_millis() as u64,
                error: outcome.error,
            },
            Err(e) => BatchExecResult {
                session_id: session.id,
                session_name: session.name,
                host: actual_host_label,
                ok: false,
                status: "failed".into(),
                exit_code: None,
                exit_signal: None,
                stdout: String::new(),
                stderr: String::new(),
                stdout_truncated: false,
                stderr_truncated: false,
                stdout_dropped_bytes: 0,
                stderr_dropped_bytes: 0,
                duration_ms: start.elapsed().as_millis() as u64,
                error: Some(e.to_string()),
            },
        }
    }

    fn profile_from_session(&self, session: &Session) -> AppResult<ConnectionProfile> {
        let password = if session.has_password {
            KeychainStore::get_secret(&KeychainStore::session_password_key(&session.id))?
        } else {
            None
        };
        let passphrase = if session.has_passphrase {
            KeychainStore::get_secret(&KeychainStore::session_passphrase_key(&session.id))?
        } else {
            None
        };

        let mut jumps = Vec::with_capacity(session.proxy_jumps.len());
        for hop in &session.proxy_jumps {
            let hop_pw = if hop.has_password {
                KeychainStore::get_secret(&KeychainStore::hop_password_key(&session.id, &hop.id))?
            } else {
                None
            };
            let hop_pp = if hop.has_passphrase {
                KeychainStore::get_secret(&KeychainStore::hop_passphrase_key(&session.id, &hop.id))?
            } else {
                None
            };
            jumps.push(HopSpec {
                host: hop.host.clone(),
                port: hop.port,
                label: None,
                auth: AuthCredentials {
                    username: hop.username.clone(),
                    auth_method: hop.auth_method.clone(),
                    password: hop_pw,
                    private_key_path: hop.private_key_path.clone(),
                    passphrase: hop_pp,
                },
            });
        }

        Ok(ConnectionProfile {
            session_id: Some(session.id.clone()),
            name: session.name.clone(),
            target: HopSpec {
                host: session.host.clone(),
                port: session.port,
                label: None,
                auth: AuthCredentials {
                    username: session.username.clone(),
                    auth_method: session.auth_method.clone(),
                    password,
                    private_key_path: session.private_key_path.clone(),
                    passphrase,
                },
            },
            jumps,
            port_forwards: session.port_forwards.clone(),
            reconnect_attempts: session.reconnect_attempts,
            reconnect_interval_ms: session.reconnect_interval_ms,
            keepalive_interval_sec: session.keepalive_interval_sec,
        })
    }
}

const UNIFIED_SHELL_INIT_SCRIPT: &str = concat!(
    " if [ -n \"$BASH_VERSION\" ]; then ",
    "export HISTCONTROL=ignorespace:ignoredups; ",
    "__nebula_prompt(){ local ec=$?; printf '\\033]7;file://%s%s\\007' \"${HOSTNAME:-$(hostname 2>/dev/null)}\" \"$PWD\"; ",
    "if [ $ec -eq 0 ]; then PS1='\\[\\033[1;36m\\]\\u@\\h\\[\\033[0m\\] \\[\\033[1;34m\\]\\w\\[\\033[0m\\] \\[\\033[1;32m\\]❯\\[\\033[0m\\] '; ",
    "else PS1='\\[\\033[1;36m\\]\\u@\\h\\[\\033[0m\\] \\[\\033[1;34m\\]\\w\\[\\033[0m\\] \\[\\033[1;31m\\]❯\\[\\033[0m\\] '; fi; }; ",
    "PROMPT_COMMAND=__nebula_prompt; ",
    "elif [ -n \"$ZSH_VERSION\" ]; then ",
    "setopt HIST_IGNORE_SPACE PROMPT_SUBST 2>/dev/null; ",
    "unfunction precmd 2>/dev/null; ",
    "__nebula_precmd(){ printf '\\033]7;file://%s%s\\007' \"${HOST:-$(hostname 2>/dev/null)}\" \"$PWD\"; }; ",
    "precmd_functions=(__nebula_precmd); ",
    "PROMPT='%F{cyan}%B%n@%m%b%f %F{blue}%B%~%b%f %(?.%F{green}.%F{red})%B❯%b%f '; RPROMPT=''; ",
    "ZSH_AUTOSUGGEST_HIGHLIGHT_STYLE='fg=8'; ",
    "if (( ${+ZSH_HIGHLIGHT_STYLES} )); then ",
    "ZSH_HIGHLIGHT_STYLES[default]='none'; ",
    "ZSH_HIGHLIGHT_STYLES[unknown-token]='fg=red,bold'; ",
    "ZSH_HIGHLIGHT_STYLES[reserved-word]='fg=magenta,bold'; ",
    "ZSH_HIGHLIGHT_STYLES[alias]='fg=cyan'; ",
    "ZSH_HIGHLIGHT_STYLES[builtin]='fg=green'; ",
    "ZSH_HIGHLIGHT_STYLES[function]='fg=cyan'; ",
    "ZSH_HIGHLIGHT_STYLES[command]='fg=green,bold'; ",
    "ZSH_HIGHLIGHT_STYLES[precommand]='fg=green,underline'; ",
    "ZSH_HIGHLIGHT_STYLES[path]='fg=blue,underline'; ",
    "ZSH_HIGHLIGHT_STYLES[single-quoted-argument]='fg=yellow'; ",
    "ZSH_HIGHLIGHT_STYLES[double-quoted-argument]='fg=yellow'; ",
    "ZSH_HIGHLIGHT_STYLES[comment]='fg=8'; ",
    "ZSH_HIGHLIGHT_STYLES[redirection]='fg=magenta'; fi; ",
    "else ",
    "PS1=\"$(printf '\\033[1;36m')$(whoami)@$(hostname 2>/dev/null)$(printf '\\033[0m \\033[1;34m')\\$PWD$(printf '\\033[0m \\033[1;32m❯\\033[0m ')\"; ",
    "fi; ",
    "export CLICOLOR=1 GREP_COLORS='mt=1;31:fn=35:ln=32:se=36' GCC_COLORS='error=01;31:warning=01;35:note=01;36:caret=01;32:locus=01;32:quote=01' ",
    "LS_COLORS='di=1;34:ln=36:ex=1;32:so=35:pi=33:bd=1;33:cd=1;33:or=1;31:mi=1;31:*.tar=31:*.tgz=31:*.zip=31:*.gz=31:*.sh=32:*.py=33:*.rs=33:*.js=33:*.ts=36:*.json=36:*.yml=36:*.yaml=36:*.md=35:*.log=33'; ",
    "alias ls='ls --color=auto' grep='grep --color=auto' 2>/dev/null; clear\n"
);

const BATCH_STDOUT_MAX_BYTES: usize = 512 * 1024;
const BATCH_STDERR_MAX_BYTES: usize = 256 * 1024;

/// Verify that an active connection profile still matches the latest saved Session's
/// target host, port, username, auth method, private key path, and entire proxy-jump chain (#1).
pub(crate) fn profile_matches_session(profile: &ConnectionProfile, session: &Session) -> bool {
    if profile.session_id.as_deref() != Some(session.id.as_str()) {
        return false;
    }
    if profile.target.host != session.host
        || profile.target.port != session.port
        || profile.target.auth.username != session.username
        || profile.target.auth.auth_method != session.auth_method
        || profile.target.auth.private_key_path != session.private_key_path
    {
        return false;
    }
    if profile.jumps.len() != session.proxy_jumps.len() {
        return false;
    }
    profile
        .jumps
        .iter()
        .zip(session.proxy_jumps.iter())
        .all(|(active_hop, saved_hop)| {
            active_hop.host == saved_hop.host
                && active_hop.port == saved_hop.port
                && active_hop.auth.username == saved_hop.username
                && active_hop.auth.auth_method == saved_hop.auth_method
                && active_hop.auth.private_key_path == saved_hop.private_key_path
        })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ExecChannelOutcome {
    pub ok: bool,
    pub status: String,
    pub exit_code: Option<u32>,
    pub exit_signal: Option<String>,
    pub stdout: String,
    pub stderr: String,
    pub stdout_truncated: bool,
    pub stderr_truncated: bool,
    pub stdout_dropped_bytes: u64,
    pub stderr_dropped_bytes: u64,
    pub error: Option<String>,
}

#[derive(Debug, Default)]
pub(crate) struct ExecChannelCollector {
    stdout: Vec<u8>,
    stderr: Vec<u8>,
    stdout_truncated: bool,
    stderr_truncated: bool,
    stdout_dropped_bytes: u64,
    stderr_dropped_bytes: u64,
    exit_code: Option<u32>,
    exit_signal: Option<String>,
    exec_rejected: bool,
}

impl ExecChannelCollector {
    pub(crate) fn push_stdout(&mut self, data: &[u8]) {
        let remaining = BATCH_STDOUT_MAX_BYTES.saturating_sub(self.stdout.len());
        let take = remaining.min(data.len());
        if take > 0 {
            self.stdout.extend_from_slice(&data[..take]);
        }
        let dropped = data.len() - take;
        if dropped > 0 {
            self.stdout_truncated = true;
            self.stdout_dropped_bytes = self.stdout_dropped_bytes.saturating_add(dropped as u64);
        }
    }

    pub(crate) fn push_stderr(&mut self, data: &[u8]) {
        let remaining = BATCH_STDERR_MAX_BYTES.saturating_sub(self.stderr.len());
        let take = remaining.min(data.len());
        if take > 0 {
            self.stderr.extend_from_slice(&data[..take]);
        }
        let dropped = data.len() - take;
        if dropped > 0 {
            self.stderr_truncated = true;
            self.stderr_dropped_bytes = self.stderr_dropped_bytes.saturating_add(dropped as u64);
        }
    }

    pub(crate) fn mark_exit_status(&mut self, code: u32) {
        self.exit_code = Some(code);
    }

    pub(crate) fn mark_exit_signal(&mut self, signal_name: String) {
        self.exit_signal = Some(signal_name);
    }

    pub(crate) fn mark_failure(&mut self) {
        self.exec_rejected = true;
    }

    pub(crate) fn finalize(self) -> ExecChannelOutcome {
        let stdout = String::from_utf8_lossy(&self.stdout).to_string();
        let stderr = String::from_utf8_lossy(&self.stderr).to_string();
        if self.exec_rejected {
            return ExecChannelOutcome {
                ok: false,
                status: "failed".into(),
                exit_code: self.exit_code,
                exit_signal: self.exit_signal,
                stdout,
                stderr,
                stdout_truncated: self.stdout_truncated,
                stderr_truncated: self.stderr_truncated,
                stdout_dropped_bytes: self.stdout_dropped_bytes,
                stderr_dropped_bytes: self.stderr_dropped_bytes,
                error: Some("远端服务器拒绝执行该命令（SSH Channel Failure）".into()),
            };
        }
        if let Some(sig) = self.exit_signal {
            return ExecChannelOutcome {
                ok: false,
                status: "failed".into(),
                exit_code: self.exit_code,
                exit_signal: Some(sig.clone()),
                stdout,
                stderr,
                stdout_truncated: self.stdout_truncated,
                stderr_truncated: self.stderr_truncated,
                stdout_dropped_bytes: self.stdout_dropped_bytes,
                stderr_dropped_bytes: self.stderr_dropped_bytes,
                error: Some(format!("远端进程被信号终止（signal: {}）", sig)),
            };
        }
        if let Some(code) = self.exit_code {
            let ok = code == 0;
            return ExecChannelOutcome {
                ok,
                status: if ok { "ok".into() } else { "failed".into() },
                exit_code: Some(code),
                exit_signal: None,
                stdout,
                stderr,
                stdout_truncated: self.stdout_truncated,
                stderr_truncated: self.stderr_truncated,
                stdout_dropped_bytes: self.stdout_dropped_bytes,
                stderr_dropped_bytes: self.stderr_dropped_bytes,
                error: if ok {
                    None
                } else {
                    Some(format!("Exited with status {}", code))
                },
            };
        }
        // Channel closed without exit status, signal, or rejection -> explicitly UNKNOWN (#6)
        ExecChannelOutcome {
            ok: false,
            status: "unknown".into(),
            exit_code: None,
            exit_signal: None,
            stdout,
            stderr,
            stdout_truncated: self.stdout_truncated,
            stderr_truncated: self.stderr_truncated,
            stdout_dropped_bytes: self.stdout_dropped_bytes,
            stderr_dropped_bytes: self.stderr_dropped_bytes,
            error: Some("通道提前关闭，未收到远端退出码（结果未知）".into()),
        }
    }
}

async fn run_exec_on_handle(
    handle: SharedSshHandle,
    command: &str,
    timeout: Duration,
) -> AppResult<ExecChannelOutcome> {
    let mut channel = {
        let guard = handle.read().await;
        guard
            .channel_open_session()
            .await
            .map_err(|e| AppError::Ssh(format!("Exec channel open failed: {}", e)))?
    };

    channel
        .exec(true, command.as_bytes())
        .await
        .map_err(|e| AppError::Ssh(format!("Exec command failed: {}", e)))?;

    let mut collector = ExecChannelCollector::default();

    let collect = async {
        while let Some(msg) = channel.wait().await {
            match msg {
                ChannelMsg::Data { data } => {
                    collector.push_stdout(&data);
                }
                ChannelMsg::ExtendedData { data, ext } if ext == 1 => {
                    collector.push_stderr(&data);
                }
                ChannelMsg::ExitStatus { exit_status } => {
                    collector.mark_exit_status(exit_status);
                }
                ChannelMsg::ExitSignal { signal_name, .. } => {
                    collector.mark_exit_signal(format!("{:?}", signal_name));
                }
                ChannelMsg::Failure => {
                    collector.mark_failure();
                    break;
                }
                ChannelMsg::Close => break,
                _ => {}
            }
        }
    };

    tokio::time::timeout(timeout, collect)
        .await
        .map_err(|_| AppError::Ssh(format!("Command timed out after {}s", timeout.as_secs())))?;

    Ok(collector.finalize())
}

fn emit_terminal_bytes(app: &AppHandle, connection_id: &str, bytes: &[u8]) {
    let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
    let _ = app.emit(
        "ssh-terminal-output",
        TerminalOutputEvent {
            connection_id: connection_id.to_string(),
            data_base64: encoded,
        },
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normal_shell_exit_and_signal_never_auto_reconnect() {
        let exit_zero = classify_shell_termination(false, Some(0), None);
        assert_eq!(exit_zero, ShellTermination::RemoteExitStatus(0));
        assert!(!should_auto_reconnect(&exit_zero, 3));

        let exit_nonzero = classify_shell_termination(false, Some(130), None);
        assert_eq!(exit_nonzero, ShellTermination::RemoteExitStatus(130));
        assert!(!should_auto_reconnect(&exit_nonzero, 3));

        let exit_sig = classify_shell_termination(false, None, Some("TERM".into()));
        assert_eq!(exit_sig, ShellTermination::RemoteExitSignal("TERM".into()));
        assert!(!should_auto_reconnect(&exit_sig, 3));

        let manual = classify_shell_termination(true, None, None);
        assert_eq!(manual, ShellTermination::ManualDisconnect);
        assert!(!should_auto_reconnect(&manual, 3));

        let dropped = classify_shell_termination(false, None, None);
        assert_eq!(dropped, ShellTermination::UnexpectedDrop);
        assert!(should_auto_reconnect(&dropped, 3));
        assert!(!should_auto_reconnect(&dropped, 0));
    }

    #[tokio::test]
    async fn watch_cancel_signal_aborts_in_flight_connect_immediately() {
        let (cancel_tx, mut cancel_rx) = watch::channel(false);
        let manual_disconnect = Arc::new(AtomicBool::new(false));

        let waiter = tokio::spawn(async move {
            let hanging_connect = std::future::pending::<Result<(), ()>>();
            tokio::select! {
                biased;
                _ = async {
                    if !*cancel_rx.borrow() {
                        let _ = cancel_rx.changed().await;
                    }
                } => "cancelled",
                _ = hanging_connect => "connected",
            }
        });

        tokio::time::sleep(Duration::from_millis(15)).await;
        manual_disconnect.store(true, Ordering::SeqCst);
        let _ = cancel_tx.send(true);

        let outcome = tokio::time::timeout(Duration::from_millis(200), waiter)
            .await
            .expect("cancel must abort pending connect immediately")
            .unwrap();
        assert_eq!(outcome, "cancelled");
        assert!(manual_disconnect.load(Ordering::SeqCst));
    }

    #[test]
    fn batch_exec_profile_matches_session_rejects_edited_host_port_user_or_jumps() {
        let base_session = Session {
            id: "sess-1".into(),
            name: "Prod".into(),
            group_id: None,
            host: "new.example".into(),
            port: 22,
            username: "user".into(),
            auth_method: crate::models::AuthMethod::Password,
            has_password: true,
            private_key_path: None,
            has_passphrase: false,
            proxy_jumps: vec![],
            port_forwards: vec![],
            reconnect_attempts: 3,
            reconnect_interval_ms: 2000,
            keepalive_interval_sec: 15,
            environment: None,
            notes: None,
            sort_order: 0,
            created_at: String::new(),
            updated_at: String::new(),
        };
        let old_profile = ConnectionProfile {
            session_id: Some("sess-1".into()),
            name: "Prod".into(),
            target: HopSpec {
                host: "old.example".into(),
                port: 22,
                label: None,
                auth: AuthCredentials {
                    username: "user".into(),
                    auth_method: crate::models::AuthMethod::Password,
                    password: None,
                    private_key_path: None,
                    passphrase: None,
                },
            },
            jumps: vec![],
            port_forwards: vec![],
            reconnect_attempts: 3,
            reconnect_interval_ms: 2000,
            keepalive_interval_sec: 15,
        };
        let mut new_profile = old_profile.clone();
        new_profile.target.host = "new.example".into();

        // #1: Old live connection for same session_id MUST NOT be reused after host edit
        assert!(!profile_matches_session(&old_profile, &base_session));
        assert!(profile_matches_session(&new_profile, &base_session));

        // Changing proxy jump chain also invalidates reuse
        let mut jump_session = base_session.clone();
        jump_session.proxy_jumps.push(crate::models::ProxyJumpHop {
            id: "hop-1".into(),
            host: "bastion.example".into(),
            port: 22,
            username: "jump".into(),
            auth_method: crate::models::AuthMethod::Agent,
            has_password: false,
            private_key_path: None,
            has_passphrase: false,
        });
        assert!(!profile_matches_session(&new_profile, &jump_session));
    }

    #[test]
    fn batch_exec_collector_handles_failure_signal_premature_close_and_truncation() {
        // #6a: ChannelMsg::Failure -> failed (NOT ok)
        let mut c_fail = ExecChannelCollector::default();
        c_fail.mark_failure();
        let out_fail = c_fail.finalize();
        assert!(!out_fail.ok);
        assert_eq!(out_fail.status, "failed");
        assert!(out_fail.error.is_some());

        // #6b: ChannelMsg::ExitSignal -> failed with signal name (NOT ok)
        let mut c_sig = ExecChannelCollector::default();
        c_sig.mark_exit_signal("KILL".into());
        let out_sig = c_sig.finalize();
        assert!(!out_sig.ok);
        assert_eq!(out_sig.status, "failed");
        assert_eq!(out_sig.exit_signal.as_deref(), Some("KILL"));

        // #6c: Premature channel close without exit status -> unknown (NOT ok)
        let c_close = ExecChannelCollector::default();
        let out_close = c_close.finalize();
        assert!(!out_close.ok);
        assert_eq!(out_close.status, "unknown");
        assert_eq!(out_close.exit_code, None);
        assert!(out_close.error.as_deref().unwrap_or("").contains("未知"));

        // #7: 20 x 32 KiB chunks = 655,360 bytes -> capped at 524,288 bytes with explicit truncation metadata
        let mut c_trunc = ExecChannelCollector::default();
        let chunk = vec![b'a'; 32 * 1024];
        for _ in 0..20 {
            c_trunc.push_stdout(&chunk);
        }
        c_trunc.mark_exit_status(0);
        let out_trunc = c_trunc.finalize();
        assert!(out_trunc.ok);
        assert_eq!(out_trunc.status, "ok");
        assert_eq!(out_trunc.stdout.len(), 524_288);
        assert!(out_trunc.stdout_truncated);
        assert_eq!(out_trunc.stdout_dropped_bytes, 655_360 - 524_288);
        assert!(!out_trunc.stderr_truncated);
        assert_eq!(out_trunc.stderr_dropped_bytes, 0);
    }
}
