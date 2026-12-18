export type OutputSubscriber = (bytes: Uint8Array) => void;

const MAX_BUFFER_BYTES = 512 * 1024; // 512 KB ring buffer per connection

interface ConnectionBuffer {
  chunks: Uint8Array[];
  totalBytes: number;
  subscribers: Set<OutputSubscriber>;
}

const buffers = new Map<string, ConnectionBuffer>();
const measuredSizes = new Map<string, { cols: number; rows: number }>();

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

export function pushTerminalOutputBytes(connectionId: string, bytes: Uint8Array): void {
  const entry = getOrCreate(connectionId);
  entry.chunks.push(bytes);
  entry.totalBytes += bytes.length;
  while (entry.totalBytes > MAX_BUFFER_BYTES && entry.chunks.length > 1) {
    const removed = entry.chunks.shift();
    if (removed) entry.totalBytes -= removed.length;
  }
  entry.subscribers.forEach((cb) => cb(bytes));
}

export function subscribeTerminalOutputCore(
  connectionId: string,
  subscriber: OutputSubscriber
): () => void {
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

/**
 * Reset buffered output chunks (e.g. manual disconnect of a still-mounted pane)
 * while keeping active subscribers and last measured PTY dimensions intact so
 * in-place reconnect on the same connectionId immediately resumes rendering output.
 */
export function resetTerminalBufferOutputCore(connectionId: string): void {
  const entry = buffers.get(connectionId);
  if (!entry) return;
  entry.chunks = [];
  entry.totalBytes = 0;
}

/**
 * Fully dispose buffer state, subscribers, and measured sizes when a pane/tab is closed.
 */
export function clearTerminalBufferCore(connectionId: string): void {
  buffers.delete(connectionId);
  measuredSizes.delete(connectionId);
}
