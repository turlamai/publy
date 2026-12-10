# Publy

不绑定写作软件的 Markdown → 微信公众号草稿工具：本地检查与排版、Obsidian 集成、自托管草稿投递。可在网页免费排版，按需开通托管草稿投递。

[![License](https://img.shields.io/badge/license-AGPL--3.0-blue)](LICENSE) ![status](https://img.shields.io/badge/status-pipeline%20implemented-blue)

[English](README.md) · **中文**

- **专注 Obsidian 写作。** 插件是推荐入口，也可由 Agent 或命令行直接使用原始文件。用 `publy check a.md` 检查图片与封面，再决定是否预览和投递草稿。当前 CLI 仍是开发者源码构建版本。
- **图片消息是一等公民。** `publy card post.md` 确定性渲染主题化 3:4 卡片——像素级正确的汉字，秒级出图，不靠 AI 生图。
- **无需 npm 主题发布。** 内置主题可离线使用；CLI 开发版支持创建、添加、预览、更新和删除纯内容文章主题包，HTTPS 下载必须提供 SHA-256。Obsidian 可选择通过校验的本地主题；目前没有签名主题下载或安装目录，详见[使用指南](docs/USER-GUIDE.zh-CN.md#使用独立文章主题cli-开发版)。
- **开源核心，不做锁定。** CLI 与自托管 server 开源（AGPL-3.0），与云服务同一协议。未来托管服务的价值是：IP 白名单稳定出口、AppSecret 托管、token 生命周期、定时、多账号。

合规：只走微信公众号官方 API，不做账号模拟，不做浏览器自动化。

状态：网页排版台和托管购买已开放。可从 [Obsidian 社区目录](https://community.obsidian.md/plugins/publy) 安装 Publy。本地预览与富文本复制支持离线使用。桌面插件会读取本地素材与可选主题，并写入临时渲染产物。内嵌渲染器超过 Obsidian Sync Standard 的 5 MB 单文件限制。

**使用任意 Markdown 文件：** [跨编辑器使用与商业级验收](docs/editor-workflows.zh-CN.md) · [English](docs/editor-workflows.md)。Obsidian 是可选入口，Publy 不依赖特定编辑器；还需真实干净电脑验收。

[公众号连接与 IP 白名单手把手教程](docs/wechat-setup.zh-CN.md)

## 开始使用

CLI、默认主题、Obsidian 和自托管按现行许可证保持免费。Personal 托管每个自然月 ¥29，手动续费。

| 路径 | 时间 | 需要准备 |
| --- | --- | --- |
| [网页免费排版台](https://publy-api.jrtx.site/workbench/) | 即开即用 | 浏览器和 Markdown。排版和复制无需登录。 |
| [Obsidian 插件](https://publy.jrtx.site/start.html?lang=zh) | 约 5 分钟 | Obsidian 桌面版 1.5+；仅草稿投递时需要服务器 |
| [CLI + 官方 Skill](https://publy.jrtx.site/start.html?lang=zh) | 约 10 分钟 | Node 22+ 与 pnpm（源码构建，暂无签名安装包） |
| [自托管服务器](https://publy.jrtx.site/start.html?lang=zh) | 约 20 分钟 | Linux、Node 22/24、一个公众号 |
| [托管服务](https://publy.jrtx.site/hosted.html?lang=zh) | — | 验证邮箱，并连接具备草稿接口权限的公众号 |

[API 指南](https://publy.jrtx.site/api.html?lang=zh)覆盖鉴权、创建草稿、未知结果对账与排程任务。服务端需要稳定出口 IP，以及公众号实际具备的官方 API 权限。

[安装、首次使用、隐私与备份恢复](docs/USER-GUIDE.zh-CN.md) · [English](docs/USER-GUIDE.md)

[Publy 发布技能](skills/publy-publish/SKILL.md)帮助兼容的 Agent 检查、预览并在授权后创建公众号草稿。 · [Agent 技能配置](skills/README.zh-CN.md)

## 三分钟上手

```bash
publy config set server https://your-server.example
publy config set api_key "$PUBLY_API_KEY"   # POSIX shell：先设置此环境变量
publy account add me --app-id wx... --theme claude
publy check article.md
publy preview article.md     # 仅本地预览，不创建草稿
publy publish article.md --format article --account me  # 明确授权后才执行：只创建公众号草稿，不群发
```

PowerShell 请将 `"$PUBLY_API_KEY"` 换成 `"$env:PUBLY_API_KEY"`。CLI 会通过命令行参数接收密钥，可能被本机进程查看；不要把真实凭据粘贴到共享日志中。

图片消息：可在本次操作中选择 `--format image`（图片与配文）或 `--format cards`（卡片），无需改原文；笔记属性不再控制投递，配文使用 `--caption` / `--caption-file` 或首个分节前的文字。卡片正文按 `## cover` / `## point` / `## list` / `## ending` 分节，`publy card post.md --preview` 出拼版预览，`publy publish post.md --format cards --account me` 投递到草稿箱（需先确认账号与授权）。

完整手册：[English manual](docs/guide.md) · [中文手册](docs/guide.zh-CN.md) · 主题画廊：[themes.publy.jrtx.site](https://themes.publy.jrtx.site/)

设计文档：

- [docs/design.md](docs/design.md) — 产品设计：定位、形态、CLI 契约、图片消息管线、主题机制、架构
- [docs/business.md](docs/business.md) — 开源边界、定价、GTM
- [docs/roadmap.md](docs/roadmap.md) — 当前交付与商业门禁

## 支付接入验证

[Commerce 联调说明](scripts/README.md)列出固定依赖版本的 Vibe Pay 下单与签名权益验证。
测试仅使用临时数据和本机回环，不连接支付宝或微信，不开启支付，也不代表商户已获准入。

## License

AGPL-3.0
