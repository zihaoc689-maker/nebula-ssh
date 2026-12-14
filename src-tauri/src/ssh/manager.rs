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
use tokio::sync::{mpsc, oneshot, Mutex, RwLock};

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
    last_size: Mutex<(u32, u32)>,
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
        let name = format!("{}@{}:{}", username, host, port);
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
            last_size: Mutex::new((cols.max(20), rows.max(5))),
        });

        {
            let mut map = self.connections.write().await;
            map.insert(connection_id.clone(), active.clone());
        }

        let info = self.build_info(&active).await;
        let manager = self.clone();
        tokio::spawn(async move {
            manager.connection_lifecycle(app, active).await;
        });

        Ok(info)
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
            if active.manual_disconnect.load(Ordering::SeqCst) {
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
                tokio::time::sleep(interval).await;
                if active.manual_disconnect.load(Ordering::SeqCst) {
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
            let connect_res = connect_with_proxy_jumps(
                &app,
                &active.connection_id,
                self.verifier.clone(),
                active.remote_forwards.clone(),
                &active.profile.jumps,
                &active.profile.target,
                active.profile.keepalive_interval_sec,
                move || {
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
                },
            )
            .await;

            match connect_res {
                Ok(chain) => {
                    let handle = chain.target_handle.clone();
                    {
                        let mut c = active.chain.lock().await;
                        *c = Some(chain);
                    }
                    {
                        let mut sftp_guard = active.sftp.lock().await;
                        *sftp_guard = None;
                    }

                    // Open PTY + shell
                    let (cols, rows) = *active.last_size.lock().await;
                    match self.open_shell_channel(&handle, cols, rows).await {
                        Ok(mut channel) => {
                            let (tx, mut rx) = mpsc::unbounded_channel::<ShellCommand>();
                            let unified_style = self
                                .store
                                .load_settings()
                                .map(|s| s.unified_terminal_style)
                                .unwrap_or(false);
                            if unified_style {
                                let tx_init = tx.clone();
                                tokio::spawn(async move {
                                    tokio::time::sleep(Duration::from_millis(380)).await;
                                    let _ = tx_init.send(ShellCommand::Input(
                                        UNIFIED_SHELL_INIT_SCRIPT.as_bytes().to_vec(),
                                    ));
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

                            // Start auto-start port forward rules
                            for rule in &active.profile.port_forwards {
                                if rule.auto_start {
                                    let _ = active
                                        .port_forwards
                                        .start_rule(handle.clone(), rule.clone())
                                        .await;
                                }
                            }

                            // Run interactive shell loop
                            loop {
                                tokio::select! {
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
                                            Some(ChannelMsg::Eof)
                                            | Some(ChannelMsg::Close)
                                            | None => {
                                                break;
                                            }
                                            _ => {}
                                        }
                                    }
                                }
                            }

                            // Shell ended: clean up port forwards & channel handle
                            active.port_forwards.stop_all(Some(handle.clone())).await;
                            {
                                let mut shell_guard = active.shell_tx.lock().await;
                                *shell_guard = None;
                            }
                            {
                                let mut sftp_guard = active.sftp.lock().await;
                                *sftp_guard = None;
                            }

                            if active.manual_disconnect.load(Ordering::SeqCst) {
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

                            // Unexpected drop — enter reconnect loop
                            if max_attempts == 0 {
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
                        Err(e) => {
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
        let active = {
            let mut map = self.connections.write().await;
            map.remove(connection_id)
        };
        if let Some(active) = active {
            active.manual_disconnect.store(true, Ordering::SeqCst);
            if let Some(tx) = active.shell_tx.lock().await.take() {
                let _ = tx.send(ShellCommand::Close);
            }
            let handle = active
                .chain
                .lock()
                .await
                .as_ref()
                .map(|c| c.target_handle.clone());
            active.port_forwards.stop_all(handle.clone()).await;
            if let Some(h) = handle {
                let guard = h.read().await;
                let _ = guard
                    .disconnect(russh::Disconnect::ByApplication, "User disconnected", "en")
                    .await;
            }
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
        active: &ActiveConnection,
        state: ConnectionState,
        message: Option<String>,
        attempt: Option<u32>,
        max_attempts: Option<u32>,
    ) {
        {
            let mut s = active.state.lock().await;
            *s = state.clone();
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
                    exit_code: None,
                    stdout: String::new(),
                    stderr: String::new(),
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
                    exit_code: None,
                    stdout: String::new(),
                    stderr: String::new(),
                    duration_ms: start.elapsed().as_millis() as u64,
                    error: Some(e.to_string()),
                };
            }
        };

        let host_label = format!("{}@{}:{}", session.username, session.host, session.port);

        // Reuse an already-connected handle for this session if available
        let existing_handle: Option<SharedSshHandle> = {
            let conns = self.connections.read().await;
            let mut found = None;
            for conn in conns.values() {
                if conn.profile.session_id.as_deref() == Some(session_id) {
                    let chain_guard = conn.chain.lock().await;
                    if let Some(ch) = chain_guard.as_ref() {
                        found = Some(ch.target_handle.clone());
                        break;
                    }
                }
            }
            found
        };

        let mut temp_chain: Option<ConnectedChain> = None;
        let handle = if let Some(h) = existing_handle {
            h
        } else {
            let profile = match self.profile_from_session(&session) {
                Ok(p) => p,
                Err(e) => {
                    return BatchExecResult {
                        session_id: session.id,
                        session_name: session.name,
                        host: host_label,
                        ok: false,
                        exit_code: None,
                        stdout: String::new(),
                        stderr: String::new(),
                        duration_ms: start.elapsed().as_millis() as u64,
                        error: Some(e.to_string()),
                    };
                }
            };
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
                        host: host_label,
                        ok: false,
                        exit_code: None,
                        stdout: String::new(),
                        stderr: String::new(),
                        duration_ms: start.elapsed().as_millis() as u64,
                        error: Some(e.to_string()),
                    };
                }
                Err(_) => {
                    return BatchExecResult {
                        session_id: session.id,
                        session_name: session.name,
                        host: host_label,
                        ok: false,
                        exit_code: None,
                        stdout: String::new(),
                        stderr: String::new(),
                        duration_ms: start.elapsed().as_millis() as u64,
                        error: Some("SSH connection timed out".into()),
                    };
                }
            }
        };

        let exec_res = run_exec_on_handle(handle, command, timeout).await;
        drop(temp_chain);

        match exec_res {
            Ok((exit_code, stdout, stderr)) => {
                let ok = exit_code.map(|c| c == 0).unwrap_or(true);
                BatchExecResult {
                    session_id: session.id,
                    session_name: session.name,
                    host: host_label,
                    ok,
                    exit_code,
                    stdout,
                    stderr,
                    duration_ms: start.elapsed().as_millis() as u64,
                    error: if ok {
                        None
                    } else {
                        Some(format!("Exited with status {}", exit_code.unwrap_or(1)))
                    },
                }
            }
            Err(e) => BatchExecResult {
                session_id: session.id,
                session_name: session.name,
                host: host_label,
                ok: false,
                exit_code: None,
                stdout: String::new(),
                stderr: String::new(),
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

async fn run_exec_on_handle(
    handle: SharedSshHandle,
    command: &str,
    timeout: Duration,
) -> AppResult<(Option<u32>, String, String)> {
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

    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let mut exit_code: Option<u32> = None;

    let collect = async {
        while let Some(msg) = channel.wait().await {
            match msg {
                ChannelMsg::Data { data } => {
                    if stdout.len() < 512 * 1024 {
                        stdout.extend_from_slice(&data);
                    }
                }
                ChannelMsg::ExtendedData { data, ext } if ext == 1 => {
                    if stderr.len() < 256 * 1024 {
                        stderr.extend_from_slice(&data);
                    }
                }
                ChannelMsg::ExitStatus { exit_status } => {
                    exit_code = Some(exit_status);
                }
                ChannelMsg::Close => break,
                _ => {}
            }
        }
    };

    tokio::time::timeout(timeout, collect)
        .await
        .map_err(|_| AppError::Ssh(format!("Command timed out after {}s", timeout.as_secs())))?;

    Ok((
        exit_code,
        String::from_utf8_lossy(&stdout).to_string(),
        String::from_utf8_lossy(&stderr).to_string(),
    ))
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
