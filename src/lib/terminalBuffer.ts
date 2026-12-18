import { api, decodeBase64ToBytes } from "./tauri";
import {
  clearTerminalBufferCore,
  getTerminalSize,
  pushTerminalOutputBytes,
  recordTerminalSize,
  resetTerminalBufferOutputCore,
  subscribeTerminalOutputCore,
  type OutputSubscriber,
} from "./terminalBufferCore";
import { clearTerminalLog, feedTerminalLog } from "./terminalLogger";

export { getTerminalSize, pushTerminalOutputBytes, recordTerminalSize };

let globalListenerStarted = false;

export function ensureGlobalTerminalOutputListener(): void {
  if (globalListenerStarted) return;
  globalListenerStarted = true;
  void api.onTerminalOutput((ev) => {
    const bytes = decodeBase64ToBytes(ev.dataBase64);
    pushTerminalOutputBytes(ev.connectionId, bytes);
    feedTerminalLog(ev.connectionId, bytes);
  });
}

export function subscribeTerminalOutput(
  connectionId: string,
  subscriber: OutputSubscriber
): () => void {
  ensureGlobalTerminalOutputListener();
  return subscribeTerminalOutputCore(connectionId, subscriber);
}

export function resetTerminalBufferOutput(connectionId: string): void {
  resetTerminalBufferOutputCore(connectionId);
  clearTerminalLog(connectionId);
}

export function clearTerminalBuffer(connectionId: string): void {
  clearTerminalBufferCore(connectionId);
  clearTerminalLog(connectionId);
}
