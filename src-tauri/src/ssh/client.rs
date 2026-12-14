use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use russh::client::{self, ChannelOpenHandle, Handle};
use russh::keys::agent::AgentIdentity;
use russh::keys::{self, PrivateKeyWithHashAlg, PublicKey, PublicKeyOrCertificate};
use russh::Channel;
use tauri::AppHandle;
use tokio::net::TcpStream;
use tokio::sync::RwLock;

use crate::error::{AppError, AppResult};
use crate::models::AuthMethod;
use crate::ssh::config_parser::expand_tilde;
use crate::ssh::host_key::HostKeyVerifier;

pub type RemoteForwardMap = Arc<RwLock<HashMap<(String, u32), (String, u16)>>>;

#[derive(Clone)]
pub struct AuthCredentials {
    pub username: String,
    pub auth_method: AuthMethod,
    pub password: Option<String>,
    pub private_key_path: Option<String>,
    pub passphrase: Option<String>,
}

#[derive(Clone)]
pub struct HopSpec {
    pub host: String,
    pub port: u16,
    pub label: Option<String>,
    pub auth: AuthCredentials,
}

pub struct NebulaSshHandler {
    pub app: AppHandle,
    pub connection_id: String,
    pub host: String,
    pub port: u16,
    pub hop_label: Option<String>,
    pub verifier: Arc<HostKeyVerifier>,
    pub remote_forwards: RemoteForwardMap,
}

impl client::Handler for NebulaSshHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_public_key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let public_key = server_public_key.public_key();
        let accepted = self
            .verifier
            .verify_host_key(
                &self.app,
                &self.connection_id,
                &self.host,
                self.port,
                self.hop_label.clone(),
                &public_key,
            )
            .await
            .unwrap_or(false);
        Ok(accepted)
    }

    async fn server_channel_open_forwarded_tcpip(
        &mut self,
        channel: Channel<client::Msg>,
        connected_address: &str,
        connected_port: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: ChannelOpenHandle,
        _session: &mut client::Session,
    ) -> Result<(), Self::Error> {
        let target = {
            let map = self.remote_forwards.read().await;
            map.get(&(connected_address.to_string(), connected_port))
                .or_else(|| map.get(&("0.0.0.0".to_string(), connected_port)))
                .or_else(|| map.get(&("127.0.0.1".to_string(), connected_port)))
                .or_else(|| map.get(&("".to_string(), connected_port)))
                .cloned()
        };

        if let Some((target_host, target_port)) = target {
            reply.accept().await;
            tokio::spawn(async move {
                if let Ok(mut local_stream) =
                    TcpStream::connect((target_host.as_str(), target_port)).await
                {
                    let mut ssh_stream = channel.into_stream();
                    let _ = tokio::io::copy_bidirectional(&mut ssh_stream, &mut local_stream).await;
                }
            });
        }
        Ok(())
    }
}

pub type SharedSshHandle = Arc<RwLock<Handle<NebulaSshHandler>>>;

pub struct ConnectedChain {
    pub target_handle: SharedSshHandle,
    /// Keeps intermediate ProxyJump handles alive for the lifetime of the target handle
    pub _jump_handles: Vec<Handle<NebulaSshHandler>>,
}

