import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { visitDraftIdentityFields } from "../packages/core/src/draft-identity-fields.ts";
const runner = fileURLToPath(new URL("../racket/server/draft-identity.rkt", import.meta.url));
const base = {account:"fixture",type:"article",title:"微信🔐",html:"<p>正文</p>"};
const a = {name:"图.png",contentType:"image/png",data:"YQ=="};
const b = {name:"b.png",data:"Yg=="};
const fixtures = [base,{...base,author:""},{...base,needOpenComment:false},
  {...base,onlyFansCanComment:true},{...base,publishAt:"2026-12-02T00:00:00Z"},
  {...base,cover:"图.png",coverMode:"auto",author:"作者",digest:"摘要",contentSourceUrl:"https://example.com/"},
  {...base,images:[a,b]},{...base,images:[b,a]},{...base,images:[{...a,data:"Yg=="}]},
  {...base,type:"image_post",images:[a]},{...base,idempotencyKey:"ignored"}];
for (const request of fixtures) {
  const hash = createHash("sha256");
  visitDraftIdentityFields(request, value => {
    hash.update(String(Buffer.byteLength(value,"utf8")) + ":");
    hash.update(value,"utf8");
  });
  const expected = hash.digest("hex").slice(0,32);
  const result = spawnSync("racket",[runner],{input:JSON.stringify(request),encoding:"utf8",timeout:30000,windowsHide:true});
  assert.equal(result.error,undefined);
  assert.equal(result.status,0,result.stderr);
  assert.equal(JSON.parse(result.stdout),expected);
}
console.log("Node/Racket draft identity interoperability passed: " + fixtures.length + " fixtures.");
