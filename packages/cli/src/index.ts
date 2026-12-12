#!/usr/bin/env node
// publy CLI — the agent-era client for the Publy publishing pipeline.

import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import type { Attachment, JobInfo, PublishRequest, PublishResponse } from "@publy/shared";
import { blockingMediaWarning, captionToHtml, draftIdempotencyKey, imagePostCaption, lintCards, parseCardSource, parseSource, publicationTitle, publicationDigest, resolvePublication, renderCards, renderMarkdown, stripMarkdown } from "@publy/core";
import { BUILTIN_CARD_THEMES, loadTheme } from "@publy/core";

const pkg = JSON.parse(
  fs.readFileSync(new URL("../package.json", import.meta.url), "utf-8"),
) as { version: string };

const CONFIG_PATH = process.env.PUBLY_CONFIG ?? path.join(os.homedir(), ".publy", "config.json");

export interface CliAccount {
  name: string;
  app_id?: string;
  theme?: string;
  author?: string;
}

export interface CliConfig {
  server?: string;
  api_key?: string;
  default_account?: string;
  media_dirs?: string[];
  /** SSH tunnel for networks that break large POSTs */
  tunnel?: { ssh_target: string; local_port: number; remote_port: number; /** base url to use when the tunnel is up (default http://127.0.0.1:<local_port>) */ server?: string };
  accounts?: CliAccount[];
}

export function loadConfig(): CliConfig {
  if (!fs.existsSync(CONFIG_PATH)) return {};
  // Node JSON SyntaxError can include a slice of the original config (API
  // key/AppSecret). Keep parser diagnostics out of CLI and Agent logs.
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf-8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Config must be an object");
    }
    return parsed as CliConfig;
  } catch {
    throw new Error("PUBLY_CONFIG_INVALID");
  }
}

function saveConfig(config: CliConfig): void {
  // Config may contain API keys. Write a fresh private file and atomically
  // replace the old path: chmod-after-write leaves a credential exposure
  // window when the existing file is group/world-readable. Rename also
  // replaces a symlink rather than following it into another file.
  const dir = path.dirname(CONFIG_PATH);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.publy-config-${crypto.randomBytes(12).toString("hex")}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + "\n", {
      mode: 0o600,
      flag: "wx",
    });
    fs.renameSync(tmp, CONFIG_PATH);
  } finally {
    // On failure, leave the previous config intact and remove the temp file.
    try { fs.unlinkSync(tmp); } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
}

function resolveMediaDirs(explicit: string[], config: CliConfig): string[] {
  return [...explicit, ...(config.media_dirs ?? [])];
}

function openInBrowser(file: string): void {
  // A user-controlled file path must never be interpolated into shell code.
  // The program+argv invocation works with spaces, Unicode and characters
  // such as &, quotes or apostrophes in Typora filenames.
  const command = process.platform === "win32"
    ? "rundll32.exe"
    : process.platform === "darwin" ? "open" : "xdg-open";
  const args = process.platform === "win32"
    ? ["url.dll,FileProtocolHandler", file]
    : [file];
  const child = spawn(command, args, { detached: true, stdio: "ignore", shell: false });
  child.on("error", () => console.error("publy: cannot open browser automatically; open the preview file manually."));
  child.unref();
}

function isPortListening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: "127.0.0.1", timeout: 800 });
    socket.on("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.on("error", () => resolve(false));
    socket.on("timeout", () => {
      socket.destroy();
      resolve(false);
    });
  });
}

/** Start the configured SSH tunnel (idempotent) and wait for it to answer.
 *  `started` distinguishes "port was already listening" from "this call tried
 *  to start SSH", so structured output can report network use truthfully. */
