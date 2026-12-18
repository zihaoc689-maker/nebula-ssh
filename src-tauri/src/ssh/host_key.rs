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
    /// request_id -> (connection_id, response channel)
    pending: Mutex<HashMap<String, (String, oneshot::Sender<bool>)>>,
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
            map.insert(request_id.clone(), (event.connection_id.clone(), tx));
        }

        if let Err(e) = app.emit("ssh-host-key-prompt", &event) {
            let mut map = self.pending.lock().await;
            map.remove(&request_id);
            return Err(AppError::Ssh(format!(
                "Failed to emit host key prompt: {}",
                e
            )));
        }

        match rx.await {
            Ok(accepted) => Ok(accepted),
            Err(_) => Ok(false),
        }
    }

    pub async fn respond(&self, request_id: &str, accept: bool) -> AppResult<()> {
        let entry = {
            let mut map = self.pending.lock().await;
            map.remove(request_id)
        };
        if let Some((_cid, tx)) = entry {
            let _ = tx.send(accept);
            Ok(())
        } else {
            Err(AppError::NotFound(format!(
                "Host key request {} not found",
                request_id
            )))
        }
    }

    /// Reject and remove all pending host-key prompts associated with a cancelled/closed connection.
    pub async fn cancel_for_connection(&self, connection_id: &str) {
        let senders: Vec<oneshot::Sender<bool>> = {
            let mut map = self.pending.lock().await;
            let matching_ids: Vec<String> = map
                .iter()
                .filter_map(|(req_id, (cid, _))| {
                    if cid == connection_id {
                        Some(req_id.clone())
                    } else {
                        None
                    }
                })
                .collect();
            let mut removed = Vec::with_capacity(matching_ids.len());
            for req_id in matching_ids {
                if let Some((_cid, tx)) = map.remove(&req_id) {
                    removed.push(tx);
                }
            }
            removed
        };
        for tx in senders {
            let _ = tx.send(false);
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

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn cancel_for_connection_rejects_only_matching_pending_prompts() {
        let dir = std::env::temp_dir().join(format!("nebula-hk-test-{}", Uuid::new_v4()));
        let store = Arc::new(JsonStore::new(dir.clone()).unwrap());
        let verifier = HostKeyVerifier::new(store);

        let (tx_a, rx_a) = oneshot::channel::<bool>();
        let (tx_b, rx_b) = oneshot::channel::<bool>();
        {
            let mut map = verifier.pending.lock().await;
            map.insert("req-a".into(), ("conn-a".into(), tx_a));
            map.insert("req-b".into(), ("conn-b".into(), tx_b));
        }

        verifier.cancel_for_connection("conn-a").await;

        assert_eq!(rx_a.await.unwrap(), false);
        assert!(verifier.respond("req-b", true).await.is_ok());
        assert_eq!(rx_b.await.unwrap(), true);

        let _ = std::fs::remove_dir_all(dir);
    }
}
