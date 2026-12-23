# 飞书 / Slack 机器人通道

`v0.1.15` 支持把飞书（Lark）与 Slack 机器人接入 Kapibala 会话。两类通道都采用**出站长连接**，不需要公网域名、反向代理或端口映射：

- **飞书**：官方长连接 WebSocket，接收 `im.message.receive_v1` 等事件并回复消息。
- **Slack**：Socket Mode（`apps.connections.open` 换取 WebSocket 地址），接收 `message` / `app_mention` 事件。

本页描述配置方式、安全边界与运行位置。运行时由桌面端 Local Daemon（Agent Host）托管：启动时按配置自动建立连接，退出时关闭；当前不提供 CLI 斜杠命令配置通道（使用桌面设置页或手工编辑配置文件）。

## 配置

通道配置仅允许全局层生效，保存在 `~/.kapibala/channels.json`（POSIX 权限 `0600`）。桌面 **设置 → 外部通道** 提供表单编辑；该页只展示脱敏状态（`configured` / `enabled` / `connected`、`lastError` 等），不会把 `appSecret`、`botToken` 或 `appToken` 回显到渲染层。

### 飞书 / Lark

```json
{
  "schemaVersion": 1,
  "feishu": {
    "enabled": true,
    "appId": "cli_xxxxxxxxxxxxxxxx",
    "appSecret": "<FEISHU_APP_SECRET>",
    "botUserId": "ou_xxx_bot_open_id",
    "ownerUserId": "ou_xxx_owner_open_id",
    "enabledChatIds": ["oc_xxx_group_chat_id"],
    "workspaceRoot": "F:/Project/demo"
  }
}
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `enabled` | 是 | 是否启用并在 Host 启动时自动连接 |
| `appId` / `appSecret` | 是 | 飞书开放平台应用凭据（应用需开启机器人能力与长连接事件订阅） |
| `botUserId` | 推荐 | 机器人自身真实 `open_id`，用于排除自身消息；不填时按机器人标识兜底处理 |
| `ownerUserId` | 是 | 唯一拥有者 `open_id`；私聊与高危操作仅放行该用户 |
| `enabledChatIds` | 群聊需要 | 允许接入的群聊 `chat_id` 白名单 |
| `workspaceRoot` | 否 | 这些通道消息默认绑定的工作区根目录 |

### Slack

```json
{
  "schemaVersion": 1,
  "slack": {
    "enabled": true,
    "botToken": "xoxb-<BOT_TOKEN>",
    "appToken": "xapp-<APP_LEVEL_TOKEN>",
    "botUserId": "U0XXXXXXX",
    "ownerUserId": "U0OWNERXXX",
    "enabledChatIds": ["C0XXXXXXXX"],
    "workspaceRoot": "F:/Project/demo"
  }
}
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `enabled` | 是 | 是否启用并在 Host 启动时自动连接 |
| `botToken` | 是 | Bot User OAuth Token（`xoxb-`），用于回发消息 |
| `appToken` | 是 | App-Level Token（`xapp-`），需具备 `connections:write` 权限 |
| `botUserId` | 推荐 | 机器人自身真实用户 ID，用于排除自身消息 |
| `ownerUserId` | 是 | 唯一拥有者用户 ID；私聊与高危操作仅放行该用户 |
| `enabledChatIds` | 群聊需要 | 允许接入的频道 `channel_id` 白名单 |
| `workspaceRoot` | 否 | 这些通道消息默认绑定的工作区根目录 |

> 凭据为明文保存在 `~/.kapibala/channels.json` 中（受 `0600` 权限与 `.kapibala/**` 写硬禁区保护），请勿提交到版本库或同步到公共网盘。

## 入站消息处理与安全边界

入站消息经 `ChannelSessionRouter` 统一判定，以下任一条件不满足即拒绝，并记录 `channel.message_rejected` 审计事件（只记录 `channelKind`、`chatDigest` / `senderDigest` 等摘要字段，不落明文 ID 或正文）：

1. **排除自身**：发送者 ID 等于 `botUserId`，或 Slack 的 `senderBotId` 与自身一致时直接丢弃，避免自问自答循环。
2. **白名单**：私聊仅允许 `ownerUserId`；群聊/频道仅在 `enabledChatIds` 中才受理。
3. **幂等去重**：同一消息 ID 只受理一次（Slack 复用事件 `ts`，覆盖 `message` 与 `app_mention` 重复推送）。
4. **机器人连续消息熔断**：同一话题内来自其它机器人的消息连续达到 5 条后拒绝继续接收，人类消息会重置计数，防止机器人互聊死循环。
5. **会话隔离**：按 `(channel, chatId, threadId)` 派生独立会话键，不同群、不同话题不会共享上下文。
6. **取消代次与串行屏障**：新消息到达运行中的会话时递增代次并中止当前轮次，等待旧轮次收口后把待处理消息合批提交；妥善兜底异常，防止屏障毒化死锁。
7. **审批边界**：高危审批仅绑定拥有者账号可以确认；其余群成员/频道的请求不获得提权能力。

## 连接与重连

- 断线后指数退避重连，最大重连间隔 60 秒；连接状态、断开原因与错误摘要通过 `host.channel` 域审计日志记录（`channel.connected`、`channel.disconnected` 等）。
- 飞书与 Slack 客户端在收到事件后按各自协议完成 ACK 与回复投递；回复按原话题/线程回传。
- 通道桥接由桌面端 Local Daemon 托管，请保持桌面客户端（或对应 Host 进程）运行；仅当 `enabled: true` 且必填字段齐全时才会建立连接。

## 已知边界

- 两类通道目前均只处理文本消息；图片、文件与交互式卡片不进入会话。
- 通道当前在桌面设置中心配置，CLI 侧仅通过宿主能力集成，未提供终端交互式配置菜单。
- 这是出站桥接，不提供入站 Webhook 接收端点；请勿为它额外暴露公网入口。
