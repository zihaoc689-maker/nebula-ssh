interface LogSession {
  recording: boolean;
  startedAt: string;
  lines: string[];
  partialLine: string;
  /** Independent UTF-8 streaming decoder per recording session so concurrent panes never corrupt each other's multi-byte sequences */
  decoder: TextDecoder;
}

const sessions = new Map<string, LogSession>();

/** Strip ANSI CSI/OSC escape sequences to keep logs human-readable */
export function stripAnsi(text: string): string {
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-Z\\-_]/g, "")
    .replace(/\r/g, "");
}

function nowStamp(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function appendDecodedChunk(s: LogSession, chunk: string): void {
  const clean = stripAnsi(chunk);
  if (!clean) return;
  const combined = s.partialLine + clean;
  const parts = combined.split("\n");
  s.partialLine = parts.pop() ?? "";
  const stamp = nowStamp();
  for (const line of parts) {
    s.lines.push(`[${stamp}] ${line}`);
  }
  // Cap at 50,000 lines to prevent unbounded memory growth
  if (s.lines.length > 50_000) {
    s.lines.splice(1, s.lines.length - 50_000);
  }
}

export function startTerminalRecording(connectionId: string): void {
  const startedAt = nowStamp();
  sessions.set(connectionId, {
    recording: true,
    startedAt,
    lines: [`# Nebula SSH Session Log started at ${startedAt}`],
    partialLine: "",
    decoder: new TextDecoder("utf-8", { fatal: false }),
  });
}

export function stopTerminalRecording(connectionId: string): string {
  const s = sessions.get(connectionId);
  if (!s) return "";
  s.recording = false;
  // Flush any trailing multi-byte sequence still buffered inside this session's streaming decoder
  const tail = s.decoder.decode();
  if (tail) {
    appendDecodedChunk(s, tail);
  }
  if (s.partialLine.trim().length > 0) {
    s.lines.push(`[${nowStamp()}] ${s.partialLine}`);
    s.partialLine = "";
  }
  s.lines.push(`# Session Log ended at ${nowStamp()}`);
  return s.lines.join("\n") + "\n";
}

export function isTerminalRecording(connectionId: string): boolean {
  return sessions.get(connectionId)?.recording ?? false;
}

export function getTerminalLogLineCount(connectionId: string): number {
  return sessions.get(connectionId)?.lines.length ?? 0;
}

export function getTerminalLogContent(connectionId: string): string {
  const s = sessions.get(connectionId);
  if (!s) return "";
  const lines = [...s.lines];
  if (s.partialLine.length > 0) {
    lines.push(`[${nowStamp()}] ${s.partialLine}`);
  }
  return lines.join("\n") + "\n";
}

export function feedTerminalLog(connectionId: string, bytes: Uint8Array): void {
  const s = sessions.get(connectionId);
  if (!s || !s.recording) return;
  const decoded = s.decoder.decode(bytes, { stream: true });
  if (!decoded) return;
  appendDecodedChunk(s, decoded);
}

export function clearTerminalLog(connectionId: string): void {
  sessions.delete(connectionId);
}
