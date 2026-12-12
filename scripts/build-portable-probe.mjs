#!/usr/bin/env node
// Build staged CLI files. Platform signing and publishing happen separately.
// Accept an operator-supplied Node runtime; this script does not authenticate it.
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const options = {};
for (let i = 0; i < args.length; i += 2) {
  if (!["--runtime", "--runtime-license", "--out", "--pnpm-entry", "--layout"].includes(args[i]) || !args[i + 1] || options[args[i]]) {
    throw new Error("Usage: node scripts/build-portable-probe.mjs --runtime <node> --runtime-license <file> --out <new-directory> [--pnpm-entry <pnpm.cjs>] [--layout probe|archive]");
  }
  options[args[i]] = args[i] === "--layout" ? args[i + 1] : path.resolve(args[i + 1]);
}
const layout = options["--layout"] ?? "probe";
if (!["probe", "archive"].includes(layout)) throw new Error("Layout must be probe or archive");
if (!options["--runtime"] || !options["--runtime-license"] || !options["--out"]) throw new Error("All three arguments are required");
if (process.platform === "win32" && !options["--pnpm-entry"]) throw new Error("Windows requires --pnpm-entry pointing to pnpm.cjs");
const runtime = fs.realpathSync(options["--runtime"]), license = fs.realpathSync(options["--runtime-license"]);
const output = options["--out"];
if (fs.existsSync(output)) throw new Error("Output already exists; choose a new directory");
if (!fs.statSync(runtime).isFile() || !fs.statSync(license).isFile()) throw new Error("Runtime and license must be files");
const runtimeCheck = spawnSync(runtime, ["-p", "JSON.stringify({platform:process.platform,arch:process.arch,version:process.versions.node})"], { encoding: "utf8" });
if (runtimeCheck.status !== 0) throw new Error("Cannot execute the supplied Node runtime");
const info = JSON.parse(runtimeCheck.stdout);
if (info.platform !== process.platform || info.arch !== process.arch || Number(info.version.split(".")[0]) < 22) {
  throw new Error("Runtime must match the host platform and architecture and be Node 22 or newer");
}
fs.mkdirSync(output, { recursive: false, mode: 0o755 });
// pnpm computes relative links during deploy; provide a canonical path so
// symlinked ancestors such as /var -> /private/var cannot corrupt them.
const app = path.join(fs.realpathSync(output), "app");
const archiveLayout = layout === "archive";
const deployArgs = ["--filter", "@publy/cli", "--prod", "deploy", ...(archiveLayout ? [] : ["--legacy"]), app];
// The lock-derived hoisted layout avoids symlinks that ZIP extraction on
// Windows cannot reliably recreate for an unprivileged customer.
const deployEnv = archiveLayout ? { ...process.env, pnpm_config_node_linker: "hoisted" } : process.env;
const deployOptions = { cwd: root, stdio: "inherit", env: deployEnv };
// Invoking pnpm's JavaScript entry avoids shell interpretation of output paths.
const result = options["--pnpm-entry"]
  ? spawnSync(process.execPath, [fs.realpathSync(options["--pnpm-entry"]), ...deployArgs], deployOptions)
  : spawnSync("pnpm", deployArgs, deployOptions);
if (result.status !== 0) throw new Error("Dependency deployment failed; inspect the new output directory before removing it");
if (archiveLayout) {
  if (!fs.existsSync(path.join(app, "pnpm-lock.yaml"))) throw new Error("Archive dependencies must use the derived lockfile");
  fs.rmSync(path.join(app, "node_modules", ".bin"), { recursive: true, force: true });
}
// pnpm may place workspace-index links in its shared virtual-store hub.
// Remove only hub links that resolve exactly to one of this repo's packages;
// reject every other link escaping the portable package.
const workspaceTargets = new Set(fs.readdirSync(path.join(root, "packages"), { withFileTypes: true })
  .filter((entry) => entry.isDirectory()).map((entry) => fs.realpathSync(path.join(root, "packages", entry.name))));
const workspaceHub = path.join(app, "node_modules", ".pnpm", "node_modules");
const realApp = fs.realpathSync(app);
function checkLinks(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const name = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      if (archiveLayout) throw new Error("Archive layout contains a symbolic link: " + path.relative(app, name));
      const resolved = fs.realpathSync(name);
      const relative = path.relative(realApp, resolved);
      if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
        const hubRelative = path.relative(workspaceHub, name);
        if (hubRelative && hubRelative !== ".." && !hubRelative.startsWith(".." + path.sep) && !path.isAbsolute(hubRelative) && workspaceTargets.has(resolved)) {
          fs.unlinkSync(name);
        } else {
          throw new Error("Dependency link escapes the package: " + path.relative(app, name));
        }
      }
    } else if (entry.isDirectory()) checkLinks(name);
  }
}
checkLinks(app);
fs.mkdirSync(path.join(output, "runtime"));
const runtimeName = process.platform === "win32" ? "node.exe" : "node";
fs.copyFileSync(runtime, path.join(output, "runtime", runtimeName));
fs.chmodSync(path.join(output, "runtime", runtimeName), 0o755);
const copiedRuntimeCheck = spawnSync(path.join(output, "runtime", runtimeName), ["-p", "process.versions.node"], { encoding: "utf8" });
if (copiedRuntimeCheck.status !== 0 || copiedRuntimeCheck.stdout.trim() !== info.version) {
  throw new Error("Copied runtime cannot run independently; supply a self-contained Node distribution");
}
fs.copyFileSync(license, path.join(output, "runtime", "LICENSE"));
fs.copyFileSync(path.join(root, "LICENSE"), path.join(output, "LICENSE"));
if (archiveLayout) {
  fs.copyFileSync(path.join(root, "THIRD_PARTY_NOTICES.md"), path.join(output, "THIRD_PARTY_NOTICES.md"));
  fs.copyFileSync(path.join(root, "skills", "CLI-ARCHIVE.md"), path.join(output, "README.md"));
  fs.cpSync(path.join(root, "skills", "publy-publish"), path.join(output, "skills", "publy-publish"), { recursive: true });
}
if (process.platform === "win32") {
  // Build a native console launcher; forwarding through cmd.exe can interpret
  // metacharacters, while a .ps1 is blocked by the default execution policy.
  const compiler = path.join(process.env.SystemRoot ?? "C:\\Windows", "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe");
  const launcher = spawnSync(compiler, ["/nologo", "/target:exe", "/out:" + path.join(output, "publy.exe"),
    path.join(root, "scripts", "windows-launcher.cs")], { encoding: "utf8" });
  if (launcher.status !== 0) throw new Error("Windows launcher compilation failed: " + (launcher.stderr || launcher.stdout).slice(0, 1000));
} else {
  fs.writeFileSync(path.join(output, "publy"), '#!/bin/sh\nset -eu\nHERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\nexec "$HERE/runtime/node" "$HERE/app/dist/index.js" "$@"\n', { mode: 0o755 });
}
const hash = crypto.createHash("sha256").update(fs.readFileSync(runtime)).digest("hex");
const manifest = { status: archiveLayout ? "candidate" : "development-only", node: info, runtimeSha256: hash };
fs.writeFileSync(path.join(output, archiveLayout ? "PACKAGE.json" : "PROBE.json"), JSON.stringify(manifest, null, 2) + "\n");
console.log(archiveLayout ? "Staged archive contents:" : "Built development-only probe:", output);
