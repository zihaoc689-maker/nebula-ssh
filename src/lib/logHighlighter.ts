// Lightweight ANSI-safe log keyword highlighter for xterm.js output streams.
// Splits chunks into ANSI escape sequences vs plain text segments and only wraps
// plain-text log level tokens (ERROR/WARN/INFO/SUCCESS/etc.) when the stream is
// not inside an alternate screen app (vim/htop/less) and when no explicit ANSI
// foreground color is currently active on the chunk.

const ANSI_SPLIT_RE = /(\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_])/g;

const ERROR_RE = /\b(FATAL|CRITICAL|ERROR|ERR|FAIL|FAILED|FAILURE|PANIC|EXCEPTION|TRACEBACK)\b/g;
const WARN_RE = /\b(WARNING|WARN|DEPRECATED)\b/g;
const SUCCESS_RE = /\b(SUCCESS|SUCCEEDED|PASSED|OK|READY|CONNECTED)\b/g;
const INFO_RE = /\b(INFO|NOTICE|DEBUG)\b/g;

// Fast pre-check so normal interactive typing / prompts incur near-zero overhead
const QUICK_CHECK_RE =
  /\b(?:FATAL|CRITICAL|ERROR|ERR|FAIL|FAILED|FAILURE|PANIC|EXCEPTION|TRACEBACK|WARNING|WARN|DEPRECATED|SUCCESS|SUCCEEDED|PASSED|OK|READY|CONNECTED|INFO|NOTICE|DEBUG)\b/;

const decoder = new TextDecoder("utf-8", { fatal: false });

export function highlightLogOutputChunk(bytes: Uint8Array, isAltScreen: boolean): Uint8Array | string {
  // Never alter full-screen interactive apps (vim/nano/htop/less) or tiny keystroke echoes
  if (isAltScreen || bytes.byteLength < 4 || bytes.byteLength > 65536) {
    return bytes;
  }

  const text = decoder.decode(bytes);
  // Skip if chunk contains replacement char (split multi-byte UTF-8 boundary) or no keywords
  if (text.includes("\uFFFD") || !QUICK_CHECK_RE.test(text)) {
    return bytes;
  }

  // Skip cursor-positioning full-screen redraws (CSI H / CSI J / CSI K heavy output)
  if (/\x1b\[\d+;\d+H/.test(text)) {
    return bytes;
  }

  const parts = text.split(ANSI_SPLIT_RE);
  let activeColor = false;
  let changed = false;

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (!part) continue;

    if (part.charCodeAt(0) === 0x1b) {
      // Track basic SGR color state so we don't override server's own intentional coloring
      if (part.startsWith("\x1b[") && part.endsWith("m")) {
        const codes = part.slice(2, -1);
        if (codes === "" || codes === "0" || codes === "39") {
          activeColor = false;
        } else if (/(?:^|;)(?:3[0-7]|9[0-7]|38)(?:;|$)/.test(codes)) {
          activeColor = true;
        }
      }
      continue;
    }

    if (activeColor || !QUICK_CHECK_RE.test(part)) continue;

    const highlighted = part
      .replace(ERROR_RE, "\x1b[1;31m$1\x1b[0m")
      .replace(WARN_RE, "\x1b[1;33m$1\x1b[0m")
      .replace(SUCCESS_RE, "\x1b[1;32m$1\x1b[0m")
      .replace(INFO_RE, "\x1b[36m$1\x1b[0m");

    if (highlighted !== part) {
      parts[i] = highlighted;
      changed = true;
    }
  }

  return changed ? parts.join("") : bytes;
}

export function shellQuotePath(path: string): string {
  if (!path) return "";
  if (/^[A-Za-z0-9_./:-]+$/.test(path)) return path;
  return `'${path.replace(/'/g, "'\\''")}'`;
}
