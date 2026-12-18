export interface ParsedQuickSshTarget {
  host: string;
  port: number;
  /** `null` when user omitted `user@` so backend OS default user can be resolved authoritatively. */
  username: string | null;
}

/**
 * Wrap raw IPv6 literals in `[...]` when embedding in `host:port` / `user@[ipv6]:port` targets.
 */
export function formatSshHostForTarget(host: string): string {
  const trimmed = host.trim();
  if (!trimmed) return "";
  if (trimmed.includes(":") && !(trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    return `[${trimmed}]`;
  }
  return trimmed;
}

export function formatQuickSshTarget(
  username: string | null | undefined,
  host: string,
  port: number
): string {
  const formattedHost = formatSshHostForTarget(host);
  const safePort = Number.isFinite(port) && port >= 1 && port <= 65535 ? Math.trunc(port) : 22;
  const u = username?.trim();
  return u ? `${u}@${formattedHost}:${safePort}` : `${formattedHost}:${safePort}`;
}

export function formatQuickSshTitle(
  username: string | null | undefined,
  host: string,
  port: number
): string {
  return formatQuickSshTarget(username, host, port);
}

function parseStrictPort(raw: string): number | null {
  if (!/^\d{1,5}$/.test(raw)) return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) return null;
  return n;
}

/**
 * Parse SSH quick-connect target strings consistently with `src-tauri/src/ssh/config_parser.rs`:
 * - Supports `ssh://` prefix
 * - Preserves omitted username as `null` (NEVER hardcodes `"root"`)
 * - Supports bracketed IPv6 (`[2001:db8::1]`, `[2001:db8::1]:2222`, `alice@[2001:db8::1]`)
 * - Supports bare IPv6 (`2001:db8::1`, `alice@2001:db8::1`) without splitting the last `:1` as port
 * - Supports `user@host:port`, `user@host`, `host:port`, `host`
 */
export function parseQuickSshTarget(input: string): ParsedQuickSshTarget | null {
  let trimmed = input.trim();
  if (!trimmed) return null;
  if (trimmed.toLowerCase().startsWith("ssh://")) {
    trimmed = trimmed.slice(6).trim();
  }
  if (!trimmed) return null;

  let username: string | null = null;
  let hostPort = trimmed;
  const atIdx = trimmed.indexOf("@");
  if (atIdx >= 0) {
    const u = trimmed.slice(0, atIdx).trim();
    if (!u) return null;
    username = u;
    hostPort = trimmed.slice(atIdx + 1).trim();
  }
  if (!hostPort) return null;

  let host: string;
  let port = 22;

  if (hostPort.startsWith("[")) {
    const closeIdx = hostPort.indexOf("]");
    if (closeIdx <= 1) return null;
    host = hostPort.slice(1, closeIdx).trim();
    const after = hostPort.slice(closeIdx + 1).trim();
    if (after.length > 0) {
      if (!after.startsWith(":")) return null;
      const parsedPort = parseStrictPort(after.slice(1));
      if (parsedPort === null) return null;
      port = parsedPort;
    }
  } else {
    const firstColon = hostPort.indexOf(":");
    const lastColon = hostPort.lastIndexOf(":");
    if (firstColon !== -1 && firstColon !== lastColon) {
      // Bare IPv6 address (contains multiple colons without brackets): keep intact with default port 22.
      host = hostPort;
      port = 22;
    } else if (lastColon > 0) {
      const maybePort = parseStrictPort(hostPort.slice(lastColon + 1));
      if (maybePort !== null) {
        host = hostPort.slice(0, lastColon).trim();
        port = maybePort;
      } else {
        return null;
      }
    } else {
      host = hostPort;
      port = 22;
    }
  }

  if (!host) return null;
  return { host, port, username };
}
