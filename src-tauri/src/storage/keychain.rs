use base64::Engine;
use hmac::Hmac;
use keyring::Entry;
use pbkdf2::pbkdf2;
use rand::RngCore;
use sha2::Sha256;

use crate::error::{AppError, AppResult};

const SERVICE_NAME: &str = "com.nebula.ssh";
const APP_LOCK_ITERATIONS: u32 = 100_000;

pub struct KeychainStore;

impl KeychainStore {
    pub fn app_lock_hash_key() -> &'static str {
        "app:lock_password_hash"
    }

    pub fn hash_app_lock_password(password: &str) -> String {
        let mut salt = [0u8; 16];
        rand::thread_rng().fill_bytes(&mut salt);
        let mut hash = [0u8; 32];
        let _ = pbkdf2::<Hmac<Sha256>>(password.as_bytes(), &salt, APP_LOCK_ITERATIONS, &mut hash);
        let b64 = base64::engine::general_purpose::STANDARD;
        format!(
            "pbkdf2${}${}${}",
            APP_LOCK_ITERATIONS,
            b64.encode(salt),
            b64.encode(hash)
        )
    }

    pub fn verify_app_lock_hash(password: &str, stored: &str) -> bool {
        let parts: Vec<&str> = stored.split('$').collect();
        if parts.len() != 4 || parts[0] != "pbkdf2" {
            return false;
        }
        let Ok(iters) = parts[1].parse::<u32>() else {
            return false;
        };
        let b64 = base64::engine::general_purpose::STANDARD;
        let Ok(salt) = b64.decode(parts[2]) else {
            return false;
        };
        let Ok(expected) = b64.decode(parts[3]) else {
            return false;
        };
        if expected.len() != 32 {
            return false;
        }
        let mut computed = [0u8; 32];
        if pbkdf2::<Hmac<Sha256>>(password.as_bytes(), &salt, iters.max(1000), &mut computed)
            .is_err()
        {
            return false;
        }
        // Constant-time comparison
        let mut diff = 0u8;
        for i in 0..32 {
            diff |= computed[i] ^ expected[i];
        }
        diff == 0
    }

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

#[cfg(test)]
mod tests {
    use super::KeychainStore;

    #[test]
    fn hashes_and_verifies_app_lock_password() {
        let h1 = KeychainStore::hash_app_lock_password("S3cur3!Pass");
        let h2 = KeychainStore::hash_app_lock_password("S3cur3!Pass");
        assert_ne!(h1, h2); // unique random salt per hash
        assert!(KeychainStore::verify_app_lock_hash("S3cur3!Pass", &h1));
        assert!(KeychainStore::verify_app_lock_hash("S3cur3!Pass", &h2));
        assert!(!KeychainStore::verify_app_lock_hash("wrong", &h1));
        assert!(!KeychainStore::verify_app_lock_hash("", &h1));
    }
}