async function ensureTunnel(config: CliConfig): Promise<{ ok: boolean; started: boolean }> {
  const t = config.tunnel;
  if (!t) return { ok: false, started: false };
  if (await isPortListening(t.local_port)) return { ok: true, started: false };
  const args = [
    "-o", "BatchMode=yes", "-o", "ExitOnForwardFailure=yes", "-o", "ServerAliveInterval=30",
    "-f", "-N", "-L", `${t.local_port}:localhost:${t.remote_port}`, t.ssh_target,
  ];
  try {
    execFileSync("ssh", args, { stdio: "ignore" });
  } catch {
    return { ok: false, started: true };
  }
  for (let i = 0; i < 20; i++) {
    if (await isPortListening(t.local_port)) return { ok: true, started: true };
    await new Promise((r) => setTimeout(r, 300));
  }
  return { ok: false, started: true };
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// ---------------------------------------------------------------------------

/** Normalize CLI values once; embedded clients use the same core option names. */
function operationOptions(opts: Record<string, any>) {
  return { format: opts.format, title: opts.title, cover: opts.cover, theme: opts.theme,
    author: opts.author, digest: opts.digest, caption: opts.caption };
}

/** Reject bad operation choices before rendering, writing or networking. */
function validPublicationChoice(opts: Record<string, any>, kind: string): boolean {
  if (opts.captionFile !== undefined && !opts.captionFileLoaded) {
    try {
      if (opts.caption !== undefined) throw new Error("Conflicting caption options");
      opts.caption = fs.readFileSync(opts.captionFile, "utf8"); opts.captionFileLoaded = true;
    } catch {
      const problem = "Choose either --caption or a readable --caption-file.";
      if (opts.json) console.log(JSON.stringify({schemaVersion:1,kind,ok:false,code:"CAPTION_INVALID",problems:[problem],submitted:false,networkUsed:false}));
      else console.error("publy: " + problem);
      process.exitCode = 2; return false;
    }
  }
  if (opts.format === undefined || ["article", "image", "cards"].includes(opts.format)) return true;
  const problem = "Choose --format article, image or cards.";
  if (opts.json) console.log(JSON.stringify({ schemaVersion: 1, kind, ok: false, code: "FORMAT_INVALID", problems: [problem], submitted: false,
    ...(kind === "publish-result" ? { status: "not_submitted", requestId: null } : { networkUsed: false }) }));
  else console.error("publy: " + problem);
  process.exitCode = 2;
  return false;
}

/** Offline safety-first preflight for any file-based Markdown editor.
 * The source document remains where it is. This function makes no server
 * calls, and does not publish or alter the source file.
 */
async function cmdCheck(file: string, opts: Record<string, any>): Promise<void> {
  if (!validPublicationChoice(opts, "local-preflight")) return;
  const source = path.resolve(file);
  const problems: string[] = [];
  const warnings: string[] = [];
  let title = path.basename(source, path.extname(source));
  let type: "article" | "image_post" = "article";
  let format: "article" | "image" | "cards" = "article";
  let formatSource: "choice" | "default" = "default";
  let attachments = 0;
  let cardCount: number | undefined;
  let inputError = false;
  let renderError = false;

  let readableFile = false;
  try { readableFile = fs.statSync(source).isFile(); } catch { /* no file or inaccessible */ }
  if (!readableFile) {
    problems.push("File not found: choose an existing .md file in your editor.");
    inputError = true;
  } else if (!/\.(?:md|markdown)$/i.test(source)) {
    problems.push("Unsupported file: select a Markdown (.md or .markdown) document.");
    inputError = true;
  } else {
    try {
      const raw = fs.readFileSync(source, "utf8");
      const parsed = parseSource(raw);
      const selection = resolvePublication(opts.format);
      type = selection.type; format = selection.format; formatSource = selection.source;
      title = publicationTitle(raw, opts.title, title);
      if (selection.format === "cards") {
        const cards = parseCardSource(raw, operationOptions(opts));
        const lint = lintCards(cards.sections, cards.caption);
        cardCount = cards.sections.length;
        problems.push(...lint.problems);
        if (lint.ok) {
          // Pure section lint is not sufficient: the actual PNG renderer may
          // be missing fonts/WASM or produce an invalid image. Fail locally
          // before telling the author it is safe to save a WeChat draft.
          const tempCards = fs.mkdtempSync(path.join(os.tmpdir(), "publy-check-cards-"));
          try {
            const deck = await renderCards(raw, { ...operationOptions(opts),
              theme: opts.theme,
              outDir: tempCards,
              offline: true,
            });
            for (const card of deck.cards) {
              const png = fs.readFileSync(card.file);
              if (png.length < 24 ||
                  !png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
                  png.readUInt32BE(16) !== 1080 ||
                  png.readUInt32BE(20) !== 1440) {
                problems.push("Card PNG is invalid; do not submit this image-post draft.");
                break;
              }
            }
            attachments = deck.cards.length;
            if (attachments !== cards.sections.length) {
              problems.push("Rendered card count differs from source sections.");
            }
            warnings.push(...deck.warnings);
          } catch {
            renderError = true;
            problems.push("Cannot render card images offline. Check bundled fonts or unsupported characters before publishing.");
          } finally {
            fs.rmSync(tempCards, { recursive: true, force: true });
          }
        }
      } else {
        // Local rendering shares the same asset resolution as real publish.
        // Check does not require login, an API key or a running server.
        let mediaDirs: string[] = [];
        try { mediaDirs = resolveMediaDirs(opts.mediaDir ?? [], loadConfig()); }
        catch { warnings.push("Local config could not be read; checking source-relative images only."); }
        const rendered = renderMarkdown(raw, { ...operationOptions(opts),
          baseDir: path.dirname(source),
          mediaDirs,
          theme: opts.theme,
          customThemePath: opts.customTheme,
          highlight: opts.highlight,
          footnote: opts.footnote !== false,
          footer: opts.footer,
        });
        try {
          attachments = rendered.attachments.length;
          warnings.push(...rendered.warnings);
          for (const warning of rendered.warnings) {
            if (blockingMediaWarning(warning)) {
              problems.push(warning);
            }
          }
          if (type === "article" && !rendered.cover && attachments === 0) {
            problems.push("Missing cover: provide --cover or a local body image before submitting a draft.");
          }
          if (type === "image_post" && attachments === 0) {
            problems.push("No local images found for the image post.");
          }
        } finally { rendered.cleanup(); }
      }
    } catch {
      // Avoid echoing the raw YAML/parser exception: it can include snippets
      // of a private note or an embedded credential.
      renderError = true;
      problems.push("Cannot inspect this document. Check its Markdown and operation options.");
    }
  }

  const ok = problems.length === 0;
  const report = {
    schemaVersion: 1, ok, kind: "local-preflight", source, title, type, format, formatSource,
    attachmentCount: attachments, ...(cardCount === undefined ? {} : { cardCount }),
    problems, warnings, networkUsed: false, submitted: false,
  };
  if (opts.json) {
    console.log(JSON.stringify(report));
  } else {
    console.log((ok ? "✓ Ready for manual review" : "✗ Fix before submitting") + ": " + title);
    console.log("Source: " + source);
    console.log("Content: " + type + (cardCount === undefined ? ` | local attachments: ${attachments}` : ` | cards: ${cardCount}`));
    for (const problem of problems) console.error("fix: " + problem);
    for (const warning of warnings.filter((w) => !problems.includes(w))) console.error("warn: " + warning);
    console.log("Local check only — no draft has been submitted.");
  }
  if (!ok) process.exitCode = inputError ? 2 : renderError ? 3 : 4;
}

/** Prevent render/preview output from overwriting an author's Typora note.
 * Explicit HTML replacement requires --force, and source files stay immutable.
 */
function allowHtmlOutput(sourceFile: string, out: string, force: boolean): boolean {
  if (!/\.html?$/i.test(out)) {
    console.error("publy: output must end in .html; your Markdown source will not be overwritten.");
    process.exitCode = 2;
    return false;
  }
  if (fs.existsSync(out)) {
    if (fs.realpathSync(out) === fs.realpathSync(path.resolve(sourceFile))) {
      console.error("publy: output resolves to the source document; the original file cannot be overwritten.");
      process.exitCode = 2;
      return false;
    }
    if (!force) {
      console.error("publy: HTML output already exists; choose a different path or pass --force to replace it.");
      process.exitCode = 2;
      return false;
    }
  }
  return true;
}

async function cmdRender(file: string, opts: Record<string, any>): Promise<void> {
  if (!validPublicationChoice(opts, "html-render")) return;
  const source = path.resolve(file);
  const agentError = (code: string, exit: number, problems: string[]): void => {
    if (opts.json) console.log(JSON.stringify({
      schemaVersion: 1, kind: "html-render", ok: false, code,
      source, problems, networkUsed: false, submitted: false,
    }));
    else for (const problem of problems) console.error("publy: " + problem);
    process.exitCode = exit;
  };

  let raw: string;
  try {
    if (opts.json && !/\.(?:md|markdown)$/i.test(source)) throw new Error("Not Markdown");
    raw = fs.readFileSync(source, "utf8");
  } catch {
    agentError("INPUT_INVALID", 2, ["Choose a readable Markdown (.md or .markdown) file."]);
    return;
  }

  let result: ReturnType<typeof renderMarkdown>;
  try {
    let config: CliConfig = {};
    try { config = loadConfig(); } catch { /* local render still works without global credentials */ }
    result = renderMarkdown(raw, { ...operationOptions(opts),
      theme: opts.theme,
      customThemePath: opts.customTheme,
      highlight: opts.highlight,
      mediaDirs: resolveMediaDirs(opts.mediaDir ?? [], config),
      baseDir: path.dirname(source),
      footnote: opts.footnote !== false,
      footer: opts.footer,
    });
  } catch {
    agentError("RENDER_FAILED", 3, ["Cannot render Markdown; review source and local theme options."]);
    return;
  }

  try {
    const problems = result.warnings.filter(blockingMediaWarning);
    if (result.type === "article" && !result.cover && result.attachments.length === 0) {
      problems.push("Missing cover: provide --cover or a local body image before submitting a draft.");
    } else if (result.type === "image_post" && result.attachments.length === 0) {
      problems.push("No local images found for the image post.");
    }
    for (const warning of result.warnings) console.error("warn: " + warning);

    const out = opts.out
      ? path.resolve(opts.out)
      : opts.json ? path.join(fs.mkdtempSync(path.join(os.tmpdir(), "publy-render-")), "index.html") : null;
    if (out) {
      if (!allowHtmlOutput(source, out, opts.force === true)) {
        if (opts.json) console.log(JSON.stringify({
          schemaVersion: 1, kind: "html-render", ok: false, code: "OUTPUT_INVALID",
          source, problems: ["Choose a new .html output path or explicitly use --force."],
          networkUsed: false, submitted: false,
        }));
        return;
      }
      try {
        fs.writeFileSync(out, result.html, { flag: opts.force ? "w" : "wx", mode: 0o600 });
        if (process.platform !== "win32") fs.chmodSync(out, 0o600);
      } catch {
        agentError("OUTPUT_FAILED", 2, ["Cannot write the requested local HTML output."]);
        return;
      }
    }
    if (opts.json) {
      console.log(JSON.stringify({
        schemaVersion: 1, kind: "html-render", ok: problems.length === 0,
        source, output: out, title: publicationTitle(raw, opts.title, path.basename(source, path.extname(source))), type: result.type,
        contentType: "text/html", attachmentCount: result.attachments.length,
        containsAttachmentReferences: result.html.includes("attachment://"),
        problems, warnings: result.warnings,
        networkUsed: false, submitted: false,
      }));
      if (problems.length) process.exitCode = 4;
    } else if (out) {
      console.error(`rendered → ${out}`);
    } else {
      process.stdout.write(result.html);
    }
  } finally { result.cleanup(); }
}

/** Embed private/local images inside the temporary preview, never sending
 * bytes to a remote image host or leaving attachment:// references broken.
 * The actual publish HTML continues to use the server attachment protocol.
 */
function inlineLocalPreviewImages(html: string, attachments: readonly { name: string; path: string; contentType: string }[]): string {
  let output = html;
  for (const media of attachments) {
    const ref = `attachment://${media.name}`;
    if (!output.includes(ref)) continue;
    const encoded = fs.readFileSync(media.path).toString("base64");
    output = output.split(ref).join(`data:${media.contentType};base64,${encoded}`);
  }
  return output;
}

async function cmdPreview(file: string, opts: Record<string, any>): Promise<void> {
  if (!validPublicationChoice(opts, "local-preview")) return;
  const source = path.resolve(file);
  let raw: string;
  let parsed: ReturnType<typeof parseSource>;
  let sourceRead = false;
  try {
    if (!/\.(?:md|markdown)$/i.test(source)) throw new Error("Not a Markdown file");
    raw = fs.readFileSync(source, "utf8");
    sourceRead = true;
    parsed = parseSource(raw);
  } catch {
    const problem = sourceRead
      ? "Cannot inspect Markdown; check the leading properties block is closed."
      : "Choose a readable Markdown (.md or .markdown) file.";
    const code = sourceRead ? "RENDER_FAILED" : "INPUT_INVALID";
    if (opts.json) {
      console.log(JSON.stringify({ schemaVersion: 1, kind: "local-preview", ok: false, code, source, problems: [problem], submitted: false, networkUsed: false }));
    } else {
      console.error("publy: " + problem);
    }
    process.exitCode = sourceRead ? 3 : 2;
    return;
  }
  const selection = resolvePublication(opts.format);
  const cardsMode = selection.format === "cards";
  const out = opts.out
    ? path.resolve(opts.out)
    : path.join(fs.mkdtempSync(path.join(os.tmpdir(), "publy-preview-")), "index.html");
  if (!allowHtmlOutput(source, out, opts.force === true)) {
    if (opts.json) console.log(JSON.stringify({
      schemaVersion: 1, kind: "local-preview", ok: false, code: "OUTPUT_INVALID",
      source, problems: ["Choose a new .html output path or explicitly use --force."],
      submitted: false, networkUsed: false,
    }));
    return;
  }

  let preview = "";
  let problems: string[] = [];
  const title = publicationTitle(raw, opts.title, path.basename(source, path.extname(source)));

  if (cardsMode) {
    // Use the real PNG card engine, not the article HTML renderer. Keep the
    // author's original note unchanged and never ask a CDN for fonts.
    const tempCards = fs.mkdtempSync(path.join(os.tmpdir(), "publy-preview-cards-"));
    try {
      const cards = await renderCards(raw, { ...operationOptions(opts),
        theme: opts.theme,
        outDir: tempCards,
        offline: true,
      });
      problems = [...cards.lint.problems, ...cards.warnings];
      for (const warning of problems) console.error("warn: " + warning);
      const images = cards.cards.map((card, i) => {
        const bytes = fs.readFileSync(card.file).toString("base64");
        return `<figure style="margin:0 0 18px;text-align:center"><img alt="Card ${i + 1}: ${escapeHtml(card.kind)}" src="data:image/png;base64,${bytes}" style="width:100%;max-width:405px;height:auto;border-radius:10px"><figcaption style="font:12px system-ui;color:#555;margin-top:5px">#${i + 1} / ${cards.cards.length} — ${escapeHtml(card.kind)}</figcaption></figure>`;
      }).join("");
      const tags = Array.isArray(cards.meta.tags)
        ? cards.meta.tags.map((tag) => "#" + String(tag)).join(" ")
        : "";
      preview = `<section aria-label="WeChat image post card preview"><h2 style="font:600 16px system-ui">公众号图片消息 · ${cards.cards.length} 张卡片</h2>${images}<div style="padding:14px;border:1px solid #ccc;border-radius:8px;background:#fff;white-space:pre-wrap;overflow-wrap:anywhere"><strong>图片消息配文</strong><p>${escapeHtml(cards.caption)}${tags ? "\n\n" + escapeHtml(tags) : ""}</p></div></section>`;
    } catch {
      // Some glyphs are not in the bundled subset. The offline preview must
      // fail visibly, not secretly download fonts or claim readiness.
      console.error("publy: offline card preview unavailable; check bundled fonts or unsupported glyphs. No draft was sent.");
      if (opts.json) console.log(JSON.stringify({
        schemaVersion: 1, kind: "local-preview", ok: false, code: "CARD_RENDER_FAILED",
        source, problems: ["Cannot render cards with offline fonts; inspect locally."],
        submitted: false, networkUsed: false,
      }));
      process.exitCode = 3;
      return;
    } finally {
      fs.rmSync(tempCards, { recursive: true, force: true });
    }
  } else {
    const result = renderMarkdown(raw, { ...operationOptions(opts),
      theme: opts.theme,
      customThemePath: opts.customTheme,
      highlight: opts.highlight,
      mediaDirs: resolveMediaDirs(opts.mediaDir ?? [], (() => {
        try { return loadConfig(); } catch { return {}; }
      })()),
      baseDir: path.dirname(source),
      footnote: opts.footnote !== false,
      footer: opts.footer,
    });
    try {
      for (const warning of result.warnings) console.error("warn: " + warning);
      if (selection.format === "image") {
        const payload = textModePayload(result, raw, opts.caption);
        const images = payload.images.map((image, i) => `<figure><img alt="Image ${i + 1}" src="data:${image.contentType};base64,${image.data}" style="width:100%;height:auto"></figure>`).join("");
        preview = `<section aria-label="WeChat image post preview"><h2>公众号图片消息 / Image post</h2>${images}<div>${payload.html}</div></section>`;
      } else {
        preview = inlineLocalPreviewImages(result.html, result.attachments);
      }
      problems = result.warnings.filter(blockingMediaWarning);
      // Preview readiness should not contradict the separate local check:
      // WeChat articles need a cover or a body image; image posts need media.
      if (selection.type === "article" &&
          !result.cover && result.attachments.length === 0) {
        problems.push("Missing cover: provide --cover or a local body image before submitting a draft.");
      } else if (selection.type === "image_post" && result.attachments.length === 0) {
        problems.push("No local images found for the image post.");
      }
    } finally { result.cleanup(); }
  }

  const warningPanel = problems.length
    ? `<section role="alert" style="border:2px solid #b42318;background:#fff4f2;color:#7a271a;padding:14px 18px;border-radius:10px;margin:12px 0"><strong>草稿素材未就绪 / Missing draft media</strong><p>下列问题必须在投递公众号草稿前修复：</p><ul>${problems.map((w) => `<li>${escapeHtml(w)}</li>`).join("")}</ul></section>`
    : "";
  const localHeader = `<header style="padding:12px 16px;background:#e7f1ff;border-radius:9px;color:#123962;margin-bottom:12px;font:14px system-ui,sans-serif" role="status"><strong>Publy · 本地预览</strong> — 此内容尚未投递到公众号草稿箱 / Preview only, not submitted</header>`;
  fs.writeFileSync(
    out,
    `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'none'; object-src 'none'; connect-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title></head><body style="margin:0;background:#ddd;display:flex;justify-content:center"><main style="max-width:578px;width:100%;padding:14px 8px;box-sizing:border-box">${localHeader}${warningPanel}${preview}</main></body></html>`,
    { flag: opts.force ? "w" : "wx", mode: 0o600 },
  );
  if (process.platform !== "win32") fs.chmodSync(out, 0o600);
  if (opts.json) {
    console.log(JSON.stringify({
      schemaVersion: 1, kind: "local-preview", ok: problems.length === 0,
      source, output: out, title,
      type: selection.type,
      mode: selection.format === "cards" ? "cards" : selection.format === "image" ? "text" : "article",
      format: selection.format, formatSource: selection.source,
      problems, contentType: "text/html",
      networkUsed: false, submitted: false,
    }));
    if (problems.length) process.exitCode = 4;
  } else {
    console.error(`preview → ${out}`);
    if (opts.open !== false) openInBrowser(out);
  }
}

async function cmdCard(file: string, opts: Record<string, any>): Promise<void> {
  if (!validPublicationChoice(opts, "card-render")) return;
  let raw: string;
  try { raw = fs.readFileSync(file, "utf-8"); parseSource(raw); }
  catch {
    if (opts.json) console.log(JSON.stringify({schemaVersion:1,kind:"card-render",ok:false,code:"INPUT_INVALID",submitted:false,networkUsed:false}));
    else console.error("publy: choose a readable Markdown file with a closed properties block.");
    process.exitCode=2; return;
  }
  const outDir = path.resolve(opts.out ?? path.join(path.dirname(path.resolve(file)), "cards"));
  const result = await renderCards(raw, { ...operationOptions(opts),
    theme: opts.theme,
    outDir,
    fontFiles: opts.fontFile ?? [],
  });
  for (const w of result.warnings) console.error(`warn: ${w}`);

  if (opts.preview) {
    const { buildPreviewHtml } = await import("@publy/core");
    const previewFile = path.join(outDir, "preview.html");
    fs.writeFileSync(previewFile, buildPreviewHtml(result));
    console.error(`preview → ${previewFile}`);
    openInBrowser(previewFile);
  }

  if (opts.json) {
    console.log(
      JSON.stringify({
        ok: result.lint.ok,
        problems: result.lint.problems,
        caption: result.caption,
        cards: result.cards,
      }),
    );
  } else {
    for (const card of result.cards) console.log(`${card.kind.padEnd(7)} ${card.file}`);
  }
  if (!result.lint.ok && opts.lint !== false) {
    for (const p of result.lint.problems) console.error(`lint: ${p}`);
    process.exit(4);
  }
}

async function readKeyFromStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes > 4096) throw new Error("API key input is too long");
    chunks.push(chunk);
  }
  const key = Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
  if (!key || /[^\x21-\x7e]/.test(key)) throw new Error("Expected one nonempty API key");
  return key;
}

