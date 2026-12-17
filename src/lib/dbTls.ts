import type { DbSslMode, DbTlsErrorKind, DbTlsInfo } from "../types";

export function classifyDbTlsError(errorMessage: string | null | undefined): DbTlsErrorKind {
  if (!errorMessage) return "not_tls";
  const lower = errorMessage.toLowerCase();

  // Prefer structured tag emitted by Rust backend
  if (lower.includes("[tls:server_unsupported]")) return "server_unsupported";
  if (lower.includes("[tls:certificate_invalid]")) return "certificate_invalid";
  if (lower.includes("[tls:handshake_incompatible]")) return "handshake_incompatible";
  if (lower.includes("[tls:handshake_failed]")) return "handshake_failed";

  // Fallback heuristics for non-SQL drivers (Redis / MongoDB / ClickHouse / ES)
  if (
    lower.includes("server does not support tls") ||
    lower.includes("server does not support ssl") ||
    lower.includes("does not support ssl") ||
    lower.includes("does not support tls") ||
    lower.includes("ssl is not supported") ||
    lower.includes("tls is not supported") ||
    lower.includes("server refused tls")
  ) {
    return "server_unsupported";
  }

  if (
    lower.includes("invalid peer certificate") ||
    lower.includes("unknown issuer") ||
    lower.includes("unknownissuer") ||
    lower.includes("certificate") ||
    lower.includes("not valid for name") ||
    lower.includes("notvalidforname") ||
    lower.includes("hostname") ||
    lower.includes("self signed") ||
    lower.includes("self-signed") ||
    lower.includes("unknown ca") ||
    lower.includes("unknownca") ||
    lower.includes("untrusted") ||
    lower.includes("x509") ||
    lower.includes("webpki") ||
    lower.includes("verify failed")
  ) {
    return "certificate_invalid";
  }

  if (
    lower.includes("unsupported protocol") ||
    lower.includes("protocol version") ||
    lower.includes("protocolversion") ||
    lower.includes("no cipher") ||
    lower.includes("cipher") ||
    lower.includes("inappropriate fallback") ||
    lower.includes("inappropriatefallback") ||
    lower.includes("insufficient security") ||
    lower.includes("insufficientsecurity")
  ) {
    return "handshake_incompatible";
  }

  if (lower.includes("tls") || lower.includes("ssl") || lower.includes("handshake")) {
    return "handshake_failed";
  }

  return "not_tls";
}

export interface TlsRecoveryPolicy {
  errorKind: DbTlsErrorKind;
  allowTemporaryPlaintext: boolean;
  allowPermanentDisable: boolean;
  allowTemporaryRelaxedTls: boolean;
}

/**
 * Determine safe recovery actions based on the exact TLS failure kind.
 * - Certificate errors NEVER offer plaintext downgrade; instead offer one-time
 *   encrypted Required mode (skipping CA/hostname verification) or editing settings.
 * - Server-unsupported / legacy protocol errors offer a clear separation between
 *   one-time temporary plaintext retry and explicit permanent config update.
 * - Generic handshake errors do not suggest blind plaintext fallback.
 */
export function getTlsRecoveryPolicy(
  errorKind: DbTlsErrorKind,
  isSavedConnection: boolean,
  isSqlEngine: boolean
): TlsRecoveryPolicy {
  switch (errorKind) {
    case "server_unsupported":
    case "handshake_incompatible":
      return {
        errorKind,
        allowTemporaryPlaintext: true,
        allowPermanentDisable: isSavedConnection,
        allowTemporaryRelaxedTls: false,
      };
    case "certificate_invalid":
      return {
        errorKind,
        allowTemporaryPlaintext: false,
        allowPermanentDisable: false,
        allowTemporaryRelaxedTls: isSqlEngine,
      };
    case "handshake_failed":
    case "not_tls":
      return {
        errorKind,
        allowTemporaryPlaintext: false,
        allowPermanentDisable: false,
        allowTemporaryRelaxedTls: false,
      };
  }
}

export function formatSslModeShort(mode: DbSslMode): string {
  switch (mode) {
    case "disabled":
      return "Disabled";
    case "preferred":
      return "Preferred";
    case "required":
      return "Required";
    case "verify_ca":
      return "Verify CA";
    case "verify_identity":
      return "Verify Identity";
  }
}

export function getTlsStatusTone(info: DbTlsInfo | null | undefined): "success" | "warning" | "muted" {
  if (!info) return "muted";
  switch (info.state) {
    case "encrypted":
      return "success";
    case "downgraded_plaintext":
    case "temporary_override":
      return "warning";
    case "plaintext":
    case "unknown":
    case "not_applicable":
      return "muted";
  }
}
