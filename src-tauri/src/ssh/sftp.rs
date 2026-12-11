use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Instant, UNIX_EPOCH};

use russh::client::Handle;
use russh_sftp::client::SftpSession;
use russh_sftp::protocol::{FileAttributes, OpenFlags};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::{watch, Mutex};
use uuid::Uuid;

use crate::error::{AppError, AppResult};
use crate::models::{SftpEntry, TransferDirection, TransferStatus, TransferTask};
use crate::ssh::client::NebulaSshHandler;

pub struct TransferControl {
    pub pause_tx: watch::Sender<bool>,
    pub cancelled: Arc<AtomicBool>,
    pub task: Mutex<TransferTask>,
}

pub struct TransferManager {
    transfers: Mutex<HashMap<String, Arc<TransferControl>>>,
}

impl TransferManager {
    pub fn new() -> Self {
        Self {
            transfers: Mutex::new(HashMap::new()),
        }
    }

    pub async fn list(&self) -> Vec<TransferTask> {
        let map = self.transfers.lock().await;
        let mut out = Vec::with_capacity(map.len());
        for ctrl in map.values() {
            out.push(ctrl.task.lock().await.clone());
        }
        out
    }

    pub async fn pause(&self, app: &AppHandle, transfer_id: &str) -> AppResult<()> {
        let ctrl = {
            let map = self.transfers.lock().await;
            map.get(transfer_id).cloned()
        }
        .ok_or_else(|| AppError::NotFound(format!("Transfer {} not found", transfer_id)))?;
        let _ = ctrl.pause_tx.send(true);
        let mut t = ctrl.task.lock().await;
        if t.status == TransferStatus::Running {
            t.status = TransferStatus::Paused;
            t.speed_bytes_per_sec = 0;
            let _ = app.emit("sftp-transfer-update", &*t);
        }
        Ok(())
    }

    pub async fn resume(&self, app: &AppHandle, transfer_id: &str) -> AppResult<()> {
        let ctrl = {
            let map = self.transfers.lock().await;
            map.get(transfer_id).cloned()
        }
        .ok_or_else(|| AppError::NotFound(format!("Transfer {} not found", transfer_id)))?;
        let _ = ctrl.pause_tx.send(false);
        let mut t = ctrl.task.lock().await;
        if t.status == TransferStatus::Paused {
            t.status = TransferStatus::Running;
            let _ = app.emit("sftp-transfer-update", &*t);
        }
        Ok(())
    }

    pub async fn cancel(&self, app: &AppHandle, transfer_id: &str) -> AppResult<()> {
        let ctrl = {
            let map = self.transfers.lock().await;
            map.get(transfer_id).cloned()
        }
        .ok_or_else(|| AppError::NotFound(format!("Transfer {} not found", transfer_id)))?;
        ctrl.cancelled.store(true, Ordering::SeqCst);
        let _ = ctrl.pause_tx.send(false);
        let mut t = ctrl.task.lock().await;
        t.status = TransferStatus::Cancelled;
        t.speed_bytes_per_sec = 0;
        let _ = app.emit("sftp-transfer-update", &*t);
        Ok(())
    }

    pub async fn clear_finished(&self) {
        let mut map = self.transfers.lock().await;
        let mut remove_ids = Vec::new();
        for (id, ctrl) in map.iter() {
            let t = ctrl.task.lock().await;
            if matches!(
                t.status,
                TransferStatus::Completed | TransferStatus::Failed | TransferStatus::Cancelled
            ) {
                remove_ids.push(id.clone());
            }
        }
        for id in remove_ids {
            map.remove(&id);
        }
    }

    pub async fn start_upload(
        self: &Arc<Self>,
        app: AppHandle,
        connection_id: String,
        sftp: Arc<SftpSession>,
        local_path: String,
        remote_path: String,
    ) -> AppResult<TransferTask> {
        let meta = tokio::fs::metadata(&local_path).await?;
        let total_bytes = meta.len();
        let file_name = Path::new(&local_path)
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| local_path.clone());

        let task = TransferTask {
            id: Uuid::new_v4().to_string(),
            connection_id,
            direction: TransferDirection::Upload,
            local_path: local_path.clone(),
            remote_path: remote_path.clone(),
            file_name,
            total_bytes,
            transferred_bytes: 0,
            speed_bytes_per_sec: 0,
            status: TransferStatus::Running,
            error: None,
        };

        let (pause_tx, mut pause_rx) = watch::channel(false);
        let cancelled = Arc::new(AtomicBool::new(false));
        let ctrl = Arc::new(TransferControl {
            pause_tx,
            cancelled: cancelled.clone(),
            task: Mutex::new(task.clone()),
        });

