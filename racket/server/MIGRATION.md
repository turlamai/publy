# Racket server migration / Racket 服务端迁移

Owner direction 2026-11-30: Racket owns business/server/CLI logic; retain the existing JS renderer and browser clients where their ecosystem is required. Docker Compose is the target delivery mechanism, not an additional public service. The existing Node server remains the only supported implementation until parity and cutover evidence exist.

负责人方向：Racket 承担业务、服务端和 CLI；保留必要的 JS 渲染引擎和浏览器客户端。Docker Compose 是目标交付方式，不新增公网服务。行为兼容与切换验收前，现有 Node 服务仍是唯一受支持实现。

| Gate / 门禁 | Evidence required / 验收证据 |
|---|---|
| Foundation / 基础 | Isolated loopback configuration, health, explicit not-ready, no publishing / 隔离配置、健康接口、明确未就绪 |
| Protocol / 协议 | Differential fixtures covering all routes, status codes, JSON and auth / 全路由、状态码、JSON、认证差分测试 |
| Storage / 存储 | Existing SQLite and JSON recovery, encryption compatibility, reversible snapshot migration; no concurrent writers / 数据恢复、加密兼容、可逆快照、禁止双写 |
| Delivery / 投递 | Official WeChat adapter, token lifecycle, idempotency, unknown-outcome reconciliation, scheduler restart / 官方接口、令牌、幂等、未知结果恢复、调度重启 |
| Entitlements / 权益 | Reuse Commerce/Permit; preserve fail-closed signed admission and atomic quota, no issuer private keys in HTTP edge / 复用权益组件、拒绝不可信请求、原子配额、边缘服务不持签名私钥 |
| Rendering & CLI / 渲染与 CLI | Existing renderer golden fixtures and CLI JSON/exit-code parity / 渲染金样与 CLI 契约一致 |
| Delivery / 交付 | Immutable builds, Compose, non-root, persistent storage, backup/restore, fixed egress, real controlled acceptance / 不可变构建、容器、非 root、持久化、恢复、固定出口、真实试点 |
| Cutover / 切换 | Stop old writer, snapshot and verify, reversible switch, then retire Node business implementation / 停止旧写入、快照验收、可逆切换、最终删除旧业务实现 |

Current candidate: health and authenticated read-only account listing against an isolated SQLite snapshot, not ready for traffic. It refuses hosted configuration, requires a pre-existing encryption key, binds only to loopback, never creates or writes a database or sends a draft. Do not deploy it or configure a production proxy against it.

当前候选实现健康检查与隔离 SQLite 快照的认证只读账号查询，不可接管流量；拒绝托管配置，要求已有加密密钥，仅绑定回环地址，不创建或写入数据库、不投递草稿。禁止部署到生产或将代理指向候选。
