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
  - Zero-C-dependency SSH/SFTP powered by `russh` (`0.66+`, with built-in `russh::keys`) and `russh-sftp` on `tokio`.
  - **Built-in Local Terminal (`portable-pty`)**: launch PowerShell 7, Windows PowerShell, CMD, WSL, Git Bash, Zsh, or Bash directly inside the workspace — share split panes, themes, search, zoom, and broadcast input alongside remote SSH sessions.
  - **Agentless Real-Time Server Monitor**: compact circular ring gauges for CPU, Memory, and root Disk alongside CPU sparkline, load average, Swap, disk partitions, Top 5 processes (with one-click `kill`), network RX/TX rates, and uptime — sampled directly over the existing SSH session inside a resizable bottom drawer of the SSH right panel.
  - **Terminal Power Tools**: clickable web-links (`Ctrl+Click`), configurable right-click menu (copy / paste / clear / record), plain-text log keyword highlighting (`ERROR / WARN / INFO / SUCCESS`), timestamped `REC` session recording, and full scrollback `.log` export.
  - **Multi-Host Batch Exec & Inspection**: select multiple saved SSH hosts to execute commands concurrently (reusing active sessions or opening temporary ProxyJump-aware connections), filter results (`All / OK / Failed`), and export `.md` inspection reports.
  - **SSH Key Generator & `known_hosts` Manager**: generate `ED25519 / RSA` keypairs in-app with one-click public key copy, and inspect or remove saved host fingerprints.
- **Full Database IDE (SQL + NoSQL) + SSH Tunnel**:
  - Native pure-Rust drivers for **MySQL**, **MariaDB**, **PostgreSQL**, **SQLite**, **ClickHouse**, **Redis**, **MongoDB**, and **Elasticsearch**.
  - **Database over SSH Tunnel**: bind any saved SSH session (including multi-hop ProxyJump chains) directly in the database connection config to access private/intranet databases automatically.
  - **Nested Database Groups**: organize databases with nested folders, collapse states, and drag-and-drop reordering — plus URI quick-parsing, Connection Test, TLS/SSL toggle, and OS Keychain password storage.
  - **SQL IDE & Data Browser**:
    - Theme-adaptive SQL syntax highlighting across all 16 themes + context-aware autocomplete (`TBL` / `COL` / `FN` / `KW` / `TYPE`, including `table.` / `db.table alias.` dot-completion), **`Ctrl+/` comment toggle**, and inline **`Ctrl+F / Ctrl+H` Find & Replace**.
    - **Multi-Tab SQL Query Console**, **Multi-Result-Set Sub-Tabs (`Result 1 / Result 2`)**, **Smart Cursor Execution (`Ctrl+Enter` runs statement at cursor; `Ctrl+Shift+Enter` runs all)**, **`EXPLAIN` plan analysis**, **Parameterized SQL Variables (`:param` / `{{param}}`)**, **Manual Transaction Mode (`Auto-Commit` / `BEGIN / COMMIT / ROLLBACK`)**, **Cancel Running Query**, **Saved SQL Favorites**, **Save Result as View / New Table**, and idempotent **SQL Formatter**.
    - **Data Grid Pro**: draggable column widths with double-click auto-fit, **Freeze First 0–3 Columns**, **Column Visibility Picker**, **Excel / TSV Multi-Row `Ctrl+V` Paste** into pending insert rows, server-side visual `WHERE` filter & `ORDER BY`, exact **Total Rows / Total Pages & Quick Page Jump**, **Row & Large-Cell Inspector Drawer** (with JSON pretty-print and **Foreign Key Jump `FK → refTable.refColumn`** with back-navigation), **Live Selection Aggregation Bar**, and **Quick Chart Visualization**.
    - **Global Find in Database & Schema Tools**: scan keywords across all tables and non-binary columns with one-click jump to filtered table; grouped object tree (**Tables / Views / Functions / Procedures / Triggers**) with toggleable built-in system database hiding, **Visual Create / Alter Table**, **Interactive Draggable ER Diagram**, **Create / Drop Database**, and **Logical SQL Dump (`.sql`)**.
    - **Inline Cell Editing & Atomic Multi-Format Import/Export**: double-click any SQL table cell to edit inline, insert draft rows, mark deletions, preview & batch-commit SQL; virtual scrolling for large result sets; unified **Export dropdown (`CSV / JSON / SQL INSERT / Excel .xlsx`)**; **Atomic Data Import (`JSON / CSV / XLSX / SQL`)** with full-dataset schema inference and automatic transaction rollback & table cleanup on failure/cancel.
  - **Professional Redis, MongoDB & Elasticsearch Workspaces**:
    - **Redis**: colon-delimited `:` **Prefix Tree View** with batch delete by prefix (`prefix:*`), live TTL countdown/editor, `MEMORY USAGE` display, and structured CRUD tables for `Hash / List / Set / ZSet / Stream`.
    - **MongoDB**: filter + `Sort` + `Projection` query bar, multi-stage **Aggregation Pipeline** builder, and **Index** list/create manager.
    - **Elasticsearch**: live **Cluster Health** bar (`green / yellow / red`, nodes, shards) and one-click `Mapping / Settings / Aliases / Indices` inspection.
