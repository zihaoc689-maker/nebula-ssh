use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::Path;
use std::sync::{Arc, Mutex as StdMutex};

use base64::Engine;
use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use tauri::{AppHandle, Emitter};
use tokio::sync::RwLock;

use crate::error::{AppError, AppResult};
use crate::models::{ConnectionState, ConnectionStateEvent, LocalShellInfo, TerminalOutputEvent};

struct LocalPtySession {
    master: StdMutex<Box<dyn MasterPty + Send>>,
    writer: StdMutex<Box<dyn Write + Send>>,
    child: StdMutex<Box<dyn portable_pty::Child + Send + Sync>>,
    last_size: StdMutex<(u16, u16)>,
}

pub struct LocalPtyManager {
    sessions: RwLock<HashMap<String, Arc<LocalPtySession>>>,
}

impl LocalPtyManager {
    pub fn new() -> Self {
        Self {
            sessions: RwLock::new(HashMap::new()),
        }
    }

    pub fn list_shells() -> Vec<LocalShellInfo> {
        let mut shells = Vec::new();
        #[cfg(target_os = "windows")]
        {
            if command_exists("pwsh.exe") {
                shells.push(LocalShellInfo {
                    id: "pwsh".into(),
                    name: "PowerShell 7".into(),
                    program: "pwsh.exe".into(),
                });
            }
            shells.push(LocalShellInfo {
                id: "powershell".into(),
                name: "Windows PowerShell".into(),
                program: "powershell.exe".into(),
            });
            shells.push(LocalShellInfo {
                id: "cmd".into(),
                name: "Command Prompt (CMD)".into(),
                program: "cmd.exe".into(),
            });
            if command_exists("wsl.exe") {
                shells.push(LocalShellInfo {
                    id: "wsl".into(),
                    name: "WSL".into(),
                    program: "wsl.exe".into(),
                });
            }
            for git_bash in [
                r"C:\Program Files\Git\bin\bash.exe",
                r"C:\Program Files (x86)\Git\bin\bash.exe",
            ] {
                if Path::new(git_bash).exists() {
                    shells.push(LocalShellInfo {
                        id: "git-bash".into(),
                        name: "Git Bash".into(),
                        program: git_bash.into(),
                    });
                    break;
                }
            }
        }
        #[cfg(not(target_os = "windows"))]
        {
            if let Ok(default_shell) = std::env::var("SHELL") {
                if !default_shell.trim().is_empty() && Path::new(&default_shell).exists() {
                    let name = Path::new(&default_shell)
                        .file_name()
                        .and_then(|s| s.to_str())
                        .unwrap_or("Default Shell")
                        .to_string();
                    shells.push(LocalShellInfo {
                        id: "default".into(),
                        name: format!("Default ({})", name),
                        program: default_shell,
                    });
                }
            }
            for (id, name, prog) in [
                ("zsh", "Zsh", "/bin/zsh"),
                ("bash", "Bash", "/bin/bash"),
                ("sh", "POSIX sh", "/bin/sh"),
            ] {
                if Path::new(prog).exists() && !shells.iter().any(|s| s.program == prog) {
                    shells.push(LocalShellInfo {
                        id: id.into(),
                        name: name.into(),
                        program: prog.into(),
                    });
                }
            }
        }
        shells
    }

    pub async fn open(
        &self,
        app: AppHandle,
        connection_id: String,
        shell_id: Option<String>,
        cwd: Option<String>,
        cols: u16,
        rows: u16,
    ) -> AppResult<LocalShellInfo> {
        let _ = self.close(&connection_id).await;

        let available = Self::list_shells();
        let chosen = shell_id
            .as_deref()
            .and_then(|id| available.iter().find(|s| s.id == id).cloned())
            .or_else(|| available.into_iter().next())
            .ok_or_else(|| AppError::Other("No local shell found on this system".into()))?;

        let init_rows = rows.max(5);
        let init_cols = cols.max(20);
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: init_rows,
                cols: init_cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| AppError::Other(format!("Failed to open local PTY: {}", e)))?;

