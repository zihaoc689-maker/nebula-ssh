use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Instant, UNIX_EPOCH};

use russh::client::Handle;
use russh_sftp::client::SftpSession;
use russh_sftp::protocol::{FileAttributes, OpenFlags};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::{watch, Mutex};
use uuid::Uuid;

use crate::error::{AppError, AppResult};
use crate::models::{
    DirDownloadConflict, DirDownloadConflictReport, RemoteTextFile, SftpEntry, TransferDirection,
    TransferStatus, TransferTask,
};
use crate::ssh::client::NebulaSshHandler;

pub const MAX_REMOTE_EDITOR_BYTES: u64 = 5 * 1024 * 1024;

fn make_remote_sibling_path(target_path: &str, prefix: &str) -> String {
    let trimmed = target_path.trim_end_matches('/');
    let token = Uuid::new_v4().simple().to_string();
    match trimmed.rsplit_once('/') {
        Some(("", _)) => format!("/{}.{}", prefix, token),
        Some((dir, _)) => format!("{}/{}.{}", dir, prefix, token),
        None => format!("{}.{}", prefix, token),
    }
}

fn make_local_sibling_path(target_path: &Path, prefix: &str) -> PathBuf {
    let token = Uuid::new_v4().simple().to_string();
    let name = format!(".{}.{}.tmp", prefix, token);
    match target_path.parent() {
        Some(dir) if !dir.as_os_str().is_empty() => dir.join(name),
        _ => PathBuf::from(name),
    }
}

pub fn verify_transfer_completeness(
    expected_source_bytes: Option<u64>,
    transferred_bytes: u64,
    cancelled: bool,
    label: &str,
) -> AppResult<u64> {
    if cancelled {
        return Err(AppError::Cancelled);
    }
    if let Some(expected) = expected_source_bytes {
        if transferred_bytes != expected {
            return Err(AppError::Sftp(format!(
                "Transfer size mismatch for {}: source was {} bytes at start, but transferred {} bytes (premature EOF or source file changed)",
                label, expected, transferred_bytes
            )));
        }
    }
    Ok(expected_source_bytes.unwrap_or(transferred_bytes))
}

async fn replace_remote_with_ops<FRename, FRemove, FExists, FutRename, FutRemove, FutExists>(
    temp_path: &str,
    target_path: &str,
    backup_path: &str,
    mut rename_fn: FRename,
    mut remove_fn: FRemove,
    mut exists_fn: FExists,
) -> AppResult<()>
where
    FRename: FnMut(String, String) -> FutRename,
    FRemove: FnMut(String) -> FutRemove,
    FExists: FnMut(String) -> FutExists,
    FutRename: std::future::Future<Output = Result<(), String>>,
    FutRemove: std::future::Future<Output = Result<(), String>>,
    FutExists: std::future::Future<Output = bool>,
{
    // Try direct atomic rename first (works on POSIX rename servers and new target files)
    if rename_fn(temp_path.to_string(), target_path.to_string())
        .await
        .is_ok()
    {
        return Ok(());
    }

    // Fallback for SFTP v3 servers that disallow rename over an existing destination:
    // move original to a backup sibling, rename temp into place, and verify rollback on failure.
    let target_exists = exists_fn(target_path.to_string()).await;
    if !target_exists {
        let _ = remove_fn(temp_path.to_string()).await;
        return Err(AppError::Sftp(format!(
            "Failed to move temp file into {}",
            target_path
        )));
    }

    if let Err(e) = rename_fn(target_path.to_string(), backup_path.to_string()).await {
        let _ = remove_fn(temp_path.to_string()).await;
        return Err(AppError::Sftp(format!(
            "Failed to stage existing {} before replace: {}",
            target_path, e
        )));
    }

    match rename_fn(temp_path.to_string(), target_path.to_string()).await {
        Ok(()) => {
            let _ = remove_fn(backup_path.to_string()).await;
            Ok(())
        }
        Err(replace_err) => {
            // Attempt to restore original file from backup and VERIFY rollback outcome
            let rollback_res = rename_fn(backup_path.to_string(), target_path.to_string()).await;
            let _ = remove_fn(temp_path.to_string()).await;
            match rollback_res {
                Ok(()) => Err(AppError::Sftp(format!(
                    "Failed to replace {} (original file restored): {}",
                    target_path, replace_err
                ))),
                Err(rb_err) => Err(AppError::Sftp(format!(
                    "Failed to replace {} ({}); CRITICAL: rollback from backup also failed ({}). Original file remains preserved at '{}'.",
                    target_path, replace_err, rb_err, backup_path
                ))),
            }
        }
    }
}

async fn commit_remote_temp_file(
    sftp: &SftpSession,
    temp_path: &str,
    target_path: &str,
    expected_bytes: u64,
    preserve_perms: Option<u32>,
) -> AppResult<()> {
    let meta = sftp
        .metadata(temp_path)
        .await
        .map_err(|e| AppError::Sftp(format!("Failed to verify temp file {}: {}", temp_path, e)))?;
    if let Some(actual_size) = meta.size {
        if actual_size != expected_bytes {
            let _ = sftp.remove_file(temp_path).await;
            return Err(AppError::Sftp(format!(
                "Written size mismatch on {}: expected {} bytes, got {} bytes",
                target_path, expected_bytes, actual_size
            )));
        }
    }

    if let Some(mode) = preserve_perms {
        let attrs = FileAttributes {
            permissions: Some(mode & 0o7777),
            ..Default::default()
        };
        let _ = sftp.set_metadata(temp_path, attrs).await;
    }

    if let Ok(target_meta) = sftp.metadata(target_path).await {
        if target_meta.is_dir() {
            let _ = sftp.remove_file(temp_path).await;
            return Err(AppError::Sftp(format!(
                "Remote target '{}' is an existing directory; refusing to overwrite a directory with a regular file",
                target_path
            )));
        }
    }

    let backup_path = make_remote_sibling_path(target_path, ".nebula-bak");
    replace_remote_with_ops(
        temp_path,
        target_path,
        &backup_path,
        |from, to| async move { sftp.rename(&from, &to).await.map_err(|e| e.to_string()) },
        |p| async move { sftp.remove_file(&p).await.map_err(|e| e.to_string()) },
        |p| async move { sftp.metadata(&p).await.is_ok() },
    )
    .await
}

fn commit_local_temp_file_with<FRename>(
    temp_path: &Path,
    target_path: &Path,
    expected_bytes: u64,
    mut rename_fn: FRename,
) -> AppResult<()>
where
    FRename: FnMut(&Path, &Path) -> std::io::Result<()>,
{
    let actual_size = fs::metadata(temp_path)?.len();
    if actual_size != expected_bytes {
        let _ = fs::remove_file(temp_path);
        return Err(AppError::Sftp(format!(
            "Downloaded size mismatch for {}: expected {} bytes, got {} bytes",
            target_path.display(),
            expected_bytes,
            actual_size
        )));
    }

    if let Ok(target_meta) = fs::symlink_metadata(target_path) {
        if target_meta.is_dir() {
            let _ = fs::remove_file(temp_path);
            return Err(AppError::Sftp(format!(
                "Local target '{}' is an existing directory; refusing to overwrite a directory with a regular file",
                target_path.display()
            )));
        }
    }

    if rename_fn(temp_path, target_path).is_ok() {
        return Ok(());
    }

    // Fallback on platforms where rename does not overwrite existing files cleanly
    if target_path.exists() {
        let backup_path = make_local_sibling_path(target_path, "nebula-bak");
        if let Err(e) = rename_fn(target_path, &backup_path) {
            let _ = fs::remove_file(temp_path);
            return Err(AppError::Sftp(format!(
                "Failed to stage existing local file {} before replace: {}",
                target_path.display(),
                e
            )));
        }
        match rename_fn(temp_path, target_path) {
            Ok(()) => {
                let _ = fs::remove_file(&backup_path);
                return Ok(());
            }
            Err(replace_err) => {
                let rb_res = rename_fn(&backup_path, target_path);
                let _ = fs::remove_file(temp_path);
                return match rb_res {
                    Ok(()) => Err(AppError::Sftp(format!(
                        "Failed to replace {} (original file restored): {}",
                        target_path.display(),
                        replace_err
                    ))),
                    Err(rb_err) => Err(AppError::Sftp(format!(
                        "Failed to replace {} ({}); CRITICAL: rollback from backup also failed ({}). Original file remains preserved at '{}'.",
                        target_path.display(),
                        replace_err,
                        rb_err,
                        backup_path.display()
                    ))),
                };
            }
        }
    }

    let _ = fs::remove_file(temp_path);
    Err(AppError::Sftp(format!(
        "Failed to finalize local file {}",
        target_path.display()
    )))
}

