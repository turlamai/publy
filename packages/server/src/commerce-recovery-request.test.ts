import { test } from "node:test";
import assert from "node:assert/strict";
import { requestCredentialRecovery } from "./commerce-recovery-request.js";
import { signRecoveryRequest } from "./commerce-proof-request.js";

const config = {
  origin: "https://commerce.example", serviceId: "publy-recovery",
  secret: Buffer.alloc(32, 7), issuer: "fixture-issuer",
  accountId: "publy_account_fixture", operationId: "op_" + "a".repeat(64),
};
const token = "rec_" + "b".repeat(64);

test("recovery transport signs exact bytes and uses a fresh nonce per request", async () => {
  const nonces = new Set<string>();
  for (const action of ["redeem", "reconcile", "complete"] as const) {
    const fetcher: typeof fetch = async (url, init) => {
      assert.equal(String(url), config.origin + "/v1/recovery/" + action);
      assert.equal(init?.redirect, "error");
      assert.equal(init?.method, "POST");
      const headers = new Headers(init?.headers);
      const body = Buffer.from(init?.body as Uint8Array);
      const nonce = headers.get("x-commerce-nonce")!;
      assert.ok(!nonces.has(nonce));
      nonces.add(nonce);
      assert.equal(headers.get("x-commerce-mac"), signRecoveryRequest(action, {
        ...config, nonce, timestamp: Number(headers.get("x-commerce-timestamp")), body,
      }));
      assert.deepEqual(JSON.parse(body.toString()), {
        product_id: "publy", account_id: config.accountId, operation_id: config.operationId,
        ...(action === "complete" ? {} : { token }),
      });
      return new Response(JSON.stringify({ status: action === "complete" ? "completed" : "pending" }));
    };
    const result = await requestCredentialRecovery(action === "complete"
      ? { ...config, action, fetcher }
      : { ...config, action, token, fetcher });
    assert.equal(result, action === "complete" ? "completed" : "pending");
  }
  assert.equal(nonces.size, 3);
});

test("recovery client rejects insecure configuration without a network request", async () => {
  const fetcher: typeof fetch = async () => { throw new Error("unexpected network request"); };
  let calls = 0;
  const counted: typeof fetch = async (...args) => { calls++; return fetcher(...args); };
  const input = { ...config, action: "redeem" as const, token, fetcher: counted };
  for (const origin of ["http://remote.example", "https://user:pass@commerce.example",
    "https://commerce.example/path", "https://commerce.example/?token=bad", "https://commerce.example/#bad"]) {
    assert.equal(await requestCredentialRecovery({ ...input, origin }), "unavailable");
  }
  assert.equal(await requestCredentialRecovery({ ...input, token: "invalid" }), "unavailable");
  assert.equal(await requestCredentialRecovery({ ...input, operationId: "invalid" }), "unavailable");
  assert.equal(await requestCredentialRecovery({ ...input, secret: Buffer.alloc(31) }), "unavailable");
  assert.equal(calls, 0);
});

test("recovery transport distinguishes rejection from ambiguous failures", async () => {
  const input = { ...config, action: "redeem" as const, token };
  const reply = (status: number, body: string) => requestCredentialRecovery({
    ...input, fetcher: async () => new Response(body, { status }),
  });
  assert.equal(await reply(409, '{"error":"recovery-not-admitted"}'), "not-admitted");
  assert.equal(await reply(503, '{"error":"recovery-unavailable"}'), "unavailable");
  assert.equal(await reply(401, '{"error":"unauthenticated"}'), "unavailable");
  assert.equal(await reply(200, '{"status":"completed"}'), "unavailable");
  assert.equal(await reply(200, '{"status":"pending","unexpected":true}'), "unavailable");
  assert.equal(await reply(200, "invalid-json"), "unavailable");
  assert.equal(await reply(200, "x".repeat(4097)), "unavailable");
  assert.equal(await requestCredentialRecovery({ ...input,
    fetcher: async () => { throw new Error("synthetic confidential failure"); },
  }), "unavailable");
});