async function cmdConfigSet(key: string, value: string | undefined, opts: { json?: boolean; stdin?: boolean }): Promise<void> {
  const result = (ok: boolean, code: string): void => {
    if (opts.json) {
      // Do not echo values: URLs can contain credentials and api_key is secret.
      console.log(JSON.stringify({
        schemaVersion: 1, kind: "config-set", ok, code,
        ...(allowed.includes(key) ? { key } : {}), networkUsed: false, submitted: false,
      }));
    }
  };
  const allowed = ["server", "api_key", "default_account", "media_dirs"];
  if (!allowed.includes(key)) {
    if (!opts.json) console.error("publy: unknown config key (allowed: " + allowed.join(", ") + ")");
    result(false, "CONFIG_KEY_INVALID");
    process.exitCode = 1;
    return;
  }
  if (opts.stdin) {
    try {
      if (key !== "api_key" || value !== undefined || process.stdin.isTTY) {
        throw new Error("Standard input requires a piped API key only");
      }
      value = await readKeyFromStdin();
    } catch {
      if (!opts.json) console.error("publy: pipe one API key to config set api_key --stdin without a positional value");
      result(false, "CONFIG_STDIN_INVALID");
      process.exitCode = 1;
      return;
    }
  }
  if (value === undefined) {
    if (!opts.json) console.error("publy: specify a config value or pipe the API key with --stdin");
    result(false, "CONFIG_VALUE_REQUIRED");
    process.exitCode = 1;
    return;
  }
  let config: CliConfig;
  try { config = loadConfig(); }
  catch {
    if (!opts.json) console.error("publy: invalid local config");
    result(false, "CONFIG_INVALID");
    process.exitCode = 1;
    return;
  }
  (config as Record<string, unknown>)[key] = key === "media_dirs"
    ? value.split(",").map((s) => s.trim()).filter(Boolean)
    : value;
  try { saveConfig(config); }
  catch {
    if (!opts.json) console.error("publy: cannot save local config");
    result(false, "CONFIG_WRITE_FAILED");
    process.exitCode = 1;
    return;
  }
  if (opts.json) result(true, "CONFIG_SAVED");
  else console.log(`${key} = ${key === "api_key" ? "***" : value}`);
}

async function cmdAccountAdd(name: string, opts: Record<string, any>): Promise<void> {
  const json = opts.json === true;
  const report = (ok: boolean, code: string, extra: Record<string, unknown> = {}): void => {
    if (json) console.log(JSON.stringify({
      schemaVersion: 1, kind: "account-add", ok, code,
      networkUsed: false, submitted: false, ...extra,
    }));
  };
  // An alias is a visible identifier, not a place to store credentials.
  // Never echo input values on JSON failures (they may contain secrets).
  const alias = name.trim();
  if (!alias || alias.length > 128 || /[\x00-\x1f\x7f]/.test(alias)) {
    if (!json) console.error("publy: account name must be 1-128 characters without control characters.");
    report(false, "ACCOUNT_NAME_INVALID");
    process.exitCode = 1;
    return;
  }
  let config: CliConfig;
  try {
    config = loadConfig();
    if (config.accounts !== undefined && (!Array.isArray(config.accounts) ||
      config.accounts.some((a) => !a || typeof a !== "object" || typeof a.name !== "string"))) {
      throw new Error("Invalid account collection");
    }
  } catch {
    if (!json) console.error("publy: invalid local configuration");
    report(false, "CONFIG_INVALID");
    process.exitCode = 1;
    return;
  }
  config.accounts ??= [];
  const existing = config.accounts.find((a) => a.name === alias);
  // An omitted option must not erase an existing app id, theme or author.
  const account: CliAccount = existing ? { ...existing } : { name: alias };
  if (opts.appId !== undefined) account.app_id = opts.appId;
  if (opts.author !== undefined) account.author = opts.author;
  if (opts.theme !== undefined) account.theme = opts.theme;
  if (existing) Object.assign(existing, account);
  else config.accounts.push(account);
  if (!config.default_account) config.default_account = alias;
  try { saveConfig(config); }
  catch {
    if (!json) console.error("publy: cannot save local configuration");
    report(false, "CONFIG_WRITE_FAILED");
    process.exitCode = 1;
    return;
  }
  if (json) report(true, "ACCOUNT_SAVED", {
    name: alias, created: !existing, isDefault: config.default_account === alias,
  });
  else console.log(`account ${alias} saved${config.default_account === alias ? " (default)" : ""}`);
}

const THEME_ERRORS: Record<string, string> = {
  THEME_INVALID_BUNDLE: "Bundle metadata or format is invalid.",
  THEME_UNSAFE_CSS: "CSS is outside the supported, scoped article-theme subset.",
  THEME_CSS_HASH_MISMATCH: "The CSS content does not match the bundle checksum.",
  THEME_HASH_MISMATCH: "The bundle does not match the supplied SHA-256.",
  THEME_CHECKSUM_REQUIRED: "HTTPS themes require a valid full-file SHA-256.",
  THEME_HTTPS_REQUIRED: "Remote themes require an HTTPS URL without embedded credentials.",
  THEME_DOWNLOAD_FAILED: "Could not download the theme; redirects are not supported.",
  THEME_INVALID_SOURCE: "The source must be a regular file within the size limit.",
  THEME_RESERVED_ID: "That ID belongs to a built-in theme.",
  THEME_VERSION_UNCHANGED: "The installed theme already has that version.",
  THEME_EXISTS: "The output or installed theme already exists.",
  THEME_NOT_FOUND: "The source or installed theme was not found.",
  THEME_SIGNATURE_INVALID: "The bundle signature is invalid or its metadata was modified.",
  THEME_UNTRUSTED_SIGNER: "The bundle is not signed by the pinned public key.",
  THEME_SIGNING_KEY_INVALID: "The signing key is not a valid Ed25519 key.",
};
function themeError(error: unknown, fallback: string): string {
  const err = error as NodeJS.ErrnoException;
  if (err?.code === "ENOENT") return "THEME_NOT_FOUND";
  if (err?.code === "EEXIST") return "THEME_EXISTS";
  return typeof err?.message === "string" && Object.hasOwn(THEME_ERRORS, err.message) ? err.message : fallback;
}

