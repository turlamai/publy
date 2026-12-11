# 用 Agent 投递公众号草稿

[English](README.md) · [查看 `publy-publish` 技能](publy-publish/SKILL.md)

把 Markdown 文件交给使用 Publy 的 Agent，让它检查附件、预览排版，再按你的指令送进指定公众号的草稿箱。可用任意编辑器写作。技能和本地预览免费，投递可选 ¥29／自然月的[官方托管](https://publy.jrtx.site/hosted.html?lang=zh)或免费部署[开源服务端](../docs/guide.zh-CN.md#自托管服务器)。

## 安装一次

1. 安装 Node.js 22+、pnpm 11 和 Git，从[官方仓库](https://github.com/turlamai/publy)构建 Publy CLI。现阶段 CLI 从源码构建。

   ```sh
   git clone https://github.com/turlamai/publy.git
   cd publy
   pnpm install --frozen-lockfile
   pnpm -r build
   node packages/cli/dist/index.js capabilities --json
   ```

2. 把仓库里的 `skills/publy-publish` 文件夹复制到 Agent 的技能目录。Codex 可放在个人技能目录 `~/.agents/skills/` 或当前项目的 `.agents/skills/`，Claude Code 可放在 `~/.claude/skills/` 或当前项目的 `.claude/skills/`。需要时重新启动会话。若 `publy` 命令尚未加入 PATH，把构建出的 `packages/cli/dist/index.js` 完整路径告诉 Agent，它可以通过 `node` 调用。

## 第一次用

先试一篇带本地图或封面的文章。也可以给出封面的本地路径。

> 用 publy-publish 预览「文章.md」作为公众号文章，封面用「封面.png」。把预览给我看。

只排版时无需账号。要直接投递，按[公众号连接指南](../docs/wechat-setup.zh-CN.md)连接公众号并在本机配置 Publy CLI。官方托管服务根地址为 `https://publy-api.jrtx.site`。自部署使用自己的服务地址。账号名称与连接页显示的名称一致。

```sh
publy config set server https://publy-api.jrtx.site
publy account add "我的公众号"
publy account list --json
```

如果通过 `node` 调用 CLI，把上述命令开头的 `publy` 替换为 `node "完整路径/packages/cli/dist/index.js"`。请在你自己的终端配置 Publy Key，见[配置客户端](../docs/guide.zh-CN.md#3-配置客户端)。该版本从命令参数读取 Key 并写入本机配置，请保管配置文件，避免把真实 Key 留在命令历史或分享给 Agent。Agent 投递时使用已配置的 Key，微信 AppSecret 在公众号连接页处理。

确认预览后，给出明确的投递指令。

> 用刚才的排版和封面，把「文章.md」送进「我的公众号」的草稿箱。

成功后到微信公众平台的草稿箱核对。如果返回「结果未知」，让 Agent 用原请求编号查询，先核对是否已有草稿，再决定下一步。
