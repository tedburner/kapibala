# 多账号额度池、余额查询、目录刷新与视觉桥

本页覆盖 `v0.1.15` 的模型弹性能力：同 Provider 多账号自动故障转移、`/balance` 余额查询、`models.dev` 目录补全建议，以及面向纯文本模型的 Vision Bridge。

## 多账号额度池

### 存储与格式

凭据池保存在全局 `~/.kapibala/credential-pools.json`（POSIX 权限 `0600`，跨进程文件锁合并读写）。文件按厂商分组保存槽位、健康状态与请求计数，**包含明文 API Key**，不要提交到版本库或分享给他人。

```json
{
  "schemaVersion": 1,
  "pools": {
    "deepseek": {
      "providerGroup": "deepseek",
      "strategy": "priority",
      "cursor": 0,
      "accounts": [
        {
          "id": "a1b2c3d4e5f6",
          "label": "Primary",
          "apiKey": "<YOUR_API_KEY>",
          "priority": 0,
          "enabled": true,
          "status": "active",
          "requestCount": 12
        }
      ]
    }
  }
}
```

未配置任何池时请求保持零包装直通；仅配置额度池而无独立密钥时，CLI 启动、`/advisor` 异构选型与 `/balance` 余额查询均统一识别池内凭据。若池内最后一个启用槽位被删除且未配置独立密钥，后续请求会以 `MODEL_CREDENTIALS_MISSING` 立即失败，绝不继续复用已删除密钥；若某分组存在池但全部槽位耗尽/冷却，则返回不可重试的 `MODEL_POOL_EXHAUSTED`。

### 选槽策略

| 策略 | 行为 |
|---|---|
| `priority`（默认） | 按 `priority` 从小到大优先使用第一个可用槽位 |
| `least_used` | 选择 `requestCount` 最少的可用槽位，并列时按 `priority` |
| `round_robin` | 从 `cursor` 开始循环选择下一个可用槽位并推进游标 |

可用槽位需同时满足：`enabled: true`、`apiKey` 非空、`status` 不为 `dead`、未处于全局限流冷却且当前模型未处于模型级冷却。

### 自动故障转移

底层模型错误按账号维度分类，命中可转移错误时自动切换下一可用槽位；单次请求不会重复尝试同一槽位：

| 错误 | 状态变迁 | 冷却范围与时长 |
|---|---|---|
| 401 / 鉴权失败 | `dead` | 持续跳过，需手动重置 |
| 402 / 配额耗尽 | `exhausted` | 全部模型冷却 30 分钟 |
| 403 | `cooldown` | 仅当前模型冷却 10 分钟 |
| 429 / 限流 | `cooldown` | 仅当前模型冷却，优先使用 `retryAfterMs`，上限 10 分钟；默认 60 秒 |
| 5xx | `cooldown` | 仅当前模型冷却 30 秒 |
| 400 / 参数错误 / 用户取消 / 隐私脱敏失败 | 不切换 | 直接上抛，避免把非账号故障误判为槽位不可用 |

成功响应后，冷却期满或旧异常态的槽位会复位为 `active`。切换、冷却与标死分别写入 `host.pool` 域审计事件 `pool.account_switched`、`pool.account_cooled_down`、`pool.account_marked_dead`。

### 桌面端管理

**设置 → 额度池与视觉桥** 支持按 `providerGroup` 添加账号槽位（标签、API Key、策略）、查看槽位状态、重置冷却/失效状态与删除槽位。桌面接口只返回脱敏摘要，不会把明文 Key 回显到渲染层。

## `/balance` 余额查询

```text
/balance
/balance --refresh
```

- 查询当前活跃模型所属厂商的账户余额，支持 **DeepSeek**、**Moonshot** 与 **OpenRouter**。
- 只读 HTTP GET，结果在内存中缓存 5 分钟；`--refresh` 强制刷新。
- 请求只允许发往对应官方 HTTPS 域名（OpenRouter 固定为 `https://openrouter.ai/api/v1/credits`），端点不在白名单内时显式拒绝，防止凭据外泄。
- 其余未提供标准余额接口的厂商返回 `supported: false` 与友好提示，不视为网络故障。
- 桌面端同一按钮位于「额度池与视觉桥」页，默认查询当前默认模型所属厂商。

## `models.dev` 模型目录

- 随包提供精简的离线兜底快照；也可按需拉取 `https://models.dev/api.json`（10 秒超时、响应上限 16 MiB），缓存到 `~/.kapibala/cache/models-dev.json`。
- 目录元数据仅生成**增量补全建议**：`contextWindow`、`maxOutputTokens`、`supportsVision`、`supportsThinking` 与 `pricing`。
- 补全建议不会覆盖用户已手填的字段；在「额度池与视觉桥」页逐条勾选后再应用，只写入选中的 Profile。
- 刷新与状态变化写入 `host.catalog` 域；审计事件 `catalog.models_dev_refreshed` 仅记录来源、厂商数、模型数与更新数。

## Vision Bridge（纯文本模型前置视觉桥）

开启后，当目标模型 `supportsVision !== true`（或运行期首次收到 400 拒图后标记 `sightRefused`）且请求包含图片时，先把图片交给指定的视觉模型转述为 `<vision-description imageSha256="...">` 文本块，再发给主模型。

配置位于全局 `~/.kapibala/settings.json`（项目级不可开启或改绑）：

```json
{
  "visionBridge": {
    "enabled": true,
    "modelId": "gpt-5.6-sol",
    "concurrency": 2,
    "timeoutMs": 120000,
    "promptTemplate": "请准确、详尽地描述这张图片的内容供无法看图的主模型推理。"
  }
}
```

| 字段 | 默认 / 约束 | 说明 |
|---|---|---|
| `enabled` | `false` | 是否启用视觉桥；关闭时允许 `modelId` 为空 |
| `modelId` | 开启时必填 | 用于转述图片的视觉模型 Profile ID |
| `concurrency` | 默认 `2`，范围 `1–4` | 单批图片转述并发数 |
| `timeoutMs` | 默认 `120000`，范围 `5000–300000` | 单张图片转述超时 |
| `promptTemplate` | 内置默认提示词，最长 4000 字符 | 可自定义转述提示词 |

安全与成本约束：

- **隐私联动门禁**：当隐私脱敏已开启且 `allowRawImagesToVision !== true`、视觉模型也不在免脱敏白名单时，Vision Bridge 直接 Fail-Closed 阻断图片外发（`PRIVACY_VISION_BLOCKED`）并记录 `vision_bridge.blocked_privacy`。
- **防递归**：视觉模型自身的请求跳过 Vision Bridge，不会二次包装。
- **缓存**：按 `(图片 SHA-256, 提示词摘要, 视觉模型 ID)` 维护 512 条内存 LRU 缓存，避免多轮历史重发同一截图反复计费；单条描述上限 8 KiB。
- **降级重试**：主模型初始声明支持视觉但运行期返回 400 拒图时，标记 `sightRefused` 并立即经视觉桥重试一次。
- 转述文本会进入隐私脱敏层后再发送给主模型。
