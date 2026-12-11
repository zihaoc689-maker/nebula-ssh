interface LogSession {
  recording: boolean;
  startedAt: string;
  lines: string[];
  partialLine: string;
}

const sessions = new Map<string, LogSession>();
const decoder = new TextDecoder("utf-8", { fatal: false });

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

export function startTerminalRecording(connectionId: string): void {
  sessions.set(connectionId, {
    recording: true,
    startedAt: nowStamp(),
    lines: [`# Nebula SSH Session Log started at ${nowStamp()}`],
    partialLine: "",
  });
}

export function stopTerminalRecording(connectionId: string): string {
  const s = sessions.get(connectionId);
  if (!s) return "";
  s.recording = false;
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
  const clean = stripAnsi(decoder.decode(bytes, { stream: true }));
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

export function clearTerminalLog(connectionId: string): void {
  sessions.delete(connectionId);
}