- **Safety, App Lock, Backup & Unified Workflow**:
  - **Master Lock Password & Idle Auto-Lock**: protect the app with a PBKDF2-HMAC-SHA256 salted password stored in OS Keychain, optional lock on startup, configurable idle timeout (`5 / 15 / 30 / 60 min`), and instant lock (`Ctrl+Shift+L` or TopBar button) while keeping SSH sessions, port forwards, and DB tunnels alive.
  - **Environment Tags & High-Risk Interception**: tag SSH sessions and databases as `PROD / STAGE / TEST / DEV` (top warning stripe on `PROD / STAGE` tabs), with automatic confirmation guards before destructive SQL (`DROP`, `TRUNCATE`, `DELETE`/`UPDATE` without `WHERE`, Redis `FLUSH*`) or dangerous SSH commands (`rm -rf /`, `mkfs`, `shutdown`, etc.).
  - **Unified Quick Connect Bar + Recent History**: connect directly to SSH (`user@host:port`) or any supported database (via protocol picker or auto-detected URIs) with persistent recent history.
  - **System Tray, Workspace Restore & AES-256-GCM Encrypted Backup**: minimize to tray to keep tunnels/forwards alive, automatically restore saved tabs on startup, and export/import password-encrypted full config backups for cross-machine migration.
  - **VS Code-Style Right Activity Bar & Dual-Zone Split**: always-accessible slim vertical icon rail on the right edge divided into draggable **Top / Bottom zones** — reorder icons or drag them across zones, open 0 / 1 / 2 panels simultaneously with resizable splitters, and enjoy full `rem`-scaled typography across every panel.
  - **Focus-Aware Quick Commands & Consistent Modals**: bottom-left panel switches automatically between SSH snippets and context-aware DB templates; theme-matched animated modals for every action (zero native OS dialogs).
- **Session, ProxyJump, Port Forwarding & Split Panes**:
  - Nested SSH group tree with drag-and-drop reordering, Password / Public Key (RSA / ECDSA / ED25519) / SSH Agent auth, OS Keychain storage, `~/.ssh/config` import, JSON import/export, and Quick Connect (`user@host:port`).
  - Multi-hop ProxyJump with independent per-hop auth & host key verification; Local (`-L`), Remote (`-R`), and Dynamic SOCKS5 (`-D`) port forwarding.
  - Up to 4 resizable split panes with single-tab drag-to-self-split, two-tab direct drag-to-split, drag-to-swap, drag-to-reorient, drag-back-to-tab, and dedicated bottom Broadcast Input control.
- **Enhanced Dual-Pane SFTP & Syntax-Highlighted Remote Editor**:
  - **OS File Drag-and-Drop Upload**, **Batch & Recursive Directory Upload/Download**, **Drag Remote Path to Terminal**, **Remote Directory Bookmarks**, editable path jump bars, **Follow Focused Terminal CWD**, and chunked transfer queue with pause/resume/cancel.
  - **Multi-Language Syntax-Highlighted Remote Editor** (`JSON`, `YAML`, `Shell`, `Conf/Nginx`, `SQL`, `JS/TS`, `Python`, `XML/HTML`) with line numbers, `Ctrl+F` find, and `Ctrl+S` save.
  - SQLite-backed SSH **Command History** integrated into the right panel (captures full Tab-completed & history-recalled commands).
- **16 Paired Themes, Multi-Language UI & Built-in Updater**:
  - **16 UI themes (8 Dark + 8 Light)** paired 1:1 with **16 Terminal color schemes** across 8 families (Tokyo Night, Nord, Catppuccin, One, GitHub, Solarized, Gruvbox, Rosé Pine), **Unified Terminal Style** mode, configurable motion speed, and a **theme-adaptive Logo & taskbar icon**.
  - Instant switching between **简体中文**, **繁體中文**, and **English**, plus a built-in GitHub Releases **Software Update Center**.

## Tech Stack

| Layer | Technology |
|---|---|
| Desktop Shell | Tauri 2 |
| SSH / SFTP / PTY / Updater | `russh` (`0.66+`), `russh-sftp`, `portable-pty`, `reqwest` (`rustls-tls`), `tokio` |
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
