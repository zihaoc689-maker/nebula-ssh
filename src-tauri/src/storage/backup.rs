use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Key, Nonce};
use base64::Engine;
use hmac::Hmac;
use pbkdf2::pbkdf2;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::Sha256;

use crate::error::{AppError, AppResult};
use crate::models::{
    AppSettings, DbConnection, DbGroup, EncryptedBackupSummary, Session, SessionGroup, Snippet,
};
use crate::storage::json_store::JsonStore;

const BACKUP_FORMAT: &str = "nebula-ssh-encrypted-backup";
const BACKUP_VERSION: u32 = 1;
const PBKDF2_ITERATIONS: u32 = 100_000;

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupPayload {
    groups: Vec<SessionGroup>,
    sessions: Vec<Session>,
    db_groups: Vec<DbGroup>,
    db_connections: Vec<DbConnection>,
    snippets: Vec<Snippet>,
    settings: AppSettings,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EncryptedEnvelope {
    format: String,
    version: u32,
    kdf: String,
    iterations: u32,
    salt: String,
    nonce: String,
    ciphertext: String,
}

fn derive_key(password: &str, salt: &[u8], iterations: u32) -> [u8; 32] {
    let mut key = [0u8; 32];
    let _ = pbkdf2::<Hmac<Sha256>>(password.as_bytes(), salt, iterations, &mut key);
    key
}

pub fn encrypt_payload_json(plaintext: &str, password: &str) -> AppResult<String> {
    if password.len() < 4 {
        return Err(AppError::InvalidInput(
            "Backup password must be at least 4 characters".into(),
        ));
    }

    let mut salt = [0u8; 16];
    let mut nonce_bytes = [0u8; 12];
    rand::rngs::OsRng.fill_bytes(&mut salt);
    rand::rngs::OsRng.fill_bytes(&mut nonce_bytes);

    let key_bytes = derive_key(password, &salt, PBKDF2_ITERATIONS);
    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&key_bytes));
    let ciphertext = cipher
        .encrypt(Nonce::from_slice(&nonce_bytes), plaintext.as_bytes())
        .map_err(|_| AppError::Other("Failed to encrypt backup payload".into()))?;

    let b64 = base64::engine::general_purpose::STANDARD;
    let env = EncryptedEnvelope {
        format: BACKUP_FORMAT.to_string(),
        version: BACKUP_VERSION,
        kdf: "pbkdf2-hmac-sha256".to_string(),
        iterations: PBKDF2_ITERATIONS,
        salt: b64.encode(salt),
        nonce: b64.encode(nonce_bytes),
        ciphertext: b64.encode(ciphertext),
    };
    serde_json::to_string_pretty(&env).map_err(|e| AppError::Other(e.to_string()))
}

pub fn decrypt_payload_json(raw: &str, password: &str) -> AppResult<String> {
    let env: EncryptedEnvelope = serde_json::from_str(raw)
        .map_err(|_| AppError::InvalidInput("Invalid encrypted backup file format".into()))?;
    if env.format != BACKUP_FORMAT {
        return Err(AppError::InvalidInput(
            "Unrecognized backup file format".into(),
        ));
    }

    let b64 = base64::engine::general_purpose::STANDARD;
    let salt = b64
        .decode(env.salt.trim())
        .map_err(|_| AppError::InvalidInput("Corrupted backup salt".into()))?;
    let nonce_bytes = b64
        .decode(env.nonce.trim())
        .map_err(|_| AppError::InvalidInput("Corrupted backup nonce".into()))?;
    let ciphertext = b64
        .decode(env.ciphertext.trim())
        .map_err(|_| AppError::InvalidInput("Corrupted backup ciphertext".into()))?;
    if nonce_bytes.len() != 12 {
        return Err(AppError::InvalidInput("Invalid backup nonce length".into()));
    }

    let key_bytes = derive_key(password, &salt, env.iterations.max(10_000));
    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&key_bytes));
    let plain = cipher
        .decrypt(Nonce::from_slice(&nonce_bytes), ciphertext.as_ref())
        .map_err(|_| AppError::InvalidInput("Incorrect password or corrupted backup file".into()))?;

    String::from_utf8(plain).map_err(|_| AppError::InvalidInput("Invalid UTF-8 in backup".into()))
}

pub fn export_encrypted_backup(store: &JsonStore, password: &str) -> AppResult<String> {
    let (groups, sessions) = store.load_sessions_and_groups()?;
    let db_groups = store.load_db_groups()?;
    let db_connections = store.load_db_connections()?;
    let snippets = store.load_snippets()?;
    let settings = store.load_settings()?;

    let payload = BackupPayload {
        groups,
        sessions,
        db_groups,
        db_connections,
        snippets,
        settings,
    };
    let json = serde_json::to_string(&payload).map_err(|e| AppError::Other(e.to_string()))?;
    encrypt_payload_json(&json, password)
}

pub fn preview_encrypted_backup(raw: &str, password: &str) -> AppResult<EncryptedBackupSummary> {
    let decrypted = decrypt_payload_json(raw, password)?;
    let payload: BackupPayload = serde_json::from_str(&decrypted)
        .map_err(|e| AppError::InvalidInput(format!("Invalid backup payload: {}", e)))?;

    Ok(EncryptedBackupSummary {
        sessions: payload.sessions.len(),
        groups: payload.groups.len(),
        db_connections: payload.db_connections.len(),
        db_groups: payload.db_groups.len(),
        snippets: payload.snippets.len(),
        snapshot_path: None,
    })
}

