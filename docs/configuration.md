# 配置系统

Kapibala 采用统一规范的 `.kapibala` 目录与 `settings.json` 命名。本文覆盖配置优先级、格式与内置模型目录；具体字段以 [settings.schema.json](../schemas/settings.schema.json) 为准。

## 配置文件优先级与位置

1. **运行时 Slash 指令**（最高优先级）：`/model <id>`
2. **CLI 启动参数**：`--model <id>`、`--base-url <url>`、`--api-key <key>`
3. **环境变量**：`OPENAI_API_KEY`、`DEEPSEEK_API_KEY`、`OPENAI_BASE_URL` 等
4. **工作区项目级配置**：`./.kapibala/settings.json`
5. **全局用户配置**：`~/.kapibala/settings.json`（Windows 为 `%USERPROFILE%\.kapibala\settings.json`）

## 智能配置补全（`$schema`）与配置格式

配置文件首行声明 `$schema`，在 VS Code / Cursor 等编辑器中自动享有**自动补全、格式校验与字段文档悬浮提示**：

```json
{
  "$schema": "https://raw.githubusercontent.com/tedburner/kapibala/main/schemas/settings.schema.json",
  "defaultModel": "deepseek-flash",
  "modelRouting": {
    "planning": "deepseek-v4-pro",
    "execution": "deepseek-flash"
  },
  "builtinCatalogVersion": 6,
  "profiles": [
    {
      "id": "deepseek-flash",
      "name": "DeepSeek Flash (V4.1-Flash)",
      "provider": "openai-compatible",
      "baseURL": "https://api.deepseek.com/v1",
      "apiKeyEnv": "DEEPSEEK_API_KEY",
      "modelName": "deepseek-flash",
      "contextWindow": 1000000,
      "supportsThinking": true,
      "supportsVision": false,
      "pricing": {
        "currency": "CNY",
        "inputPerMillion": 1,
        "outputPerMillion": 2,
        "cacheReadPerMillion": 0.1
      }
    }
  ]
}
```

> `contextWindow` 同时接受整数与带单位的字符串（如 `1000000`、`"1M"`、`"256K"`），`K/M` 按十进制换算、大小写不敏感；不接受容易与字节混淆的 `KB/MB`。未配置时，预算推导与展示统一采用默认 `256K`（`256000`），`/context` 会标明估算来源。

> **`profiles` 只需要写你自己关心或自建的模型。** 内置清单由程序侧提供，缺哪家就在运行时从代码里补哪家；重复抄一份进配置只会得到一份会过期的快照。因此这个数组**允许为空**，`~/.kapibala/settings.json` 里通常只有你填过密钥的那几条。

## 内置模型清单与自动升级

内置清单共 **8 家厂商 / 20 个模型**，默认模型为 `deepseek-flash`：

| 厂商 | 模型 id | 上下文 |
|---|---|--:|
| **DeepSeek** | `deepseek-flash`（V4.1-Flash，默认）<br>`deepseek-v4-pro` | 1000k |
| **OpenAI** | `gpt-6-astra`<br>`gpt-5.6-sol`<br>`gpt-5.6-terra`<br>`gpt-5.6-luna` | 1050k |
| **Anthropic** | `claude-fable-5-1`<br>`claude-opus-5`<br>`claude-sonnet-5`<br>`claude-haiku-4-5` | 1000k<br>200k |
| **Google** | `gemini-3.1-pro-preview`<br>`gemini-3-flash-preview` | 1000k |
| **通义千问** | `qwen3.8-max`<br>`qwen3.8-flash`<br>`qwen3.7-plus` | 1000k |
| **Kimi** | `kimi-k3`<br>`kimi-k2.7-code` | 1000k<br>256k |
| **智谱 GLM** | `glm-5.3`<br>`glm-5.3-flash` | 1000k |
| **本地 Ollama** | `ollama`（`gpt-oss:20b`，免密钥，默认停用） | 131k |

清单版本号记录在 `settings.json` 的 `builtinCatalogVersion` 字段（当前为 **6**，由程序写入，无需手改）。启动时若发现它落后于当前版本，会**自动做一次目录升级**：已退役的模型 id 被**重定向**到现役档位（密钥一并带过去），仍在内置清单里的 Profile 同步协议、端点、模型名、上下文窗口、`supportsVision` 与 `pricing`，默认和角色引用随旧 ID 重映射。目录第 4 版把内置 Claude 改为 Messages、OpenAI 改为 Responses；目录第 5 版把本地 `ollama` 默认设为 `disabled: true`；目录第 6 版为全部 20 个内置模型补齐 `supportsVision` 视觉能力位与官方 `pricing` 单价（本地 `ollama` 标 `$0`，自建未配价模型明确标为未配置单价）。缺省输出预算从目录继承，用户显式预算、密钥和自建 Profile 原样保留，升级**不会写入任何你从未启用过的内置模型**，配置原子替换失败时保留旧文件。

