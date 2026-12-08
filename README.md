# Nebula SSH

Modern, lightweight, pure-Rust desktop SSH client built with **Tauri 2**, **Rust (`russh` / `russh-keys` / `russh-sftp`)**, and **React 19 + TypeScript + xterm.js**.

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
  - Global / per-session command snippets with `{{param}}` template dialogs and SQLite-backed searchable command history.
  - 8 UI themes (4 Dark + 4 Light), 20 terminal color schemes (11 Dark + 9 Light) with per-terminal dark/light toggle, customizable UI & terminal fonts/sizes, and configurable motion/animation speed.

## Tech Stack

| Layer | Technology |
|---|---|
| Desktop Shell | Tauri 2 |
| SSH / SFTP | `russh`, `russh-keys`, `russh-sftp`, `tokio` |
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
