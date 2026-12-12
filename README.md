# Publy

Editor-independent Markdown-to-WeChat draft publishing: local rendering and preflight, an Obsidian integration, and a self-hosted delivery service. A free browser workbench and optional hosted draft delivery are available.

[![License](https://img.shields.io/badge/license-AGPL--3.0-blue)](LICENSE) ![status](https://img.shields.io/badge/status-pipeline%20implemented-blue)

**English** · [中文](README.zh-CN.md)

- **Publish from your agent.** Give it a Markdown file, review the layout, then ask it to send the draft to a named WeChat Official Account. Use the [official Publy skill](skills/README.md) with the [portable CLI](https://publy.jrtx.site/start.html#agent-cli).
- **The Obsidian plugin renders and delivers the current note to WeChat drafts in place**: in-app article preview, image-post card deck preview, rich-text copy, publish progress — no browser needed.
- **Image posts as a first-class citizen.** `publy card post.md` renders themed 3:4 card PNGs deterministically — pixel-perfect Chinese text, seconds per deck, no AI image generation.
- **Use themes without registry packages.** Built-in themes work offline; the development CLI can also pack, add, preview, update and remove content-only article theme bundles. HTTPS downloads require a user-supplied SHA-256. Obsidian can select validated local bundles; signed theme downloads and an installation catalogue are not available; see the [user guide](docs/USER-GUIDE.md#use-a-standalone-article-theme-cli-development-build).
- **Open core, no lock-in.** The CLI and a self-hostable server are open source (AGPL-3.0) and speak the same protocol as the hosted cloud. The optional managed service provides a stable egress IP and handles delivery to your WeChat Official Account.

Compliance: Publy only uses official WeChat MP APIs. No account simulation, no browser automation.

Publy is listed in [Obsidian Community Plugins](https://community.obsidian.md/plugins/publy). Local preview and rich-text copy are free without an account or network access. Direct draft delivery needs network access and a connected WeChat Official Account. Use your own open-source Publy server for free, or verify your email to purchase optional Publy hosting for ¥29 per calendar month. The desktop plugin reads local media and optional theme files and creates temporary render outputs. Its bundled renderer exceeds the 5 MB Obsidian Sync Standard per-file limit.

**Use any Markdown file:** [English workflow and acceptance criteria](docs/editor-workflows.md) · [中文](docs/editor-workflows.zh-CN.md). Obsidian is optional; Publy does not require a particular editor.

[Step-by-step WeChat connection and IP whitelist](docs/wechat-setup.md)

## Start here

CLI, default themes, Obsidian and self-hosting remain free under their existing licences. Hosted Personal costs ¥29 per calendar month, with manual renewal.

| Path | Time | You need |
| --- | --- | --- |
| [Browser workbench](https://publy-api.jrtx.site/workbench/) | Right away | A browser and Markdown. No account for formatting and copy. |
| [Obsidian plugin](https://publy.jrtx.site/start.html) | ~5 min | Obsidian desktop 1.7.2+; a server only for draft delivery |
| [Agent with the official Publy skill](skills/README.md) | Setup once | [Portable CLI download](https://publy.jrtx.site/start.html#agent-cli) |
| [Self-host the server](https://publy.jrtx.site/start.html) | ~20 min | Linux, Node 22/24, a WeChat Official Account |
| [Hosted service](https://publy.jrtx.site/hosted.html) | — | Verify your email and connect an Official Account with draft API access |

The [API guide](https://publy.jrtx.site/api.html) covers authentication, draft creation, unknown-result reconciliation and scheduled jobs. A server needs a stable outbound IP and the account’s actual official API permissions.

[Installation, first use, privacy, backup and recovery](docs/USER-GUIDE.md) · [简体中文](docs/USER-GUIDE.zh-CN.md)

The [Publy publishing skill](skills/publy-publish/SKILL.md) helps compatible agents check, preview and create authorized WeChat drafts. · [Agent skill setup](skills/README.md)

## Quick start

In your own terminal, [save your Publy Key](docs/guide.md#save-the-publy-key-in-your-own-terminal) before sending the first draft.

```bash
publy config set server https://your-server.example
publy account add me --app-id wx... --theme claude
publy check article.md
publy preview article.md     # review locally; no draft is submitted
publy publish article.md --format article --account me  # only after approval: create a WeChat draft, not a public post
```

For text cards, write `## cover` / `## point` / `## list` / `## ending` sections. Supply `--caption` or `--caption-file` (or place the caption before the first section). Use `--format cards` for check, preview and publish; specify `--account` and authorize draft creation. Note properties never select the format.

Full manual: [English manual](docs/guide.md) · [中文手册](docs/guide.zh-CN.md) · Theme gallery: [themes.publy.jrtx.site](https://themes.publy.jrtx.site/)

## Payment integration checks

The [Commerce probe guide](scripts/README.md) documents pinned, loopback-only
Vibe Pay checkout and signed-rights checks. They use temporary fixtures and do
not contact Alipay or WeChat, enable checkout, or prove merchant admission.

## License

AGPL-3.0
