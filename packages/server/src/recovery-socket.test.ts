import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { openRecoverySocket } from "./recovery-socket.js";
import { Store } from "./store.js";

function post(socketPath: string, route: string, payload: object): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const request = http.request({ socketPath, agent: false, method: "POST", path: route, headers: { "Content-Type": "application/json" } }, res => {
      res.setEncoding("utf8");
      let raw = "";
      res.on("data", chunk => { raw += chunk; });
      res.on("end", () => resolve({ status: res.statusCode!, body: JSON.parse(raw) }));
    });
    request.on("error", reject);
    request.end(JSON.stringify(payload));
  });
}

test("private socket delivers an encrypted replacement only for admitted recovery", { skip: process.platform === "win32" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-"));
  const store = new Store(dir);
  const user = store.createUser("fixture", "free", 0);
  const socket = path.join(dir, "r.sock");
  const grant = "rec_" + "b".repeat(64);
  let operation: string | undefined;
  let complete = false;
  const commerce = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    let result: string | undefined;
    if (req.url === "/v1/recovery/redeem" && body.token === grant && !operation) {
      operation = body.operation_id;
      result = "pending";
    } else if (req.url === "/v1/recovery/complete" && body.operation_id === operation) {
      complete = true;
      result = "completed";
    } else if (req.url === "/v1/recovery/reconcile" && body.operation_id === operation && complete) {
      result = "completed";
    }
    res.writeHead(result ? 200 : 409, { "Content-Type": "application/json" });
    res.end(JSON.stringify(result ? { status: result } : { error: "recovery-not-admitted" }));
  });
  let app: Awaited<ReturnType<typeof openRecoverySocket>> | undefined;
  try {
    await new Promise<void>(resolve => { commerce.listen(0, "127.0.0.1", resolve); });
    const address = commerce.address();
    assert.ok(address && typeof address !== "string");
    app = await openRecoverySocket({ origin: "http://127.0.0.1:" + address.port, socket,
      serviceId: "fixture", issuer: "fixture", secret: Buffer.alloc(32, 1) }, store, true);
    assert.equal(fs.statSync(socket).mode & 0o777, 0o660);
    assert.equal((await post(socket, "/prove", { credential: "wrong" })).status, 403);
    const ownership = await post(socket, "/prove", { credential: user.apiKey });
    assert.equal(ownership.status, 200);
    assert.match(String(ownership.body.account), /^publy_account_[0-9a-f]{64}$/);
    const account = ownership.body.account;
    assert.equal(store.resolveHostedSubject(user.id), account);
    const keys = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    const payload = {
      account,
      grant,
      operation: "op_" + "c".repeat(64),
      recipient: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
    };
    assert.equal((await post(socket, "/deliver", { ...payload, recipient: "a".repeat(392) })).status, 400);
    assert.equal(operation, undefined);
    const delivered = await post(socket, "/deliver", payload);
    assert.equal(delivered.status, 200);
    assert.deepEqual(Object.keys(delivered.body), ["ciphertext"]);
    const nextKey = crypto.privateDecrypt({
      key: keys.privateKey,
      padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: "sha256",
      oaepLabel: Buffer.from("publy-key-delivery-v1:" + account + ":" + payload.operation),
    }, Buffer.from(String(delivered.body.ciphertext), "base64url")).toString();
    assert.equal(store.findUserByKey(nextKey)?.id, user.id);
    assert.equal(store.findUserByKey(user.apiKey), null);
    assert.equal((await post(socket, "/deliver", payload)).status, 409);
    assert.equal(store.findUserByKey(nextKey)?.id, user.id);
  } finally {
    await app?.close();
    commerce.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("trusted hosted enrollment is durable, keyless, and isolated per customer", { skip: process.platform === "win32" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-"));
  let store = new Store(dir);
  const socket = path.join(dir, "r.sock");
  const config = { origin: "http://127.0.0.1:1", serviceId: "fixture", issuer: "fixture", secret: Buffer.alloc(32), socket };
  const status = async (user: { id: string }) => ({ status: "purchase-required", purchaseUrl: "https://example.test/" + user.id });
  let app = await openRecoverySocket(config, store, true, status);
  try {
    const alice = "cus_" + "a".repeat(64);
    const bob = "cus_" + "b".repeat(64);
    assert.equal((await post(socket, "/enroll", { customer: alice, email: "owner@example.test" })).status, 400);
    const first = await post(socket, "/enroll", { customer: alice });
    assert.equal(first.status, 200);
    assert.deepEqual(Object.keys(first.body), ["account"]);
    assert.match(String(first.body.account), /^publy_account_[0-9a-f]{64}$/);
    assert.deepEqual(await post(socket, "/enroll", { customer: alice }), first);
    assert.notDeepEqual((await post(socket, "/enroll", { customer: bob })).body, first.body);
    const checkout = await post(socket, "/hosted-status", first.body);
    assert.equal(checkout.status, 200);
    assert.equal(checkout.body.purchaseUrl, "https://example.test/" + store.findRecoveryUserId(String(first.body.account)));
    await app.close();
    store.close();
    store = new Store(dir);
    app = await openRecoverySocket(config, store, true, status);
    assert.deepEqual(await post(socket, "/enroll", { customer: alice }), first);
    assert.equal(store.listUsers().length, 2);
  } finally {
    await app.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