        let mut cmd = CommandBuilder::new(&chosen.program);
        #[cfg(target_os = "windows")]
        {
            if chosen.id == "powershell" || chosen.id == "pwsh" {
                cmd.arg("-NoLogo");
            } else if chosen.id == "git-bash" {
                cmd.arg("--login");
                cmd.arg("-i");
            }
        }
        if let Some(dir) = cwd.as_deref().filter(|d| !d.trim().is_empty()) {
            cmd.cwd(dir);
        } else if let Some(home) = dirs::home_dir() {
            cmd.cwd(home);
        }
        cmd.env("TERM", "xterm-256color");

        let child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| AppError::Other(format!("Failed to spawn {}: {}", chosen.program, e)))?;
        drop(pair.slave);

        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| AppError::Other(format!("Failed to clone PTY reader: {}", e)))?;
        let writer = pair
            .master
            .take_writer()
            .map_err(|e| AppError::Other(format!("Failed to open PTY writer: {}", e)))?;

        let session = Arc::new(LocalPtySession {
            master: StdMutex::new(pair.master),
            writer: StdMutex::new(writer),
            child: StdMutex::new(child),
            last_size: StdMutex::new((init_cols, init_rows)),
        });

        {
            let mut map = self.sessions.write().await;
            map.insert(connection_id.clone(), session);
        }

        let _ = app.emit(
            "ssh-connection-state",
            ConnectionStateEvent {
                connection_id: connection_id.clone(),
                state: ConnectionState::Connected,
                message: None,
                attempt: None,
                max_attempts: None,
            },
        );

        let app_clone = app.clone();
        let conn_clone = connection_id.clone();
        std::thread::spawn(move || {
            let mut buf = [0u8; 8192];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        let encoded = base64::engine::general_purpose::STANDARD.encode(&buf[..n]);
                        let _ = app_clone.emit(
                            "ssh-terminal-output",
                            TerminalOutputEvent {
                                connection_id: conn_clone.clone(),
                                data_base64: encoded,
                            },
                        );
                    }
                    Err(_) => break,
                }
            }
            let _ = app_clone.emit(
                "ssh-connection-state",
                ConnectionStateEvent {
                    connection_id: conn_clone,
                    state: ConnectionState::Disconnected,
                    message: Some("Local shell exited".into()),
                    attempt: None,
                    max_attempts: None,
                },
            );
        });

        Ok(chosen)
    }

    pub async fn send_input(&self, connection_id: &str, data: &str) -> AppResult<()> {
        let sess = {
            let map = self.sessions.read().await;
            map.get(connection_id).cloned()
        }
        .ok_or_else(|| AppError::NotFound(format!("Local terminal {} not found", connection_id)))?;

        let mut writer = sess
            .writer
            .lock()
            .map_err(|_| AppError::Other("PTY writer lock poisoned".into()))?;
        writer
            .write_all(data.as_bytes())
            .map_err(|e| AppError::Other(format!("PTY write error: {}", e)))?;
        let _ = writer.flush();
        Ok(())
    }

    pub async fn resize(&self, connection_id: &str, cols: u16, rows: u16) -> AppResult<()> {
        let sess = {
            let map = self.sessions.read().await;
            map.get(connection_id).cloned()
        };
        if let Some(sess) = sess {
            let next_cols = cols.max(20);
            let next_rows = rows.max(5);
            let changed = match sess.last_size.lock() {
                Ok(mut prev) => {
                    if *prev == (next_cols, next_rows) {
                        false
                    } else {
                        *prev = (next_cols, next_rows);
                        true
                    }
                }
                Err(_) => true,
            };
            if changed {
                if let Ok(master) = sess.master.lock() {
                    let _ = master.resize(PtySize {
                        rows: next_rows,
                        cols: next_cols,
                        pixel_width: 0,
                        pixel_height: 0,
                    });
                }
            }
        }
        Ok(())
    }

    pub async fn close(&self, connection_id: &str) -> AppResult<()> {
        let removed = {
            let mut map = self.sessions.write().await;
            map.remove(connection_id)
        };
        if let Some(sess) = removed {
            if let Ok(mut child) = sess.child.lock() {
                let _ = child.kill();
            }
        }
        Ok(())
    }
}

#[cfg(target_os = "windows")]
fn command_exists(program: &str) -> bool {
    std::env::var_os("PATH")
        .map(|paths| std::env::split_paths(&paths).any(|dir| dir.join(program).is_file()))
        .unwrap_or(false)
}
