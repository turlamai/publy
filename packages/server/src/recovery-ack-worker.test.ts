import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Store } from "./store.js";
import { loadServerConfig } from "./index.js";
import { flushRecoveryAcknowledgements, startRecoveryAcknowledgementWorker } from "./recovery-ack-worker.js";

test("recovery acknowledgement survives restart without repeating credential rotation", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "publy-ack-"));
  let store = new Store(dir);
  try {
    const user = store.createUser("ack-fixture", "free", 0);
    const accountId = store.enrollHostedSubject(user.id);
    const operationId = "op_" + "a".repeat(64);
    const applied = store.applyCredentialRecovery(user.id, operationId);
    if (applied.status !== "applied") throw new Error("expected applied");
    assert.deepEqual(store.pendingRecoveryAcknowledgements(), [{ accountId, operationId }]);
    store.close();
    store = new Store(dir);
    const config = { store, origin: "https://commerce.example", issuer: "fixture",
      serviceId: "recovery-fixture", secret: Buffer.alloc(32, 7) };
    assert.deepEqual(await flushRecoveryAcknowledgements({ ...config, transport: async () => "unavailable" }),
      { attempted: 1, confirmed: 0, deferred: 1 });
    assert.equal(store.pendingRecoveryAcknowledgements().length, 1);
    assert.deepEqual(await flushRecoveryAcknowledgements({ ...config, transport: async req => {
      assert.equal(req.action, "complete");
      assert.equal(req.accountId, accountId);
      assert.equal(req.operationId, operationId);
      assert.equal(req.token, undefined);
      return "completed";
    }}), { attempted: 1, confirmed: 1, deferred: 0 });
    assert.deepEqual(store.pendingRecoveryAcknowledgements(), []);
    assert.equal(store.findUserByKey(applied.apiKey)?.id, user.id);
    assert.equal(store.findUserByKey(user.apiKey), null);
    assert.throws(() => startRecoveryAcknowledgementWorker({ ...config, intervalMs: 0 }), /RECOVERY_ACK_INTERVAL/);
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("recovery config is opt-in and rejects unsafe origins, inline secrets and invalid intervals", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "publy-recovery-config-"));
  try {
    const file = path.join(dir, "server.json");
    const secretFile = path.join(dir, "recovery.key");
    fs.writeFileSync(secretFile, Buffer.alloc(32, 7));
    const base = { apiKey: "fixture", accounts: [{ name: "fixture", appId: "fixture", appSecret: "fixture" }] };
    const load = (hostedRecovery?: unknown) => {
      fs.writeFileSync(file, JSON.stringify({ ...base, hostedRecovery }));
      return loadServerConfig(file).hostedRecovery;
    };
    assert.equal(load(), undefined);
    const valid = { origin: "https://commerce.example", serviceId: "recovery", issuer: "fixture", secretFile, intervalMs: 30000 };
    assert.equal(load(valid)?.secret.byteLength, 32);
    assert.equal(load(valid)?.origin, valid.origin);
    for (const origin of ["http://commerce.example", "https://commerce.example/path", "https://user:password@commerce.example", "https://commerce.example/?q=x"])
      assert.throws(() => load({ ...valid, origin }), /hostedRecovery.origin/);
    assert.throws(() => load({ ...valid, secret: "inline" }), /unsupported fields/);
    assert.throws(() => load({ ...valid, intervalMs: 0 }), /intervalMs/);
    assert.throws(() => load({ ...valid, secretFile: "relative.key" }), /absolute/);
    const socket = path.join(dir, "recovery.sock");
    const portalUrl = "https://portal.example/customer";
    assert.equal(load({ ...valid, socket, portalUrl })?.portalUrl, portalUrl);
    assert.throws(() => load({ ...valid, portalUrl }), /requires hostedRecovery.socket/);
    for (const unsafe of [
      "http://portal.example/customer", "https://portal.example/", "https://a:99999/customer",
      "https://user@portal.example/customer", "https://portal.example/customer?key=x",
      "https://portal.example/customer#fragment", "https://portal.example/other/customer",
      "https://portal.example\\foo/customer",
    ]) {
      assert.throws(() => load({ ...valid, socket, portalUrl: unsafe }), /hostedRecovery.portalUrl/);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