        {
            let mut map = self.transfers.lock().await;
            map.insert(task.id.clone(), ctrl.clone());
        }
        let _ = app.emit("sftp-transfer-update", &task);

        tokio::spawn(async move {
            let res: AppResult<()> = async {
                let mut local_file = tokio::fs::File::open(&local_path).await?;
                let mut remote_file = sftp
                    .open_with_flags(
                        &remote_path,
                        OpenFlags::CREATE | OpenFlags::TRUNCATE | OpenFlags::WRITE,
                    )
                    .await
                    .map_err(|e| AppError::Sftp(e.to_string()))?;

                let mut buf = vec![0u8; 64 * 1024];
                let mut transferred: u64 = 0;
                let mut last_tick = Instant::now();
                let mut bytes_since_tick: u64 = 0;

                loop {
                    if cancelled.load(Ordering::SeqCst) {
                        return Err(AppError::Cancelled);
                    }
                    while *pause_rx.borrow() {
                        if cancelled.load(Ordering::SeqCst) {
                            return Err(AppError::Cancelled);
                        }
                        if pause_rx.changed().await.is_err() {
                            break;
                        }
                        last_tick = Instant::now();
                        bytes_since_tick = 0;
                    }

                    let n = local_file.read(&mut buf).await?;
                    if n == 0 {
                        break;
                    }
                    remote_file
                        .write_all(&buf[..n])
                        .await
                        .map_err(|e| AppError::Sftp(e.to_string()))?;
                    transferred += n as u64;
                    bytes_since_tick += n as u64;

                    let elapsed = last_tick.elapsed();
                    if elapsed.as_millis() >= 180 || transferred >= total_bytes {
                        let speed = if elapsed.as_secs_f64() > 0.0 {
                            (bytes_since_tick as f64 / elapsed.as_secs_f64()) as u64
                        } else {
                            0
                        };
                        let mut t = ctrl.task.lock().await;
                        t.transferred_bytes = transferred;
                        t.speed_bytes_per_sec = speed;
                        let _ = app.emit("sftp-transfer-update", &*t);
                        last_tick = Instant::now();
                        bytes_since_tick = 0;
                    }
                }
                remote_file
                    .shutdown()
                    .await
                    .map_err(|e| AppError::Sftp(e.to_string()))?;
                Ok(())
            }
            .await;

            let mut t = ctrl.task.lock().await;
            match res {
                Ok(()) => {
                    t.transferred_bytes = t.total_bytes;
                    t.speed_bytes_per_sec = 0;
                    t.status = TransferStatus::Completed;
                }
                Err(AppError::Cancelled) => {
                    t.speed_bytes_per_sec = 0;
                    t.status = TransferStatus::Cancelled;
                }
                Err(e) => {
                    t.speed_bytes_per_sec = 0;
                    t.status = TransferStatus::Failed;
                    t.error = Some(e.to_string());
                }
            }
            let _ = app.emit("sftp-transfer-update", &*t);
        });