pub async fn connect_with_proxy_jumps(
    app: &AppHandle,
    connection_id: &str,
    verifier: Arc<HostKeyVerifier>,
    remote_forwards: RemoteForwardMap,
    jumps: &[HopSpec],
    target: &HopSpec,
    keepalive_sec: u64,
    on_authenticating: impl Fn(),
) -> AppResult<ConnectedChain> {
    let mut config = client::Config::default();
    if keepalive_sec > 0 {
        config.keepalive_interval = Some(Duration::from_secs(keepalive_sec));
        config.keepalive_max = 3;
    }
    let config = Arc::new(config);

    let mut jump_handles: Vec<Handle<NebulaSshHandler>> = Vec::new();

    // Establish each ProxyJump hop in order with independent host-key verification and auth
    for (idx, hop) in jumps.iter().enumerate() {
        let hop_label = Some(format!(
            "Jump #{}/{}: {}:{}",
            idx + 1,
            jumps.len(),
            hop.host,
            hop.port
        ));
        let handler = NebulaSshHandler {
            app: app.clone(),
            connection_id: connection_id.to_string(),
            host: hop.host.clone(),
            port: hop.port,
            hop_label,
            verifier: verifier.clone(),
            remote_forwards: Arc::new(RwLock::new(HashMap::new())),
        };

        let mut handle = if let Some(prev) = jump_handles.last() {
            let direct = prev
                .channel_open_direct_tcpip(hop.host.clone(), hop.port as u32, "127.0.0.1", 0)
                .await
                .map_err(|e| {
                    AppError::Ssh(format!(
                        "ProxyJump channel to {}:{} failed: {}",
                        hop.host, hop.port, e
                    ))
                })?;
            client::connect_stream(config.clone(), direct.into_stream(), handler)
                .await
                .map_err(|e| {
                    AppError::Ssh(format!(
                        "ProxyJump SSH handshake to {}:{} failed: {}",
                        hop.host, hop.port, e
                    ))
                })?
        } else {
            client::connect(config.clone(), (hop.host.as_str(), hop.port), handler)
                .await
                .map_err(|e| {
                    AppError::Ssh(format!(
                        "Failed to connect to jump host {}:{}: {}",
                        hop.host, hop.port, e
                    ))
                })?
        };

        on_authenticating();
        authenticate_handle(&mut handle, &hop.auth).await.map_err(|e| {
            AppError::Ssh(format!(
                "Authentication failed on jump host {}:{}: {}",
                hop.host, hop.port, e
            ))
        })?;
        jump_handles.push(handle);
    }

    // Connect to final target (either direct or through last jump host)
    let target_handler = NebulaSshHandler {
        app: app.clone(),
        connection_id: connection_id.to_string(),
        host: target.host.clone(),
        port: target.port,
        hop_label: target.label.clone(),
        verifier,
        remote_forwards,
    };

    let mut target_handle = if let Some(prev) = jump_handles.last() {
        let direct = prev
            .channel_open_direct_tcpip(target.host.clone(), target.port as u32, "127.0.0.1", 0)
            .await
            .map_err(|e| {
                AppError::Ssh(format!(
                    "ProxyJump tunnel to target {}:{} failed: {}",
                    target.host, target.port, e
                ))
            })?;
        client::connect_stream(config, direct.into_stream(), target_handler)
            .await
            .map_err(|e| {
                AppError::Ssh(format!(
                    "SSH handshake to target {}:{} via ProxyJump failed: {}",
                    target.host, target.port, e
                ))
            })?
    } else {
        client::connect(config, (target.host.as_str(), target.port), target_handler)
            .await
            .map_err(|e| {
                AppError::Ssh(format!(
                    "Failed to connect to {}:{}: {}",
                    target.host, target.port, e
                ))
            })?
    };

    on_authenticating();
    authenticate_handle(&mut target_handle, &target.auth).await?;

    Ok(ConnectedChain {
        target_handle: Arc::new(RwLock::new(target_handle)),
        _jump_handles: jump_handles,
    })
}

pub async fn authenticate_handle(
    handle: &mut Handle<NebulaSshHandler>,
    auth: &AuthCredentials,
) -> AppResult<()> {
    match auth.auth_method {
        AuthMethod::Password => {
            let password = auth.password.clone().unwrap_or_default();
            let ok = handle
                .authenticate_password(&auth.username, password)
                .await
                .map_err(|e| AppError::Ssh(format!("Password auth error: {}", e)))?;
            if !ok.success() {
                return Err(AppError::Ssh(
                    "Password authentication rejected by server".to_string(),
                ));
            }
            Ok(())
        }
        AuthMethod::PublicKey => {
            let key_path = auth
                .private_key_path
                .as_deref()
                .filter(|p| !p.trim().is_empty())
                .ok_or_else(|| AppError::InvalidInput("Private key path is required".into()))?;
            let expanded = expand_tilde(key_path);
            let key_pair = keys::load_secret_key(&expanded, auth.passphrase.as_deref())
                .map_err(|e| {
                    AppError::Ssh(format!(
                        "Failed to load private key ({}): {}",
                        expanded, e
                    ))
                })?;
            let hash_alg = handle
                .best_supported_rsa_hash()
                .await
                .ok()
                .flatten()
                .flatten();
            let key_with_alg = PrivateKeyWithHashAlg::new(Arc::new(key_pair), hash_alg);
            let ok = handle
                .authenticate_publickey(&auth.username, key_with_alg)
                .await
                .map_err(|e| AppError::Ssh(format!("Public key auth error: {}", e)))?;
            if !ok.success() {
                return Err(AppError::Ssh(
                    "Public key authentication rejected by server".to_string(),
                ));
            }
            Ok(())
        }
        AuthMethod::Agent => authenticate_via_agent(handle, &auth.username).await,
    }
}

