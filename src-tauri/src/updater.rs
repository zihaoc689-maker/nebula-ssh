use std::path::PathBuf;
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use serde::Deserialize;
use tauri::{AppHandle, Emitter};
use tokio::io::AsyncWriteExt;

use crate::error::{AppError, AppResult};
use crate::models::{UpdateCheckResult, UpdateDownloadProgressEvent};

const GITHUB_OWNER: &str = "zihaoc689-maker";
const GITHUB_REPO: &str = "nebula-ssh";

#[derive(Debug, Deserialize)]
struct GitHubAsset {
    name: String,
    size: u64,
    browser_download_url: String,
}

#[derive(Debug, Deserialize)]
struct GitHubRelease {
    tag_name: String,
    name: Option<String>,
    body: Option<String>,
    published_at: Option<String>,
    html_url: String,
    #[serde(default)]
    assets: Vec<GitHubAsset>,
}

pub fn current_app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

pub async fn check_github_update() -> AppResult<UpdateCheckResult> {
    let current = current_app_version();
    let url = format!(
        "https://api.github.com/repos/{}/{}/releases/latest",
        GITHUB_OWNER, GITHUB_REPO
    );
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .user_agent(format!("Nebula-SSH/{}", current))
        .build()
        .map_err(|e| AppError::Ssh(format!("Failed to create HTTP client: {}", e)))?;

    let resp = client
        .get(&url)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| AppError::Ssh(format!("Update check request failed: {}", e)))?;

    if !resp.status().is_success() {
        return Err(AppError::Ssh(format!(
            "GitHub API returned HTTP {}",
            resp.status()
        )));
    }

    let release: GitHubRelease = resp
        .json()
        .await
        .map_err(|e| AppError::Ssh(format!("Failed to parse release metadata: {}", e)))?;

    let latest = release.tag_name.trim_start_matches(['v', 'V']).to_string();
    let has_update = is_newer_version(&latest, &current);

    let preferred_asset = select_platform_asset(&release.assets);

    Ok(UpdateCheckResult {
        current_version: current,
        latest_version: latest,
        has_update,
        release_name: release
            .name
            .filter(|n| !n.trim().is_empty())
            .unwrap_or(release.tag_name),
        release_notes: release.body.unwrap_or_default(),
        published_at: release.published_at,
        release_url: release.html_url,
        asset_name: preferred_asset.map(|a| a.name.clone()),
        asset_size: preferred_asset.map(|a| a.size),
        download_url: preferred_asset.map(|a| a.browser_download_url.clone()),
    })
}

pub async fn download_update_asset(
    app: &AppHandle,
    download_url: &str,
    asset_name: &str,
    launch_after: bool,
) -> AppResult<String> {
    let safe_name: String = asset_name
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ' '))
        .collect();
    if safe_name.is_empty() {
        return Err(AppError::InvalidInput("Invalid update asset filename".into()));
    }

    let download_dir = dirs::download_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join("Nebula-SSH-Updates");
    tokio::fs::create_dir_all(&download_dir).await?;
    let dest_path = download_dir.join(&safe_name);

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(300))
        .user_agent(format!("Nebula-SSH/{}", current_app_version()))
        .build()
        .map_err(|e| AppError::Ssh(format!("Failed to create HTTP client: {}", e)))?;

    let resp = client
        .get(download_url)
        .send()
        .await
        .map_err(|e| AppError::Ssh(format!("Download request failed: {}", e)))?;

    if !resp.status().is_success() {
        return Err(AppError::Ssh(format!(
            "Download server returned HTTP {}",
            resp.status()
        )));
    }

    let total_bytes = resp.content_length().unwrap_or(0);
    let mut file = tokio::fs::File::create(&dest_path).await?;
    let mut stream = resp.bytes_stream();
    let mut downloaded: u64 = 0;
    let mut last_tick = Instant::now();
    let mut bytes_since_tick: u64 = 0;

    let _ = app.emit(
        "update-download-progress",
        UpdateDownloadProgressEvent {
            downloaded_bytes: 0,
            total_bytes,
            percent: 0,
            speed_bytes_per_sec: 0,
            status: "downloading".to_string(),
            file_path: None,
            error: None,
        },
    );

    while let Some(chunk_res) = stream.next().await {
        let chunk = chunk_res.map_err(|e| {
            let msg = format!("Download stream error: {}", e);
            let _ = app.emit(
                "update-download-progress",
                UpdateDownloadProgressEvent {
                    downloaded_bytes: downloaded,
                    total_bytes,
                    percent: calc_percent(downloaded, total_bytes),
                    speed_bytes_per_sec: 0,
                    status: "error".to_string(),
                    file_path: None,
                    error: Some(msg.clone()),
                },
            );
            AppError::Ssh(msg)
        })?;

        file.write_all(&chunk).await?;
        downloaded += chunk.len() as u64;
        bytes_since_tick += chunk.len() as u64;

        let elapsed = last_tick.elapsed();
        if elapsed.as_millis() >= 150 || (total_bytes > 0 && downloaded >= total_bytes) {
            let speed = if elapsed.as_secs_f64() > 0.0 {
                (bytes_since_tick as f64 / elapsed.as_secs_f64()) as u64
            } else {
                0
            };
            let _ = app.emit(
                "update-download-progress",
                UpdateDownloadProgressEvent {
                    downloaded_bytes: downloaded,
                    total_bytes,
                    percent: calc_percent(downloaded, total_bytes),
                    speed_bytes_per_sec: speed,
                    status: "downloading".to_string(),
                    file_path: None,
                    error: None,
                },
            );
            last_tick = Instant::now();
            bytes_since_tick = 0;
        }
    }

    file.flush().await?;
    drop(file);

    let canonical = std::fs::canonicalize(&dest_path).unwrap_or(dest_path.clone());
    let path_str = canonical
        .to_string_lossy()
        .strip_prefix(r"\\?\")
        .map(|s| s.to_string())
        .unwrap_or_else(|| canonical.to_string_lossy().to_string());

    let _ = app.emit(
        "update-download-progress",
        UpdateDownloadProgressEvent {
            downloaded_bytes: downloaded,
            total_bytes: total_bytes.max(downloaded),
            percent: 100,
            speed_bytes_per_sec: 0,
            status: "completed".to_string(),
            file_path: Some(path_str.clone()),
            error: None,
        },
    );

    if launch_after {
        launch_installer_or_open(&dest_path)?;
    }

    Ok(path_str)
}

