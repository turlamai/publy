import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Store } from "./store.js";
import { executeCredentialRecovery } from "./credential-recovery.js";
import type { requestCredentialRecovery } from "./commerce-recovery-request.js";

test("recovery orchestration reconciles lost admission and completion responses", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "publy-recovery-flow-"));
  let store = new Store(dir);
  try {
    const user = store.createUser("fixture", "free", 0);
    const accountId = store.enrollHostedSubject(user.id);
    let remote: "issued" | "pending" | "completed" = "issued";
    const actions: string[] = [];
    const transport: typeof requestCredentialRecovery = async request => {
      assert.equal(request.accountId, accountId);
      actions.push(request.action);
      if (request.action === "redeem") {
        if (remote === "issued") { remote = "pending"; return "unavailable"; }
        return "not-admitted";
      }
      if (request.action === "reconcile") return remote === "issued" ? "not-admitted" : remote;
      remote = "completed";
      return "unavailable";
    };
    const config = { userId: user.id, origin: "https://commerce.example",
      serviceId: "fixture", secret: Buffer.alloc(32, 7), issuer: "fixture",
      operationId: "op_" + "a".repeat(64), token: "rec_" + "b".repeat(64), transport };
    const first = await executeCredentialRecovery({ ...config, store });
    assert.equal(first.status, "applied");
    if (first.status !== "applied") throw new Error("expected applied");
    assert.equal(first.acknowledged, false);
    assert.equal(store.findUserByKey(user.apiKey), null);
    assert.deepEqual(actions, ["redeem", "reconcile", "complete"]);
    store.close();
    store = new Store(dir);
    assert.deepEqual(await executeCredentialRecovery({ ...config, store }), {
      status: "already-applied", acknowledged: true,
    });
    assert.equal(store.findUserByKey(first.apiKey)?.id, user.id);
    assert.deepEqual(actions, ["redeem", "reconcile", "complete", "redeem", "reconcile"]);
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("remote rejection or completed operation missing locally never rotates credentials", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "publy-recovery-denied-"));
  const store = new Store(dir);
  try {
    const user = store.createUser("fixture", "free", 0);
    const config = { store, userId: user.id, origin: "https://commerce.example",
      serviceId: "fixture", secret: Buffer.alloc(32, 7), issuer: "fixture",
      operationId: "op_" + "a".repeat(64), token: "rec_" + "b".repeat(64) };
    let calls = 0;
    const deny: typeof requestCredentialRecovery = async () => { calls++; return "not-admitted"; };
    assert.deepEqual(await executeCredentialRecovery({ ...config, transport: deny }), { status: "not-admitted" });
    assert.equal(calls, 0, "unenrolled account must not reach Commerce");
    store.enrollHostedSubject(user.id);
    assert.deepEqual(await executeCredentialRecovery({ ...config, transport: deny }), { status: "not-admitted" });
    assert.deepEqual(await executeCredentialRecovery({ ...config, transport: async () => "unavailable" }), { status: "unavailable" });
    assert.deepEqual(await executeCredentialRecovery({ ...config, transport: async request =>
      request.action === "reconcile" ? "completed" : "not-admitted" }), { status: "local-failure" });
    assert.equal(store.findUserByKey(user.apiKey)?.id, user.id);
    assert.equal(store.hasCredentialRecovery(user.id, config.operationId), false);
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("ambiguous admission remains retryable when reconciliation races a delayed commit", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "publy-delayed-recovery-"));
  const store = new Store(dir);
  try {
    const user = store.createUser("delayed", "free", 0);
    store.enrollHostedSubject(user.id);
    const operationId = "op_" + "c".repeat(64);
    const config = { store, userId: user.id, origin: "https://commerce.example",
      serviceId: "fixture", secret: Buffer.alloc(32, 7), issuer: "fixture",
      operationId, token: "rec_" + "d".repeat(64) };
    const actions: string[] = [];
    const transport: typeof requestCredentialRecovery = async request => {
      assert.equal(request.operationId, operationId);
      actions.push(request.action);
      if (request.action === "redeem") throw new Error("connection reset");
      return "not-admitted";
    };
    assert.deepEqual(await executeCredentialRecovery({ ...config, transport }), { status: "unavailable" });
    assert.deepEqual(actions, ["redeem", "reconcile"]);
    assert.equal(store.findUserByKey(user.apiKey)?.id, user.id);
    assert.equal(store.hasCredentialRecovery(user.id, operationId), false);
    const result = await executeCredentialRecovery({ ...config, transport: async request => {
      assert.equal(request.operationId, operationId);
      if (request.action === "redeem") return "not-admitted";
      if (request.action === "reconcile") return "pending";
      return "completed";
    }});
    assert.equal(result.status, "applied");
    if (result.status !== "applied") throw new Error("expected applied");
    assert.equal(result.acknowledged, true);
    assert.equal(store.findUserByKey(user.apiKey), null);
    assert.equal(store.findUserByKey(result.apiKey)?.id, user.id);
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