async function cmdThemePack(cssFile: string, opts: { id: string; themeVersion: string; name: string; license: string; output: string; signKey?: string; json?: boolean }): Promise<void> {
  const { validateThemeBundle, BUILTIN_THEMES, BUILTIN_CARD_THEMES, themeSignaturePayload } = await import("@publy/core");
  try {
    if ((BUILTIN_THEMES as readonly string[]).includes(opts.id) || Object.hasOwn(BUILTIN_CARD_THEMES, opts.id)) throw new Error("THEME_RESERVED_ID");
    const stat = fs.lstatSync(cssFile);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 128 * 1024) throw new Error("THEME_INVALID_SOURCE");
    const fd = fs.openSync(cssFile, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    let css: string;
    try {
      const opened = fs.fstatSync(fd);
      if (!opened.isFile() || opened.size > 128 * 1024 || opened.dev !== stat.dev || opened.ino !== stat.ino) throw new Error("THEME_INVALID_SOURCE");
      const data = Buffer.alloc(128 * 1024 + 1); const length = fs.readSync(fd, data, 0, data.length, 0);
      if (length > 128 * 1024) throw new Error("THEME_INVALID_SOURCE");
      css = new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, length));
    } finally { fs.closeSync(fd); }
    const bundle: Record<string, unknown> = { format: opts.signKey ? "publy-theme-v2" : "publy-theme-v1",
      id: opts.id, version: opts.themeVersion, name: opts.name, license: opts.license,
      css, cssSha256: crypto.createHash("sha256").update(css, "utf8").digest("hex") };
    if (opts.signKey) {
      // Signing is an author action. The private key never leaves this process,
      // and the bundle carries only the public key plus the detached signature.
      const keyStat = fs.lstatSync(opts.signKey);
      if (!keyStat.isFile() || keyStat.isSymbolicLink() || keyStat.size > 8 * 1024) throw new Error("THEME_SIGNING_KEY_INVALID");
      let privateKey: crypto.KeyObject;
      try { privateKey = crypto.createPrivateKey(fs.readFileSync(opts.signKey, "utf8")); }
      catch { throw new Error("THEME_SIGNING_KEY_INVALID"); }
      if (privateKey.asymmetricKeyType !== "ed25519") throw new Error("THEME_SIGNING_KEY_INVALID");
      const publicKey = crypto.createPublicKey(privateKey).export({ type: "spki", format: "der" }).toString("base64");
      const signature = crypto.sign(null, themeSignaturePayload(bundle as Parameters<typeof themeSignaturePayload>[0]), privateKey).toString("base64");
      bundle.signature = { alg: "ed25519", publicKey, signature };
    }
    const raw = JSON.stringify(bundle, null, 2) + "\n"; validateThemeBundle(raw);
    fs.writeFileSync(opts.output, raw, { flag: "wx", mode: 0o600 });
    const result = { schemaVersion: 1, kind: "theme-bundle", ok: true, code: "THEME_PACK_OK", id: opts.id,
      sha256: crypto.createHash("sha256").update(raw, "utf8").digest("hex"), networkUsed: false, submitted: false };
    if (opts.json) console.log(JSON.stringify(result)); else console.log(`Created ${opts.output}\nSHA-256: ${result.sha256}`);
  } catch (error) {
    const code = themeError(error, "THEME_PACK_FAILED");
    const result = { schemaVersion: 1, kind: "theme-bundle", ok: false, code, networkUsed: false, submitted: false };
    if (opts.json) console.log(JSON.stringify(result)); else console.error(`publy: ${THEME_ERRORS[code] ?? "Could not create the theme bundle."}`);
    process.exitCode = 2;
  }
}

async function cmdThemeBundle(action: "add" | "update" | "remove", source: string, opts: { json?: boolean; sha256?: string; trustedKey?: string }): Promise<void> {
  const { BUILTIN_THEMES, BUILTIN_CARD_THEMES, installThemeBundle, removeInstalledTheme, decodeThemePublicKey } = await import("@publy/core");
  let networkUsed = false;
  let downloading = false;
  try {
    // Reject a malformed pin before any download or local read.
    if (opts.trustedKey !== undefined) decodeThemePublicKey(opts.trustedKey);
    if (action === "remove") { removeInstalledTheme(source); }
    else {
      let bytes: Uint8Array;
      if (/^https?:\/\//i.test(source)) {
        const url = new URL(source);
        if (url.protocol !== "https:" || url.username || url.password) throw new Error("THEME_HTTPS_REQUIRED");
        if (!opts.sha256 || !/^[a-f0-9]{64}$/i.test(opts.sha256)) throw new Error("THEME_CHECKSUM_REQUIRED");
        networkUsed = true; downloading = true;
        const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(15000) });
        if (!response.ok || !response.body) throw new Error("THEME_DOWNLOAD_FAILED");
        const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let length = 0;
        try { while (true) { const { done, value } = await reader.read(); if (done) break; length += value.length; if (length > 256 * 1024) throw new Error("THEME_INVALID_SOURCE"); chunks.push(value); } }
        finally { await reader.cancel().catch(() => {}); }
        bytes = Buffer.concat(chunks); downloading = false;
      } else {
        const stat = fs.lstatSync(source);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 256 * 1024) throw new Error("THEME_INVALID_SOURCE");
        const fd = fs.openSync(source, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
        try {
          const opened = fs.fstatSync(fd);
          if (!opened.isFile() || opened.size > 256 * 1024 || opened.dev !== stat.dev || opened.ino !== stat.ino) throw new Error("THEME_INVALID_SOURCE");
          const buffer = Buffer.alloc(256 * 1024 + 1); const length = fs.readSync(fd, buffer, 0, buffer.length, 0);
          if (length > 256 * 1024) throw new Error("THEME_INVALID_SOURCE");
          bytes = buffer.subarray(0, length);
        } finally { fs.closeSync(fd); }
      }
      if (opts.sha256 && (!/^[a-f0-9]{64}$/i.test(opts.sha256) || crypto.createHash("sha256").update(bytes).digest("hex") !== opts.sha256.toLowerCase())) throw new Error("THEME_HASH_MISMATCH");
      const raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      const bundle = installThemeBundle(raw, action, [...BUILTIN_THEMES, ...Object.keys(BUILTIN_CARD_THEMES)], { trustedKey: opts.trustedKey });
      source = bundle.id;
    }
    const result = { schemaVersion: 1, kind: "theme-bundle", ok: true, code: `THEME_${action.toUpperCase()}_OK`, id: source, networkUsed, submitted: false };
    if (opts.json) console.log(JSON.stringify(result)); else console.log(`${action}: ${source}`);
  } catch (error) {
    const code = themeError(error, downloading ? "THEME_DOWNLOAD_FAILED" : "THEME_BUNDLE_FAILED");
    const result = { schemaVersion: 1, kind: "theme-bundle", ok: false, code, networkUsed, submitted: false };
    if (opts.json) console.log(JSON.stringify(result)); else console.error(`publy: ${THEME_ERRORS[code] ?? "Theme operation failed."}`);
    process.exitCode = 2;
  }
}

