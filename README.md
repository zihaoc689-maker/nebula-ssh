<p align="center">
  <img src="public/favicon.svg" width="84" height="84" alt="Nebula SSH Logo" />
</p>

# Nebula SSH

Modern, lightweight, pure-Rust desktop SSH client built with **Tauri 2**, **Rust (`russh` / `russh-keys` / `russh-sftp`)**, and **React 19 + TypeScript + xterm.js**.

<p align="center">
  <img src="docs/screenshot-main.png" alt="Nebula SSH Screenshot" width="100%" />
</p>

## Highlights

- **Pure Rust SSH Core (Zero C Dependencies)**: Powered by `russh`, `russh-keys`, and `russh-sftp` on `tokio`.
- **Session & Credential Management**:
  - Nested group tree with drag-and-drop reordering, CRUD, and built-in **Connection Test**.
  - Password, Public Key (RSA / ECDSA / ED25519), and native SSH Agent authentication.
  - Credentials stored securely in the OS Keychain (`keyring`); frontend never holds plaintext secrets.
  - Import from `~/.ssh/config` (`Host`, `HostName`, `Port`, `User`, `IdentityFile`, `ProxyJump`) and secret-free JSON import/export.
  - Quick Connect bar (`user@host:port`).
- **Multi-Hop ProxyJump & Port Forwarding**:
  - Multi-stage jump host chains with independent per-hop authentication and per-hop host key verification.
  - Local (`-L`), Remote (`-R`), and Dynamic SOCKS5 (`-D`) port forwarding with auto-start and live status.
- **Modern Terminal Workspace**:
  - `xterm.js` with Unicode 11, 256/TrueColor, regex/case-sensitive search, configurable scrollback, copy-on-select, right-click paste, optional WebGL acceleration, and automatic PTY `SIGWINCH`.
  - Auto-reconnect state machine preserving existing terminal buffer.
  - Up to 4 resizable split panes with **drag-to-split**, **drag-to-swap**, **drag-to-reorient (horizontal ↔ vertical)**, **drag-back-to-tab**, and **broadcast input**.
- **Dual-Pane SFTP & Built-in Editor**:
  - Local & remote file browsing with editable path jump bars and **Follow Focused Terminal CWD** sync (OSC 7 / title / Ubuntu, Kali, CentOS prompts / `cd`).
  - Upload, download, delete, rename, `chmod`, built-in line-numbered text editor, and chunked transfer queue with speed, progress, pause/resume, and cancel.
- **Snippets, History & Customization**:
  - Global / per-session command snippets with `{{param}}` template dialogs and SQLite-backed searchable command history (captures full Tab-completed & history-recalled commands from terminal buffer).
  - **Unified Terminal Style** option: consistent cross-distro prompt + standard OSC 7 CWD sync + theme-adaptive ANSI syntax highlighting (`minimumContrastRatio: 4.5`).
  - **16 UI themes (8 Dark + 8 Light)** paired 1:1 with **16 Terminal color schemes** across 8 iconic theme families (Tokyo Night, Nord, Catppuccin, One, GitHub, Solarized, Gruvbox, Rosé Pine) with in-family dark/light switching, customizable UI & terminal fonts/sizes, configurable motion speed, and a **theme-adaptive Logo & taskbar icon** whose background lightness and accent border automatically match the active theme.
- **Multi-Language UI & Built-in Updater**:
  - Instant switching between **简体中文**, **繁體中文**, and **English** in Settings.
  - Built-in **Software Update Center** that checks GitHub Releases automatically on startup or on demand, displays release notes, streams installer downloads with live speed & progress, and launches the installer directly.

## Tech Stack

| Layer | Technology |
|---|---|
| Desktop Shell | Tauri 2 |
| SSH / SFTP / Updater | `russh`, `russh-keys`, `russh-sftp`, `reqwest` (`rustls-tls`), `tokio` |
| Secrets & Storage | `keyring`, JSON store (`app_data_dir`), `rusqlite` (bundled SQLite) |
| Frontend | React 19, TypeScript 5 (strict), Vite 6, Zustand, Tailwind CSS 3, `lucide-react` |
| Terminal | `@xterm/xterm`, `addon-fit`, `addon-search`, `addon-unicode11`, `addon-webgl` |

## Development & Build

```bash
# Install frontend dependencies
npm install

# Run desktop app in dev mode
npm run tauri dev

# Build production executables & installers
npm run tauri build
```
