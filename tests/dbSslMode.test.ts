import test from "node:test";
import assert from "node:assert/strict";
import { buildQuickDbConnection, parseDbConnectionUri } from "../src/lib/dbEngines.ts";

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
