# Kapibala Relay（自部署 Cloudflare Worker）

v0.1.11 提供自部署 Relay 服务端源码，桌面端已支持接入自部署 Relay（直连不可达时回退，证书校验失败时停止，手机端后续接入）。Relay 只按 `childId` 转发
加密帧，不持有端点密钥、不解析 Noise 记录，也不提供任何默认托管地址：部署方自己
创建 Worker，生成主机注册密钥。访问端零配置，扫码或粘贴邀请即可接入，不需要任何中继凭据。

- 协议契约：`packages/protocol/src/relay/index.ts`（`@kiturone/kapibala-protocol/relay`）
- 设计依据：`docs/design/022-v0.1.11-remote-access-design.md` §6.2
- 本目录只包含 Worker、Durable Object、核心纯函数与测试；不进入根构建与 npm 发布清单。

## 对外接口

| 路径 | 说明 |
| --- | --- |
| `GET /healthz` | 只返回 `{"status":"ok","version":1}`，供部署自检与协议版本核对。 |
| `GET /v1/host/<routeId>` | 主机通过 WSS 建连，在首帧提交 `RELAY_TOKEN` 注册。 |
| `GET /v1/connect/<routeId>` | 访问端通过 WSS 建连，无需任何令牌；授权由端点 Noise 与主机设备授权完成。 |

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

3. 在密码管理器里生成一个随机值作为主机注册密钥，建议使用 32 字节随机数的十六进制编码。进入 Relay 目录，按提示粘贴。只部署一个密钥即可，访问端不需要配置任何凭据。不要把密钥写入仓库、命令行参数或 Wrangler 配置。

   ```bash
   cd apps/relay
   npx wrangler secret put RELAY_TOKEN
   ```

4. 部署并自检：

   ```bash
   npx wrangler deploy
   curl -s https://<worker>.<account>.workers.dev/healthz
   # => {"status":"ok","version":1}
   ```

5. 先部署配套 Worker，再到桌面端「设置 → 远程访问 → 高级 → 中继连接（Relay）」填写地址和注册密钥。「检测连接」仅检查服务存活与协议版本。保存配置并开启共享后，收到 Worker 的 `registered` 回执才显示「中继已连接」。旧 Worker 缺少回执时会注册超时。
   注册密钥只对保存时的域名和端口有效。更换服务器或升级旧版未绑定来源的密钥时需重新输入。清空地址会解除绑定。已配对桌面端直连认证后自动刷新备用路由，仅能走中继时请重新粘贴邀请。
   同一台主机同一时刻只保留一条注册连接，注册冲突时后来的连接被拒绝。

## 主机注册密钥的分发与轮换

- **主机注册密钥** `RELAY_TOKEN` 只发给共享主机，由隧道校验首帧。访问端不需要持有任何令牌。
- **访问端零配置。** 邀请链接只携带 Relay 地址、路由标识与端点配对信息；接入不再提交令牌，设备身份、首次配对确认与工作区授权仍由主机校验。密钥不得放进安装包、配对邀请、二维码或日志。
- 未配置、空白或无效的注册密钥会让所有升级入口返回 `503`。`/healthz` 仍公开，只表示服务存活。
- 密钥只影响连接可达性，不承担端点鉴权；高熵 `routeId` 与来源限流抑制盲扫，真正的授权在 Noise 会话与主机设备授权里完成。
- 用 `wrangler secret put RELAY_TOKEN` 轮换。新连接必须提交新值，已建立的连接不会逐帧复验；密钥泄露时轮换后还需断开现有主机连接，让其重新注册。单独撤销设备授权仍在主机上操作。
- **升级提醒** 旧版部署可以删除已设置的 `RELAY_ACCESS_TOKEN`，新 Worker 不再读取它，访问端也不再发送。回滚到仍校验访问令牌的旧版本会让零配置访问端无法接入；回滚前需同步恢复旧版客户端配置。

## 路由 ID 的生成方式

`routeId` 由共享主机生成并保存，访问端通过配对或邀请获得同一个值：

```bash
# 32 字符小写十六进制，满足 ^[a-z0-9]{16,64}$
openssl rand -hex 16
```

它只是寻址标识，不承担鉴权：真正的授权在端点之间的 Noise 会话里完成，Relay 只看到
密文。需要重置路由时，请关闭共享，点击「重置路由」并重新开启共享。关闭共享会断开旧连接，重置路由会保留设备授权。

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
