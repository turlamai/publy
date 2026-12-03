import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const runner = fileURLToPath(new URL("../racket/server/credential-interop-fixture.rkt", import.meta.url));
const key = randomBytes(32);
const keyHex = key.toString("hex");

function invoke(operation, value, fixtureKey = keyHex) {
  return spawnSync("racket", [runner], {
    input: JSON.stringify({ operation, value, key: fixtureKey }),
    encoding: "utf8", timeout: 30000, windowsHide: true,
  });
}
function racket(operation, value) {
  const result = invoke(operation, value);
  assert.equal(result.error, undefined, "fixture process must start");
  assert.equal(result.status, 0, "fixture must succeed");
  return JSON.parse(result.stdout).value;
}
// Mirrors Store.encryptSecret and Store.decryptSecret; no real credentials.
function nodeEncrypt(value) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return ["enc1", iv.toString("hex"), cipher.getAuthTag().toString("hex"), ct.toString("hex")].join(":");
}
function nodeDecrypt(envelope) {
  const [prefix, iv, tag, ct] = envelope.split(":");
  assert.equal(prefix, "enc1");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "hex"));
  decipher.setAuthTag(Buffer.from(tag, "hex"));
  return Buffer.concat([decipher.update(Buffer.from(ct, "hex")), decipher.final()]).toString("utf8");
}
for (const value of ["", "fixture-only", "微信凭据🔐", "line1\nline2"]) {
  assert.equal(racket("decrypt", nodeEncrypt(value)), value);
  assert.equal(nodeDecrypt(racket("encrypt", value)), value);
}
const envelope = nodeEncrypt("fixture-only");
const parts = envelope.split(":");
parts[2] = (parts[2][0] === "0" ? "1" : "0") + parts[2].slice(1);
for (const [value, badKey] of [[parts.join(":"), keyHex], [envelope, randomBytes(32).toString("hex")], ["plaintext", keyHex]]) {
  const result = invoke("decrypt", value, badKey);
  assert.equal(result.error, undefined, "fixture process must start");
  assert.equal(result.status, 1, "invalid input must fail closed");
  assert.equal(result.stdout, "", "no plaintext may be emitted on failure");
}
console.log("Node/Racket credential interoperability passed: 8 roundtrips, 3 rejection cases.");
