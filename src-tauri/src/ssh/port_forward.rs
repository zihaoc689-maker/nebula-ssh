use std::collections::HashMap;
use std::net::{Ipv4Addr, Ipv6Addr};

use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::{oneshot, Mutex};

use crate::error::{AppError, AppResult};
use crate::models::{PortForwardKind, PortForwardRule, PortForwardRuntimeStatus, PortForwardState};
use crate::ssh::client::{RemoteForwardMap, SharedSshHandle};

struct ActiveForward {
    rule: PortForwardRule,
    status: PortForwardRuntimeStatus,
    error: Option<String>,
    stop_tx: Option<oneshot::Sender<()>>,
}

pub struct PortForwardManager {
    connection_id: String,
    app: AppHandle,
    remote_forwards: RemoteForwardMap,
    entries: Mutex<HashMap<String, ActiveForward>>,
}

impl PortForwardManager {
    pub fn new(connection_id: String, app: AppHandle, remote_forwards: RemoteForwardMap) -> Self {
        Self {
            connection_id,
            app,
            remote_forwards,
            entries: Mutex::new(HashMap::new()),
        }
    }

    pub async fn sync_rules(&self, rules: Vec<PortForwardRule>) {
        let mut map = self.entries.lock().await;
        for rule in rules {
            map.entry(rule.id.clone()).or_insert_with(|| ActiveForward {
                rule,
                status: PortForwardRuntimeStatus::Stopped,
                error: None,
                stop_tx: None,
            });
        }
        self.emit_states(&map);
    }

    pub async fn list_states(&self) -> Vec<PortForwardState> {
        let map = self.entries.lock().await;
        map.values()
            .map(|e| PortForwardState {
                rule: e.rule.clone(),
                status: e.status.clone(),
                error: e.error.clone(),
            })
            .collect()
    }

    pub async fn start_rule(
        &self,
        handle: SharedSshHandle,
        rule: PortForwardRule,
    ) -> AppResult<PortForwardState> {
        self.stop_rule(Some(handle.clone()), &rule.id).await.ok();

        let (stop_tx, stop_rx) = oneshot::channel::<()>();

        let start_res: AppResult<()> = match rule.kind {
            PortForwardKind::Local => self.spawn_local_forward(handle, rule.clone(), stop_rx).await,
            PortForwardKind::Dynamic => {
                self.spawn_socks5_forward(handle, rule.clone(), stop_rx)
                    .await
            }
            PortForwardKind::Remote => {
                self.start_remote_forward(handle, rule.clone(), stop_rx)
                    .await
            }
        };

        let mut map = self.entries.lock().await;
        match start_res {
            Ok(()) => {
                let entry = ActiveForward {
                    rule: rule.clone(),
                    status: PortForwardRuntimeStatus::Listening,
                    error: None,
                    stop_tx: Some(stop_tx),
                };
                let state = PortForwardState {
                    rule: entry.rule.clone(),
                    status: entry.status.clone(),
                    error: None,
                };
                map.insert(rule.id.clone(), entry);
                self.emit_states(&map);
                Ok(state)
            }
            Err(err) => {
                let msg = err.to_string();
                let entry = ActiveForward {
                    rule: rule.clone(),
                    status: PortForwardRuntimeStatus::Error,
                    error: Some(msg.clone()),
                    stop_tx: None,
                };
                let state = PortForwardState {
                    rule: entry.rule.clone(),
                    status: entry.status.clone(),
                    error: Some(msg),
                };
                map.insert(rule.id.clone(), entry);
                self.emit_states(&map);
                Ok(state)
            }
        }
    }

