# Send WeChat drafts with an agent

[简体中文](README.zh-CN.md) · [Read the `publy-publish` skill](publy-publish/SKILL.md)

Give your agent a Markdown file to check its attachments, preview the layout, and send it to the WeChat Official Account draft box you choose. Use any editor. The skill and local preview are free. For draft delivery, choose [Publy hosting](https://publy.jrtx.site/hosted.html) at ¥29 per calendar month or run the [open-source server](../docs/guide.md#configure-your-server) on your own infrastructure.

## Install once

1. Install Node.js 22+, pnpm 11, and Git. Build the CLI from the [official Publy repository](https://github.com/turlamai/publy). The CLI currently requires a source build.

   ```sh
   git clone https://github.com/turlamai/publy.git
   cd publy
   pnpm install --frozen-lockfile
   pnpm -r build
   node packages/cli/dist/index.js capabilities --json
   ```

2. Copy the repository's `skills/publy-publish` directory into your agent's skill directory. For Codex, use `~/.agents/skills/` for your own skills or `.agents/skills/` in the current project. For Claude Code, use `~/.claude/skills/` or `.claude/skills/`, respectively. Start a new session if needed. If `publy` is not on PATH, give the agent the absolute path to the built `packages/cli/dist/index.js` so it can call the CLI with `node`.

## Try it with a note

Start with an article that already has a local image or supply a local cover file.

> Use publy-publish to preview article.md as a WeChat article with cover.png as the cover. Show me the preview.

Local review needs no account. For delivery, follow the [WeChat connection guide](../docs/wechat-setup.md) and configure Publy in your local CLI. Use `https://publy-api.jrtx.site` for Publy hosting or your own service URL for self-hosting. Use the account name shown on your connection page.

```sh
publy config set server https://publy-api.jrtx.site
publy account add "My WeChat account"
publy account list --json
```

When using the built Node entrypoint, replace `publy` above with `node "/absolute/path/to/publy/packages/cli/dist/index.js"`. Set your Publy Key in your own terminal via [client configuration](../docs/guide.md#configure-the-client-and-deliver-one-draft). This CLI reads the key through a command argument and writes it to your local configuration. Keep that file private and keep your key out of shell history and agent chat. The agent uses the configured key. Enter your WeChat AppSecret on the account connection page.

After reviewing the preview, explicitly ask for delivery.

> Send article.md to the draft box for “My WeChat account” using the layout and cover we just reviewed.

Open the account's WeChat draft box to verify. If the result is unknown, have the agent look up the original request ID and check for an existing draft before trying again.