#[cfg(unix)]
async fn authenticate_via_agent(
    handle: &mut Handle<NebulaSshHandler>,
    username: &str,
) -> AppResult<()> {
    let mut agent = keys::agent::client::AgentClient::connect_env()
        .await
        .map_err(|e| AppError::Ssh(format!("SSH Agent unavailable (SSH_AUTH_SOCK): {}", e)))?;
    if let Some(binding) = handle.agent_session_binding() {
        let _ = agent.bind_session(binding, false).await;
    }
    let identities = agent
        .request_identities()
        .await
        .map_err(|e| AppError::Ssh(format!("Failed to list SSH Agent keys: {}", e)))?;
    if identities.is_empty() {
        return Err(AppError::Ssh(
            "SSH Agent has no loaded identities".to_string(),
        ));
    }
    let hash_alg = handle
        .best_supported_rsa_hash()
        .await
        .ok()
        .flatten()
        .flatten();
    for identity in identities {
        let key = match identity {
            AgentIdentity::PublicKey { key, .. } => key,
            AgentIdentity::Certificate { certificate, .. } => {
                PublicKey::new(certificate.public_key().clone(), "")
            }
        };
        if let Ok(res) = handle
            .authenticate_publickey_with(username, key, hash_alg, &mut agent)
            .await
        {
            if res.success() {
                return Ok(());
            }
        }
    }
    Err(AppError::Ssh(
        "SSH Agent authentication rejected for all identities".to_string(),
    ))
}

#[cfg(windows)]
async fn authenticate_via_agent(
    handle: &mut Handle<NebulaSshHandler>,
    username: &str,
) -> AppResult<()> {
    use tokio::net::windows::named_pipe::ClientOptions;

    let pipe = ClientOptions::new()
        .open(r"\\.\pipe\openssh-ssh-agent")
        .map_err(|e| {
            AppError::Ssh(format!(
                "Windows OpenSSH Agent pipe unavailable (\\\\.\\pipe\\openssh-ssh-agent): {}",
                e
            ))
        })?;
    let mut agent = keys::agent::client::AgentClient::connect(pipe);
    if let Some(binding) = handle.agent_session_binding() {
        let _ = agent.bind_session(binding, false).await;
    }
    let identities = agent
        .request_identities()
        .await
        .map_err(|e| AppError::Ssh(format!("Failed to list SSH Agent keys: {}", e)))?;
    if identities.is_empty() {
        return Err(AppError::Ssh(
            "SSH Agent has no loaded identities".to_string(),
        ));
    }
    let hash_alg = handle
        .best_supported_rsa_hash()
        .await
        .ok()
        .flatten()
        .flatten();
    for identity in identities {
        let key = match identity {
            AgentIdentity::PublicKey { key, .. } => key,
            AgentIdentity::Certificate { certificate, .. } => {
                PublicKey::new(certificate.public_key().clone(), "")
            }
        };
        if let Ok(res) = handle
            .authenticate_publickey_with(username, key, hash_alg, &mut agent)
            .await
        {
            if res.success() {
                return Ok(());
            }
        }
    }
    Err(AppError::Ssh(
        "SSH Agent authentication rejected for all identities".to_string(),
    ))
}