    pub async fn stop_rule(
        &self,
        handle: Option<SharedSshHandle>,
        rule_id: &str,
    ) -> AppResult<()> {
        let maybe_remote = {
            let mut map = self.entries.lock().await;
            if let Some(entry) = map.get_mut(rule_id) {
                if let Some(tx) = entry.stop_tx.take() {
                    let _ = tx.send(());
                }
                entry.status = PortForwardRuntimeStatus::Stopped;
                entry.error = None;
                let remote_info = if entry.rule.kind == PortForwardKind::Remote {
                    Some((entry.rule.bind_host.clone(), entry.rule.bind_port as u32))
                } else {
                    None
                };
                self.emit_states(&map);
                remote_info
            } else {
                None
            }
        };

        if let Some((bind_host, bind_port)) = maybe_remote {
            {
                let mut rf = self.remote_forwards.write().await;
                rf.remove(&(bind_host.clone(), bind_port));
            }
            if let Some(h) = handle {
                let guard = h.read().await;
                let _ = guard.cancel_tcpip_forward(bind_host, bind_port).await;
            }
        }
        Ok(())
    }

    pub async fn remove_rule(
        &self,
        handle: Option<SharedSshHandle>,
        rule_id: &str,
    ) -> AppResult<()> {
        self.stop_rule(handle, rule_id).await?;
        let mut map = self.entries.lock().await;
        map.remove(rule_id);
        self.emit_states(&map);
        Ok(())
    }

    pub async fn stop_all(&self, handle: Option<SharedSshHandle>) {
        let ids: Vec<String> = {
            let map = self.entries.lock().await;
            map.keys().cloned().collect()
        };
        for id in ids {
            let _ = self.stop_rule(handle.clone(), &id).await;
        }
    }

