import { api, decodeBase64ToBytes } from "./tauri";
import { clearTerminalLog, feedTerminalLog } from "./terminalLogger";

type OutputSubscriber = (bytes: Uint8Array) => void;

const MAX_BUFFER_BYTES = 512 * 1024; // 512 KB ring buffer per connection

interface ConnectionBuffer {
  chunks: Uint8Array[];
  totalBytes: number;
  subscribers: Set<OutputSubscriber>;
}

const buffers = new Map<string, ConnectionBuffer>();
const measuredSizes = new Map<string, { cols: number; rows: number }>();
let globalListenerStarted = false;

export function recordTerminalSize(connectionId: string, cols: number, rows: number): void {
  if (cols > 0 && rows > 0) {
    measuredSizes.set(connectionId, { cols, rows });
  }
}

export function getTerminalSize(connectionId: string): { cols: number; rows: number } | null {
  return measuredSizes.get(connectionId) ?? null;
}

function getOrCreate(connectionId: string): ConnectionBuffer {
  let entry = buffers.get(connectionId);
  if (!entry) {
    entry = { chunks: [], totalBytes: 0, subscribers: new Set() };
    buffers.set(connectionId, entry);
  }
  return entry;
}

export function ensureGlobalTerminalOutputListener(): void {
  if (globalListenerStarted) return;
  globalListenerStarted = true;
  void api.onTerminalOutput((ev) => {
    const bytes = decodeBase64ToBytes(ev.dataBase64);
    const entry = getOrCreate(ev.connectionId);
    entry.chunks.push(bytes);
    entry.totalBytes += bytes.length;
    while (entry.totalBytes > MAX_BUFFER_BYTES && entry.chunks.length > 1) {
      const removed = entry.chunks.shift();
      if (removed) entry.totalBytes -= removed.length;
    }
    entry.subscribers.forEach((cb) => cb(bytes));
    feedTerminalLog(ev.connectionId, bytes);
  });
}

export function subscribeTerminalOutput(
  connectionId: string,
  subscriber: OutputSubscriber
): () => void {
  ensureGlobalTerminalOutputListener();
  const entry = getOrCreate(connectionId);
  // Replay buffered output immediately when re-mounting a live terminal (e.g. drag-to-split)
  for (const chunk of entry.chunks) {
    subscriber(chunk);
  }
  entry.subscribers.add(subscriber);
  return () => {
    entry.subscribers.delete(subscriber);
  };
}

export function clearTerminalBuffer(connectionId: string): void {
  buffers.delete(connectionId);
  measuredSizes.delete(connectionId);
  clearTerminalLog(connectionId);
}
