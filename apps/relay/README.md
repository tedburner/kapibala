# Kapibala Relay（自部署 Cloudflare Worker）

v0.1.11 提供自部署 Relay 服务端源码，桌面端和手机端尚未接入，直连失败时不会自动切换到 Relay。Relay 只按 `childId` 转发
加密帧，不持有端点密钥、不解析 Noise 记录，也不提供任何默认托管地址：部署方自己
创建 Worker，分别生成主机注册密钥和访问端令牌。

- 协议契约：`packages/protocol/src/relay/index.ts`（`@kiturone/kapibala-protocol/relay`）
- 设计依据：`docs/design/022-v0.1.11-remote-access-design.md` §6.2
- 本目录只包含 Worker、Durable Object、核心纯函数与测试；不进入根构建与 npm 发布清单。

## 对外接口

| 路径 | 说明 |
| --- | --- |
| `GET /healthz` | 只返回 `{"status":"ok","version":1}`，供部署自检与协议版本核对。 |
| `GET /v1/host/<routeId>` | 主机通过 WSS 建连，在首帧提交 `RELAY_TOKEN` 注册。 |
| `GET /v1/connect/<routeId>` | 访问端通过 WSS 建连，在升级请求头提交 `Authorization: Bearer <访问令牌>`。 |

`routeId` 是 16–64 位小写字母与数字。Durable Object 的实例键是它的 SHA-256 摘要，
Worker 日志与错误响应里不会出现原文。非法路径与其他方法统一返回 404，避免用状态码
帮助探测路由是否存在。

## 部署步骤

1. 安装 Wrangler（本包不把它写进依赖，避免把部署工具带进运行时）：

   ```bash
   npm i -g wrangler
   # 或：pnpm add -g wrangler
   ```

2. 复制本目录并改 `wrangler.jsonc` 的 `name`（同一账号下服务名唯一，不改会覆盖已有 Relay）。
   首次部署前确认 `durable_objects` 与 `migrations` 里的 `Tunnel` 类名一致。

3. 在密码管理器里分别生成两个独立的随机值，建议每个使用 32 字节随机数的十六进制编码。进入 Relay 目录，按提示分别粘贴。已有部署可保留原来的注册密钥，只新增访问令牌。不要把凭据写入仓库、命令行参数或 Wrangler 配置。

   ```bash
   cd apps/relay
   npx wrangler secret put RELAY_TOKEN
   npx wrangler secret put RELAY_ACCESS_TOKEN
   ```

4. 部署并自检：

   ```bash
   npx wrangler deploy
   curl -s https://<worker>.<account>.workers.dev/healthz
   # => {"status":"ok","version":1}
   ```

5. 保存 Worker 地址和注册密钥供后续接入。v0.1.11 的桌面和手机尚未接入 Relay，Tailscale 入口不能填 Worker 地址。
   同一台主机同一时刻只保留一条注册连接，注册冲突时后来的连接被拒绝。

## 两种凭据的分发与轮换

- **主机注册密钥** `RELAY_TOKEN` 只发给共享主机，由隧道校验首帧。访问端无需持有它。
- **共享访问令牌** `RELAY_ACCESS_TOKEN` 由同一部署的所有访问端共用。使用 32–512 个字符，推荐十六进制或 Base64。只通过加密连接的请求头发送，禁止放入 URL。两个值相同会同时阻止新主机注册和访问端接入。
- 访问端缺少令牌或令牌错误时返回 `401`，配置缺失或无效时返回 `503`。Worker 在分配隧道和握手名额前拒绝请求。`/healthz` 仍公开，只表示服务存活。
- 访问令牌对该部署的全部路由有效。设备身份、首次配对确认及工作区授权仍由主机校验。两种凭据均不得放进安装包、配对邀请、二维码或日志。
- 用对应的 `wrangler secret put` 命令轮换。新连接必须提交新值，已建立的连接不会逐帧复验。访问令牌泄露时需更新所有访问端，并断开相关现有连接。单独撤销设备授权仍在主机上操作。
- **升级提醒** 已有部署应先配置访问令牌，再发布新版 Worker。只支持旧版无令牌接入的客户端将无法连接。回滚到未校验访问令牌的版本会移除这层保护。

## 路由 ID 的生成方式

`routeId` 由共享主机生成并保存，访问端通过配对或邀请获得同一个值：

```bash
# 32 字符小写十六进制，满足 ^[a-z0-9]{16,64}$
openssl rand -hex 16
```

它只是寻址标识，不承担鉴权：真正的授权在端点之间的 Noise 会话里完成，Relay 只看到
密文。需要让某条路由彻底失效时更换 `routeId` 即可（旧路由的在线连接会随下一次
访问失败而自然消失）。

## 回滚到上一个 Worker 版本

```bash
npx wrangler deployments list          # 找到上一个版本 ID
npx wrangler rollback <deployment-id>  # 或：npx wrangler versions deploy
```

回滚后存活连接会断开：主机需要重新注册，访问端需要重新附着，两端按正常断线恢复流程
重连。路由状态不落在 Durable Object 存储里（除 alarm 与 attachment 外无持久化），
因此回滚不会留下需要迁移的数据。

## 已知限制

- **没有官方托管。** 仓库不提供公共 Relay 地址，未配置时只走直连与 Tailscale。
- **来源限流是削峰。** 每路由每 60 秒最多 6 次接入、最多记录 128 个未过期来源；
  计数在单个 Worker 实例内存里，冷启动或多实例部署会被重置/分散，权威约束是
  Durable Object 的槽位（2 握手 / 1 待确认 / 8 已认证）与期限。
- **休眠唤醒是有损恢复。** 唤醒后按 WebSocket attachment 重建槽位与期限；带未确认
  额度的子连接会被关闭，让端点重新附着，因为逐帧计数无法在休眠中保留。
- **访问日志需要部署方脱敏。** Cloudflare 的请求级日志默认包含原始 URL（即包含
  `routeId`），必须在日志侧关闭请求 URL 或配置脱敏规则；Worker 自己的 console 输出
  只有聚合计数。
- **只在 Worker 运行时验证过 101 响应。** 单元测试用注入的成对套接字，不真起网络服务。
- **配额由主机执行。** Relay 的槽位只限制转发层的并发子连接，应用级订阅、运行与
  审批配额仍由 agent-host 按设计 §5.3 统一执行。

## 本地验证

```bash
pnpm exec vitest run apps/relay/tests
pnpm exec tsc -p tsconfig.check.json
pnpm exec biome check apps/relay
```

Wrangler 打包预检（需要 Cloudflare 账号与本机安装 wrangler）：

```bash
cd apps/relay && npx wrangler deploy --dry-run
```
