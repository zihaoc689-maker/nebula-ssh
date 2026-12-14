use std::collections::HashMap;
use std::sync::Arc;

use chrono::Utc;
use russh::keys::{HashAlg, PublicKey, PublicKeyBase64};
use tauri::{AppHandle, Emitter};
use tokio::sync::{oneshot, Mutex};
use uuid::Uuid;

use crate::error::{AppError, AppResult};
use crate::models::{HostKeyPromptEvent, KnownHostEntry};
use crate::storage::json_store::JsonStore;

pub struct HostKeyVerifier {
    store: Arc<JsonStore>,
    pending: Mutex<HashMap<String, oneshot::Sender<bool>>>,
}

impl HostKeyVerifier {
    pub fn new(store: Arc<JsonStore>) -> Self {
        Self {
            store,
            pending: Mutex::new(HashMap::new()),
        }
    }

    pub async fn verify_host_key(
        &self,
        app: &AppHandle,
        connection_id: &str,
        host: &str,
        port: u16,
        hop_label: Option<String>,
        server_key: &PublicKey,
    ) -> AppResult<bool> {
        let host_port = format!("{}:{}", host, port);
        let key_type = server_key.algorithm().as_str().to_string();
        let fingerprint = server_key.fingerprint(HashAlg::Sha256).to_string();
        let pub_b64 = server_key.public_key_base64();

        let existing = self.store.load_known_hosts()?;
        if let Some(found) = existing.iter().find(|e| e.host_port == host_port) {
            if found.public_key_base64 == pub_b64 && found.key_type == key_type {
                return Ok(true);
            }
            // Key mismatch — MUST block and ask user explicitly
            let accepted = self
                .prompt_user(
                    app,
                    HostKeyPromptEvent {
                        request_id: String::new(),
                        connection_id: connection_id.to_string(),
                        host: host.to_string(),
                        port,
                        hop_label,
                        key_type: key_type.clone(),
                        fingerprint: fingerprint.clone(),
                        previous_fingerprint: Some(found.fingerprint.clone()),
                        is_mismatch: true,
                    },
                )
                .await?;

            if accepted {
                self.upsert_known_host(KnownHostEntry {
                    host_port,
                    key_type,
                    fingerprint,
                    public_key_base64: pub_b64,
                    added_at: Utc::now().to_rfc3339(),
                })?;
            }
            return Ok(accepted);
        }

        // First connection to this host — prompt user to trust & store
        let accepted = self
            .prompt_user(
                app,
                HostKeyPromptEvent {
                    request_id: String::new(),
                    connection_id: connection_id.to_string(),
                    host: host.to_string(),
                    port,
                    hop_label,
                    key_type: key_type.clone(),
                    fingerprint: fingerprint.clone(),
                    previous_fingerprint: None,
                    is_mismatch: false,
                },
            )
            .await?;

        if accepted {
            self.upsert_known_host(KnownHostEntry {
                host_port,
                key_type,
                fingerprint,
                public_key_base64: pub_b64,
                added_at: Utc::now().to_rfc3339(),
            })?;
        }
        Ok(accepted)
    }

    async fn prompt_user(
        &self,
        app: &AppHandle,
        mut event: HostKeyPromptEvent,
    ) -> AppResult<bool> {
        let request_id = Uuid::new_v4().to_string();
        event.request_id = request_id.clone();

        let (tx, rx) = oneshot::channel::<bool>();
        {
            let mut map = self.pending.lock().await;
            map.insert(request_id.clone(), tx);
        }

        app.emit("ssh-host-key-prompt", &event)
            .map_err(|e| AppError::Ssh(format!("Failed to emit host key prompt: {}", e)))?;

        match rx.await {
            Ok(accepted) => Ok(accepted),
            Err(_) => Ok(false),
        }
    }

    pub async fn respond(&self, request_id: &str, accept: bool) -> AppResult<()> {
        let tx = {
            let mut map = self.pending.lock().await;
            map.remove(request_id)
        };
        if let Some(tx) = tx {
            let _ = tx.send(accept);
            Ok(())
        } else {
            Err(AppError::NotFound(format!(
                "Host key request {} not found",
                request_id
            )))
        }
    }

    fn upsert_known_host(&self, entry: KnownHostEntry) -> AppResult<()> {
        let mut hosts = self.store.load_known_hosts()?;
        if let Some(slot) = hosts.iter_mut().find(|h| h.host_port == entry.host_port) {
            *slot = entry;
        } else {
            hosts.push(entry);
        }
        self.store.save_known_hosts(&hosts)
    }
}
