import test from "node:test";
import assert from "node:assert/strict";
import { buildQuickDbConnection, parseDbConnectionUri } from "../src/lib/dbEngines.ts";
import { classifyDbTlsError, getTlsRecoveryPolicy } from "../src/lib/dbTls.ts";

test("parseDbConnectionUri honors explicit sslMode and useSSL=false query params", () => {
  const disabled = parseDbConnectionUri("mysql://root:pass@127.0.0.1:3306/app?useSSL=false");
  assert.equal(disabled?.sslMode, "disabled");
  assert.equal(disabled?.useTls, false);

  const preferred = parseDbConnectionUri("mysql://root:pass@127.0.0.1:3306/app?ssl-mode=PREFERRED");
  assert.equal(preferred?.sslMode, "preferred");
  assert.equal(preferred?.useTls, true);

  const pgVerify = parseDbConnectionUri("postgres://pg:secret@db.internal:5432/prod?sslmode=verify-full");
  assert.equal(pgVerify?.sslMode, "verify_identity");
  assert.equal(pgVerify?.useTls, true);

  const plain = parseDbConnectionUri("mysql://root:pass@127.0.0.1:3306/app");
  assert.equal(plain?.sslMode, undefined);
  assert.equal(plain?.useTls, undefined);
});

test("buildQuickDbConnection defaults to disabled and lets URI override sticky TLS mode", () => {
  const def = buildQuickDbConnection("root@127.0.0.1:3306/app", "mysql");
  assert.equal(def.connection.sslMode, "disabled");
  assert.equal(def.connection.useTls, false);

  const overridden = buildQuickDbConnection(
    "mysql://root:pass@127.0.0.1:3306/app?sslMode=DISABLED",
    "mysql",
    { sslMode: "required" }
  );
  assert.equal(overridden.connection.sslMode, "disabled");
  assert.equal(overridden.connection.useTls, false);

  const pref = buildQuickDbConnection("root@127.0.0.1:3306/app", "mysql", {
    sslMode: "preferred",
  });
  assert.equal(pref.connection.sslMode, "preferred");
  assert.equal(pref.connection.useTls, true);
});

test("classifyDbTlsError distinguishes server unsupported, cert invalid, incompatible, and handshake failures", () => {
  assert.equal(
    classifyDbTlsError("[tls:server_unsupported] MySQL connection failed: server does not support TLS"),
    "server_unsupported"
  );
  assert.equal(
    classifyDbTlsError("[tls:certificate_invalid] PostgreSQL TLS certificate verification failed: UnknownIssuer"),
    "certificate_invalid"
  );
  assert.equal(
    classifyDbTlsError("invalid peer certificate: NotValidForName"),
    "certificate_invalid"
  );
  assert.equal(
    classifyDbTlsError("[tls:handshake_incompatible] received fatal alert: ProtocolVersion"),
    "handshake_incompatible"
  );
  assert.equal(
    classifyDbTlsError("[tls:handshake_failed] unexpected EOF during TLS handshake"),
    "handshake_failed"
  );
  assert.equal(classifyDbTlsError("Access denied for user 'root'@'localhost'"), "not_tls");
});

test("getTlsRecoveryPolicy blocks plaintext downgrade on certificate errors and separates temp vs permanent", () => {
  const certSaved = getTlsRecoveryPolicy("certificate_invalid", true, true);
  assert.equal(certSaved.allowTemporaryPlaintext, false);
  assert.equal(certSaved.allowPermanentDisable, false);
  assert.equal(certSaved.allowTemporaryRelaxedTls, true);

  const unsupportedSaved = getTlsRecoveryPolicy("server_unsupported", true, true);
  assert.equal(unsupportedSaved.allowTemporaryPlaintext, true);
  assert.equal(unsupportedSaved.allowPermanentDisable, true);
  assert.equal(unsupportedSaved.allowTemporaryRelaxedTls, false);

  const unsupportedQuick = getTlsRecoveryPolicy("server_unsupported", false, true);
  assert.equal(unsupportedQuick.allowTemporaryPlaintext, true);
  assert.equal(unsupportedQuick.allowPermanentDisable, false);

  const handshakeSaved = getTlsRecoveryPolicy("handshake_failed", true, true);
  assert.equal(handshakeSaved.allowTemporaryPlaintext, false);
  assert.equal(handshakeSaved.allowPermanentDisable, false);
  assert.equal(handshakeSaved.allowTemporaryRelaxedTls, false);
});
