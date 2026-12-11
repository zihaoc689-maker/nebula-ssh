<p align="center">
  <img src="docs/logo.svg" width="84" height="84" alt="Nebula SSH Logo" />
</p>

# Nebula SSH

Modern, lightweight, pure-Rust desktop **SSH, Local Shell & Database** client built with **Tauri 2**, **Rust (`russh` / `portable-pty` / `sqlx` / `redis` / `mongodb`)**, and **React 19 + TypeScript + xterm.js**.

<p align="center">
  <img src="docs/screenshot-main.png" alt="Nebula SSH Screenshot" width="100%" />
</p>

## Highlights

- **Pure Rust SSH & Local Shell Core**:
  - Zero-C-dependency SSH/SFTP powered by `russh`, `russh-keys`, and `russh-sftp` on `tokio`.
  - **Built-in Local Terminal (`portable-pty`)**: launch PowerShell 7, Windows PowerShell, CMD, WSL, Git Bash, Zsh, or Bash directly inside the workspace — share split panes, themes, search, zoom, and broadcast input alongside remote SSH sessions.
  - **Agentless Real-Time Server Monitor**: compact circular ring gauges for CPU, Memory, and root Disk alongside CPU sparkline, load average, Swap, network RX/TX rates, and uptime — sampled directly over the existing SSH session inside a resizable bottom drawer of the SSH right panel.
  - **Terminal Session Recording & Log Export**: one-click timestamped `REC` logging and full scrollback buffer `.log` export.
- **Full Database Management (SQL + NoSQL) + SSH Tunnel**:
  - Native pure-Rust drivers for **MySQL**, **MariaDB**, **PostgreSQL**, **SQLite**, **ClickHouse**, **Redis**, **MongoDB**, and **Elasticsearch**.
  - **Database over SSH Tunnel**: bind any saved SSH session (including multi-hop ProxyJump chains) directly in the database connection config to access private/intranet databases automatically.
  - **Nested Database Groups**: organize databases with nested folders, collapse states, and drag-and-drop reordering — plus URI quick-parsing, Connection Test, TLS/SSL toggle, and OS Keychain password storage.
  - **SQL Workbench**:
    - Theme-adaptive SQL syntax highlighting across all 16 themes + context-aware autocomplete (`TBL` / `COL` / `FN` / `KW` / `TYPE`, including `table.` / `alias.` dot-completion).
    - **Multi-Tab SQL Query Console**, **Execute Selected SQL (`Ctrl+Enter`)**, and one-click **SQL Formatter**.
    - **Inline Cell Editing & Row CRUD**: double-click any SQL table cell to edit inline, insert new draft rows, mark selected rows for deletion, preview generated `UPDATE / INSERT / DELETE` SQL, and commit in batch.
    - **Interactive Data Grid & Multi-Format Import/Export**: resizable object explorer sidebar, left-click drag marquee cell selection, `Ctrl+C` (TSV) and right-click copy as **TSV / CSV / JSON**, column sorting & quick filtering, unified **Export dropdown (`CSV / JSON / SQL INSERT / Excel .xlsx`)**, and full **Data Import (`JSON / CSV / XLSX / SQL`)** into existing tables (with column mapping) or auto-inferred new tables (`CREATE TABLE`).
    - **Global Persistent Zoom**: `Ctrl + Mouse Wheel` zoom (`Ctrl+0` reset) shared across all database tabs and tables in Settings.
    - **Dedicated Database Right Panel**: automatically switches to **Schema (表结构)**, **Query History (查询历史)**, and **Connection Info (连接信息)**.
- **Safety & Unified Workflow**:
  - **Environment Tags & High-Risk Interception**: tag SSH sessions and databases as `PROD / STAGE / TEST / DEV` (top warning stripe on `PROD / STAGE` tabs), with automatic confirmation guards before destructive SQL (`DROP`, `TRUNCATE`, `DELETE`/`UPDATE` without `WHERE`, Redis `FLUSH*`) or dangerous SSH commands (`rm -rf /`, `mkfs`, `shutdown`, etc.).
  - **Unified Quick Connect Bar**: connect directly to SSH (`user@host:port`) or any supported database (via protocol picker or auto-detected URIs such as `mysql://`, `postgres://`, `redis://`, `mongodb://`, `sqlite://`, `es://`) without pre-saving a profile.
  - **Focus-Aware Quick Commands**: bottom-left panel switches automatically between SSH snippets and context-aware Database quick templates + custom DB snippets (supporting `{{param}}` template dialogs).
  - **Consistent In-App Confirmation Modals**: theme-matched animated modals for all destructive actions (zero native OS dialogs).
- **Session, ProxyJump, Port Forwarding & Split Panes**:
  - Nested SSH group tree with drag-and-drop reordering, Password / Public Key (RSA / ECDSA / ED25519) / SSH Agent auth, OS Keychain storage, `~/.ssh/config` import, JSON import/export, and Quick Connect (`user@host:port`).
  - Multi-hop ProxyJump with independent per-hop auth & host key verification; Local (`-L`), Remote (`-R`), and Dynamic SOCKS5 (`-D`) port forwarding.
  - Up to 4 resizable split panes with drag-to-split, drag-to-swap, drag-to-reorient, drag-back-to-tab, and dedicated bottom Broadcast Input control.
- **Enhanced Dual-Pane SFTP & Syntax-Highlighted Remote Editor**:
  - **OS File Drag-and-Drop Upload**, **Remote Directory Bookmarks**, editable path jump bars, **Follow Focused Terminal CWD**, upload/download/delete/rename/`chmod`, and chunked transfer queue with pause/resume/cancel.
  - **Multi-Language Syntax-Highlighted Remote Editor** (`JSON`, `YAML`, `Shell`, `Conf/Nginx`, `SQL`, `JS/TS`, `Python`, `XML/HTML`) with line numbers, `Ctrl+F` find, and `Ctrl+S` save.
  - SQLite-backed SSH **Command History** integrated into the right panel (captures full Tab-completed & history-recalled commands).
- **16 Paired Themes, Multi-Language UI & Built-in Updater**:
  - **16 UI themes (8 Dark + 8 Light)** paired 1:1 with **16 Terminal color schemes** across 8 families (Tokyo Night, Nord, Catppuccin, One, GitHub, Solarized, Gruvbox, Rosé Pine), **Unified Terminal Style** mode, configurable motion speed, and a **theme-adaptive Logo & taskbar icon**.
  - Instant switching between **简体中文**, **繁體中文**, and **English**, plus a built-in GitHub Releases **Software Update Center**.

## Tech Stack

| Layer | Technology |
|---|---|
| Desktop Shell | Tauri 2 |
| SSH / SFTP / PTY / Updater | `russh`, `russh-keys`, `russh-sftp`, `portable-pty`, `reqwest` (`rustls-tls`), `tokio` |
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