        Ok(task)
    }

    pub async fn start_download(
        self: &Arc<Self>,
        app: AppHandle,
        connection_id: String,
        sftp: Arc<SftpSession>,
        remote_path: String,
        local_path: String,
    ) -> AppResult<TransferTask> {
        let meta = sftp
            .metadata(&remote_path)
            .await
            .map_err(|e| AppError::Sftp(e.to_string()))?;
        let total_bytes = meta.size.unwrap_or(0);
        let file_name = remote_path
            .rsplit('/')
            .next()
            .filter(|s| !s.is_empty())
            .unwrap_or(&remote_path)
            .to_string();

        let task = TransferTask {
            id: Uuid::new_v4().to_string(),
            connection_id,
            direction: TransferDirection::Download,
            local_path: local_path.clone(),
            remote_path: remote_path.clone(),
            file_name,
            total_bytes,
            transferred_bytes: 0,
            speed_bytes_per_sec: 0,
            status: TransferStatus::Running,
            error: None,
        };

        let (pause_tx, mut pause_rx) = watch::channel(false);
        let cancelled = Arc::new(AtomicBool::new(false));
        let ctrl = Arc::new(TransferControl {
            pause_tx,
            cancelled: cancelled.clone(),
            task: Mutex::new(task.clone()),
        });

        {
            let mut map = self.transfers.lock().await;
            map.insert(task.id.clone(), ctrl.clone());
        }
        let _ = app.emit("sftp-transfer-update", &task);

        tokio::spawn(async move {
            let res: AppResult<()> = async {
                let mut remote_file = sftp
                    .open_with_flags(&remote_path, OpenFlags::READ)
                    .await
                    .map_err(|e| AppError::Sftp(e.to_string()))?;
                if let Some(parent) = Path::new(&local_path).parent() {
                    tokio::fs::create_dir_all(parent).await?;
                }
                let mut local_file = tokio::fs::File::create(&local_path).await?;

                let mut buf = vec![0u8; 64 * 1024];
                let mut transferred: u64 = 0;
                let mut last_tick = Instant::now();
                let mut bytes_since_tick: u64 = 0;

                loop {
                    if cancelled.load(Ordering::SeqCst) {
                        return Err(AppError::Cancelled);
                    }
                    while *pause_rx.borrow() {
                        if cancelled.load(Ordering::SeqCst) {
                            return Err(AppError::Cancelled);
                        }
                        if pause_rx.changed().await.is_err() {
                            break;
                        }
                        last_tick = Instant::now();
                        bytes_since_tick = 0;
                    }

                    let n = remote_file
                        .read(&mut buf)
                        .await
                        .map_err(|e| AppError::Sftp(e.to_string()))?;
                    if n == 0 {
                        break;
                    }
                    local_file.write_all(&buf[..n]).await?;
                    transferred += n as u64;
                    bytes_since_tick += n as u64;

                    let elapsed = last_tick.elapsed();
                    if elapsed.as_millis() >= 180 || (total_bytes > 0 && transferred >= total_bytes)
                    {
                        let speed = if elapsed.as_secs_f64() > 0.0 {
                            (bytes_since_tick as f64 / elapsed.as_secs_f64()) as u64
                        } else {
                            0
                        };
                        let mut t = ctrl.task.lock().await;
                        t.transferred_bytes = transferred;
                        t.speed_bytes_per_sec = speed;
                        let _ = app.emit("sftp-transfer-update", &*t);
                        last_tick = Instant::now();
                        bytes_since_tick = 0;
                    }
                }
                local_file.flush().await?;
                Ok(())
            }
            .await;

            let mut t = ctrl.task.lock().await;
            match res {
                Ok(()) => {
                    if t.total_bytes == 0 {
                        t.total_bytes = t.transferred_bytes;
                    } else {
                        t.transferred_bytes = t.total_bytes;
                    }
                    t.speed_bytes_per_sec = 0;
                    t.status = TransferStatus::Completed;
                }
                Err(AppError::Cancelled) => {
                    t.speed_bytes_per_sec = 0;
                    t.status = TransferStatus::Cancelled;
                }
                Err(e) => {
                    t.speed_bytes_per_sec = 0;
                    t.status = TransferStatus::Failed;
                    t.error = Some(e.to_string());
                }
            }
            let _ = app.emit("sftp-transfer-update", &*t);
        });

        Ok(task)
    }
}

pub async fn open_sftp_session(handle: &Handle<NebulaSshHandler>) -> AppResult<Arc<SftpSession>> {
    let channel = handle
        .channel_open_session()
        .await
        .map_err(|e| AppError::Sftp(format!("Failed to open SFTP channel: {}", e)))?;
    channel
        .request_subsystem(true, "sftp")
        .await
        .map_err(|e| AppError::Sftp(format!("Failed to start SFTP subsystem: {}", e)))?;
    let sftp = SftpSession::new(channel.into_stream())
        .await
        .map_err(|e| AppError::Sftp(format!("SFTP session handshake failed: {}", e)))?;
    Ok(Arc::new(sftp))
}

pub async fn list_remote_dir(sftp: &SftpSession, path: &str) -> AppResult<(String, Vec<SftpEntry>)> {
    let resolved = if path.trim().is_empty() || path == "." {
        sftp.canonicalize(".")
            .await
            .unwrap_or_else(|_| "/".to_string())
    } else {
        path.to_string()
    };

    let read_dir = sftp
        .read_dir(&resolved)
        .await
        .map_err(|e| AppError::Sftp(format!("Failed to list {}: {}", resolved, e)))?;

    let mut entries = Vec::new();
    for entry in read_dir {
        let name = entry.file_name();
        if name == "." || name == ".." {
            continue;
        }
        let meta = entry.metadata();
        let file_type = entry.file_type();
        let is_dir = file_type.is_dir();
        let is_symlink = file_type.is_symlink();
        let perms = meta.permissions.unwrap_or(if is_dir { 0o755 } else { 0o644 });
        let full_path = if resolved == "/" {
            format!("/{}", name)
        } else {
            format!("{}/{}", resolved.trim_end_matches('/'), name)
        };
        entries.push(SftpEntry {
            name,
            path: full_path,
            is_dir,
            is_symlink,
            size: meta.size.unwrap_or(0),
            permissions: perms & 0o7777,
            permissions_str: format_permissions(perms, is_dir, is_symlink),
            modified_at: meta.mtime.map(|m| m as i64),
        });
    }

    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });

    Ok((resolved, entries))
}

