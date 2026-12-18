use std::fs;
use std::path::PathBuf;

use chrono::{DateTime, Utc};
use ssh_key::{Algorithm, LineEnding, PrivateKey};

use crate::error::{AppError, AppResult};
use crate::models::SshKeyEntry;

fn ssh_dir() -> AppResult<PathBuf> {
    let home = dirs::home_dir()
        .ok_or_else(|| AppError::Other("Unable to resolve user home directory".into()))?;
    Ok(home.join(".ssh"))
}

fn detect_algorithm(pub_content: Option<&str>, priv_content: Option<&str>) -> String {
    if let Some(p) = pub_content {
        let first = p.split_whitespace().next().unwrap_or("");
        if first.contains("ed25519") {
            return "ED25519".into();
        }
        if first.contains("rsa") {
            return "RSA".into();
        }
        if first.contains("ecdsa") {
            return "ECDSA".into();
        }
    }
    if let Some(priv_str) = priv_content {
        if let Ok(key) = PrivateKey::from_openssh(priv_str) {
            return match key.algorithm() {
                Algorithm::Ed25519 => "ED25519".into(),
                Algorithm::Rsa { .. } => "RSA".into(),
                Algorithm::Ecdsa { .. } => "ECDSA".into(),
                other => other.to_string(),
            };
        }
    }
    "SSH Key".into()
}

pub fn list_ssh_keys() -> AppResult<Vec<SshKeyEntry>> {
    let dir = ssh_dir()?;
    if !dir.exists() {
        return Ok(Vec::new());
    }

    let mut entries = Vec::new();
    let skip_names = [
        "config",
        "known_hosts",
        "known_hosts.old",
        "authorized_keys",
        "authorized_keys2",
        "environment",
    ];

    for item in fs::read_dir(&dir)? {
        let Ok(entry) = item else { continue };
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()).map(str::to_string) else {
            continue;
        };
        if name.ends_with(".pub") || skip_names.contains(&name.as_str()) {
            continue;
        }

        // Only treat files that look like SSH private keys (PEM/OPENSSH header) or have a sibling .pub
        let pub_candidate = PathBuf::from(format!("{}.pub", path.display()));
        let has_pub = pub_candidate.is_file();
        let priv_head = fs::read_to_string(&path).ok();
        let looks_like_key = priv_head
            .as_deref()
            .map(|c| c.contains("PRIVATE KEY-----"))
            .unwrap_or(false);
        if !looks_like_key && !has_pub {
            continue;
        }

        let pub_content = if has_pub {
            fs::read_to_string(&pub_candidate)
                .ok()
                .map(|s| s.trim().to_string())
        } else {
            None
        };
        let algorithm = detect_algorithm(pub_content.as_deref(), priv_head.as_deref());
        let modified_at = entry
            .metadata()
            .ok()
            .and_then(|m| m.modified().ok())
            .map(|st| DateTime::<Utc>::from(st).to_rfc3339());

        entries.push(SshKeyEntry {
            name,
            path: path.to_string_lossy().to_string(),
            pub_path: has_pub.then(|| pub_candidate.to_string_lossy().to_string()),
            algorithm,
            public_key: pub_content,
            has_public_key: has_pub,
            modified_at,
        });
    }

    entries.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(entries)
}

pub fn generate_ssh_key(
    name: &str,
    algorithm: &str,
    passphrase: Option<&str>,
    comment: &str,
) -> AppResult<SshKeyEntry> {
    let clean_name = name
        .trim()
        .replace(['/', '\\', ':', '*', '?', '"', '<', '>', '|'], "_");
    if clean_name.is_empty() || clean_name == "." || clean_name == ".." {
        return Err(AppError::InvalidInput("Invalid key file name".into()));
    }

    let dir = ssh_dir()?;
    fs::create_dir_all(&dir)?;

    let priv_path = dir.join(&clean_name);
    let pub_path = dir.join(format!("{}.pub", clean_name));
    if priv_path.exists() {
        return Err(AppError::InvalidInput(format!(
            "Key file '{}' already exists in ~/.ssh",
            clean_name
        )));
    }

    let mut rng = ssh_key::rand_core::UnwrapErr(ssh_key::getrandom::SysRng);
    let alg = match algorithm.to_lowercase().as_str() {
        "rsa" => Algorithm::Rsa { hash: None },
        _ => Algorithm::Ed25519,
    };

    let mut private_key = PrivateKey::random(&mut rng, alg.clone())
        .map_err(|e| AppError::Other(format!("Failed to generate SSH key: {}", e)))?;

    let final_comment = if comment.trim().is_empty() {
        format!("nebula-ssh@{}", chrono::Utc::now().format("%Y%m%d"))
    } else {
        comment.trim().to_string()
    };
    private_key.set_comment(final_comment.as_str());

    let public_key_str = private_key
        .public_key()
        .to_openssh()
        .map_err(|e| AppError::Other(format!("Failed to encode public key: {}", e)))?;

    let encoded_private = if let Some(pass) = passphrase.filter(|p| !p.is_empty()) {
        private_key
            .encrypt(&mut rng, pass)
            .map_err(|e| AppError::Other(format!("Failed to encrypt private key: {}", e)))?
            .to_openssh(LineEnding::LF)
            .map_err(|e| AppError::Other(format!("Failed to encode private key: {}", e)))?
    } else {
        private_key
            .to_openssh(LineEnding::LF)
            .map_err(|e| AppError::Other(format!("Failed to encode private key: {}", e)))?
    };

    fs::write(&priv_path, encoded_private.as_bytes())?;
    fs::write(&pub_path, format!("{}\n", public_key_str))?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&priv_path, fs::Permissions::from_mode(0o600));
        let _ = fs::set_permissions(&pub_path, fs::Permissions::from_mode(0o644));
    }

    Ok(SshKeyEntry {
        name: clean_name,
        path: priv_path.to_string_lossy().to_string(),
        pub_path: Some(pub_path.to_string_lossy().to_string()),
        algorithm: if matches!(alg, Algorithm::Rsa { .. }) {
            "RSA".into()
        } else {
            "ED25519".into()
        },
        public_key: Some(public_key_str),
        has_public_key: true,
        modified_at: Some(Utc::now().to_rfc3339()),
    })
}

pub fn delete_ssh_key(path: &str) -> AppResult<()> {
    let target = PathBuf::from(path);
    let dir = ssh_dir()?;
    // Safety guard: only allow deleting keys inside ~/.ssh
    let canon_dir = dir.canonicalize().unwrap_or(dir);
    let canon_target = target.canonicalize().unwrap_or(target.clone());
    if !canon_target.starts_with(&canon_dir) {
        return Err(AppError::InvalidInput(
            "Can only delete keys stored inside ~/.ssh".into(),
        ));
    }
    if target.is_file() {
        fs::remove_file(&target)?;
    }
    let pub_file = PathBuf::from(format!("{}.pub", target.display()));
    if pub_file.is_file() {
        let _ = fs::remove_file(&pub_file);
    }
    Ok(())
}