## 其余 `.kapibala/` 受管配置与存储

除 `settings.json` 外，全局 `~/.kapibala/` 与已信任项目 `.kapibala/` 还承载以下受 `.kapibala/**` 写硬禁区保护的受管文件（详细安全边界见 [v0.1.7 迁移说明](migration/v0.1.7.md)）：

- **权限规则**：`~/.kapibala/permissions.json`（全局）与 `<projectRoot>/.kapibala/permissions.json`（项目级，`allow` 规则 `maxClass` 硬上限 `workspace-write`，拒绝符号链接越界，单文件读取上限 `1 MiB`）。
- **声明式生命周期钩子**：`~/.kapibala/hooks.json`、`<projectRoot>/.kapibala/hooks.json`（拒绝符号链接越界，单文件读取上限 `1 MiB`）与用户侧启停覆写 `~/.kapibala/hooks-state.json`。
- **项目配置摘要信任簿**：`~/.kapibala/trust-digests.json`（仅存用户全局目录，按 `fs.realpathSync.native` 规范化项目根保存已批准的 `permissions.json` / `hooks.json` SHA-256 摘要，文件变更自动重审）。
- **多模态图片内容寻址库**：`~/.kapibala/blobs/<sha256>.<ext>`（魔数验真 `png / jpeg / gif / webp`，单图 `<= 10 MiB`，总配额 `512 MiB` LRU 回收）。
- **多账号额度池**：`~/.kapibala/credential-pools.json`（`0600` 权限、跨进程文件锁合并读写，按厂商分组管理多 API Key 槽位、模型级冷却与 401/402/429/5xx 自动故障转移；字段与策略见 [额度池与视觉桥](credential-pools.md)）。
- **外部 IM 机器人通道**：`~/.kapibala/channels.json`（`0600` 权限，仅全局层生效，保存飞书长连接与 Slack Socket Mode 凭据、绑定拥有者 ID 与允许接入的群聊白名单；配置与安全边界见 [外部通道](channels.md)）。
- **`models.dev` 模型目录缓存**：`~/.kapibala/cache/models-dev.json`（按需拉取 `https://models.dev/api.json` 的本地缓存，离线回退内置兜底快照，补全建议绝不覆盖用户手填字段）。
- **全局独占策略字段**：`settings.json` 中的 `privacy`（发模型前本地透明隐私脱敏）与 `visionBridge`（纯文本模型前置视觉桥）仅允许在全局 `~/.kapibala/settings.json` 生效，项目级 `.kapibala/settings.json` 禁止关闭或弱化。

### 全局独占策略配置（`privacy` / `visionBridge`）

以下两段只应写在全局 `~/.kapibala/settings.json`；项目级同名配置不会生效。字段细节分别见 [隐私脱敏](privacy-redaction.md) 与 [Vision Bridge](credential-pools.md)。

```json
{
  "privacy": {
    "enabled": true,
    "secrets": true,
    "pii": true,
    "customWords": [],
    "unredactedProviders": ["ollama"],
    "allowRawImagesToVision": false
  },
  "visionBridge": {
    "enabled": false,
    "modelId": ""
  }
}
```

> 关闭 `visionBridge` 时允许 `modelId` 为空；开启时必须指定一个支持视觉的 Profile ID。开启隐私脱敏后默认阻断原始图片外发，需显式设置 `allowRawImagesToVision` 或将对应厂商加入 `unredactedProviders`。

## `AGENTS.md` 指令加载与 `.agents` 通用标准

Kapibala 原生兼容开放 Agent 指令与 `.agents` 资源约定，同时将可执行 JSON 配置与纯 Markdown 指令隔离：

- **用户全局指令回退链**：依次探测 `~/.kapibala/AGENTS.override.md`、`~/.kapibala/AGENTS.md`、`~/.agents/AGENTS.md`，取首个存在的常规文件。
- **项目目录链与同目录回退**：启动时沿 `projectRoot → cwd`（最多 16 层，单文件 `<= 32 KiB`，总预算 `<= 128 KiB`，拒绝符号链接）逐目录按 **`AGENTS.override.md → AGENTS.md → AGENT.md → CLAUDE.md`** 探测，同一目录命中最高优先级文件后不再重复读取其余回退名。
- **子目录指令按需动态注入**：在仓库根目录启动会话时，每当 `read_file`、`write_file`、`edit_file`、`multi_edit` 或 `apply_patch` 访问子目录文件，会自动扫描并一次性将沿途尚未加载的子目录指令追加在当次工具结果尾部（`<nested-instructions>`），不改写已发送的 `systemPrompt` 前缀以保留 Prompt Cache 命中。
- **`.agents/**` 只读加载与写硬禁区**：技能发现链默认直读 `.agents/skills` 与 `~/.agents/skills`（详见 [技能说明](skills.md)）；工作区内的 `.agents/**` 与 `.kapibala/**`、`.git/**` 同属写硬禁区，工具调用不可静默篡改。
