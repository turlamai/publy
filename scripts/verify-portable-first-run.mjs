// Exercise the extracted package through its launchers with only a loopback fixture.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const directory = path.resolve(process.argv[2]);
const windows = process.platform === "win32";
const launcher = path.join(directory, windows ? "publy.exe" : "publy");
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "publy-first-run-"));
const key = "first-run-fixture-key";
const env = {
  HOME: temp, USERPROFILE: temp, APPDATA: temp, LOCALAPPDATA: temp,
  TEMP: temp, TMP: temp, TMPDIR: temp,
  PATH: windows ? path.join(process.env.SystemRoot, "System32") : "/usr/bin:/bin",
  ...(windows ? { SystemRoot: process.env.SystemRoot } : {}),
  PUBLY_CONFIG: path.join(temp, "config.json"),
};
const cli = (args, { input, code = 0 } = {}) => new Promise((resolve, reject) => {
  const child = spawn(launcher, [...args, "--json"], { cwd: temp, env });
  let stdout = "", stderr = "";
  const timeout = setTimeout(() => {
    child.kill();
    reject(new Error(`Timed out running ${args[0]}`));
  }, 60000);
  child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  child.stdin.on("error", reject);
  child.stdin.end(input);
  child.on("error", reject);
  child.on("close", exitCode => {
    clearTimeout(timeout);
    try {
      assert.ok(!(stdout + stderr).includes(key), "Fixture key leaked");
      assert.equal(exitCode, code, stderr);
      resolve(JSON.parse(stdout));
    } catch (error) { reject(error); }
  });
});
const posts = [];
let resultLookups = 0;
const server = http.createServer(async (request, response) => {
  if (request.headers["x-api-key"] !== key) {
    response.writeHead(401).end();
    return;
  }
  if (request.method === "POST" && request.url === "/v1/publish") {
    let data = "";
    for await (const chunk of request) data += chunk;
    posts.push(JSON.parse(data));
    // Accept a synthetic draft but drop its response, as a lost connection would.
    response.destroy();
    return;
  }
  if (posts.length === 1 && request.method === "GET" && request.url === `/v1/publish-result/${posts[0].idempotencyKey}`) {
    resultLookups++;
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ status: "confirmed", mediaId: "fixture-draft" }));
    return;
  }
  response.writeHead(404).end();
});
try {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const skill = fs.readFileSync(path.join(directory, "skills/publy-publish/SKILL.md"), "utf8");
  assert.match(skill, /^---\r?\nname: publy-publish\r?\n/);
  const source = "# 首篇测试\n\n公式 $x^2$。\n";
  fs.writeFileSync(path.join(temp, "测试 & 草稿.md"), source);
  fs.writeFileSync(path.join(temp, "封面 图.png"), Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
  const article = ["测试 & 草稿.md", "--format", "article", "--cover", "封面 图.png"];
  assert.equal((await cli(["capabilities"])).destination, "wechat-official-account-drafts");
  for (const command of ["check", "preview"]) {
    const report = await cli([command, ...article]);
    assert.equal(report.ok, true);
    assert.equal(report.networkUsed, false);
    assert.equal(report.submitted, false);
    if (command === "preview") assert.match(fs.readFileSync(report.output, "utf8"), /data:image\/png;base64/);
  }
  assert.equal(posts.length, 0);
  assert.equal((await cli(["config", "set", "server", `http://127.0.0.1:${server.address().port}`])).ok, true);
  assert.equal((await cli(["config", "set", "api_key", "--stdin"], { input: key + "\n" })).ok, true);
  assert.equal((await cli(["account", "add", "公众号示例"])).ok, true);
  const lost = await cli(["publish", ...article, "--account", "公众号示例"], { code: 5 });
  assert.equal(lost.status, "unknown");
  const result = await cli(["publish-result", lost.requestId]);
  assert.equal(result.status, "confirmed");
  assert.equal(result.mediaId, "fixture-draft");
  assert.equal(resultLookups, 1);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].account, "公众号示例");
  assert.equal(posts[0].title, "首篇测试");
  assert.equal(fs.readFileSync(path.join(temp, "测试 & 草稿.md"), "utf8"), source);
  console.log("PASS: extracted skill, offline preview, private Key input, simulated draft and read-only recovery");
} finally {
  await new Promise(resolve => server.close(resolve));
  fs.rmSync(temp, { recursive: true, force: true });
}
