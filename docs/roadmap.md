# Publy Roadmap

## Integration in progress / 正在整合 — 2026-11-03

Owner priority is Publy's first release. Starting repository commit:
`67032c390ba81f62d6d30d4813c12850cc10b366`; central delivery policy read at
`turlamai.github.io` commit `702a4c376a338d02f7ea90f459749e7a20f71b2e`;
authorization decision `2026-10-auth-1` remains in force. The following is
local integration work, not a merge, release, deployed service or sales claim.

- Incorporate and test the existing #65/#66/#67 stack, including #51, #57,
  #60, #61, #63 and #64; preserve those source PRs until reviewed integration
  and exact-head CI are complete. Additional local integrations cover #48,
  #49, #50, #52, #53, #54, #55, #56, #58 and #59; adaptations to overlapping
  files need review against each original PR. #62's code-example handling is
  adapted using Markdown block parsing, with a regression for an indented
  paragraph continuation; it still needs cross-platform and native evidence.
- The CLI now exposes offline `theme preview --json` with a private HTML
  artifact, structured errors and no browser launch. It does not complete
  every-command JSON parity or a clean native installation (#37/#18).
- Offline restore quarantine prevents restored pending/running and previously
  retryable failed jobs from automatically resending. An old snapshot still
  cannot contain later deliveries, revoked keys or account changes; isolated
  reconciliation and a real restore rehearsal remain required (#7/#8).
- Product proof still required: clean Obsidian install/update on target
  systems, real Obsidian source-to-draft walkthrough, and a no-npm
  packaged CLI. Synthetic three-file smoke is not directory listing or a
  desktop/WeChat acceptance (#12/#14/#15/#18/#25/#26/#37).
- Hosted admission remains closed: Commerce commit
  `61d12372f8dcfeb1a9a997f63a07bc5583c226ca` provides a development
  authenticated proof endpoint, but transaction-consistent refund reads,
  Publy account-bound Permit verification and its atomic usage ledger are
  not production integrated. A development-only shadow client signs requests
  against Commerce’s Racket framing and can observe proof responses. A
  separate SQLite quota ledger reserves atomically, holds uncertain results
  and checks expiry before send. An independent UTC billing-window helper
  anchors monthly usage windows to the verified paid-period start, clamps
  end-of-month dates without drift and truncates at paid-through; it is
  not yet used to admit paid work. An independent Permit verifier and durable
  entitlement revision fence validate synthetic credentials and reject
  rollback. These components are not wired to a user route and cannot grant
  access. The loopback-only synthetic probe
  `COMMERCE_ROOT=<pinned-checkout> PERMIT_ROOT=<pinned-checkout> node scripts/verify-commerce-shadow.mjs`
  uses synthetic payment and signing fixtures against the Commerce HTTP
  listener to check signed-proof transport, independent Permit verification,
  tampering, stale revision, cross-account denial, and synthetic persisted
  fence/quota transitions. Permit source pin is
  `4ac89f540bf6ddc3f337239d974a198612f8e705`. It does not verify a real
  payment or grant product access. Billing-window policy, known-failure reconciliation,
  current-entitlement rechecks and full deployment recovery remain open. Complete
  #17/#44, the fixed-egress recovery pilot #7/#8, retention/backup and real
  merchant admission before enabling checkout. Free local and self-hosted
  paths stay available.
- Final publication requires a reviewed source and release artifact, required
  CI and native evidence. `main:/docs` triggers a public Pages deployment;
  resolve that release boundary with the owner before merge or publication.

## Actual release state / 当前真实发行状态 — 2026-12-12

**Developer code ≠ tested release ≠ public availability.** The monorepo
retains TypeScript/pnpm only as an internal build tool; the old CLI package is
private and no npm Registry release is planned. A small Racket standalone CLI
probe exists, but it is not feature-complete. Users install audited OS
archives from GitHub Releases, not npm/pnpm/raco. A Racket rewrite of the
renderer was measured and declined in favor of the packaged TypeScript CLI
([#18](https://github.com/turlamai/publy/issues/18)).
See [distribution policy](distribution.md).

**Obsidian — released and listed.** Source and the latest public Release are
both 0.8.10 (published 2026-12-11 from `ec6d9ba`; the three Community
Directory files, a manual-install ZIP and SHA-256 checksums attached). Publy
is listed in the official Community Directory: 0.8.9 passed the automated
review on 2026-11-28, and on 2026-12-12 the public `community-plugins.json`
mirror contained the `publy` entry with download statistics already counting
0.8.10. Three-file real-desktop acceptance is recorded for the 0.8.8 assets on
macOS, Windows 11 and Ubuntu (#12). Still open in #14: the recorded 0.8.10
directory review result and a pristine-vault install from the listing. The
bundle stays above the 5 MB Obsidian Sync Standard per-file limit.

**Portable CLI — released.** Publy CLI 1.1.0 is public
([release](https://github.com/turlamai/publy/releases/tag/cli-v1.1.0),
2026-12-12): a Developer ID signed and notarized macOS ARM64 DMG, a
self-signed Windows x64 ZIP and a Linux x64 archive, with SHA-256 checksums;
the Windows and Linux archives carry GitHub build provenance. Each final file
was unpacked and exercised in a separate clean environment without a
user-installed Node (#18), and the website links all three. The Windows
signature is not a trusted publisher identity. Real payment and real Official
Account delivery remain the owner's next test (#18, #119).

**Server — packaged.** The latest packaged server release is `server-v0.2.7`
(2026-12-05). Production was switched to a Linux x64 artifact that passed the
Server package checks (2026-12-10, #119).

**Commercial (updated 2026-11-26):** Public hosted checkout is OPEN on
production by owner decision: the Commerce/Permit entitlement interface,
account binding, atomic quotas and real merchant admission are the shipped
path (#17), and the issuer and Publy purchasing gates were verified end-to-end
with a no-payment signup smoke (live Alipay purchase URL + QR). Real-money
acceptance (first purchase, restart recovery, refund-to-withdrawal) has not
been exercised; the refund fence is fail-closed by design and remains tracked
in #17.

**Operations:** #7/#8 still require independently reproduced fixed-egress
WeChat draft delivery and restart, scheduling, quotas, credential/key rotation,
backup/restore and logs on a controlled deployment. Historic checkmarks below
are **implementation history**, not acceptance of current production gates.

## Editor-neutral customer experience / 跨编辑器客户体验 — 2026-10-30

Publy focuses its human experience on Obsidian. The editor-independent CLI and official skill share one explicit operation parameter contract. Note properties no longer control publication; there is no Typora-specific expansion or publishing-companion plan. Prioritize source/media fidelity, offline preview/check, explicit selected-account draft delivery and verified outcomes.
See [product UX #25](https://github.com/turlamai/publy/issues/25),
[interop/format evidence #26](https://github.com/turlamai/publy/issues/26),
[EN](editor-workflows.md) and [中文](editor-workflows.zh-CN.md).
Native no-npm clean-install, real editors/OS tests and hosted billing are still
explicit gates.

## Current execution boundary / 当前执行边界 — 2026-10-23

Read [the current product/interaction decision](design.md#current-scope-and-interaction-decision--当前范围与交互决定), [pricing policy](../PRICING.md) and [issue #7](https://github.com/turlamai/publy/issues/7) before implementation. First qualify local preview/copy and explicit delivery to a selected account's drafts, including unknown outcomes, retries and source/account identity. Hosted readiness belongs to [pilot #8](https://github.com/turlamai/publy/issues/8). Public hosting is not on sale. Historical checkmarks below describe earlier work, not current merchant approval, live availability or runtime acceptance; old quotas, payment onboarding assumptions and theme-marketplace expansion are superseded by current policy. No new public-send capability is authorized by this roadmap.

开工先读上述当前交互范围、PRICING 和 #7：优先验证本地预览/复制、选定账号的明确草稿投递，以及未知结果、重试和内容/账号身份。托管准备由 #8 负责，公开托管未开售。下方勾选记录是历史，不是当前商户获批、线上可用或运行验收证明；旧配额、支付准入假设与主题市场扩张服从当前政策。本路线不授权新增公开群发能力。

## M0 — 设计定稿与仓库骨架 ✅

- [x] 产品设计 / 商业模式 / 路线图文档
- [x] monorepo 骨架（pnpm workspace、packages/shared|core|server|cli）
- [x] 客户端形态定稿：Obsidian 插件 = 客户端 A，CLI = 客户端 B（2026-09-29 与用户对齐）

## M1 — 渲染与发布闭环 ✅

- [x] `@publy/core` 渲染管线：markdown-it + hljs 高亮 + juice 内联 + Obsidian 语法（`![[img]]` / wikilink）+ SVG→PNG（resvg，白底）+ 链接转脚注 + footer 注入
- [x] claude / medium 主题移植（用户 wenyan 自定义主题，CSS 变量编译为字面量）
- [x] `publy render` / `publy preview`（浏览器打开）/ `publy publish`（--json、退出码）
- [x] `publy config set` / `publy account add|list` / `publy theme ls`
- [x] `@publy/core` 微信客户端：token 缓存（单飞 + 600s buffer）、add_material、draft/add（文章 + newspic 图片消息两种草稿）
- [x] `publy-server` 协议 v1（/health /verify /v1/publish，base64 附件 + attachment:// 引用替换）——本地冒烟通过（含微信 API 真实调用错误路径）
- [x] 2026-09-29 记录过个人服务器部署；历史地址/端口不作为公开配置约定或当前可用性证明。当前访问、TLS、固定出口与凭据边界以 #8 的受控试点和实际 runbook 验证为准。
- [x] cards 模式发布实测：历史 frontmatter 自动推断（2026-11-23 已由明确 `--format cards` 取代）——4 卡 newspic 草稿全链路通过

**验收**：✅ 真实公众号全流程发布 1 篇文章（渲染 → 服务器 → 草稿箱，6.5s，幂等命中与审计日志实测通过）+ 1 篇 cards 图片消息。

## M1b — 图片消息 card 引擎 ✅

- [x] satori + resvg 卡片渲染：markdown 分节（cover/point/list/ending 四版式原型）→ 3:4 PNG（1080×1440）
- [x] `publy card` + `--preview` 拼版预览页 + lint（caption ≤1000 字、3–9 张、cover/ending 必备）
- [x] 2 个内置卡片主题（naive 白底墨色 / claude 暖燕麦）；Noto Sans SC 按需下载缓存（jsDelivr + GitHub 双源）
- [x] 发布链路：明确 `--format cards` → 卡片即 images → image_post 草稿（lint 不过拒发）

**验收**：实测 4 张卡片 2.5s 出图，汉字像素级正确；两主题渲染通过。

## M2 — 稳定性 ✅（除自吞狗粮周期）

- [x] 幂等键（内容寻址，服务端 10 分钟窗口去重）
- [x] 审计日志（server-data/history.jsonl + `publy history` / GET /v1/history）
- [x] 封面 2.35:1 中心裁切（server 端 resvg 视口裁切，零图像库依赖）
- [x] 素材 hash 缓存（同 appId 同字节内容免重传，material-cache.json）
- [x] `AccountStore` 接口抽象（文件实现，M4 换数据库）
- [x] 公司网络大 POST 拦截解法：SSH 隧道（启动文件夹自启）→ **2026-09-30 产品化：`publy tunnel` 幂等命令 + publish 失败自动拉隧道重试**
- [x] **wenyan 全面退役**（2026-09-29）：服务器 tmux 停止 + npm 卸载 + 数据目录改名 `.retired-20260929` 观察；本机 npm 卸载 + 数据目录删除；`tlai-wechat-publish` 技能 v1.0.0 重写
- [x] CLI 开发期 shim（指向已构建 dist）；历史 npm 全局命令不再作为普通用户安装路径，发行包验收仍未完成
- [x] **强 API key 轮换**（2026-09-30：24 字节随机 hex 替换 wenyan 时代弱 key，双端同步）
- [x] **定时发布的历史实现**（2026-09-30）：`publy publish --at "..."`、服务端 jobs.json、`publy jobs list/cancel` 与 webhook；旧版自动重试策略已收紧，结果不明时不会自动重发，恢复步骤见[运营指南](operator-guide.zh-CN.md)
- [x] **webhook**（2026-09-30）：server.json 账号级 webhook URL，publish/failed 事件推送
- [x] **测试与 CI**（2026-09-30）：33 个单测（core 26 含真实渲染、server 7 含 fastify inject 协议测试），GitHub Actions ubuntu+windows 矩阵
- [x] **历史 npm 打包实验（已退役，非当前发行方式）**（2026-09-30）：当时曾验证 esbuild 与打包体积；现已停止 npm Registry 发布，CLI 包标为 private。当前 Racket 原生分发属于实验状态，详见 [发行策略](distribution.md) 和 [#18](https://github.com/turlamai/publy/issues/18)
- [x] **图片消息 text 模式 caption 走 markdown 渲染** + digest 自动生成（首段前 120 字）
- [x] **字体子集化**（2026-09-30）：pyftsubset GB2312+ASCII 共 7549 字符 → 3.4MB/字重（原 32MB），随包分发零网络，越界字符自动回退全量字体
- [x] `--custom-theme <path>`：任意 CSS 文件即主题（变量自动解析）
- [x] HTTPS：`https://publy-api.jrtx.site/health` 经 TLS 返回 200（2026-12-12 实测）；最初的 443 握手故障见已关闭的 #5
- [ ] **自吞狗粮进行中**：连续 2 周仅经 publy 发布（自 2026-09-29 起算，wenyan 已不可回退）

## 竞品情报（2026-09-30 调研）

Obsidian 社区已有 **8+ 个同类公众号发布插件**（Markdown Publisher、Dou Publish、WeChat Multi Publisher、WeiXin MP Publisher、md-to-wechat、MarkNice WeChat、DGS、GZH Sync…），但**全部无人问津——最高 9 星**。两个结论：

1. 需求真实（反复有人试水），但"本地插件 + 用户自配 AppSecret/IP 白名单"模式做不大——配置劝退、无服务收入、单机孤岛。**这正是 Publy 托管服务模式的正面验证。**
2. 可吸收的功能点：**富文本复制路径**（Dou Publish：零配置，复制带样式 HTML 粘贴进公众号编辑器——已吸收进插件）；**KaTeX 数学公式**（多插件主打痛点：公众号不支持原生公式，需渲染为内联 HTML/CSS——juice 内联是我们的强项）；多账号群发、自动图床。

## M3 — Obsidian 插件（客户端 A）进行中

- [x] 插件骨架：设置页（server/api_key/account/mediaDir）、ribbon 按钮、命令「Publish current note」「Preview rendered HTML」
- [x] esbuild 构建 + resvg 原生模块随插件分发（dist/ 即装即用）
- [x] 命令「Preview image-post card deck」：当前笔记渲染卡片拼版并打开（2026-09-30）
- [x] 命令「Copy rendered rich text」：**零配置发布路径**（2026-09-30，自竞品 Dou Publish 吸收）——复制带排版 HTML 到剪贴板，粘贴进公众号编辑器，无需 AppSecret/服务器/白名单；含本地图片时的能力边界提示
- [x] 内嵌预览面板（ItemView 常驻侧边栏：文章 HTML 模拟公众号头部，卡片模式拼版条）+ 编辑改动自动重渲染（~0.9s debounce）
- [x] **设计系统与交互打磨（2026-10-12，0.6.0）**：styles.css 主题层（微信绿 token 落在 Obsidian 原生变量上，亮暗双主题）、发布状态机（按钮 spinner + 面板结果条：草稿/排期/去重/失败四态）、**390px 手机宽预览切换**（公众号读者大多在手机）、工具栏主题快切（10 主题即时重渲染）、历史面板时间线化、封面选择器 2.35:1 裁切缩略图 + hover/选中态、Lucide 图标全覆盖
- [x] 发布到 Obsidian 社区目录：2026-11-28 公开上架（0.8.9 通过官方自动审核），公开镜像已收录；目录内干净库安装复验见 #14

## M4 — 公开商业版（尚未开放）

2026 年 9 月曾试验购买页、手工开通、虎皮椒和支付宝当面付。这些是历史实验，不代表当前可收款；旧购买入口默认关闭，也不能通过服务器配置启用手工售卖。

- [x] 建立主题注册表与主题展示的初版；外部主题分发仍需签名、版本约束和验收（[#21](https://github.com/turlamai/publy/issues/21)）。
- [ ] 完成 Commerce / Permit 的支付凭据、账号权益、额度、退款和恢复集成，并验收异常情况（[#17](https://github.com/turlamai/publy/issues/17)、[#44](https://github.com/turlamai/publy/issues/44)）。
- [ ] 根据[支付宝 Vibe Pay 接入计划](alipay-vibe-pay-plan.md)完成官方沙箱和商户资格验收；普通服务器配置目前无法开启该实验性支付入口。
- [ ] 与产品负责人共同核对销售页面、价格、服务条款、隐私政策和最终上架；在此之前不开放公开购买。

## Later（不承诺时间表）

KaTeX 数学公式（公众号不支持原生公式 → KaTeX 渲染为内联样式 HTML，juice 内联——多竞品的主打功能，高需求）

MCP 薄封装 / 付费主题市场（70/30）/ Team 审批流 / API 按量计费

## 当前交付优先级（2026-10-23）

先验证发布幂等/超时恢复与凭据边界；审计 WebSocket URL 的长期 key。托管套餐按账号与有界发布配额设计，CLI/自托管路径保留。

执行场景与完成标准见[本仓审查 issue](https://github.com/turlamai/publy/issues/7)及家族[交付标准](https://github.com/turlamai/turlamai.github.io/blob/master/docs/PRODUCT-STANDARD.md)。未完成的跨平台、硬件或真实支付验证仍是显式门禁；本节不表示这些验证已通过。后续一次认领一个切片，证据回填本文件与 issue。
