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

test("parseDbConnectionUri and buildQuickDbConnection preserve explicit port 80 and 443 across engines", () => {
  const pg80 = parseDbConnectionUri("postgres://pg:secret@db.internal:80/prod");
  assert.equal(pg80?.engine, "postgres");
  assert.equal(pg80?.host, "db.internal");
  assert.equal(pg80?.port, 80);

  const mysql80 = parseDbConnectionUri("mysql://root:pass@127.0.0.1:80/app");
  assert.equal(mysql80?.port, 80);

  const esHttp80 = parseDbConnectionUri("http://es.internal:80");
  assert.equal(esHttp80?.engine, "elasticsearch");
  assert.equal(esHttp80?.port, 80);

  const esHttps443 = parseDbConnectionUri("https://es.internal:443");
  assert.equal(esHttps443?.engine, "elasticsearch");
  assert.equal(esHttps443?.port, 443);
  assert.equal(esHttps443?.useTls, true);

  const ipv6Port80 = parseDbConnectionUri("postgres://pg@[::1]:80/app");
  assert.equal(ipv6Port80?.host, "::1");
  assert.equal(ipv6Port80?.port, 80);

  // Omitted ports still fall back to engine defaults
  assert.equal(parseDbConnectionUri("postgres://pg@db.internal/prod")?.port, 5432);
  assert.equal(parseDbConnectionUri("mysql://root@db.internal/app")?.port, 3306);
  assert.equal(parseDbConnectionUri("es://es.internal")?.port, 9200);

  // Shorthand quick connect also preserves explicit :80
  const quickPg80 = buildQuickDbConnection("pg@db.internal:80/prod", "postgres");
  assert.equal(quickPg80.connection.port, 80);
});

test("parseDbConnectionUri and buildQuickDbConnection preserve MongoDB SRV scheme, options, and sanitize credentials", () => {
  const rawSrv = "mongodb+srv://cluster.example.net/shop?retryWrites=true&w=majority";
  const parsed = parseDbConnectionUri(rawSrv);
  assert.equal(parsed?.engine, "mongodb");
  assert.equal(parsed?.host, "cluster.example.net");
  assert.equal(parsed?.database, "shop");
  assert.equal(parsed?.useTls, true);
  assert.equal(parsed?.sslMode, "required");
  assert.equal(parsed?.connectionUri, rawSrv);

  const quick = buildQuickDbConnection(rawSrv, "mongodb", { sslMode: "disabled" });
  assert.equal(quick.connection.engine, "mongodb");
  assert.equal(quick.connection.host, "cluster.example.net");
  assert.equal(quick.connection.database, "shop");
  assert.equal(quick.connection.useTls, true);
  assert.equal(quick.connection.sslMode, "required");
  assert.equal(quick.connection.connectionUri, rawSrv);

  // Credentials in URI are extracted to username/password and stripped from stored connectionUri
  const withAuth = buildQuickDbConnection(
    "mongodb+srv://alice:s3cr3t@cluster.example.net/shop?retryWrites=true&authSource=admin",
    "mongodb"
  );
  assert.equal(withAuth.connection.username, "alice");
  assert.equal(withAuth.password, "s3cr3t");
  assert.equal(withAuth.connection.authSource, "admin");
  assert.equal(
    withAuth.connection.connectionUri,
    "mongodb+srv://cluster.example.net/shop?retryWrites=true&authSource=admin"
  );
  assert.ok(!withAuth.connection.connectionUri?.includes("s3cr3t"));

  // Explicit tls=false in mongodb+srv URI is respected
  const srvNoTls = buildQuickDbConnection(
    "mongodb+srv://cluster.example.net/shop?tls=false&retryWrites=true",
    "mongodb"
  );
  assert.equal(srvNoTls.connection.useTls, false);
  assert.equal(srvNoTls.connection.sslMode, "disabled");
});