pub fn list_local_dir(path: Option<&str>) -> AppResult<(String, Vec<SftpEntry>)> {
    let target = match path {
        Some(p) if !p.trim().is_empty() => Path::new(p).to_path_buf(),
        _ => dirs::home_dir().unwrap_or_else(|| Path::new(".").to_path_buf()),
    };
    let canonical = fs::canonicalize(&target).unwrap_or(target);
    let mut entries = Vec::new();

    for item in fs::read_dir(&canonical)? {
        let Ok(entry) = item else { continue };
        let name = entry.file_name().to_string_lossy().to_string();
        let path_str = entry.path().to_string_lossy().to_string();
        let Ok(meta) = entry.metadata() else { continue };
        let is_dir = meta.is_dir();
        let is_symlink = meta.file_type().is_symlink();
        let modified_at = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs() as i64);

        #[cfg(unix)]
        let perms = {
            use std::os::unix::fs::PermissionsExt;
            meta.permissions().mode() & 0o7777
        };
        #[cfg(not(unix))]
        let perms = if meta.permissions().readonly() {
            if is_dir {
                0o555
            } else {
                0o444
            }
        } else if is_dir {
            0o755
        } else {
            0o644
        };

        entries.push(SftpEntry {
            name,
            path: path_str,
            is_dir,
            is_symlink,
            size: if is_dir { 0 } else { meta.len() },
            permissions: perms,
            permissions_str: format_permissions(perms, is_dir, is_symlink),
            modified_at,
        });
    }

    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });

    let display_path = clean_windows_verbatim(&canonical.to_string_lossy());
    Ok((display_path, entries))
}

pub async fn read_remote_text(sftp: &SftpSession, path: &str) -> AppResult<String> {
    let mut file = sftp
        .open_with_flags(path, OpenFlags::READ)
        .await
        .map_err(|e| AppError::Sftp(format!("Failed to open {}: {}", path, e)))?;
    let mut bytes = Vec::new();
    // Cap at 5 MB to protect UI editor
    let mut limited = (&mut file).take(5 * 1024 * 1024);
    limited
        .read_to_end(&mut bytes)
        .await
        .map_err(|e| AppError::Sftp(format!("Failed to read {}: {}", path, e)))?;
    Ok(String::from_utf8_lossy(&bytes).to_string())
}

pub async fn write_remote_text(sftp: &SftpSession, path: &str, content: &str) -> AppResult<()> {
    let mut file = sftp
        .open_with_flags(
            path,
            OpenFlags::CREATE | OpenFlags::TRUNCATE | OpenFlags::WRITE,
        )
        .await
        .map_err(|e| AppError::Sftp(format!("Failed to open {} for writing: {}", path, e)))?;
    file.write_all(content.as_bytes())
        .await
        .map_err(|e| AppError::Sftp(format!("Failed to write {}: {}", path, e)))?;
    file.shutdown()
        .await
        .map_err(|e| AppError::Sftp(format!("Failed to flush {}: {}", path, e)))?;
    Ok(())
}

pub async fn chmod_remote(sftp: &SftpSession, path: &str, mode: u32) -> AppResult<()> {
    let attrs = FileAttributes {
        permissions: Some(mode & 0o7777),
        ..Default::default()
    };
    sftp.set_metadata(path, attrs)
        .await
        .map_err(|e| AppError::Sftp(format!("chmod failed on {}: {}", path, e)))
}

fn format_permissions(mode: u32, is_dir: bool, is_symlink: bool) -> String {
    let kind = if is_symlink {
        'l'
    } else if is_dir {
        'd'
    } else {
        '-'
    };
    let bits = [
        (0o400, 'r'),
        (0o200, 'w'),
        (0o100, 'x'),
        (0o040, 'r'),
        (0o020, 'w'),
        (0o010, 'x'),
        (0o004, 'r'),
        (0o002, 'w'),
        (0o001, 'x'),
    ];
    let mut s = String::with_capacity(10);
    s.push(kind);
    for (mask, ch) in bits {
        s.push(if mode & mask != 0 { ch } else { '-' });
    }
    s
}