pub fn open_external_url(url: &str) -> AppResult<()> {
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err(AppError::InvalidInput("Only http/https URLs are allowed".into()));
    }
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("cmd")
            .args(["/C", "start", "", url])
            .spawn()?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open").arg(url).spawn()?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open").arg(url).spawn()?;
    }
    Ok(())
}

pub fn launch_installer_or_open(path: &PathBuf) -> AppResult<()> {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    #[cfg(target_os = "windows")]
    {
        if ext == "exe" {
            std::process::Command::new(path).spawn()?;
        } else if ext == "msi" {
            std::process::Command::new("msiexec")
                .arg("/i")
                .arg(path)
                .spawn()?;
        } else {
            let path_s = path.to_string_lossy().to_string();
            std::process::Command::new("explorer")
                .arg(format!("/select,{}", path_s))
                .spawn()?;
        }
    }
    #[cfg(target_os = "macos")]
    {
        let _ = ext;
        std::process::Command::new("open").arg(path).spawn()?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = ext;
        let dir = path.parent().unwrap_or(path.as_path());
        std::process::Command::new("xdg-open").arg(dir).spawn()?;
    }
    Ok(())
}

fn select_platform_asset(assets: &[GitHubAsset]) -> Option<&GitHubAsset> {
    #[cfg(target_os = "windows")]
    {
        assets
            .iter()
            .find(|a| {
                let n = a.name.to_ascii_lowercase();
                n.ends_with("-setup.exe") || n.ends_with(".exe")
            })
            .or_else(|| assets.iter().find(|a| a.name.to_ascii_lowercase().ends_with(".msi")))
            .or_else(|| assets.iter().find(|a| a.name.to_ascii_lowercase().ends_with(".zip")))
            .or_else(|| assets.first())
    }
    #[cfg(target_os = "macos")]
    {
        assets
            .iter()
            .find(|a| a.name.to_ascii_lowercase().ends_with(".dmg"))
            .or_else(|| assets.first())
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        assets
            .iter()
            .find(|a| {
                let n = a.name.to_ascii_lowercase();
                n.ends_with(".appimage") || n.ends_with(".deb")
            })
            .or_else(|| assets.first())
    }
}

fn calc_percent(downloaded: u64, total: u64) -> u8 {
    if total == 0 {
        0
    } else {
        ((downloaded.saturating_mul(100)) / total).min(100) as u8
    }
}

pub fn is_newer_version(latest: &str, current: &str) -> bool {
    let parse = |v: &str| -> (u64, u64, u64) {
        let clean = v.trim().trim_start_matches(['v', 'V']);
        let main = clean.split('-').next().unwrap_or(clean);
        let mut parts = main.split('.').map(|s| s.parse::<u64>().unwrap_or(0));
        (
            parts.next().unwrap_or(0),
            parts.next().unwrap_or(0),
            parts.next().unwrap_or(0),
        )
    };
    parse(latest) > parse(current)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compares_semver_versions() {
        assert!(is_newer_version("0.2.0", "0.1.0"));
        assert!(is_newer_version("v0.1.1", "0.1.0"));
        assert!(is_newer_version("1.0.0", "0.9.9"));
        assert!(!is_newer_version("0.1.0", "0.1.0"));
        assert!(!is_newer_version("0.1.0", "0.2.0"));
    }
}