async function cmdThemePreview(name: string, opts: { json?: boolean }): Promise<void> {
  const { BUILTIN_THEMES, BUILTIN_CARD_THEMES, renderMarkdown, renderCards, buildPreviewHtml, readInstalledTheme } = await import("@publy/core");
  let installed = false;
  try { readInstalledTheme(name); installed = true; } catch { /* absent or invalid */ }
  const card = Object.hasOwn(BUILTIN_CARD_THEMES, name);
  const article = (BUILTIN_THEMES as readonly string[]).includes(name) || installed;
  const failure = (code: string, exitCode: number) => {
    if (opts.json) console.log(JSON.stringify({ schemaVersion: 1, kind: "theme-preview", ok: false, code, networkUsed: false, submitted: false }));
    else console.error(`publy: ${code}; use \`publy theme ls\` to list built-in themes.`);
    process.exitCode = exitCode;
  };
  if (!card && !article) return failure("UNKNOWN_THEME", 2);
  let outDir: string | undefined;
  let complete = false;
  try {
    // Samples ship inside the package; fall back to repo layouts in development.
    const distDir = path.dirname(fileURLToPath(import.meta.url));
    const sampleDirs = [path.resolve(distDir, "../samples"), path.resolve(distDir, "../../../packages/cli/samples"), path.resolve(distDir, "../../../docs/samples")];
    const sample = card ? "card-sample.md" : "article-sample.md";
    const sampleDir = sampleDirs.find((d) => fs.existsSync(path.join(d, sample)));
    if (!sampleDir) throw new Error("bundled sample missing");
    const raw = fs.readFileSync(path.join(sampleDir, sample), "utf8");
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), "publy-theme-preview-"));
    const output = path.join(outDir, "preview.html");
    let html: string;
    if (card) {
      const result = await renderCards(raw, { ...operationOptions(opts), theme: name, outDir, offline: opts.json === true });
      html = buildPreviewHtml(result);
      // The HTML embeds each PNG; the separate card files are no longer needed.
      for (const card of result.cards) fs.rmSync(card.file, { force: true });
    } else {
      const rendered = renderMarkdown(raw, { ...operationOptions(opts), theme: name });
      try { html = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'none'; object-src 'none'; connect-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'"></head><body>${rendered.html}</body></html>`; } finally { rendered.cleanup(); }
    }
    fs.writeFileSync(output, html, { mode: 0o600, flag: "wx" });
    if (opts.json) console.log(JSON.stringify({ schemaVersion: 1, kind: "theme-preview", ok: true, theme: name, type: card ? "cards" : "article", output, contentType: "text/html", networkUsed: false, submitted: false }));
    else { console.error(`preview → ${output}`); openInBrowser(output); }
    complete = true;
  } catch {
    failure("THEME_PREVIEW_FAILED", 3);
  } finally {
    if (outDir && !complete) fs.rmSync(outDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------

/** text-mode image post: body images in order, caption = remaining paragraphs. */
function textModePayload(rendered: ReturnType<typeof renderMarkdown>, raw: string, caption?: string): { html: string; images: Attachment[]; coverName?: string } {
  const captionText = imagePostCaption(raw, caption);
  const images: Attachment[] = rendered.attachments.map((a) => ({
    name: a.name,
    data: fs.readFileSync(a.path).toString("base64"),
    contentType: a.contentType,
  }));
  return { html: captionToHtml(captionText), images, coverName: images[0]?.name };
}

/** Theme of a publish operation. An explicit --theme always wins. Without
 *  one the selected account's saved theme applies when it is usable for the
 *  format (an article theme for article and image, a card theme for cards);
 *  otherwise it is reported so the caller can warn and use the default. */
function publishTheme(
  opts: Record<string, any>,
  account: CliAccount | undefined,
  format: string
): { theme?: string; warning?: string } {
  if (opts.theme !== undefined) return { theme: opts.theme };
  const saved = account?.theme;
  if (saved === undefined) return {};
  let usable: boolean;
  try {
    if (format === "cards") usable = Object.hasOwn(BUILTIN_CARD_THEMES, saved);
    else { loadTheme(saved); usable = true; }
  } catch { usable = false; }
  return usable
    ? { theme: saved }
    : { warning: `Account theme "${saved}" is not available for ${format}; the default theme is used` };
}

async function cmdPublish(file: string, opts: Record<string, any>): Promise<void> {
  if (!validPublicationChoice(opts, "publish-result")) return;
  const agentFailure = (
    status: "not_submitted" | "unknown" | "rejected",
    code: string, exitCode: number,
    requestId?: string, problems: string[] = [],
  ): void => {
    if (opts.json) {
      console.log(JSON.stringify({
        schemaVersion: 1, ok: false, kind: "publish-result",
        status, code, requestId: requestId ?? null, problems,
        submitted: status === "unknown" ? null : false,
      }));
    }
    process.exitCode = exitCode;
  };
  let config: CliConfig;
  try {
    config = loadConfig();
  } catch {
    console.error("publy: invalid local configuration; check JSON syntax.");
    agentFailure("not_submitted", "CONFIG_INVALID", 1);
    return;
  }
  const server = opts.server ?? config.server;
  const apiKey = opts.apiKey ?? config.api_key;
  if (!server || !apiKey) {
    console.error("publy: server/api_key not configured. Run `publy config set server <url>` / `config set api_key <key>` or pass --server/--api-key.");
    agentFailure("not_submitted", "SERVER_NOT_CONFIGURED", 5);
    return;
  }
  // A saved default is useful for local UI convenience, but must never
  // silently choose the destination of a real draft-creating operation.
  if (typeof opts.account !== "string" || !opts.account.trim()) {
    console.error("publy: specify --account <name> to choose the draft destination explicitly.");
    agentFailure("not_submitted", "ACCOUNT_REQUIRED", 1);
    return;
  }

  if (opts.format === undefined) {
    console.error("publy: specify --format article, image or cards before creating a draft.");
    agentFailure("not_submitted", "FORMAT_REQUIRED", 2); return;
  }

  const accountName = opts.account.trim();
  const account = config.accounts?.find((a) => a.name === accountName);

  let raw: string;
  let parsed: ReturnType<typeof parseSource>;
  let sourceRead = false;
  try {
    if (!/\.(?:md|markdown)$/i.test(file)) throw new Error("Unsupported file extension");
    raw = fs.readFileSync(file, "utf8");
    sourceRead = true;
    parsed = parseSource(raw);
  } catch {
    // YAML parser exceptions may include private note values; never reveal
    // the raw exception. Distinguish a missing file from invalid source.
    console.error("publy: cannot read or parse Markdown source.");
    agentFailure("not_submitted", sourceRead ? "RENDER_FAILED" : "INPUT_INVALID", sourceRead ? 3 : 2);
    return;
  }
  const baseDir = path.dirname(path.resolve(file));
  const selection = resolvePublication(opts.format);
  const type = selection.type;

  let html: string;
  let images: Attachment[];
  let coverName: string | undefined;
  let title: string;
  // surfaced on stderr and echoed in --json so agents don't miss silent
  // failures like "attachment missing from media_dirs, image dropped"
  const warnings: string[] = [];
  const emitWarnings = (ws: readonly string[]) => {
    for (const w of ws) {
      console.error(`warn: ${w}`);
      warnings.push(w);
    }
  };

  const chosenTheme = publishTheme(opts, account, selection.format);
  const theme = chosenTheme.theme;
  if (chosenTheme.warning) emitWarnings([chosenTheme.warning]);

  if (type === "image_post") {
    if (selection.format === "cards") {
      const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "publy-cards-"));
      try {
        const cardResult = await renderCards(raw, { ...operationOptions(opts), theme, outDir });
        if (!cardResult.lint.ok) {
          for (const p of cardResult.lint.problems) console.error(`lint: ${p}`);
          agentFailure("not_submitted", "CARD_LINT_FAILED", 4, undefined, cardResult.lint.problems);
          return;
        }
        images = cardResult.cards.map((c) => ({
          name: c.name,
          data: fs.readFileSync(c.file).toString("base64"),
          contentType: "image/png",
        }));
        html = captionToHtml(cardResult.caption);
        coverName = images[0]?.name;
      } finally { fs.rmSync(outDir, { recursive: true, force: true }); }
    } else {
      const rendered = renderMarkdown(raw, { ...operationOptions(opts),
        theme,
        customThemePath: opts.customTheme,
        highlight: opts.highlight,
        mediaDirs: resolveMediaDirs(opts.mediaDir ?? [], config),
        baseDir,
        footnote: false,
        footer: opts.footer,
      });
      try {
        emitWarnings(rendered.warnings);
        ({ html, images, coverName } = textModePayload(rendered, raw, opts.caption));
      } finally { rendered.cleanup(); }
    }
    title = publicationTitle(raw, opts.title, path.basename(file, path.extname(file)));
  } else {
    const rendered = renderMarkdown(raw, { ...operationOptions(opts),
      theme,
      customThemePath: opts.customTheme,
      highlight: opts.highlight,
      mediaDirs: resolveMediaDirs(opts.mediaDir ?? [], config),
      baseDir,
      footnote: opts.footnote !== false,
      footer: opts.footer,
    });
    try {
      emitWarnings(rendered.warnings);
      const attachments: Attachment[] = rendered.attachments.map((a) => ({
        name: a.name,
        data: fs.readFileSync(a.path).toString("base64"),
        contentType: a.contentType,
      }));
      const coverPath = opts.cover || rendered.cover;
      if (coverPath) {
        const resolved = path.isAbsolute(coverPath) ? coverPath : path.resolve(baseDir, coverPath);
        if (!fs.existsSync(resolved)) {
          console.error(`publy: cover not found: ${resolved}`);
          agentFailure("not_submitted", "COVER_NOT_FOUND", 2);
          return;
        }
        const existing = rendered.attachments.find((a) => a.path === resolved);
        if (existing) {
          coverName = existing.name;
        } else {
          const ext = path.extname(resolved).toLowerCase();
          coverName = path.basename(resolved);
          attachments.unshift({
            name: coverName,
            data: fs.readFileSync(resolved).toString("base64"),
            contentType: ext === ".png" ? "image/png" : "image/jpeg",
          });
        }
      }
      html = rendered.html;
      images = attachments;
      title = publicationTitle(raw, opts.title, path.basename(file, path.extname(file)));
    } finally { rendered.cleanup(); }
  }

  // Failed explicit media references stop before any HTTP POST.
  const blockers = warnings.filter(blockingMediaWarning);
  // The official WeChat draft requires a usable cover for articles and at
  // least one image for text-mode image posts. The regular preflight already
  // reports these, so publish must enforce the same invariant.
  if (type === "article" && !coverName && images.length === 0) {
    blockers.push("Missing cover: provide --cover or a local body image.");
  }
  if (type === "image_post" && images.length === 0) {
    blockers.push("No local images found for image-post draft.");
  }
  if (blockers.length) {
    console.error("publy: draft NOT sent; fix the missing or unrenderable media first:");
    for (const warning of blockers) console.error("fix: " + warning);
    console.error("Run `publy check <file>` to inspect local problems, then preview before retrying.");
    agentFailure("not_submitted", "MEDIA_NOT_READY", 4, undefined, blockers);
    return;
  }

  const digest = publicationDigest(raw, operationOptions(opts));

  const payload: PublishRequest = {
    account: accountName,
    type,
    title,
    html,
    images,
    cover: coverName,
    author: opts.author ?? account?.author,
    digest,
    needOpenComment: true,
  };
  if (opts.at) {
    const d = new Date(opts.at);
    if (Number.isNaN(d.getTime())) {
      console.error(`publy: invalid --at datetime "${opts.at}"`);
      agentFailure("not_submitted", "INVALID_SCHEDULE", 1);
      return;
    }
    payload.publishAt = d.toISOString();
  }

  // Fingerprint the final request, including image bytes and schedule.
  // Computing this earlier would miss publishAt/digest/author or cover data.
  payload.idempotencyKey = draftIdempotencyKey(payload);
  const idempotencyKey = payload.idempotencyKey;

  type PublishResult = Partial<PublishResponse> & { code?: string; message?: string; deduped?: boolean; jobId?: string; runAt?: string };
  async function postPublish(serverUrl: string): Promise<{ res: Response; body: PublishResult }> {
    const res = await fetch(new URL("/v1/publish", serverUrl).toString(), {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": apiKey },
      body: JSON.stringify(payload),
      // A lost response is an unknown outcome, not permission to post again.
      signal: AbortSignal.timeout(120_000),
    });
    let rawResponse: unknown;
    try {
      rawResponse = await res.json();
    } catch {
      throw new Error("PUBLY_SERVER_RESPONSE_INVALID");
    }
    if (!rawResponse || typeof rawResponse !== "object" || Array.isArray(rawResponse)) {
      throw new Error("PUBLY_SERVER_RESPONSE_INVALID");
    }
    const body = rawResponse as PublishResult;
    // A 2xx transport response is not a delivery acknowledgement. Require
    // exactly one nonblank, correctly typed identifier before reporting success.
    const mediaOk = typeof body.mediaId === "string" && body.mediaId.trim().length > 0;
    const jobOk = typeof body.jobId === "string" && body.jobId.trim().length > 0;
    if (res.ok && mediaOk === jobOk) {
      throw new Error("PUBLY_SERVER_RESPONSE_INVALID");
    }
    if (res.ok && ((!mediaOk && body.mediaId !== undefined) || (!jobOk && body.jobId !== undefined))) {
      throw new Error("PUBLY_SERVER_RESPONSE_INVALID");
    }
    return { res, body };
  }

  let result: { res: Response; body: PublishResult } | null = null;
  let netErr: unknown = null;
  try {
    result = await postPublish(server);
  } catch (err) {
    netErr = err;
    /* The request may have reached WeChat; do not replay through any route. */
  }
  // NEVER automatically replay an ambiguous publish through a tunnel.
  // A timeout, invalid acknowledgement or dropped response can occur after
  // WeChat accepted the draft. A second route is still a second submission.
  // Operators can establish a tunnel explicitly before a *new* request,
  // after independently reconciling the original request ID.
  if (!result) {
    // network-level failure: the server may or may not have delivered the
    // draft — outcome unknown, never treated as permission to re-send (#7).
    // Surface the underlying cause and the request identity so an agent can
    // reconcile with `publy publish-result <key>` instead of re-publishing.
    const detail = netErr instanceof Error && netErr.message === "PUBLY_SERVER_RESPONSE_INVALID"
      ? "server response was not valid confirmation JSON"
      : "network failed or timed out";
    console.error(`publy: cannot confirm draft delivery (${detail})`);
    console.error("publy: inspect the original draft outcome first. If a tunnel is needed, run `publy tunnel` before a separately reviewed submission.");
    console.error(`publy: outcome UNKNOWN — the draft may already exist. Query before retrying: publy publish-result ${idempotencyKey}`);
    agentFailure("unknown", "NETWORK_OUTCOME_UNKNOWN", 5, idempotencyKey);
    return;
  }
  const { res, body } = result;
  if (!res.ok) {
    // Remote error message bodies are untrusted and may include secrets.
    // Only emit a bounded, machine-safe server error code.
    const code = typeof body.code === "string" && /^[A-Z0-9_]{1,64}$/.test(body.code)
      ? body.code : "SERVER_REJECTED";
    console.error(`publy: draft API returned HTTP ${res.status} (${code})`);
    const confirmedRejection = res.status === 502 && /^WECHAT_[0-9]{1,12}$/.test(code);
    agentFailure((res.status >= 500 && !confirmedRejection) || code === "DRAFT_OUTCOME_UNKNOWN" ? "unknown" : "rejected", code, 5, idempotencyKey);
    return;
  }

  if (opts.json) {
    console.log(JSON.stringify({ schemaVersion: 1, kind: "publish-result", ok: true, status: body.jobId ? "scheduled" : "confirmed", account: accountName, type, format: selection.format, formatSource: selection.source, title, mediaId: body.mediaId, deduped: body.deduped ?? false, scheduled: Boolean(body.jobId), jobId: body.jobId, runAt: body.runAt, requestId: body.requestId ?? idempotencyKey, warnings }));
  } else if (body.jobId) {
    console.log(`已创建定时任务 ${body.jobId}，将在 ${body.runAt} 自动发布到 ${accountName}（publy jobs 查看状态）`);
  } else {
    const deduped = body.deduped ? "（幂等命中，未重复发布）" : "";
    console.log(`已发布到 ${accountName} 草稿箱，Media ID: ${body.mediaId}${deduped}`);
  }
}