    async fn spawn_local_forward(
        &self,
        handle: SharedSshHandle,
        rule: PortForwardRule,
        mut stop_rx: oneshot::Receiver<()>,
    ) -> AppResult<()> {
        let listener = TcpListener::bind((rule.bind_host.as_str(), rule.bind_port))
            .await
            .map_err(|e| {
                AppError::Ssh(format!(
                    "Failed to bind local {}:{}: {}",
                    rule.bind_host, rule.bind_port, e
                ))
            })?;

        let target_host = rule.target_host.clone();
        let target_port = rule.target_port as u32;

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut stop_rx => break,
                    accept_res = listener.accept() => {
                        match accept_res {
                            Ok((mut socket, peer)) => {
                                let h = handle.clone();
                                let th = target_host.clone();
                                tokio::spawn(async move {
                                    let channel_res = {
                                        let guard = h.read().await;
                                        guard.channel_open_direct_tcpip(
                                            th,
                                            target_port,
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
        Ok(())
    }

    async fn start_remote_forward(
        &self,
        handle: SharedSshHandle,
        rule: PortForwardRule,
        stop_rx: oneshot::Receiver<()>,
    ) -> AppResult<()> {
        let bind_host = if rule.bind_host.trim().is_empty() {
            "127.0.0.1".to_string()
        } else {
            rule.bind_host.clone()
        };
        let bind_port = rule.bind_port as u32;

        {
            let mut rf = self.remote_forwards.write().await;
            rf.insert(
                (bind_host.clone(), bind_port),
                (rule.target_host.clone(), rule.target_port),
            );
        }

        let forward_res = {
            let mut guard = handle.write().await;
            guard.tcpip_forward(bind_host.clone(), bind_port).await
        };
        if let Err(e) = forward_res {
            let mut rf = self.remote_forwards.write().await;
            rf.remove(&(bind_host, bind_port));
            return Err(AppError::Ssh(format!("Remote tcpip_forward failed: {}", e)));
        }

        let rf_arc = self.remote_forwards.clone();
        tokio::spawn(async move {
            let _ = stop_rx.await;
            let mut rf = rf_arc.write().await;
            rf.remove(&(bind_host.clone(), bind_port));
            let guard = handle.read().await;
            let _ = guard.cancel_tcpip_forward(bind_host, bind_port).await;
        });
        Ok(())
    }

    async fn spawn_socks5_forward(
        &self,
        handle: SharedSshHandle,
        rule: PortForwardRule,
        mut stop_rx: oneshot::Receiver<()>,
    ) -> AppResult<()> {
        let listener = TcpListener::bind((rule.bind_host.as_str(), rule.bind_port))
            .await
            .map_err(|e| {
                AppError::Ssh(format!(
                    "Failed to bind SOCKS5 {}:{}: {}",
                    rule.bind_host, rule.bind_port, e
                ))
            })?;

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut stop_rx => break,
                    accept_res = listener.accept() => {
                        match accept_res {
                            Ok((socket, peer)) => {
                                let h = handle.clone();
                                tokio::spawn(async move {
                                    let _ = handle_socks5_client(socket, peer, h).await;
                                });
                            }
                            Err(_) => break,
                        }
                    }
                }
            }
        });
        Ok(())
    }

    fn emit_states(&self, map: &HashMap<String, ActiveForward>) {
        let states: Vec<PortForwardState> = map
            .values()
            .map(|e| PortForwardState {
                rule: e.rule.clone(),
                status: e.status.clone(),
                error: e.error.clone(),
            })
            .collect();
        let _ = self.app.emit(
            "port-forward-status",
            serde_json::json!({
                "connectionId": self.connection_id,
                "forwards": states,
            }),
        );
    }
}

async fn handle_socks5_client(
    mut socket: tokio::net::TcpStream,
    peer: std::net::SocketAddr,
    handle: SharedSshHandle,
) -> AppResult<()> {
    // Greeting: VER, NMETHODS, METHODS...
    let mut header = [0u8; 2];
    socket.read_exact(&mut header).await?;
    if header[0] != 0x05 {
        return Err(AppError::Ssh("Unsupported SOCKS version".into()));
    }
    let mut methods = vec![0u8; header[1] as usize];
    socket.read_exact(&mut methods).await?;
    // Respond: VER=5, METHOD=0 (No authentication)
    socket.write_all(&[0x05, 0x00]).await?;

    // Request: VER, CMD, RSV, ATYP
    let mut req = [0u8; 4];
    socket.read_exact(&mut req).await?;
    if req[0] != 0x05 || req[1] != 0x01 {
        let _ = socket
            .write_all(&[0x05, 0x07, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
            .await;
        return Err(AppError::Ssh("Only SOCKS5 CONNECT is supported".into()));
    }

    let target_host = match req[3] {
        0x01 => {
            let mut addr = [0u8; 4];
            socket.read_exact(&mut addr).await?;
            Ipv4Addr::from(addr).to_string()
        }
        0x03 => {
            let mut len = [0u8; 1];
            socket.read_exact(&mut len).await?;
            let mut domain = vec![0u8; len[0] as usize];
            socket.read_exact(&mut domain).await?;
            String::from_utf8_lossy(&domain).to_string()
        }
        0x04 => {
            let mut addr = [0u8; 16];
            socket.read_exact(&mut addr).await?;
            Ipv6Addr::from(addr).to_string()
        }
        _ => {
            let _ = socket
                .write_all(&[0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                .await;
            return Err(AppError::Ssh("Unsupported SOCKS5 address type".into()));
        }
    };

    let mut port_buf = [0u8; 2];
    socket.read_exact(&mut port_buf).await?;
    let target_port = u16::from_be_bytes(port_buf) as u32;

    let channel_res = {
        let guard = handle.read().await;
        guard
            .channel_open_direct_tcpip(
                target_host,
                target_port,
                peer.ip().to_string(),
                peer.port() as u32,
            )
            .await
    };
    match channel_res {
        Ok(channel) => {
            socket
                .write_all(&[0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                .await?;
            let mut ssh_stream = channel.into_stream();
            let _ = tokio::io::copy_bidirectional(&mut socket, &mut ssh_stream).await;
            Ok(())
        }
        Err(e) => {
            let _ = socket
                .write_all(&[0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                .await;
            Err(AppError::Ssh(format!("SOCKS5 tunnel failed: {}", e)))
        }
    }
}
