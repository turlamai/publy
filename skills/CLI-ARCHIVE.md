# 用 Publy CLI 投递公众号草稿

[English](#publy-cli-for-wechat-drafts)

解压后保留文件夹的完整结构。macOS 和 Linux 使用 `publy`，Windows 使用 `publy.exe`。CLI 自带运行时，无需安装 Node.js。

1. 将 `skills/publy-publish` 文件夹复制到 Agent 的技能目录。Codex 的个人目录为 `~/.agents/skills/`，Claude Code 的个人目录为 `~/.claude/skills/`。
2. 把解压后启动器的完整路径告诉 Agent。先请它用 `publy-publish` 预览一篇有本地图或封面的 Markdown，并给你预览文件。
3. 要投递，再[连接公众号](https://publy.jrtx.site/wechat.html?lang=zh)，在自己的终端配置服务器和 Key。向 Agent 指定文章与公众号，让它送进草稿箱。

[配置服务器和 Key](https://github.com/turlamai/publy/blob/main/docs/guide.zh-CN.md#3-配置客户端) · [官网下载及使用指南](https://publy.jrtx.site/user-guide.html?lang=zh)

# Publy CLI for WeChat drafts

Keep the extracted folder together. Use `publy` on macOS or Linux and `publy.exe` on Windows. The package includes its runtime.

1. Copy `skills/publy-publish` to your agent's skill directory. Codex uses `~/.agents/skills/` for personal skills. Claude Code uses `~/.claude/skills/`.
2. Give your agent the absolute path to the extracted launcher. Ask it to use `publy-publish` to preview a Markdown article with a local image or cover, then share the preview path.
3. For delivery, [connect your WeChat account](https://publy.jrtx.site/wechat.html) and configure your server and Key in your own terminal. Ask the agent to send the named article to the draft box of the named account.

[Configure the server and Key](https://github.com/turlamai/publy/blob/main/docs/guide.md#configure-the-client-and-deliver-one-draft) · [Publy user guide](https://publy.jrtx.site/user-guide.html)