pub fn import_encrypted_backup(
    store: &JsonStore,
    raw: &str,
    password: &str,
) -> AppResult<EncryptedBackupSummary> {
    let decrypted = decrypt_payload_json(raw, password)?;
    let payload: BackupPayload = serde_json::from_str(&decrypted)
        .map_err(|e| AppError::InvalidInput(format!("Invalid backup payload: {}", e)))?;

    let snapshot_dir = store.restore_all_configs_atomically(
        &payload.groups,
        &payload.sessions,
        &payload.db_groups,
        &payload.db_connections,
        &payload.snippets,
        &payload.settings,
    )?;

    Ok(EncryptedBackupSummary {
        sessions: payload.sessions.len(),
        groups: payload.groups.len(),
        db_connections: payload.db_connections.len(),
        db_groups: payload.db_groups.len(),
        snippets: payload.snippets.len(),
        snapshot_path: Some(snapshot_dir.to_string_lossy().to_string()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encrypts_and_decrypts_roundtrip_and_rejects_bad_password() {
        let sample = r#"{"hello":"nebula","count":42}"#;
        let encrypted = encrypt_payload_json(sample, "s3cr3t-pass").expect("encrypt ok");
        assert!(encrypted.contains(BACKUP_FORMAT));
        assert!(!encrypted.contains("nebula\""));

        let decrypted = decrypt_payload_json(&encrypted, "s3cr3t-pass").expect("decrypt ok");
        assert_eq!(decrypted, sample);

        let err = decrypt_payload_json(&encrypted, "wrong-pass");
        assert!(err.is_err());
    }

    #[test]
    fn atomic_backup_restore_rolls_back_all_configs_when_third_file_fails() {
        let dir = std::env::temp_dir().join(format!(
            "nebula_backup_rollback_{}",
            uuid::Uuid::new_v4().simple()
        ));
        let store = JsonStore::new(dir.clone()).unwrap();

        let orig_group = SessionGroup {
            id: "g-orig".into(),
            name: "Original Group".into(),
            parent_id: None,
            sort_order: 0,
            collapsed: false,
        };
        let orig_db_group = DbGroup {
            id: "dbg-orig".into(),
            name: "Orig DB Group".into(),
            parent_id: None,
            sort_order: 0,
            collapsed: false,
        };
        let mut orig_settings = AppSettings::default();
        orig_settings.theme = "nord-dark".into();
        store.save_sessions_and_groups(&[orig_group.clone()], &[]).unwrap();
        store.save_db_groups(&[orig_db_group.clone()]).unwrap();
        store.save_db_connections(&[]).unwrap();
        store.save_snippets(&[]).unwrap();
        store.save_settings(&orig_settings).unwrap();

        let new_group = SessionGroup {
            id: "g-new".into(),
            name: "Replaced Group".into(),
            parent_id: None,
            sort_order: 0,
            collapsed: false,
        };
        let mut new_settings = AppSettings::default();
        new_settings.theme = "github-light".into();

        // Fail on the 3rd file (idx == 2, databases.json) after sessions.json and db_groups.json were replaced
        let res = store.restore_all_configs_atomically_with(
            &[new_group],
            &[],
            &[],
            &[],
            &[],
            &new_settings,
            |tmp, dest, idx| {
                if idx == 2 {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::Other,
                        "simulated disk full on 3rd file",
                    ));
                }
                std::fs::rename(tmp, dest)
            },
        );
        assert!(res.is_err());

        // Verify EVERY original config file was cleanly rolled back
        let (loaded_groups, _) = store.load_sessions_and_groups().unwrap();
        assert_eq!(loaded_groups.len(), 1);
        assert_eq!(loaded_groups[0].id, "g-orig");
        let loaded_db_groups = store.load_db_groups().unwrap();
        assert_eq!(loaded_db_groups.len(), 1);
        assert_eq!(loaded_db_groups[0].id, "dbg-orig");
        let loaded_settings = store.load_settings().unwrap();
        assert_eq!(loaded_settings.theme, "nord-dark");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn atomic_backup_restore_reports_rollback_failure_and_preserves_snapshot_path() {
        let dir = std::env::temp_dir().join(format!(
            "nebula_backup_rb_fail_{}",
            uuid::Uuid::new_v4().simple()
        ));
        let store = JsonStore::new(dir.clone()).unwrap();

        let orig_group = SessionGroup {
            id: "g-orig".into(),
            name: "Original Group".into(),
            parent_id: None,
            sort_order: 0,
            collapsed: false,
        };
        store.save_sessions_and_groups(&[orig_group], &[]).unwrap();
        store.save_db_groups(&[]).unwrap();
        store.save_db_connections(&[]).unwrap();
        store.save_snippets(&[]).unwrap();
        store.save_settings(&AppSettings::default()).unwrap();

        let err = store
            .restore_all_configs_atomically_with_hooks(
                &[],
                &[],
                &[],
                &[],
                &[],
                &AppSettings::default(),
                |tmp, dest, idx| {
                    if idx == 2 {
                        return Err(std::io::Error::new(
                            std::io::ErrorKind::Other,
                            "simulated write failure on databases.json",
                        ));
                    }
                    std::fs::rename(tmp, dest)
                },
                |_snapshot_file, target, _had_orig| {
                    if target
                        .file_name()
                        .and_then(|n| n.to_str())
                        .map(|n| n == "db_groups.json")
                        .unwrap_or(false)
                    {
                        return Err(std::io::Error::new(
                            std::io::ErrorKind::PermissionDenied,
                            "simulated rollback copy denied",
                        ));
                    }
                    Ok(())
                },
            )
            .expect_err("restore must fail");

        let msg = err.to_string();
        assert!(
            !msg.contains("original configuration restored"),
            "must NOT falsely claim original config restored when rollback failed: {}",
            msg
        );
        assert!(msg.contains("db_groups.json"), "must name failed rollback file: {}", msg);
        assert!(msg.contains("pre-restore-"), "must report exact snapshot path: {}", msg);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
