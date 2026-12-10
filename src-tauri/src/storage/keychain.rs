use keyring::Entry;

use crate::error::{AppError, AppResult};

const SERVICE_NAME: &str = "com.nebula.ssh";

pub struct KeychainStore;

impl KeychainStore {
    fn entry(account: &str) -> AppResult<Entry> {
        Entry::new(SERVICE_NAME, account).map_err(|e| AppError::Keyring(e.to_string()))
    }

    pub fn session_password_key(session_id: &str) -> String {
        format!("session:{}:password", session_id)
    }

    pub fn session_passphrase_key(session_id: &str) -> String {
        format!("session:{}:passphrase", session_id)
    }

    pub fn hop_password_key(session_id: &str, hop_id: &str) -> String {
        format!("session:{}:hop:{}:password", session_id, hop_id)
    }

    pub fn hop_passphrase_key(session_id: &str, hop_id: &str) -> String {
        format!("session:{}:hop:{}:passphrase", session_id, hop_id)
    }

    pub fn db_password_key(db_id: &str) -> String {
        format!("db:{}:password", db_id)
    }

    pub fn set_secret(account: &str, secret: &str) -> AppResult<()> {
        let entry = Self::entry(account)?;
        entry
            .set_password(secret)
            .map_err(|e| AppError::Keyring(e.to_string()))
    }

    pub fn get_secret(account: &str) -> AppResult<Option<String>> {
        let entry = Self::entry(account)?;
        match entry.get_password() {
            Ok(secret) => Ok(Some(secret)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(AppError::Keyring(e.to_string())),
        }
    }

    pub fn delete_secret(account: &str) -> AppResult<()> {
        let entry = Self::entry(account)?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(AppError::Keyring(e.to_string())),
        }
    }

    pub fn delete_session_secrets(session_id: &str, hop_ids: &[String]) {
        let _ = Self::delete_secret(&Self::session_password_key(session_id));
        let _ = Self::delete_secret(&Self::session_passphrase_key(session_id));
        for hop_id in hop_ids {
            let _ = Self::delete_secret(&Self::hop_password_key(session_id, hop_id));
            let _ = Self::delete_secret(&Self::hop_passphrase_key(session_id, hop_id));
        }
    }

    pub fn delete_db_secrets(db_id: &str) {
        let _ = Self::delete_secret(&Self::db_password_key(db_id));
    }
}
