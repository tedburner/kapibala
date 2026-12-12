# Kapibala Relay（自部署 Cloudflare Worker）

Kapibala 的远程访问在直连不可达时可以走自部署 Relay。Relay 只按 `childId` 转发
加密帧，不持有端点密钥、不解析 Noise 记录，也不提供任何默认托管地址：部署方自己
创建 Worker、自己生成注册密钥。

- 协议契约：`packages/protocol/src/relay/index.ts`（`@kiturone/kapibala-protocol/relay`）
- 设计依据：`docs/design/022-v0.1.11-remote-access-design.md` §6.2
- 本目录只包含 Worker、Durable Object、核心纯函数与测试；不进入根构建与 npm 发布清单。

## 对外接口

| 路径 | 说明 |
| --- | --- |
| `GET /healthz` | 只返回 `{"status":"ok","version":1}`，供部署自检与协议版本核对。 |
| `GET /v1/host/<routeId>` | 主机注册入口，必须带 `Upgrade: websocket`。 |
| `GET /v1/connect/<routeId>` | 访问端接入入口，必须带 `Upgrade: websocket`。 |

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

3. 生成注册密钥并写入 secret（不要写进 `wrangler.jsonc`，也不要提交到仓库）：

   ```bash
   # 32 字节随机密钥，只保存在部署方与授权主机之间
   openssl rand -base64 32
   cd apps/relay
   npx wrangler secret put RELAY_TOKEN
   ```

4. 部署并自检：

   ```bash
   npx wrangler deploy
   curl -s https://<worker>.<account>.workers.dev/healthz
   # => {"status":"ok","version":1}
   ```

5. 保存 Worker 地址和注册密钥供后续接入。v0.1.11 的桌面和手机尚未接入 Relay，Tailscale 入口不能填 Worker 地址。
   同一台主机同一时刻只保留一条注册连接，注册冲突时后来的连接被拒绝。

## 注册密钥的分发边界

- 只发给部署方授权的共享主机，用于 `/v1/host/<routeId>` 的首帧注册。
- 访问端不需要它：安装包、邀请码、配对记录、日志与 QR 码里都不得出现。
- 轮换方式：重新 `wrangler secret put RELAY_TOKEN`，已在线的注册连接保持有效，
  断开后需用新密钥重新注册。
- Worker 侧以常量时间比较密钥，密钥为空（未配置 secret）时拒绝一切注册。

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
