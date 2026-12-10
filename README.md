<p align="center">
  <img src="docs/logo.svg" width="84" height="84" alt="Nebula SSH Logo" />
</p>

# Nebula SSH

Modern, lightweight, pure-Rust desktop **SSH & Database** client built with **Tauri 2**, **Rust (`russh` / `sqlx` / `redis` / `mongodb`)**, and **React 19 + TypeScript + xterm.js**.

<p align="center">
  <img src="docs/screenshot-main.png" alt="Nebula SSH Screenshot" width="100%" />
</p>

## Highlights

- **Pure Rust SSH Core (Zero C Dependencies)**: Powered by `russh`, `russh-keys`, and `russh-sftp` on `tokio`.
- **Full Database Management (SQL + NoSQL)**:
  - Native pure-Rust drivers for **MySQL**, **MariaDB**, **PostgreSQL**, **SQLite**, **ClickHouse**, **Redis**, **MongoDB**, and **Elasticsearch**.
  - Connection URI quick-parsing (`mysql://`, `postgres://`, `redis://`, `mongodb://`, etc.), built-in **Connection Test**, TLS/SSL toggle, and OS Keychain password storage.
  - **SQL Workbench**: Theme-adaptive SQL syntax highlighting across all 16 themes + context-aware autocomplete (`TBL` / `COL` / `FN` / `KW` / `TYPE`, including `table.` / `alias.` dot-completion and keyboard navigation).
  - **Interactive Data Grid**: Left-click drag marquee cell selection, row/column/table selection, `Ctrl+C` (TSV) and right-click copy as **TSV / CSV / JSON**, CSV/JSON export, and Redis/MongoDB visual CRUD.
  - **Global Persistent Zoom**: `Ctrl + Mouse Wheel` zoom (`Ctrl+0` reset) for both terminals and database views, with persistent global DB zoom shared across all tabs and tables in Settings.
  - **Dedicated Database Right Panel**: Automatically switches to **Schema (表结构)**, **Query History (查询历史)**, and **Connection Info (连接信息)** when focused on a database tab.
- **Unified Connection & Quick Command Workflow**:
  - Unified **New Connection** chooser modal (`TopBar`, tab `+`, `Ctrl+N`) to create SSH or Database connections or quick-open saved entries.
  - Bottom-left **Quick Commands** automatically switches between SSH snippets and context-aware Database templates + custom DB snippets (supporting `{{param}}` template dialogs).
  - Consistent, theme-matched in-app confirmation modals for all destructive actions (zero native OS dialogs).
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
  - `xterm.js` with Unicode 11, 256/TrueColor, regex/case-sensitive search, configurable scrollback, copy-on-select, right-click paste, `Ctrl+Wheel` zoom, optional WebGL acceleration, and automatic PTY `SIGWINCH`.
  - Auto-reconnect state machine preserving existing terminal buffer.
  - Up to 4 resizable split panes with **drag-to-split**, **drag-to-swap**, **drag-to-reorient (horizontal ↔ vertical)**, **drag-back-to-tab**, and **broadcast input** (dedicated bottom panel).
- **Dual-Pane SFTP, History & Built-in Editor**:
  - Local & remote file browsing with editable path jump bars and **Follow Focused Terminal CWD** sync (OSC 7 / title / Ubuntu, Kali, CentOS prompts / `cd`).
  - Upload, download, delete, rename, `chmod`, built-in line-numbered text editor, and chunked transfer queue with speed, progress, pause/resume, and cancel.
  - SQLite-backed searchable SSH **Command History** integrated directly into the right panel (captures full Tab-completed & history-recalled commands from terminal buffer).
- **16 Paired Themes, Multi-Language UI & Built-in Updater**:
  - **16 UI themes (8 Dark + 8 Light)** paired 1:1 with **16 Terminal color schemes** across 8 iconic theme families (Tokyo Night, Nord, Catppuccin, One, GitHub, Solarized, Gruvbox, Rosé Pine), customizable UI & terminal fonts/sizes, **Unified Terminal Style** mode, configurable motion speed, and a **theme-adaptive Logo & taskbar icon**.
  - Instant switching between **简体中文**, **繁體中文**, and **English** in Settings.
  - Built-in **Software Update Center** that checks GitHub Releases automatically on startup or on demand, displays release notes, streams installer downloads with live speed & progress, and launches the installer directly.

## Tech Stack

| Layer | Technology |
|---|---|
| Desktop Shell | Tauri 2 |
| SSH / SFTP / Updater | `russh`, `russh-keys`, `russh-sftp`, `reqwest` (`rustls-tls`), `tokio` |
| Database Drivers | `sqlx` (MySQL / MariaDB / PostgreSQL), `rusqlite` (SQLite), `redis`, `mongodb`, HTTP (ClickHouse / Elasticsearch) |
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