pub fn commit_local_temp_file(temp_path: &Path, target_path: &Path, expected_bytes: u64) -> AppResult<()> {
    commit_local_temp_file_with(temp_path, target_path, expected_bytes, |from, to| {
        fs::rename(from, to)
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NoOverwriteCommitOutcome {
    Committed,
    AlreadyExists,
}

/// Atomically finalize a downloaded temp file ONLY if `target_path` does NOT exist (#4).
/// Uses OS-level `hard_link` (atomic no-overwrite on NTFS/POSIX) with `OpenOptions::create_new(true)`
/// (`CREATE_NEW` / `O_CREAT|O_EXCL`) fallback for filesystems without hard links.
/// On `AlreadyExists`, leaves `temp_path` intact so the caller can allocate a new name, skip, or abort.
pub fn commit_local_temp_file_no_overwrite(
    temp_path: &Path,
    target_path: &Path,
    expected_bytes: u64,
) -> AppResult<NoOverwriteCommitOutcome> {
    let actual_size = fs::metadata(temp_path)?.len();
    if actual_size != expected_bytes {
        let _ = fs::remove_file(temp_path);
        return Err(AppError::Sftp(format!(
            "Downloaded size mismatch for {}: expected {} bytes, got {} bytes",
            target_path.display(),
            expected_bytes,
            actual_size
        )));
    }

    match fs::hard_link(temp_path, target_path) {
        Ok(()) => {
            let _ = fs::remove_file(temp_path);
            return Ok(NoOverwriteCommitOutcome::Committed);
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            return Ok(NoOverwriteCommitOutcome::AlreadyExists);
        }
        Err(_) => {
            // Windows returns AccessDenied when attempting to hard-link over an existing directory
            if fs::symlink_metadata(target_path).is_ok() {
                return Ok(NoOverwriteCommitOutcome::AlreadyExists);
            }
        }
    }

    // Fallback for filesystems that do not support hard links (e.g. FAT32/exFAT):
    // `create_new(true)` is still strictly atomic (CREATE_NEW / O_CREAT | O_EXCL).
    let mut dst = match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(target_path)
    {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            return Ok(NoOverwriteCommitOutcome::AlreadyExists);
        }
        Err(e) => {
            if fs::symlink_metadata(target_path).is_ok() {
                return Ok(NoOverwriteCommitOutcome::AlreadyExists);
            }
            let _ = fs::remove_file(temp_path);
            return Err(AppError::Sftp(format!(
                "Failed to atomically create local file {}: {}",
                target_path.display(),
                e
            )));
        }
    };

    let copy_res = (|| -> std::io::Result<u64> {
        let mut src = fs::File::open(temp_path)?;
        let copied = std::io::copy(&mut src, &mut dst)?;
        dst.sync_all()?;
        Ok(copied)
    })();

    match copy_res {
        Ok(copied) if copied == expected_bytes => {
            let _ = fs::remove_file(temp_path);
            Ok(NoOverwriteCommitOutcome::Committed)
        }
        Ok(copied) => {
            drop(dst);
            let _ = fs::remove_file(target_path);
            let _ = fs::remove_file(temp_path);
            Err(AppError::Sftp(format!(
                "Copied size mismatch for {}: expected {} bytes, got {} bytes",
                target_path.display(),
                expected_bytes,
                copied
            )))
        }
        Err(e) => {
            drop(dst);
            let _ = fs::remove_file(target_path);
            let _ = fs::remove_file(temp_path);
            Err(AppError::Sftp(format!(
                "Failed to finalize local file {}: {}",
                target_path.display(),
                e
            )))
        }
    }
}

pub fn decode_remote_text_bytes(
    mut raw_bytes: Vec<u8>,
    reported_size: Option<u64>,
    max_bytes: u64,
) -> RemoteTextFile {
    let truncated = raw_bytes.len() as u64 > max_bytes;
    let size_bytes = reported_size
        .map(|s| s.max(raw_bytes.len() as u64))
        .unwrap_or(raw_bytes.len() as u64);

    if truncated {
        raw_bytes.truncate(max_bytes as usize);
        // Avoid flagging valid UTF-8 as invalid solely because the hard cap split a multi-byte char
        let mut trim_end = raw_bytes.len();
        for back in 1..=3.min(trim_end) {
            let b = raw_bytes[trim_end - back];
            if (b & 0b1100_0000) != 0b1000_0000 {
                let expected_len = if b < 0x80 {
                    1
                } else if (b & 0b1110_0000) == 0b1100_0000 {
                    2
                } else if (b & 0b1111_0000) == 0b1110_0000 {
                    3
                } else if (b & 0b1111_1000) == 0b1111_0000 {
                    4
                } else {
                    0
                };
                if expected_len > back {
                    trim_end -= back;
                }
                break;
            }
        }
        raw_bytes.truncate(trim_end);
    }

    let (content, invalid_utf8) = match String::from_utf8(raw_bytes) {
        Ok(s) => (s, false),
        Err(e) => (String::from_utf8_lossy(e.as_bytes()).to_string(), true),
    };

    let read_only = truncated || invalid_utf8;
    let reason = match (truncated, invalid_utf8) {
        (true, true) => Some(format!(
            "File exceeds the {} MiB inline editor limit ({} bytes) and contains non-UTF-8 bytes; opened read-only to prevent data loss.",
            max_bytes / (1024 * 1024),
            size_bytes
        )),
        (true, false) => Some(format!(
            "File exceeds the {} MiB inline editor limit ({} bytes); opened read-only to prevent truncation on save.",
            max_bytes / (1024 * 1024),
            size_bytes
        )),
        (false, true) => Some(
            "File contains non-UTF-8 or binary bytes; opened read-only to prevent encoding corruption on save."
                .to_string(),
        ),
        (false, false) => None,
    };

    RemoteTextFile {
        content,
        truncated,
        invalid_utf8,
        read_only,
        size_bytes,
        max_bytes,
        reason,
    }
}

pub struct TransferControl {
    pub pause_tx: watch::Sender<bool>,
    pub cancelled: Arc<AtomicBool>,
    pub task: Mutex<TransferTask>,
}

pub fn transfer_target_lock_key(
    direction: &TransferDirection,
    connection_id: &str,
    local_path: &str,
    remote_path: &str,
    windows_local: bool,
) -> String {
    match direction {
        TransferDirection::Upload => {
            let trimmed = remote_path.trim().trim_end_matches('/');
            let norm = if trimmed.is_empty() { "/" } else { trimmed };
            format!("upload:{}:{}", connection_id, norm)
        }
        TransferDirection::Download => {
            let mut norm = local_path.trim().replace('\\', "/");
            while norm.len() > 1 && norm.ends_with('/') && !norm.ends_with(":/") {
                norm.pop();
            }
            if windows_local {
                norm = norm.to_ascii_lowercase();
            }
            format!("download:{}", norm)
        }
    }
}

struct ActiveTargetGuard {
    active_targets: Arc<StdMutex<HashSet<String>>>,
    key: String,
}

impl ActiveTargetGuard {
    fn acquire(active_targets: &Arc<StdMutex<HashSet<String>>>, key: String) -> AppResult<Self> {
        let mut set = active_targets
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if !set.insert(key.clone()) {
            return Err(AppError::Sftp(
                "目标文件正有另一个传输任务正在写入，已阻止并发覆盖，请改名或等待当前任务完成。"
                    .to_string(),
            ));
        }
        Ok(Self {
            active_targets: active_targets.clone(),
            key,
        })
    }
}

impl Drop for ActiveTargetGuard {
    fn drop(&mut self) {
        let mut set = self
            .active_targets
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        set.remove(&self.key);
    }
}

pub struct TransferManager {
    transfers: Mutex<HashMap<String, Arc<TransferControl>>>,
    active_targets: Arc<StdMutex<HashSet<String>>>,
}

impl TransferManager {
    pub fn new() -> Self {
        Self {
            transfers: Mutex::new(HashMap::new()),
            active_targets: Arc::new(StdMutex::new(HashSet::new())),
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
        let lock_key = transfer_target_lock_key(
            &TransferDirection::Upload,
            &connection_id,
            &local_path,
            &remote_path,
            cfg!(windows),
        );
        let target_guard = ActiveTargetGuard::acquire(&self.active_targets, lock_key)?;

        let meta = tokio::fs::metadata(&local_path).await?;
        if meta.is_dir() {
            return Err(AppError::Sftp(format!(
                "Local source '{}' is a directory; use directory upload instead",
                local_path
            )));
        }
        if let Ok(remote_meta) = sftp.metadata(&remote_path).await {
            if remote_meta.is_dir() {
                return Err(AppError::Sftp(format!(
                    "Remote target '{}' is an existing directory; refusing to overwrite a directory with a regular file",
                    remote_path
                )));
            }
        }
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
            let _target_guard = target_guard;
            let temp_remote_path = make_remote_sibling_path(&remote_path, ".nebula-up");
            let existing_perms = sftp
                .metadata(&remote_path)
                .await
                .ok()
                .and_then(|m| m.permissions);

            let res: AppResult<u64> = async {
                let mut local_file = tokio::fs::File::open(&local_path).await?;
                let mut remote_file = sftp
                    .open_with_flags(
                        &temp_remote_path,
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
                    .flush()
                    .await
                    .map_err(|e| AppError::Sftp(e.to_string()))?;
                remote_file
                    .shutdown()
                    .await
                    .map_err(|e| AppError::Sftp(e.to_string()))?;
                drop(remote_file);

                let verified_bytes = verify_transfer_completeness(
                    Some(total_bytes),
                    transferred,
                    cancelled.load(Ordering::SeqCst),
                    &local_path,
                )?;
                commit_remote_temp_file(
                    &sftp,
                    &temp_remote_path,
                    &remote_path,
                    verified_bytes,
                    existing_perms,
                )
                .await?;
                Ok(verified_bytes)
            }
            .await;

            if res.is_err() {
                let _ = sftp.remove_file(&temp_remote_path).await;
            }

            let mut t = ctrl.task.lock().await;
            match res {
                Ok(final_bytes) => {
                    t.total_bytes = final_bytes;
                    t.transferred_bytes = final_bytes;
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
        let lock_key = transfer_target_lock_key(
            &TransferDirection::Download,
            &connection_id,
            &local_path,
            &remote_path,
            cfg!(windows),
        );
        let target_guard = ActiveTargetGuard::acquire(&self.active_targets, lock_key)?;

        let meta = sftp
            .metadata(&remote_path)
            .await
            .map_err(|e| AppError::Sftp(e.to_string()))?;
        if meta.is_dir() {
            return Err(AppError::Sftp(format!(
                "Remote source '{}' is a directory; use directory download instead",
                remote_path
            )));
        }
        if let Ok(local_meta) = tokio::fs::symlink_metadata(&local_path).await {
            if local_meta.is_dir() {
                return Err(AppError::Sftp(format!(
                    "Local target '{}' is an existing directory; refusing to overwrite a directory with a regular file",
                    local_path
                )));
            }
        }
        let expected_remote_size = meta.size;
        let total_bytes = expected_remote_size.unwrap_or(0);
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
            let _target_guard = target_guard;
            let target_path = PathBuf::from(&local_path);
            let temp_local_path = make_local_sibling_path(&target_path, "nebula-dl");

            let res: AppResult<u64> = async {
                let mut remote_file = sftp
                    .open_with_flags(&remote_path, OpenFlags::READ)
                    .await
                    .map_err(|e| AppError::Sftp(e.to_string()))?;
                if let Some(parent) = target_path.parent() {
                    tokio::fs::create_dir_all(parent).await?;
                }
                let mut local_file = tokio::fs::File::create(&temp_local_path).await?;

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
                local_file.sync_all().await?;
                drop(local_file);

                let verified_bytes = verify_transfer_completeness(
                    expected_remote_size,
                    transferred,
                    cancelled.load(Ordering::SeqCst),
                    &remote_path,
                )?;
                commit_local_temp_file(&temp_local_path, &target_path, verified_bytes)?;
                Ok(verified_bytes)
            }
            .await;

            if res.is_err() {
                let _ = tokio::fs::remove_file(&temp_local_path).await;
            }

            let mut t = ctrl.task.lock().await;
            match res {
                Ok(final_bytes) => {
                    t.total_bytes = final_bytes;
                    t.transferred_bytes = final_bytes;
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

pub async fn read_remote_text(sftp: &SftpSession, path: &str) -> AppResult<RemoteTextFile> {
    let reported_size = sftp.metadata(path).await.ok().and_then(|m| m.size);
    let mut file = sftp
        .open_with_flags(path, OpenFlags::READ)
        .await
        .map_err(|e| AppError::Sftp(format!("Failed to open {}: {}", path, e)))?;
    let mut bytes = Vec::new();
    // Read 1 extra byte beyond MAX_REMOTE_EDITOR_BYTES to reliably detect truncation
    let mut limited = (&mut file).take(MAX_REMOTE_EDITOR_BYTES + 1);
    limited
        .read_to_end(&mut bytes)
        .await
        .map_err(|e| AppError::Sftp(format!("Failed to read {}: {}", path, e)))?;
    Ok(decode_remote_text_bytes(
        bytes,
        reported_size,
        MAX_REMOTE_EDITOR_BYTES,
    ))
}

pub async fn write_remote_text(sftp: &SftpSession, path: &str, content: &str) -> AppResult<()> {
    let payload = content.as_bytes();
    let expected_len = payload.len() as u64;
    let temp_path = make_remote_sibling_path(path, ".nebula-edit");
    let existing_perms = sftp.metadata(path).await.ok().and_then(|m| m.permissions);

    let write_res: AppResult<()> = async {
        let mut file = sftp
            .open_with_flags(
                &temp_path,
                OpenFlags::CREATE | OpenFlags::TRUNCATE | OpenFlags::WRITE,
            )
            .await
            .map_err(|e| AppError::Sftp(format!("Failed to open temp file for {}: {}", path, e)))?;
        file.write_all(payload)
            .await
            .map_err(|e| AppError::Sftp(format!("Failed to write {}: {}", path, e)))?;
        file.flush()
            .await
            .map_err(|e| AppError::Sftp(format!("Failed to flush {}: {}", path, e)))?;
        file.shutdown()
            .await
            .map_err(|e| AppError::Sftp(format!("Failed to close {}: {}", path, e)))?;
        Ok(())
    }
    .await;

    if let Err(e) = write_res {
        let _ = sftp.remove_file(&temp_path).await;
        return Err(e);
    }

    commit_remote_temp_file(sftp, &temp_path, path, expected_len, existing_perms).await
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

async fn ensure_remote_dir_with<FCreate, FCreateFut, FStat, FStatFut>(
    remote_dir: &str,
    create_fn: FCreate,
    stat_fn: FStat,
) -> AppResult<()>
where
    FCreate: FnOnce() -> FCreateFut,
    FCreateFut: std::future::Future<Output = Result<(), String>>,
    FStat: FnOnce() -> FStatFut,
    FStatFut: std::future::Future<Output = Result<bool, String>>,
{
    match create_fn().await {
        Ok(()) => Ok(()),
        Err(create_err) => match stat_fn().await {
            Ok(true) => Ok(()),
            Ok(false) => Err(AppError::Sftp(format!(
                "Remote path '{}' already exists as a file, not a directory ({})",
                remote_dir, create_err
            ))),
            Err(_) => Err(AppError::Sftp(format!(
                "Failed to create remote directory '{}': {}",
                remote_dir, create_err
            ))),
        },
    }
}

async fn ensure_remote_dir(sftp: &SftpSession, remote_dir: &str) -> AppResult<()> {
    ensure_remote_dir_with(
        remote_dir,
        || async { sftp.create_dir(remote_dir).await.map_err(|e| e.to_string()) },
        || async {
            sftp.metadata(remote_dir)
                .await
                .map(|m| m.is_dir())
                .map_err(|e| e.to_string())
        },
    )
    .await
}

pub async fn upload_dir_recursive(
    sftp: &SftpSession,
    local_dir: &Path,
    remote_dir: &str,
) -> AppResult<u64> {
    ensure_remote_dir(sftp, remote_dir).await?;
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
                ensure_remote_dir(sftp, &next_remote).await?;
                stack.push((path, next_remote));
            } else if path.is_file() {
                let expected_local_size = tokio::fs::metadata(&path).await?.len();
                let temp_remote = make_remote_sibling_path(&next_remote, ".nebula-up");
                let existing_perms = sftp
                    .metadata(&next_remote)
                    .await
                    .ok()
                    .and_then(|m| m.permissions);
                let transfer_res: AppResult<u64> = async {
                    let mut src = tokio::fs::File::open(&path).await?;
                    let mut dst = sftp
                        .open_with_flags(
                            &temp_remote,
                            OpenFlags::CREATE | OpenFlags::TRUNCATE | OpenFlags::WRITE,
                        )
                        .await
                        .map_err(|e| {
                            AppError::Sftp(format!("Failed to open {}: {}", next_remote, e))
                        })?;
                    let mut buf = vec![0u8; 64 * 1024];
                    let mut written: u64 = 0;
                    loop {
                        let n = src.read(&mut buf).await?;
                        if n == 0 {
                            break;
                        }
                        dst.write_all(&buf[..n]).await.map_err(|e| {
                            AppError::Sftp(format!("Write error {}: {}", next_remote, e))
                        })?;
                        written += n as u64;
                    }
                    dst.flush().await.map_err(|e| {
                        AppError::Sftp(format!("Flush error {}: {}", next_remote, e))
                    })?;
                    dst.shutdown().await.map_err(|e| {
                        AppError::Sftp(format!("Close error {}: {}", next_remote, e))
                    })?;
                    verify_transfer_completeness(
                        Some(expected_local_size),
                        written,
                        false,
                        &path.to_string_lossy(),
                    )
                }
                .await;
                let written = match transfer_res {
                    Ok(n) => n,
                    Err(e) => {
                        let _ = sftp.remove_file(&temp_remote).await;
                        return Err(e);
                    }
                };
                commit_remote_temp_file(sftp, &temp_remote, &next_remote, written, existing_perms)
                    .await?;
                count += 1;
            }
        }
    }
    Ok(count)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DirConflictStrategy {
    Rename,
    Skip,
    Overwrite,
    Error,
}

impl DirConflictStrategy {
    pub fn from_opt_str(s: Option<&str>) -> Self {
        match s.map(|v| v.trim().to_ascii_lowercase()).as_deref() {
            Some("overwrite") => Self::Overwrite,
            Some("skip") => Self::Skip,
            Some("error") | Some("cancel") => Self::Error,
            _ => Self::Rename,
        }
    }
}

fn dir_entry_key(name: &str, case_insensitive: bool) -> String {
    if case_insensitive {
        name.to_lowercase()
    } else {
        name.to_string()
    }
}

fn split_name_ext(name: &str, is_dir: bool) -> (&str, &str) {
    if is_dir {
        return (name, "");
    }
    if let Some(dot) = name.rfind('.') {
        if dot > 0 && dot + 1 < name.len() {
            return (&name[..dot], &name[dot..]);
        }
    }
    (name, "")
}

fn allocate_unique_local_name(
    original_name: &str,
    is_dir: bool,
    occupied_keys: &HashSet<String>,
    case_insensitive: bool,
) -> String {
    let (stem, ext) = split_name_ext(original_name, is_dir);
    for counter in 2..10000u32 {
        let candidate = format!("{} ({}){}", stem, counter, ext);
        if !occupied_keys.contains(&dir_entry_key(&candidate, case_insensitive)) {
            return candidate;
        }
    }
    format!("{}_{}{}", stem, Uuid::new_v4(), ext)
}

#[derive(Debug, Clone)]
pub(crate) struct RemoteDirChild {
    pub name: String,
    pub is_dir: bool,
    pub size: Option<u64>,
}

/// Inspect a remote directory tree for case-insensitive intra-directory collisions,
/// existing local file/dir collisions, and file-vs-directory type mismatches (#3).
pub(crate) async fn inspect_dir_download_conflicts_with<FList, FListFut>(
    remote_dir: &str,
    local_dir: &Path,
    case_insensitive: bool,
    mut list_dir: FList,
) -> AppResult<DirDownloadConflictReport>
where
    FList: FnMut(String) -> FListFut,
    FListFut: std::future::Future<Output = AppResult<Vec<RemoteDirChild>>>,
{
    let mut conflicts = Vec::new();
    let mut total_files = 0u64;
    let mut total_dirs = 0u64;

    if let Ok(meta) = fs::symlink_metadata(local_dir) {
        if !meta.is_dir() {
            conflicts.push(DirDownloadConflict {
                remote_path: remote_dir.to_string(),
                local_path: local_dir.to_string_lossy().to_string(),
                kind: "type_mismatch".into(),
                is_dir: true,
            });
        }
    }

    let mut stack: Vec<(String, std::path::PathBuf)> =
        vec![(remote_dir.to_string(), local_dir.to_path_buf())];

    while let Some((cur_remote, cur_local)) = stack.pop() {
        let children = list_dir(cur_remote.clone()).await?;

        let mut existing_local: HashMap<String, bool> = HashMap::new();
        if cur_local.is_dir() {
            if let Ok(rd) = fs::read_dir(&cur_local) {
                for ent in rd.flatten() {
                    if let Some(n) = ent.file_name().to_str() {
                        let is_d = ent.file_type().map(|t| t.is_dir()).unwrap_or(false);
                        existing_local.insert(dir_entry_key(n, case_insensitive), is_d);
                    }
                }
            }
        }

        let mut seen_in_dir: HashSet<String> = HashSet::new();
        for child in children {
            if child.name == "." || child.name == ".." {
                continue;
            }
            let next_remote = format!("{}/{}", cur_remote.trim_end_matches('/'), child.name);
            let next_local = cur_local.join(&child.name);
            let key = dir_entry_key(&child.name, case_insensitive);

            if child.is_dir {
                total_dirs += 1;
            } else {
                total_files += 1;
            }

            if !seen_in_dir.insert(key.clone()) {
                conflicts.push(DirDownloadConflict {
                    remote_path: next_remote.clone(),
                    local_path: next_local.to_string_lossy().to_string(),
                    kind: "case_collision".into(),
                    is_dir: child.is_dir,
                });
            } else if let Some(&existing_is_dir) = existing_local.get(&key) {
                if existing_is_dir != child.is_dir {
                    conflicts.push(DirDownloadConflict {
                        remote_path: next_remote.clone(),
                        local_path: next_local.to_string_lossy().to_string(),
                        kind: "type_mismatch".into(),
                        is_dir: child.is_dir,
                    });
                } else if !child.is_dir {
                    conflicts.push(DirDownloadConflict {
                        remote_path: next_remote.clone(),
                        local_path: next_local.to_string_lossy().to_string(),
                        kind: "existing".into(),
                        is_dir: false,
                    });
                }
            }

            if child.is_dir {
                stack.push((next_remote, next_local));
            }
        }
    }

    Ok(DirDownloadConflictReport {
        conflicts,
        total_files,
        total_dirs,
    })
}

pub async fn inspect_dir_download_conflicts(
    sftp: &SftpSession,
    remote_dir: &str,
    local_dir: &Path,
) -> AppResult<DirDownloadConflictReport> {
    inspect_dir_download_conflicts_with(remote_dir, local_dir, cfg!(windows), |cur_remote| async move {
        let dir = sftp
            .read_dir(&cur_remote)
            .await
            .map_err(|e| AppError::Sftp(format!("Failed to list {}: {}", cur_remote, e)))?;
        Ok(dir
            .into_iter()
            .map(|entry| RemoteDirChild {
                name: entry.file_name(),
                is_dir: entry.file_type().is_dir(),
                size: entry.metadata().size,
            })
            .collect())
    })
    .await
}

/// Core collision-aware recursive directory downloader that guards against Windows
/// case-insensitive intra-directory overwrites and returns the ACTUAL retained file count (#3).
pub(crate) async fn download_dir_recursive_with_ops<FList, FListFut, FDownload, FDownloadFut>(
    remote_dir: &str,
    local_dir: &Path,
    strategy: DirConflictStrategy,
    case_insensitive: bool,
    mut list_dir: FList,
    mut download_file: FDownload,
) -> AppResult<u64>
where
    FList: FnMut(String) -> FListFut,
    FListFut: std::future::Future<Output = AppResult<Vec<RemoteDirChild>>>,
    FDownload: FnMut(String, std::path::PathBuf, Option<u64>) -> FDownloadFut,
    FDownloadFut: std::future::Future<Output = AppResult<u64>>,
{
    if let Ok(meta) = fs::symlink_metadata(local_dir) {
        if !meta.is_dir() {
            return Err(AppError::Sftp(format!(
                "Local target '{}' already exists as a file, not a directory",
                local_dir.display()
            )));
        }
    }
    fs::create_dir_all(local_dir)?;
    let mut stack: Vec<(String, std::path::PathBuf)> =
        vec![(remote_dir.to_string(), local_dir.to_path_buf())];
    let mut retained_files = 0u64;

    while let Some((cur_remote, cur_local)) = stack.pop() {
        let children = list_dir(cur_remote.clone()).await?;

        let mut occupied_keys: HashSet<String> = HashSet::new();
        let mut existing_local: HashMap<String, bool> = HashMap::new();
        if cur_local.is_dir() {
            if let Ok(rd) = fs::read_dir(&cur_local) {
                for ent in rd.flatten() {
                    if let Some(n) = ent.file_name().to_str() {
                        let k = dir_entry_key(n, case_insensitive);
                        let is_d = ent.file_type().map(|t| t.is_dir()).unwrap_or(false);
                        occupied_keys.insert(k.clone());
                        existing_local.insert(k, is_d);
                    }
                }
            }
        }
        let mut allocated_in_this_run: HashSet<String> = HashSet::new();

        for child in children {
            if child.name == "." || child.name == ".." {
                continue;
            }
            let next_remote = format!("{}/{}", cur_remote.trim_end_matches('/'), child.name);
            let raw_key = dir_entry_key(&child.name, case_insensitive);
            let intra_dir_collision = allocated_in_this_run.contains(&raw_key);
            let existing_is_dir = existing_local.get(&raw_key).copied();
            let type_mismatch = existing_is_dir
                .map(|is_d| is_d != child.is_dir)
                .unwrap_or(false);
            let existing_file_collision = !child.is_dir && existing_is_dir == Some(false);

            let resolved_name = if intra_dir_collision || type_mismatch || existing_file_collision {
                match strategy {
                    DirConflictStrategy::Error => {
                        return Err(AppError::Sftp(format!(
                            "Directory download collision at '{}' (target '{}')",
                            next_remote,
                            cur_local.join(&child.name).display()
                        )));
                    }
                    DirConflictStrategy::Skip => {
                        continue;
                    }
                    DirConflictStrategy::Overwrite => {
                        // Existing regular file collisions are overwritten atomically in place;
                        // intra-directory Windows case-collisions and file-vs-dir type mismatches
                        // STILL auto-rename so sibling files never clobber each other and directories
                        // are never overwritten by files (#10).
                        if !intra_dir_collision && !type_mismatch && existing_file_collision {
                            child.name.clone()
                        } else {
                            let mut avoid = occupied_keys.clone();
                            for k in &allocated_in_this_run {
                                avoid.insert(k.clone());
                            }
                            allocate_unique_local_name(
                                &child.name,
                                child.is_dir,
                                &avoid,
                                case_insensitive,
                            )
                        }
                    }
                    DirConflictStrategy::Rename => {
                        let mut avoid = occupied_keys.clone();
                        for k in &allocated_in_this_run {
                            avoid.insert(k.clone());
                        }
                        allocate_unique_local_name(&child.name, child.is_dir, &avoid, case_insensitive)
                    }
                }
            } else {
                child.name.clone()
            };

            let resolved_key = dir_entry_key(&resolved_name, case_insensitive);
            allocated_in_this_run.insert(resolved_key.clone());
            occupied_keys.insert(resolved_key);

            let next_local = cur_local.join(&resolved_name);
            if child.is_dir {
                fs::create_dir_all(&next_local)?;
                stack.push((next_remote, next_local));
            } else {
                let temp_local = make_local_sibling_path(&next_local, "nebula-dl");
                let written = match download_file(next_remote.clone(), temp_local.clone(), child.size).await {
                    Ok(n) => n,
                    Err(e) => {
                        let _ = tokio::fs::remove_file(&temp_local).await;
                        return Err(e);
                    }
                };
                let allow_overwrite = matches!(strategy, DirConflictStrategy::Overwrite)
                    && !intra_dir_collision
                    && !type_mismatch;
                if allow_overwrite {
                    commit_local_temp_file(&temp_local, &next_local, written)?;
                    retained_files += 1;
                } else {
                    // Non-overwrite modes MUST use atomic no-overwrite commit so a concurrently created
                    // local file at `next_local` is NEVER silently clobbered (TOCTOU fix, #4).
                    let mut candidate_name = resolved_name.clone();
                    loop {
                        let candidate_path = cur_local.join(&candidate_name);
                        match commit_local_temp_file_no_overwrite(&temp_local, &candidate_path, written)? {
                            NoOverwriteCommitOutcome::Committed => {
                                let final_key = dir_entry_key(&candidate_name, case_insensitive);
                                allocated_in_this_run.insert(final_key.clone());
                                occupied_keys.insert(final_key);
                                retained_files += 1;
                                break;
                            }
                            NoOverwriteCommitOutcome::AlreadyExists => match strategy {
                                DirConflictStrategy::Skip => {
                                    let _ = fs::remove_file(&temp_local);
                                    break;
                                }
                                DirConflictStrategy::Error => {
                                    let _ = fs::remove_file(&temp_local);
                                    return Err(AppError::Sftp(format!(
                                        "Directory download collision at '{}' (target '{}' already exists)",
                                        next_remote,
                                        candidate_path.display()
                                    )));
                                }
                                DirConflictStrategy::Rename | DirConflictStrategy::Overwrite => {
                                    occupied_keys.insert(dir_entry_key(&candidate_name, case_insensitive));
                                    let mut avoid = occupied_keys.clone();
                                    for k in &allocated_in_this_run {
                                        avoid.insert(k.clone());
                                    }
                                    candidate_name = allocate_unique_local_name(
                                        &child.name,
                                        false,
                                        &avoid,
                                        case_insensitive,
                                    );
                                }
                            },
                        }
                    }
                }
            }
        }
    }

    Ok(retained_files)
}

pub async fn download_dir_recursive_with_strategy(
    sftp: &SftpSession,
    remote_dir: &str,
    local_dir: &Path,
    strategy: DirConflictStrategy,
) -> AppResult<u64> {
    download_dir_recursive_with_ops(
        remote_dir,
        local_dir,
        strategy,
        cfg!(windows),
        |cur_remote| async move {
            let dir = sftp
                .read_dir(&cur_remote)
                .await
                .map_err(|e| AppError::Sftp(format!("Failed to list {}: {}", cur_remote, e)))?;
            Ok(dir
                .into_iter()
                .map(|entry| RemoteDirChild {
                    name: entry.file_name(),
                    is_dir: entry.file_type().is_dir(),
                    size: entry.metadata().size,
                })
                .collect())
        },
        |next_remote, temp_local, expected_remote_size| async move {
            let mut src = sftp
                .open_with_flags(&next_remote, OpenFlags::READ)
                .await
                .map_err(|e| AppError::Sftp(format!("Failed to open {}: {}", next_remote, e)))?;
            let mut dst = tokio::fs::File::create(&temp_local).await?;
            let mut buf = vec![0u8; 64 * 1024];
            let mut written: u64 = 0;
            loop {
                let n = src
                    .read(&mut buf)
                    .await
                    .map_err(|e| AppError::Sftp(format!("Read error {}: {}", next_remote, e)))?;
                if n == 0 {
                    break;
                }
                dst.write_all(&buf[..n]).await?;
                written += n as u64;
            }
            dst.flush().await?;
            dst.sync_all().await?;
            verify_transfer_completeness(expected_remote_size, written, false, &next_remote)
        },
    )
    .await
}

pub async fn download_dir_recursive(
    sftp: &SftpSession,
    remote_dir: &str,
    local_dir: &Path,
) -> AppResult<u64> {
    download_dir_recursive_with_strategy(sftp, remote_dir, local_dir, DirConflictStrategy::Rename)
        .await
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_text_detects_exact_limit_overflow_and_invalid_utf8() {
        // Exactly 5 MiB valid UTF-8 is editable
        let exact = vec![b'a'; MAX_REMOTE_EDITOR_BYTES as usize];
        let res_exact = decode_remote_text_bytes(exact, Some(MAX_REMOTE_EDITOR_BYTES), MAX_REMOTE_EDITOR_BYTES);
        assert!(!res_exact.truncated);
        assert!(!res_exact.invalid_utf8);
        assert!(!res_exact.read_only);
        assert_eq!(res_exact.content.len(), MAX_REMOTE_EDITOR_BYTES as usize);

        // 5 MiB + 1 byte is flagged as truncated and read-only
        let over = vec![b'b'; (MAX_REMOTE_EDITOR_BYTES + 1) as usize];
        let res_over = decode_remote_text_bytes(over, Some(MAX_REMOTE_EDITOR_BYTES + 1), MAX_REMOTE_EDITOR_BYTES);
        assert!(res_over.truncated);
        assert!(!res_over.invalid_utf8);
        assert!(res_over.read_only);
        assert_eq!(res_over.size_bytes, MAX_REMOTE_EDITOR_BYTES + 1);
        assert!(res_over.reason.is_some());

        // Non-UTF-8 bytes become read-only without silent lossy save
        let invalid = vec![0xff, 0xfe, b'x', b'y'];
        let res_invalid = decode_remote_text_bytes(invalid, Some(4), MAX_REMOTE_EDITOR_BYTES);
        assert!(!res_invalid.truncated);
        assert!(res_invalid.invalid_utf8);
        assert!(res_invalid.read_only);

        // Multi-byte UTF-8 character straddling the exact cap boundary stays valid UTF-8 preview while read-only
        let mut boundary = vec![b'a'; (MAX_REMOTE_EDITOR_BYTES as usize) - 1];
        boundary.extend_from_slice("中".as_bytes()); // 3 bytes -> straddles limit
        let res_boundary = decode_remote_text_bytes(boundary, None, MAX_REMOTE_EDITOR_BYTES);
        assert!(res_boundary.truncated);
        assert!(!res_boundary.invalid_utf8);
        assert!(res_boundary.read_only);
    }

    #[test]
    fn commit_local_temp_file_preserves_original_on_size_mismatch() {
        let dir = std::env::temp_dir().join(format!("nebula_sftp_test_{}", Uuid::new_v4().simple()));
        fs::create_dir_all(&dir).unwrap();
        let target = dir.join("important.dat");
        let temp = make_local_sibling_path(&target, "nebula-dl");
        fs::write(&target, b"ORIGINAL_DATA").unwrap();
        fs::write(&temp, b"PARTIAL").unwrap();

        let err = commit_local_temp_file(&temp, &target, 100);
        assert!(err.is_err());
        assert_eq!(fs::read(&target).unwrap(), b"ORIGINAL_DATA");
        assert!(!temp.exists());

        // Valid commit replaces cleanly
        fs::write(&temp, b"NEW_COMPLETE_DATA").unwrap();
        commit_local_temp_file(&temp, &target, 17).unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"NEW_COMPLETE_DATA");
        assert!(!temp.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn remote_replace_reports_exact_backup_path_when_rollback_also_fails() {
        let removed = Arc::new(Mutex::new(Vec::<String>::new()));
        let removed_clone = removed.clone();
        let backup = "/srv/.nebula-bak.deadbeef";

        let err = replace_remote_with_ops(
            "/srv/.nebula-up.1234",
            "/srv/config.yaml",
            backup,
            |from, to| async move {
                // Allow staging original -> backup, reject installing temp -> target AND reject rollback backup -> target
                if from == "/srv/config.yaml" && to == backup {
                    Ok(())
                } else if from == backup && to == "/srv/config.yaml" {
                    Err("permission denied restoring backup".into())
                } else {
                    Err("disk quota exceeded".into())
                }
            },
            move |p| {
                let removed_inner = removed_clone.clone();
                async move {
                    removed_inner.lock().await.push(p);
                    Ok(())
                }
            },
            |_p| async move { true },
        )
        .await
        .expect_err("replace must fail");

        let msg = err.to_string();
        assert!(
            !msg.contains("original file restored"),
            "must NOT falsely claim original file was restored: {}",
            msg
        );
        assert!(msg.contains(backup), "must include exact backup path: {}", msg);
        assert!(
            msg.contains("permission denied restoring backup"),
            "must include rollback error: {}",
            msg
        );
        // Backup file must NOT be deleted when rollback fails
        let removed_list = removed.lock().await;
        assert!(!removed_list.iter().any(|p| p == backup));
    }

    #[test]
    fn local_replace_reports_exact_backup_path_when_rollback_also_fails() {
        let dir = std::env::temp_dir().join(format!(
            "nebula_sftp_local_rb_{}",
            Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).unwrap();
        let target = dir.join("data.bin");
        let temp = make_local_sibling_path(&target, "nebula-dl");
        fs::write(&target, b"ORIGINAL").unwrap();
        fs::write(&temp, b"NEWDATA1").unwrap();

        let err = commit_local_temp_file_with(&temp, &target, 8, |from, to| {
            // Allow staging target -> backup; reject temp -> target and backup -> target
            if from == target {
                fs::rename(from, to)
            } else if to == target && from != temp {
                Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "simulated rollback failure",
                ))
            } else {
                Err(std::io::Error::new(
                    std::io::ErrorKind::Other,
                    "simulated replace failure",
                ))
            }
        })
        .expect_err("replace must fail");

        let msg = err.to_string();
        assert!(!msg.contains("original file restored"), "unexpected msg: {}", msg);
        assert!(msg.contains("nebula-bak"), "must expose exact backup path: {}", msg);
        assert!(msg.contains("simulated rollback failure"));
        // Verify backup file is still present on disk with original bytes
        let bak_entry = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .find(|e| e.file_name().to_string_lossy().contains("nebula-bak"))
            .expect("backup file must remain preserved");
        assert_eq!(fs::read(bak_entry.path()).unwrap(), b"ORIGINAL");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn transfer_completeness_catches_premature_eof_source_change_and_post_eof_cancel() {
        // Exact match succeeds
        assert_eq!(verify_transfer_completeness(Some(1024), 1024, false, "f.bin").unwrap(), 1024);
        // Unknown remote size falls back to transferred bytes
        assert_eq!(verify_transfer_completeness(None, 512, false, "f.bin").unwrap(), 512);
        // Premature EOF rejected
        let eof_err = verify_transfer_completeness(Some(1024), 700, false, "f.bin").unwrap_err();
        assert!(eof_err.to_string().contains("1024"));
        assert!(eof_err.to_string().contains("700"));
        // Source growth during transfer rejected
        let grew_err = verify_transfer_completeness(Some(1024), 2048, false, "f.bin").unwrap_err();
        assert!(grew_err.to_string().contains("2048"));
        // Post-EOF cancel rejected as Cancelled
        let cancel_err = verify_transfer_completeness(Some(1024), 1024, true, "f.bin").unwrap_err();
        assert!(matches!(cancel_err, AppError::Cancelled));
    }

    #[test]
    fn active_target_guard_blocks_concurrent_same_target_and_windows_case_collision() {
        let targets = Arc::new(StdMutex::new(HashSet::new()));

        // Remote upload: same connection + remote path rejected concurrently
        let up_k1 = transfer_target_lock_key(
            &TransferDirection::Upload,
            "conn-1",
            "C:\\a\\doc.txt",
            "/target/doc.txt",
            true,
        );
        let up_k2 = transfer_target_lock_key(
            &TransferDirection::Upload,
            "conn-1",
            "C:\\b\\doc.txt",
            "/target/doc.txt",
            true,
        );
        assert_eq!(up_k1, up_k2);
        let guard1 = ActiveTargetGuard::acquire(&targets, up_k1.clone()).expect("first acquires");
        assert!(ActiveTargetGuard::acquire(&targets, up_k2).is_err());
        drop(guard1);
        assert!(ActiveTargetGuard::acquire(&targets, up_k1).is_ok());

        // Windows local download: report.txt and REPORT.txt collide case-insensitively
        let dl_k1 = transfer_target_lock_key(
            &TransferDirection::Download,
            "conn-1",
            "D:\\out\\report.txt",
            "/remote/report.txt",
            true,
        );
        let dl_k2 = transfer_target_lock_key(
            &TransferDirection::Download,
            "conn-1",
            "D:\\out\\REPORT.txt",
            "/remote/REPORT.txt",
            true,
        );
        assert_eq!(dl_k1, dl_k2);
        let dl_guard = ActiveTargetGuard::acquire(&targets, dl_k1).expect("first acquires");
        assert!(ActiveTargetGuard::acquire(&targets, dl_k2).is_err());
        drop(dl_guard);
    }

    #[test]
    fn commit_local_temp_file_refuses_to_overwrite_existing_directory() {
        let dir = std::env::temp_dir().join(format!("nebula_sftp_dir_guard_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let target_dir = dir.join("photos");
        fs::create_dir_all(&target_dir).unwrap();
        let sentinel = target_dir.join("keep.txt");
        fs::write(&sentinel, b"DO_NOT_TOUCH").unwrap();

        let temp_file = dir.join("photos.nebula-dl.tmp");
        fs::write(&temp_file, b"incoming-file-bytes").unwrap();

        let err = commit_local_temp_file(&temp_file, &target_dir, 19)
            .expect_err("must refuse to overwrite directory with regular file");
        assert!(
            err.to_string().contains("directory"),
            "unexpected error message: {}",
            err
        );

        // Existing directory and its contents remain completely intact, no .nebula-bak created, temp cleaned up
        assert!(target_dir.is_dir());
        assert_eq!(fs::read(&sentinel).unwrap(), b"DO_NOT_TOUCH");
        assert!(!temp_file.exists());
        let bak_exists = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .any(|e| e.file_name().to_string_lossy().contains("nebula-bak"));
        assert!(!bak_exists, "must NOT stage or rename existing directory to .nebula-bak");

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn windows_dir_download_detects_and_resolves_case_collisions_losslessly() {
        let root = std::env::temp_dir().join(format!("nebula_dir_dl_case_{}", Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();

        let sim_entries = |dir_path: String| {
            let list = match dir_path.as_str() {
                "/remote/pkg" => vec![
                    RemoteDirChild { name: "report.txt".into(), is_dir: false, size: Some(3) },
                    RemoteDirChild { name: "REPORT.txt".into(), is_dir: false, size: Some(3) },
                    RemoteDirChild { name: "Sub".into(), is_dir: true, size: None },
                    RemoteDirChild { name: "sub".into(), is_dir: true, size: None },
                ],
                "/remote/pkg/Sub" => vec![
                    RemoteDirChild { name: "a.txt".into(), is_dir: false, size: Some(1) },
                ],
                "/remote/pkg/sub" => vec![
                    RemoteDirChild { name: "b.txt".into(), is_dir: false, size: Some(1) },
                ],
                _ => vec![],
            };
            async move { Ok(list) }
        };

        let sim_dl = |remote: String, temp_local: PathBuf, _sz: Option<u64>| async move {
            let bytes: &[u8] = match remote.as_str() {
                "/remote/pkg/report.txt" => b"one",
                "/remote/pkg/REPORT.txt" => b"two",
                "/remote/pkg/Sub/a.txt" => b"A",
                "/remote/pkg/sub/b.txt" => b"B",
                _ => b"",
            };
            tokio::fs::write(&temp_local, bytes).await?;
            Ok(bytes.len() as u64)
        };

        // 1) Preflight inspection detects BOTH file and subdir case collisions
        let inspect_dir = root.join("inspect");
        let report = inspect_dir_download_conflicts_with("/remote/pkg", &inspect_dir, true, sim_entries)
            .await
            .unwrap();
        assert_eq!(report.conflicts.len(), 2);
        assert!(report.conflicts.iter().all(|c| c.kind == "case_collision"));

        // 2) Rename strategy preserves ALL 4 files without overwriting report.txt ("one") with REPORT.txt ("two")
        let rename_dir = root.join("rename");
        let count_rename = download_dir_recursive_with_ops(
            "/remote/pkg",
            &rename_dir,
            DirConflictStrategy::Rename,
            true,
            sim_entries,
            sim_dl,
        )
        .await
        .unwrap();
        assert_eq!(count_rename, 4);
        assert_eq!(fs::read(rename_dir.join("report.txt")).unwrap(), b"one");
        assert_eq!(fs::read(rename_dir.join("REPORT (2).txt")).unwrap(), b"two");
        assert_eq!(fs::read(rename_dir.join("Sub").join("a.txt")).unwrap(), b"A");
        assert_eq!(fs::read(rename_dir.join("sub (2)").join("b.txt")).unwrap(), b"B");

        // 3) Skip strategy retains only non-colliding entries and reports EXACT retained file count (2, NOT 4)
        let skip_dir = root.join("skip");
        let count_skip = download_dir_recursive_with_ops(
            "/remote/pkg",
            &skip_dir,
            DirConflictStrategy::Skip,
            true,
            sim_entries,
            sim_dl,
        )
        .await
        .unwrap();
        assert_eq!(count_skip, 2);
        assert_eq!(fs::read(skip_dir.join("report.txt")).unwrap(), b"one");
        assert!(!skip_dir.join("REPORT (2).txt").exists());

        // 4) Error strategy aborts on first collision
        let err_dir = root.join("err");
        let err = download_dir_recursive_with_ops(
            "/remote/pkg",
            &err_dir,
            DirConflictStrategy::Error,
            true,
            sim_entries,
            sim_dl,
        )
        .await
        .expect_err("must fail on case collision under Error strategy");
        assert!(err.to_string().contains("collision"));

        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn ensure_remote_dir_propagates_permission_denied_and_accepts_existing_dir() {
        // #14: PermissionDenied when remote dir does NOT exist MUST fail with path & reason
        let denied = ensure_remote_dir_with(
            "/protected/empty_dir",
            || async { Err("PermissionDenied".into()) },
            || async { Err("NoSuchFile".into()) },
        )
        .await
        .expect_err("must propagate PermissionDenied");
        let msg = denied.to_string();
        assert!(msg.contains("/protected/empty_dir"), "missing path: {}", msg);
        assert!(msg.contains("PermissionDenied"), "missing reason: {}", msg);

        // Already existing remote directory succeeds cleanly
        ensure_remote_dir_with(
            "/existing/dir",
            || async { Err("Failure".into()) },
            || async { Ok(true) },
        )
        .await
        .expect("existing directory should be accepted");

        // Remote path exists as regular file -> must fail explicitly
        let file_conflict = ensure_remote_dir_with(
            "/existing/file",
            || async { Err("Failure".into()) },
            || async { Ok(false) },
        )
        .await
        .expect_err("existing regular file must not be treated as directory");
        assert!(file_conflict.to_string().contains("not a directory"));
    }

    #[tokio::test]
    async fn dir_download_overwrite_strategy_overwrites_existing_files_while_guarding_case_and_dir_conflicts() {
        // R10 #10: Batch "Overwrite" must actually overwrite existing regular files inside folders,
        // while STILL auto-renaming intra-directory Windows case-collisions and refusing dir overwrites.
        let root = std::env::temp_dir().join(format!("nebula_sftp_r10_ov_{}", Uuid::new_v4()));
        let target = root.join("pkg");
        fs::create_dir_all(&target).unwrap();
        fs::write(target.join("config.txt"), b"OLD").unwrap();
        fs::create_dir_all(target.join("conflict_dir")).unwrap();

        let sim_entries = |dir: String| async move {
            match dir.as_str() {
                "/remote/pkg" => Ok(vec![
                    RemoteDirChild { name: "config.txt".into(), is_dir: false, size: Some(3) },
                    RemoteDirChild { name: "report.txt".into(), is_dir: false, size: Some(3) },
                    RemoteDirChild { name: "REPORT.txt".into(), is_dir: false, size: Some(3) },
                    RemoteDirChild { name: "conflict_dir".into(), is_dir: false, size: Some(4) },
                ]),
                _ => Ok(vec![]),
            }
        };
        let sim_dl = |remote: String, temp_local: PathBuf, _expected: Option<u64>| async move {
            let bytes: &[u8] = match remote.as_str() {
                "/remote/pkg/config.txt" => b"NEW",
                "/remote/pkg/report.txt" => b"one",
                "/remote/pkg/REPORT.txt" => b"two",
                "/remote/pkg/conflict_dir" => b"file",
                _ => b"",
            };
            tokio::fs::write(&temp_local, bytes).await?;
            Ok(bytes.len() as u64)
        };

        assert_eq!(
            DirConflictStrategy::from_opt_str(Some("overwrite")),
            DirConflictStrategy::Overwrite
        );

        let count = download_dir_recursive_with_ops(
            "/remote/pkg",
            &target,
            DirConflictStrategy::Overwrite,
            true,
            sim_entries,
            sim_dl,
        )
        .await
        .unwrap();

        assert_eq!(count, 4);
        // Existing regular file overwritten in place (NO "config (2).txt")!
        assert_eq!(fs::read(target.join("config.txt")).unwrap(), b"NEW");
        assert!(!target.join("config (2).txt").exists());
        // Intra-directory case-collision STILL preserved safely!
        assert_eq!(fs::read(target.join("report.txt")).unwrap(), b"one");
        assert_eq!(fs::read(target.join("REPORT (2).txt")).unwrap(), b"two");
        // Existing directory NOT overwritten by regular file; safely renamed instead!
        assert!(target.join("conflict_dir").is_dir());
        assert_eq!(fs::read(target.join("conflict_dir (2)")).unwrap(), b"file");

        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn dir_download_non_overwrite_strategies_never_clobber_concurrently_created_local_file() {
        // R11 #4: File photo.txt does NOT exist during directory scan, but appears on disk
        // right before finalizing the downloaded temp file. Non-overwrite strategies MUST preserve
        // the newly created local file atomically without overwriting it!
        let root = std::env::temp_dir().join(format!("nebula_sftp_r11_toctou_{}", Uuid::new_v4()));

        let sim_entries = |dir: String| async move {
            match dir.as_str() {
                "/remote/album" => Ok(vec![RemoteDirChild {
                    name: "photo.txt".into(),
                    is_dir: false,
                    size: Some(6),
                }]),
                _ => Ok(vec![]),
            }
        };

        // 1) Rename strategy: preserves concurrently created photo.txt ("LOCAL") and saves download as "photo (2).txt"
        let rename_dir = root.join("rename");
        let rename_target = rename_dir.join("photo.txt");
        let count_rename = download_dir_recursive_with_ops(
            "/remote/album",
            &rename_dir,
            DirConflictStrategy::Rename,
            true,
            sim_entries,
            move |_remote, temp_local, _expected| {
                let target_clone = rename_target.clone();
                async move {
                    tokio::fs::write(&temp_local, b"REMOTE").await?;
                    // Simulate another writer creating photo.txt right before commit!
                    tokio::fs::write(&target_clone, b"LOCAL").await?;
                    Ok(6)
                }
            },
        )
        .await
        .unwrap();
        assert_eq!(count_rename, 1);
        assert_eq!(fs::read(rename_dir.join("photo.txt")).unwrap(), b"LOCAL");
        assert_eq!(fs::read(rename_dir.join("photo (2).txt")).unwrap(), b"REMOTE");

        // 2) Skip strategy: preserves concurrently created photo.txt ("LOCAL"), drops temp file, returns Ok(0)
        let skip_dir = root.join("skip");
        let skip_target = skip_dir.join("photo.txt");
        let count_skip = download_dir_recursive_with_ops(
            "/remote/album",
            &skip_dir,
            DirConflictStrategy::Skip,
            true,
            sim_entries,
            move |_remote, temp_local, _expected| {
                let target_clone = skip_target.clone();
                async move {
                    tokio::fs::write(&temp_local, b"REMOTE").await?;
                    tokio::fs::write(&target_clone, b"LOCAL").await?;
                    Ok(6)
                }
            },
        )
        .await
        .unwrap();
        assert_eq!(count_skip, 0);
        assert_eq!(fs::read(skip_dir.join("photo.txt")).unwrap(), b"LOCAL");
        assert!(!skip_dir.join("photo (2).txt").exists());

        // 3) Error strategy: preserves concurrently created photo.txt ("LOCAL") and returns explicit collision error
        let err_dir = root.join("err");
        let err_target = err_dir.join("photo.txt");
        let err = download_dir_recursive_with_ops(
            "/remote/album",
            &err_dir,
            DirConflictStrategy::Error,
            true,
            sim_entries,
            move |_remote, temp_local, _expected| {
                let target_clone = err_target.clone();
                async move {
                    tokio::fs::write(&temp_local, b"REMOTE").await?;
                    tokio::fs::write(&target_clone, b"LOCAL").await?;
                    Ok(6)
                }
            },
        )
        .await
        .expect_err("must fail on concurrent collision under Error strategy");
        assert!(err.to_string().contains("already exists"));
        assert_eq!(fs::read(err_dir.join("photo.txt")).unwrap(), b"LOCAL");

        let _ = fs::remove_dir_all(&root);
    }
}