fn clean_windows_verbatim(path: &str) -> String {
    path.strip_prefix(r"\\?\").unwrap_or(path).to_string()
}

pub async fn upload_dir_recursive(
    sftp: &SftpSession,
    local_dir: &Path,
    remote_dir: &str,
) -> AppResult<u64> {
    let _ = sftp.create_dir(remote_dir).await;
    let mut stack: Vec<(std::path::PathBuf, String)> = vec![(local_dir.to_path_buf(), remote_dir.to_string())];
    let mut count = 0u64;

    while let Some((cur_local, cur_remote)) = stack.pop() {
        let rd = fs::read_dir(&cur_local)?;
        for entry in rd.flatten() {
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            let next_remote = format!("{}/{}", cur_remote.trim_end_matches('/'), name);
            if path.is_dir() {
                let _ = sftp.create_dir(&next_remote).await;
                stack.push((path, next_remote));
            } else if path.is_file() {
                let mut src = tokio::fs::File::open(&path).await?;
                let mut dst = sftp
                    .open_with_flags(
                        &next_remote,
                        OpenFlags::CREATE | OpenFlags::TRUNCATE | OpenFlags::WRITE,
                    )
                    .await
                    .map_err(|e| AppError::Sftp(format!("Failed to open {}: {}", next_remote, e)))?;
                let mut buf = vec![0u8; 64 * 1024];
                loop {
                    let n = src.read(&mut buf).await?;
                    if n == 0 {
                        break;
                    }
                    dst.write_all(&buf[..n])
                        .await
                        .map_err(|e| AppError::Sftp(format!("Write error {}: {}", next_remote, e)))?;
                }
                let _ = dst.shutdown().await;
                count += 1;
            }
        }
    }
    Ok(count)
}

pub async fn download_dir_recursive(
    sftp: &SftpSession,
    remote_dir: &str,
    local_dir: &Path,
) -> AppResult<u64> {
    fs::create_dir_all(local_dir)?;
    let mut stack: Vec<(String, std::path::PathBuf)> = vec![(remote_dir.to_string(), local_dir.to_path_buf())];
    let mut count = 0u64;

    while let Some((cur_remote, cur_local)) = stack.pop() {
        let dir = sftp
            .read_dir(&cur_remote)
            .await
            .map_err(|e| AppError::Sftp(format!("Failed to list {}: {}", cur_remote, e)))?;
        for entry in dir {
            let name = entry.file_name();
            if name == "." || name == ".." {
                continue;
            }
            let next_remote = format!("{}/{}", cur_remote.trim_end_matches('/'), name);
            let next_local = cur_local.join(&name);
            let is_dir = entry.file_type().is_dir();
            if is_dir {
                fs::create_dir_all(&next_local)?;
                stack.push((next_remote, next_local));
            } else {
                let mut src = sftp
                    .open_with_flags(&next_remote, OpenFlags::READ)
                    .await
                    .map_err(|e| AppError::Sftp(format!("Failed to open {}: {}", next_remote, e)))?;
                let mut dst = tokio::fs::File::create(&next_local).await?;
                let mut buf = vec![0u8; 64 * 1024];
                loop {
                    let n = src
                        .read(&mut buf)
                        .await
                        .map_err(|e| AppError::Sftp(format!("Read error {}: {}", next_remote, e)))?;
                    if n == 0 {
                        break;
                    }
                    dst.write_all(&buf[..n]).await?;
                }
                let _ = dst.flush().await;
                count += 1;
            }
        }
    }
    Ok(count)
}

pub async fn delete_remote_recursive(sftp: &SftpSession, remote_path: &str, is_dir: bool) -> AppResult<()> {
    if !is_dir {
        sftp.remove_file(remote_path)
            .await
            .map_err(|e| AppError::Sftp(format!("Delete failed {}: {}", remote_path, e)))?;
        return Ok(());
    }
    // Post-order traversal to remove files before parent dirs
    let mut walk: Vec<String> = vec![remote_path.to_string()];
    let mut dirs_to_remove: Vec<String> = Vec::new();
    while let Some(cur) = walk.pop() {
        dirs_to_remove.push(cur.clone());
        if let Ok(entries) = sftp.read_dir(&cur).await {
            for entry in entries {
                let name = entry.file_name();
                if name == "." || name == ".." {
                    continue;
                }
                let child = format!("{}/{}", cur.trim_end_matches('/'), name);
                if entry.file_type().is_dir() {
                    walk.push(child);
                } else {
                    sftp.remove_file(&child)
                        .await
                        .map_err(|e| AppError::Sftp(format!("Delete failed {}: {}", child, e)))?;
                }
            }
        }
    }
    for d in dirs_to_remove.into_iter().rev() {
        sftp.remove_dir(&d)
            .await
            .map_err(|e| AppError::Sftp(format!("Remove dir failed {}: {}", d, e)))?;
    }
    Ok(())
}
