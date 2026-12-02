import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { signRecoveryRequest } from "../packages/server/src/commerce-proof-request.ts";
const runner = fileURLToPath(new URL("../racket/server/recovery-interop-fixture.rkt", import.meta.url));
let cases = 0;
for (const account of ["publy_account_fixture", "测试🔐"]) {
  for (const action of ["redeem", "reconcile", "complete"]) {
    const operation = "op_" + "a".repeat(64);
    const token = "rec_" + "b".repeat(64);
    const input = {action,account,operation,...(action === "complete" ? {} : {token})};
    const res = spawnSync("racket",[runner],{input:JSON.stringify(input),encoding:"utf8",timeout:30000,windowsHide:true});
    assert.equal(res.error,undefined);
    assert.equal(res.status,0,res.stderr);
    const {path,body,mac} = JSON.parse(res.stdout);
    assert.equal(path,"/v1/recovery/"+action);
    assert.deepEqual(JSON.parse(body),{product_id:"publy",account_id:account,operation_id:operation,...(action === "complete" ? {} : {token})});
    assert.equal(mac,signRecoveryRequest(action,{serviceId:"fixture",secret:Buffer.alloc(32,7),issuer:"fixture-issuer",
      accountId:account,timestamp:123456,nonce:"fixture_nonce_123456",body:Buffer.from(body,"utf8")}));
    cases++;
  }
}
console.log("Node/Racket Commerce recovery signing interoperability passed: "+cases+" fixtures.");