// ---------------------------------------------------------------------------


/** Read-only Agent requests must never throw a raw URL/fetch/JSON error
 * to stdout. Remote status codes are not private diagnostics, while server
 * URLs, API keys and response bodies may contain sensitive information.
 */
async function requestServerJson(
  config: CliConfig,
  endpoint: string,
  method: "GET" | "POST" | "DELETE" = "GET",
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; code: string }> {
  if (!config.server || !config.api_key) return { ok: false, code: "SERVER_NOT_CONFIGURED" };
  let target: URL;
  try {
    target = new URL(endpoint, config.server);
    if (target.protocol !== "http:" && target.protocol !== "https:") {
      return { ok: false, code: "CONFIG_INVALID" };
    }
  } catch {
    return { ok: false, code: "CONFIG_INVALID" };
  }
  let response: Response;
  try {
    response = await fetch(target.toString(), {
      method,
      headers: { "x-api-key": config.api_key },
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return { ok: false, code: "SERVER_UNREACHABLE" };
  }
  if (!response.ok) {
    return { ok: false, code: response.status === 401 || response.status === 403
      ? "UNAUTHORIZED" : response.status === 429 ? "RATE_LIMITED"
        : response.status >= 500 ? "SERVER_ERROR" : "SERVER_REJECTED" };
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { ok: false, code: "INVALID_SERVER_RESPONSE" };
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, code: "INVALID_SERVER_RESPONSE" };
  }
  return { ok: true, body: body as Record<string, unknown> };
}
/** A remote job mutation can have occurred before a response was lost.
 * Preserve the job ID and mark uncertain outcomes explicitly for agents.
 */
function reportJobMutationFailure(
  opts: { json?: boolean },
  kind: "job-cancel" | "job-retry",
  jobId: string,
  code: string,
): void {
  const uncertain = ["SERVER_UNREACHABLE", "SERVER_ERROR", "INVALID_SERVER_RESPONSE"].includes(code);
  if (opts.json) console.log(JSON.stringify({
    schemaVersion: 1, ok: false, kind, jobId, code,
    status: uncertain ? "unknown" : "rejected",
  }));
  console.error("publy: " + code);
  process.exitCode = code === "CONFIG_INVALID" ? 1 : 5;
}
function readAgentConfig(
  opts: { json?: boolean },
  kind: string,
): CliConfig | null {
  try {
    return loadConfig();
  } catch {
    reportReadFailure(opts, kind, "CONFIG_INVALID");
    return null;
  }
}
function reportReadFailure(
  opts: { json?: boolean },
  kind: string,
  code: string,
): void {
  if (opts.json) console.log(JSON.stringify({
    schemaVersion: 1, ok: false, kind, code,
  }));
  console.error("publy: " + code);
  process.exitCode = code === "CONFIG_INVALID" ? 1 : 5;
}

/** Exact invocation examples for machine clients. These are examples,
 * not an argv parser or a claim that every legacy command supports JSON.
 */
const AGENT_USAGE: Record<string, string> = {
  capabilities: "publy capabilities --json",
  check: "publy check <file.md> --json",
  render: "publy render <file.md> --json [--out <review.html>]",
  preview: "publy preview <file.md> --json [--out <review.html>]",
  card: "publy card <file.md> --json --out <directory>",
  publish: "publy publish <file.md> --format article|image|cards --account <name> --json",
  "publish-result": "publy publish-result <requestId> --json",
  "draft list": "publy draft list --account <name> --json",
  "draft delete": "publy draft delete <mediaId> --account <name> --json",
  "jobs list": "publy jobs list --json",
  "jobs cancel": "publy jobs cancel <jobId> --json",
  "jobs retry": "publy jobs retry <jobId> --json",
  history: "publy history --json",
  quota: "publy quota --json",
  "account list": "publy account list --json",
  "account add": "publy account add <name> --json [--app-id <id>]",
  "config set": "publy config set <key> <value> --json | publy config set api_key --stdin --json",
  "theme ls": "publy theme ls --json",
  "theme pack": "publy theme pack <css-file> --id <id> --theme-version <version> --name <name> --license <license> --output <file> [--sign-key <pem>] --json",
  "theme add": "publy theme add <file-or-https-url> [--sha256 <hash>] [--trusted-key <base64>] --json",
  "theme update": "publy theme update <file-or-https-url> [--sha256 <hash>] [--trusted-key <base64>] --json",
  "theme remove": "publy theme remove <id> --json",
  "theme preview": "publy theme preview <name> --json",
  tunnel: "publy tunnel --json",
};

/** Stable agent discovery of implemented operations (not a future roadmap).
 *  Prerequisites use stable tokens documented in docs/agent-cli.md; they
 *  describe what must already exist, never a promise of future support. */
const AGENT_COMMANDS = [
  { name: "capabilities", json: true, network: false, effect: "read", prerequisites: [] },
  { name: "check", json: true, network: false, effect: "read", prerequisites: ["markdown-file"] },
  { name: "render", json: true, network: false, effect: "write-html-if-out", prerequisites: ["markdown-file"] },
  { name: "preview", json: true, network: false, effect: "write-private-html", prerequisites: ["markdown-file"] },
  { name: "card", json: true, network: "font-fallback-may-download", effect: "write-png", prerequisites: ["markdown-file"] },
  { name: "publish", json: true, network: true, effect: "create-wechat-draft", prerequisites: ["markdown-file", "configured-server", "api-key", "wechat-account", "publication-format"] },
  { name: "publish-result", json: true, network: true, effect: "read", prerequisites: ["configured-server", "api-key", "request-id"] },
  { name: "jobs list", json: true, network: true, effect: "read", prerequisites: ["configured-server", "api-key"] },
  { name: "jobs cancel", json: true, network: true, effect: "cancel-scheduled-job", prerequisites: ["configured-server", "api-key", "job-id"] },
  { name: "jobs retry", json: true, network: true, effect: "re-admit-job", prerequisites: ["configured-server", "api-key", "job-id"] },
  { name: "history", json: true, network: true, effect: "read", prerequisites: ["configured-server", "api-key"] },
  { name: "quota", json: true, network: true, effect: "read", prerequisites: ["configured-server", "api-key"] },
  { name: "account list", json: true, network: false, effect: "read-local-config", prerequisites: ["local-config"] },
  { name: "account add", json: true, network: false, effect: "write-local-config", prerequisites: ["local-config"] },
  { name: "config set", json: true, network: false, effect: "write-local-config", prerequisites: ["local-config"] },
  { name: "theme ls", json: true, network: false, jsonNetwork: false, effect: "read", prerequisites: [] },
  { name: "theme pack", json: true, network: false, effect: "write-local-theme-bundle", prerequisites: ["css-file"] },
  { name: "theme add", json: true, network: "remote-source-only", effect: "write-local-theme", prerequisites: ["theme-bundle"] },
  { name: "theme update", json: true, network: "remote-source-only", effect: "write-local-theme", prerequisites: ["installed-theme-id"] },
  { name: "theme remove", json: true, network: false, effect: "write-local-theme", prerequisites: ["installed-theme-id"] },
  { name: "theme preview", json: true, network: "font-fallback-may-download", jsonNetwork: false, effect: "write-preview-and-open-browser", jsonEffect: "write-private-html", prerequisites: ["theme-id"] },
  { name: "tunnel", json: true, network: true, effect: "start-ssh-tunnel", prerequisites: ["config.tunnel"] },
] as const;

export function createProgram(): Command {
  const program = new Command();
  program.name("publy").description("Publish Markdown to WeChat Official Accounts").version(pkg.version);
  program.command("capabilities")
    .description("Discover supported CLI operations without login, network or local mutation")
    .option("--json", "versioned machine-readable operations")
    .action((opts: { json?: boolean }) => {
      const result = {
        schemaVersion: 1,
        tool: "publy", version: pkg.version,
        destination: "wechat-official-account-drafts",
        inputs: ["markdown-file"],
        editorIndependent: true,
        publicationFormats: { values: ["article", "image", "cards"], option: "--format", commands: ["check", "preview", "publish"], default: "article", frontmatterControlsPublication: false, requiredForPublish: true, options: ["title", "cover", "theme", "author", "digest", "caption", "caption-file"] },
        firstClassEditors: ["Obsidian"],
        noPublicSend: true,
        commands: AGENT_COMMANDS.map((command) => ({
          ...command,
          usage: AGENT_USAGE[command.name],
          requiresUserApproval: [
            "create-wechat-draft",
            "cancel-scheduled-job",
            "re-admit-job",
            "write-local-config",
            "write-local-theme-bundle",
            "write-local-theme",
            "start-ssh-tunnel",
          ].includes(command.effect),
        })),
      };
      if (opts.json) {
        console.log(JSON.stringify(result));
      } else {
        console.log("Publy CLI — WeChat Official Account drafts only");
        console.log("Use publy capabilities --json for versioned agent metadata.");
        for (const item of AGENT_COMMANDS) {
          console.log(item.name.padEnd(17) + " JSON=" + (item.json ? "yes" : "no") + " effect=" + item.effect);
        }
      }
    });


  const common = (cmd: Command) =>
    cmd
      .option("--title <title>", "title for this operation (otherwise first H1 or filename)")
      .option("--cover <path>", "cover image for this operation")
      .option("--author <name>", "author for this operation")
      .option("--digest <text>", "draft summary for this operation")
      .option("--caption <text>", "image-post or card caption for this operation")
      .option("--caption-file <path>", "read caption from a UTF-8 file; excludes --caption")
      .option("-t, --theme <id>", "theme id (publish falls back to the account's saved theme)")
      .option("--custom-theme <path>", "path to a custom theme CSS file (overrides --theme)")
      .option("--highlight <id>", "code highlight theme", "github")
      .option("--media-dir <dir>", "asset dir for Obsidian-style references (repeatable)", (v: string, prev: string[]) => [...prev, v], [] as string[])
      .option("--footer <text>", "footer text appended after the body")
      .option("--no-footnote", "disable link-to-footnote conversion");

  const checkCmd = program.command("check")
    .description("Check a Markdown document and local media before publishing (offline; no server required)")
    .argument("<file>")
    .option("--json", "machine-readable preflight result")
    .option("--format <format>", "article, image or cards for this operation");
  common(checkCmd);
  checkCmd.action(async (file: string, opts) => cmdCheck(file, opts));

  const renderCmd = program.command("render").description("Render markdown to inline-styled WeChat HTML").argument("<file>").option("-o, --out <path>", "write html to file instead of stdout").option("--json", "single JSON report with a private HTML output path").option("--force", "explicitly replace an existing .html file");
  common(renderCmd);
  renderCmd.action(async (file: string, opts) => cmdRender(file, opts));

  const previewCmd = program.command("preview").description("Render a self-contained local preview with images")
    .argument("<file>")
    .option("-o, --out <path>", "write the local preview to a chosen HTML file")
    .option("--no-open", "do not open a browser after writing the preview")
    .option("--json", "single JSON result; do not open browser")
    .option("--force", "explicitly replace an existing .html preview output")
    .option("--format <format>", "article, image or cards for this operation");
  common(previewCmd);
  previewCmd.action(async (file: string, opts) => cmdPreview(file, opts));

  const cardCmd = program
    .command("card")
    .description("Render image-post card deck (3:4 PNGs) from a sectioned markdown file")
    .argument("<file>")
    .option("-o, --out <dir>", "output directory (default: <file dir>/cards)")
    .option("--preview", "open a contact-sheet preview in the browser")
    .option("--no-lint", "skip lint enforcement (warnings only)")
    .option("--font-file <path>", "override font (repeatable: regular, bold)", (v: string, prev: string[]) => [...prev, v], [] as string[])
    .option("--json", "machine-readable output");
  common(cardCmd);
  cardCmd.action(async (file: string, opts) => cmdCard(file, opts));

  const publishCmd = program
    .command("publish")
    .description("Create a WeChat draft via a Publy server (explicit account required)")
    .argument("<file>")
    .option("--format <format>", "article, image or cards for this operation")
    .option("--account <name>", "required target account for draft creation; never inferred")
    .option("--at <datetime>", "schedule the publish (ISO or \"2026-10-01 09:00\")")
    .option("--server <url>", "publy server base url")
    .option("--api-key <key>", "server api key")
    .option("--json", "machine-readable output");
  common(publishCmd);
  publishCmd.action(async (file: string, opts) => cmdPublish(file, opts));

  // reconcile a lost publish by its idempotency key (#7): answers whether the
  // draft landed without ever re-sending the publish itself
  program
    .command("publish-result")
    .description("query whether a publish with the given idempotency key landed (timeout recovery)")
    .argument("<key>")
    .option("--server <url>", "publy server base url")
    .option("--api-key <key>", "server api key")
    .option("--json", "machine-readable output")
    .action(async (key: string, opts: Record<string, any>) => {
      const config = readAgentConfig(opts, "publish-result");
      if (!config) return;
      const requestConfig = {
        ...config, server: opts.server ?? config.server,
        api_key: opts.apiKey ?? config.api_key,
      };
      const reply = await requestServerJson(requestConfig, `/v1/publish-result/${encodeURIComponent(key)}`);
      if (!reply.ok) { reportReadFailure(opts, "publish-result", reply.code); return; }
      const body = reply.body as { status?: unknown; mediaId?: unknown; account?: unknown; title?: unknown };
      // A claimed "confirmed" status without a usable mediaId is still
      // UNKNOWN. Never spread an untrusted server object over agent fields:
      // it could override ok/schemaVersion or leak unrelated response data.
      const confirmed = body.status === "confirmed" &&
        typeof body.mediaId === "string" && body.mediaId.trim().length > 0;
      const account = typeof body.account === "string" ? body.account : undefined;
      const title = typeof body.title === "string" ? body.title : undefined;
      if (opts.json) {
        console.log(JSON.stringify({
          schemaVersion: 1, kind: "publish-result", ok: confirmed,
          status: confirmed ? "confirmed" : "unknown",
          mediaId: confirmed ? body.mediaId : undefined, account, title,
        }));
        if (!confirmed) process.exitCode = 4;
      } else if (confirmed) {
        console.log(`已确认：《${title ?? "?"}》在 ${account ?? "?"} 草稿箱，Media ID: ${body.mediaId}`);
      } else {
        console.log("结果未知：服务端没有可验证的草稿 Media ID。请先在公众号草稿箱人工核对，不能据此自动重投。");
        process.exitCode = 4;
      }
    });

  const draftCmd = program.command("draft").description("inspect and clean an account's WeChat draft box (reconciliation evidence)");
  draftCmd
    .command("list")
    .description("list drafts in the account's WeChat draft box (read-only)")
    .option("--account <name>", "target account (defaults to config default_account)")
    .option("--limit <n>", "max drafts to list (1-200)", "100")
    .option("--server <url>", "publy server base url")
    .option("--api-key <key>", "server api key")
    .option("--json", "machine-readable output")
    .action(async (opts: Record<string, any>) => {
      const config = readAgentConfig(opts, "draft-list");
      if (!config) return;
      const account = opts.account ?? config.default_account;
      if (!account) {
        if (opts.json) console.log(JSON.stringify({ schemaVersion: 1, ok: false, kind: "draft-list", code: "NO_ACCOUNT" }));
        console.error("publy: NO_ACCOUNT — pass --account or set default_account (publy config set default_account <name>)");
        process.exitCode = 2;
        return;
      }
      const limit = Math.min(Math.max(parseInt(opts.limit, 10) || 100, 1), 200);
      const requestConfig = { ...config, server: opts.server ?? config.server, api_key: opts.apiKey ?? config.api_key };
      const reply = await requestServerJson(requestConfig, `/v1/drafts?account=${encodeURIComponent(account)}&limit=${limit}`);
      if (!reply.ok) { reportReadFailure(opts, "draft-list", reply.code); return; }
      const body = reply.body as { account?: unknown; totalCount?: unknown; complete?: unknown; items?: unknown };
      // Never spread untrusted server objects into agent-facing JSON: pick
      // and type-check each field, dropping malformed entries.
      const rawItems = Array.isArray(body.items) ? body.items : [];
      const drafts = rawItems.flatMap((item) => {
        if (!item || typeof item !== "object") return [];
        const it = item as { mediaId?: unknown; title?: unknown; updateTime?: unknown };
        if (typeof it.mediaId !== "string" || it.mediaId.trim().length === 0) return [];
        return [{
          mediaId: it.mediaId,
          title: typeof it.title === "string" ? it.title : "",
          updateTime: typeof it.updateTime === "number" && Number.isFinite(it.updateTime) ? it.updateTime : 0,
        }];
      });
      const totalCount = typeof body.totalCount === "number" && Number.isFinite(body.totalCount) ? body.totalCount : drafts.length;
      const complete = body.complete === true;
      if (opts.json) {
        console.log(JSON.stringify({
          schemaVersion: 1, kind: "draft-list", ok: true,
          account: typeof body.account === "string" ? body.account : account,
          totalCount, complete, drafts,
        }));
      } else if (!drafts.length) {
        console.log(`草稿箱为空或范围内没有草稿（${account}）。`);
      } else {
        for (const d of drafts) {
          const when = d.updateTime > 0 ? new Date(d.updateTime * 1000).toISOString().slice(0, 16).replace("T", " ") : "?";
          console.log(`${d.mediaId}  ${when}  ${d.title}`);
        }
        if (!complete) console.error(`publy: 草稿箱共约 ${totalCount} 条，本次列出 ${drafts.length} 条（--limit 可放大到 200）。`);
      }
    });
  draftCmd
    .command("delete")
    .description("delete one draft by media id (irreversible on WeChat's side; list first and pick deliberately)")
    .argument("<mediaId>")
    .option("--account <name>", "target account (defaults to config default_account)")
    .option("--server <url>", "publy server base url")
    .option("--api-key <key>", "server api key")
    .option("--json", "machine-readable outcome")
    .action(async (mediaId: string, opts: Record<string, any>) => {
      const config = readAgentConfig(opts, "draft-delete");
      if (!config) return;
      const account = opts.account ?? config.default_account;
      const report = (code: string) => {
        // A lost DELETE response is genuinely unknown: the draft may or may
        // not be gone on WeChat's side. Report that, never a clean failure.
        const uncertain = ["SERVER_UNREACHABLE", "SERVER_ERROR", "INVALID_SERVER_RESPONSE"].includes(code);
        if (opts.json) console.log(JSON.stringify({
          schemaVersion: 1, ok: false, kind: "draft-delete", mediaId, code,
          status: uncertain ? "unknown" : "rejected",
        }));
        console.error("publy: " + code);
        process.exitCode = code === "CONFIG_INVALID" || code === "NO_ACCOUNT" ? 1 : 5;
      };
      if (!account) { report("NO_ACCOUNT"); return; }
      const requestConfig = { ...config, server: opts.server ?? config.server, api_key: opts.apiKey ?? config.api_key };
      const reply = await requestServerJson(requestConfig, `/v1/drafts/${encodeURIComponent(mediaId)}?account=${encodeURIComponent(account)}`, "DELETE");
      if (!reply.ok) { report(reply.code); return; }
      if (reply.body.deleted !== true) { report("SERVER_REJECTED"); return; }
      if (opts.json) {
        console.log(JSON.stringify({
          schemaVersion: 1, ok: true, kind: "draft-delete", status: "deleted",
          account: typeof reply.body.account === "string" ? reply.body.account : account, mediaId,
        }));
      } else {
        console.log(`已删除 ${account} 草稿箱中的 ${mediaId}（微信侧不可撤销）。`);
      }
    });

  program
    .command("tunnel")
    .description("bring up the configured SSH tunnel (config.tunnel) and verify it")
    .option("--json", "structured tunnel status (may start SSH and use the network)")
    .action(async (opts: { json?: boolean }) => {
      let config: CliConfig;
      try { config = loadConfig(); }
      catch {
        if (opts.json) console.log(JSON.stringify({ schemaVersion: 1, kind: "tunnel", ok: false, code: "CONFIG_INVALID", networkUsed: false, submitted: false }));
        else console.error("publy: invalid local configuration");
        process.exit(1);
      }
      if (!config.tunnel) {
        if (opts.json) console.log(JSON.stringify({ schemaVersion: 1, kind: "tunnel", ok: false, code: "TUNNEL_NOT_CONFIGURED", networkUsed: false, submitted: false }));
        else console.error('publy: no tunnel configured. Add to ~/.publy/config.json:\n  "tunnel": { "ssh_target": "user@host", "local_port": 18081, "remote_port": 8081 }');
        process.exit(1);
      }
      const result = await ensureTunnel(config);
      const { local_port, remote_port, ssh_target, server } = config.tunnel;
      if (opts.json) console.log(JSON.stringify({
        schemaVersion: 1, kind: "tunnel", ok: result.ok,
        ...(result.ok ? { status: "up" } : { status: "down", code: "TUNNEL_UNREACHABLE" }),
        localPort: local_port, remotePort: remote_port,
        server: server ?? `http://127.0.0.1:${local_port}`,
        startedByThisCall: result.started,
        networkUsed: result.started, submitted: false,
      }));
      else console.log(result.ok
        ? `tunnel up: localhost:${local_port} → ${ssh_target}:${remote_port}`
        : `tunnel FAILED: could not reach ${ssh_target} or bind localhost:${local_port}`);
      process.exit(result.ok ? 0 : 5);
    });

  const jobsCmd = program.command("jobs").description("manage scheduled publishes");
  jobsCmd.command("list").description("list scheduled jobs").option("--json", "machine-readable job list").action(async (opts: {json?: boolean}) => {
    const config = readAgentConfig(opts, "jobs");
    if (!config) return;
    const reply = await requestServerJson(config, "/v1/jobs");
    if (!reply.ok) { reportReadFailure(opts, "jobs", reply.code); return; }
    const body = reply.body as { jobs?: JobInfo[] };
    if (opts.json) {
      console.log(JSON.stringify({ schemaVersion: 1, ok: true, kind: "jobs", jobs: body.jobs ?? [] }));
    } else {
      for (const j of body.jobs ?? []) {
        console.log(`${j.id.slice(0, 8)}  ${j.status.padEnd(8)} ${j.runAt}  ${j.title}${j.error ? ` — ${j.error}` : ""}`);
      }
      if (!body.jobs?.length) console.log("(no jobs)");
    }
  });
  jobsCmd
    .command("cancel")
    .argument("<id>")
    .description("cancel a pending job")
    .option("--json", "machine-readable cancellation outcome (changes server state)")
    .action(async (id: string, opts: { json?: boolean }) => {
      let config: CliConfig;
      try { config = loadConfig(); }
      catch { reportJobMutationFailure(opts, "job-cancel", id, "CONFIG_INVALID"); return; }
      const reply = await requestServerJson(config, `/v1/jobs/${encodeURIComponent(id)}`, "DELETE");
      if (!reply.ok) { reportJobMutationFailure(opts, "job-cancel", id, reply.code); return; }
      if (reply.body.ok !== true) {
        reportJobMutationFailure(opts, "job-cancel", id, "SERVER_REJECTED");
        return;
      }
      if (opts.json) {
        console.log(JSON.stringify({ schemaVersion: 1, ok: true, kind: "job-cancel", status: "cancelled", jobId: id }));
      } else {
        console.log("cancelled");
      }
    });
  // Interrupted jobs are not safe to re-send: the server may only
  // reconcile a matching confirmed local delivery. A 409 result means no
  // draft was re-submitted; consult WeChat drafts before taking action.
  jobsCmd
    .command("retry")
    .argument("<id>")
    .description("reconcile confirmed interrupted jobs or retry proven pre-publish failures; never blindly re-send")
    .option("--json", "machine-readable retry outcome (changes server state)")
    .action(async (id: string, opts: { json?: boolean }) => {
      let config: CliConfig;
      try { config = loadConfig(); }
      catch { reportJobMutationFailure(opts, "job-retry", id, "CONFIG_INVALID"); return; }
      const reply = await requestServerJson(config, `/v1/jobs/${encodeURIComponent(id)}/retry`, "POST");
      if (!reply.ok) { reportJobMutationFailure(opts, "job-retry", id, reply.code); return; }
      const body = reply.body as { ok?: boolean; job?: JobInfo };
      if (body.ok !== true) {
        reportJobMutationFailure(opts, "job-retry", id, "SERVER_REJECTED");
        return;
      }
      if (!body.job?.id) {
        reportJobMutationFailure(opts, "job-retry", id, "INVALID_SERVER_RESPONSE");
        return;
      }
      if (opts.json) {
        console.log(JSON.stringify({
          schemaVersion: 1, ok: true, kind: "job-retry",
          status: body.job.status, jobId: body.job.id,
        }));
      } else {
        console.log(`job ${body.job.id.slice(0, 8)} re-admitted (${body.job.status})`);
      }
    });

  program
    .command("history")
    .description("show recent publish history from the server audit log")
    .option("-n, --limit <count>", "number of entries", "20")
    .option("--json", "machine-readable history")
    .action(async (opts) => {
      const config = readAgentConfig(opts, "history");
      if (!config) return;
      const reply = await requestServerJson(config, `/v1/history?limit=${encodeURIComponent(opts.limit)}`);
      if (!reply.ok) { reportReadFailure(opts, "history", reply.code); return; }
      const body = reply.body as { history?: { ts: string; event: string; account?: string; title?: string; mediaId?: string; error?: string }[] };
      if (opts.json) {
        console.log(JSON.stringify({ schemaVersion: 1, ok: true, kind: "history", history: body.history ?? [] }));
      } else {
        for (const h of body.history ?? []) {
          console.log(`${h.ts}  ${h.event.padEnd(9)} ${(h.account ?? "").padEnd(16)} ${h.title ?? h.error ?? ""} ${h.mediaId ?? ""}`);
        }
      }
    });

  program
    .command("quota")
    .description("show your plan and this month's usage")
    .option("--json", "machine-readable quota")
    .action(async (opts: {json?: boolean}) => {
      const config = readAgentConfig(opts, "quota");
      if (!config) return;
      const reply = await requestServerJson(config, "/v1/quota");
      if (!reply.ok) { reportReadFailure(opts, "quota", reply.code); return; }
      const body = reply.body as { admin?: boolean; plan?: string; used?: number; limit?: number; expiresAt?: number; unlimited?: boolean };
      if (opts.json) {
        console.log(JSON.stringify({ schemaVersion: 1, ok: true, kind: "quota", ...body }));
      } else if (body.unlimited) {
        console.log("admin key：无配额限制");
      } else {
        const expiry = body.expiresAt ? `，Pro 到期 ${new Date(body.expiresAt).toLocaleDateString()}` : "";
        console.log(`套餐 ${body.plan}：本月已用 ${body.used} / ${body.limit}${expiry}`);
        console.log(`购买/升级：${new URL("/", config.server!).toString()}`);
      }
    });

  const configCmd = program.command("config").description("Manage ~/.publy/config.json");
  configCmd
    .command("set")
    .argument("<key>")
    .argument("[value]")
    .description("set server / api_key / default_account / media_dirs (comma-separated)")
    .option("--stdin", "read an API key from piped standard input")
    .option("--json", "structured result with no credential values")
    .action(cmdConfigSet);

  const accountCmd = program.command("account").description("Manage accounts");
  accountCmd
    .command("add")
    .argument("<name>")
    .option("--app-id <id>")
    .option("--author <name>")
    .option("--theme <id>")
    .option("--json", "structured local account mutation without credentials")
    .description("add or update an account")
    .action(async (name: string, opts) => cmdAccountAdd(name, opts));
  accountCmd.command("list").description("list accounts").option("--json", "machine-readable account aliases (no secrets)").action(async (opts: {json?: boolean}) => {
    const config = readAgentConfig(opts, "accounts");
    if (!config) return;
    if (opts.json) {
      console.log(JSON.stringify({
        schemaVersion: 1, ok: true, kind: "accounts",
        defaultAccount: config.default_account ?? null,
        accounts: (config.accounts ?? []).map(({ name, theme }) => ({ name, theme: theme ?? null })),
      }));
    } else {
      for (const a of config.accounts ?? []) {
        console.log(`${a.name === config.default_account ? "*" : " "} ${a.name}  ${a.app_id ?? ""}  theme=${a.theme ?? "-"}`);
      }
    }
  });

  const themeCmd = program.command("theme").description("Manage bundled themes");
  themeCmd.command("ls")
    .description("list bundled article and card themes (always offline)")
    .option("--json", "offline JSON list of bundled themes")
    .action(async (opts: { json?: boolean }) => {
      const { BUILTIN_THEMES, BUILTIN_CARD_THEMES, listInstalledThemes } = await import("@publy/core");
      let installed: { id: string; version: string; name: string; license: string }[];
      try { installed = listInstalledThemes().map(({ id, version, name, license }) => ({ id, version, name, license })); }
      catch {
        if (opts.json) console.log(JSON.stringify({ schemaVersion: 1, kind: "themes", ok: false, code: "THEME_LIST_FAILED", networkUsed: false, submitted: false }));
        else console.error("publy: an installed theme is unreadable or invalid; remove it by ID and reinstall a trusted bundle.");
        process.exitCode = 2; return;
      }
      const articleThemes = [...BUILTIN_THEMES];
      const cardThemes = Object.keys(BUILTIN_CARD_THEMES);
      if (opts.json) {
        console.log(JSON.stringify({
          schemaVersion: 1, kind: "themes", ok: true,
          articleThemes, cardThemes, installedArticleThemes: installed,
          source: "bundled", networkUsed: false, submitted: false,
        }));
        return;
      }
      console.log("Article themes (built-in):", articleThemes.join(", "));
      console.log("Card themes (built-in):", cardThemes.join(", "));
      if (installed.length) console.log("Installed article themes:", installed.map(t => `${t.id} (${t.version})`).join(", "));
    });

  themeCmd.command("pack").argument("<css-file>").requiredOption("--id <id>").requiredOption("--theme-version <version>")
    .requiredOption("--name <name>").requiredOption("--license <license>").requiredOption("--output <file>")
    .option("--sign-key <pem>", "Ed25519 private key (PKCS#8 PEM); emits a signed v2 bundle")
    .option("--json")
    .action((file: string, opts: { id: string; themeVersion: string; name: string; license: string; output: string; signKey?: string; json?: boolean }) => cmdThemePack(file, opts));
  for (const action of ["add", "update"] as const) {
    themeCmd.command(action).argument("<file-or-https-url>").option("--sha256 <hash>", "required for HTTPS; SHA-256 of the bundle file")
      .option("--trusted-key <base64>", "require a v2 bundle signed by this Ed25519 public key (SPKI DER, base64)")
      .option("--json").action((source: string, opts: { json?: boolean; sha256?: string; trustedKey?: string }) => cmdThemeBundle(action, source, opts));
  }
  themeCmd.command("remove").argument("<id>").option("--json").action((id: string, opts: { json?: boolean }) => cmdThemeBundle("remove", id, opts));

  themeCmd
    .command("preview")
    .argument("<name>")
    .description("render the theme sample locally and open it in the browser")
    .option("--json", "offline structured preview without opening a browser")
    .action(async (name: string, opts: { json?: boolean }) => cmdThemePreview(name, opts));

  return program;
}

import { pathToFileURL } from "node:url";

// resolve argv[1] through symlinks before comparing: npm -g installs the bin
// as a symlink while import.meta.url is the real path — without realpath they
// never match and the CLI silently exits with no output
const invokedAs = process.argv[1]
  ? pathToFileURL(fs.realpathSync(path.resolve(process.argv[1]))).href
  : "";
if (import.meta.url === invokedAs) {
  createProgram().parseAsync(process.argv).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
