# 本地透明隐私脱敏

`v0.1.15` 在模型绑定入口织入 `PrivacyRedactingProvider`：发往模型的请求先在本地完成敏感信息替换，响应在到达界面或工具前无损恢复。脱敏对调用方透明，不改变历史格式与工具协议。

## 工作原理

- **发送前替换**：对 `systemPrompt`、消息文本、无签名 `thinking` 块与 `tool_result` 文本执行同步扫描；带密码学签名的思考块保持原样，避免破坏 Anthropic / Gemini 验签。
- **确定性占位符**：同一进程内同一敏感值始终映射为相同的 `{{KPBL_<KIND>_<8hex>}}`，使用进程级随机 HMAC 派生，保证多轮历史前缀稳定、不击穿服务端 Prompt Cache。
- **无损回填**：响应流式 `text_delta` / `thinking_delta` / `tool_call_delta`、工具参数 `tool_call_finish.input` 与 `finalContent` 中出现的占位符会还原为原值；跨 SSE chunk 拆分的占位符由滑动后缀缓冲处理，工具参数 JSON 按字符串字面量转义回填。
- **原值零落盘**：双射映射表只存在于当前会话内存；落盘后的会话历史、运行日志与审计事件均不包含映射原值，上下文看板只展示占位符与遮罩预览。
- **Fail-Closed**：扫描超时（默认 2000 ms）、规则异常、映射条目超过 4096 条或哈希冲突超出重试上限时，请求直接以不可重试的 `PRIVACY_REDACTION_FAILED` 终止，绝不降级为明文发送。

> 脱敏保护的是「发往模型服务商的出站内容」。本地会话 JSONL 仍按既有方式保存在 `~/.kapibala/` 下，由本地文件权限保护。

## 内置规则

开启隐私脱敏后默认启用 `secrets` 与 `pii` 两类规则：

| 类别 | 规则 | 说明 |
|---|---|---|
| secrets | `API_KEY` | `sk-*`（含 `sk-ant-` / `sk-proj-` / `sk-live-` / `sk-test-`）、`gh[pousr]_*`、`github_pat_*`、`AKIA*`、`xox[baprs]-*`、`xapp-*`、`AIza*` |
| secrets | `PEM_KEY` | `-----BEGIN ... PRIVATE KEY-----` 私钥块 |
| secrets | `JWT` | 标准三段式 JWT |
| secrets | `CONN_PASS` | `postgres://`、`mysql://`、`mongodb(+srv)://`、`redis://`、`amqp://`、`mssql://` 连接串密码 |
| secrets | `ENV_SECRET` | `API_KEY`、`ACCESS_TOKEN`、`DB_PASSWORD` 等环境变量式赋值 |
| pii | `EMAIL` | 电子邮箱地址 |
| pii | `CN_PHONE` | 中国大陆手机号（含 `+86` 前缀） |
| pii | `CN_ID` | 18 位公民身份号码（含校验位核验） |
| pii | `BANK_CARD` | 13–19 位银行卡号（含 Luhn 校验） |
| pii | `PRIVATE_IP` | `10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16` 内网 IPv4 |

自定义敏感词与正则规则作为第三类 `custom` 参与统计；重叠命中按起始位置升序、同起点取更长匹配消解。

## 配置

`privacy` 仅允许在全局 `~/.kapibala/settings.json` 生效；项目级 `.kapibala/settings.json` 中的该字段不会生效，不能关闭或弱化全局策略，也不能把全局免脱敏白名单中的 Profile 重定向到其它端点。

```json
{
  "privacy": {
    "enabled": true,
    "secrets": true,
    "pii": true,
    "customWords": ["ProjectX"],
    "wordsAnyCase": false,
    "wordsWhole": false,
    "customRules": [
      {
        "id": "employee-id",
        "kind": "EMP_ID",
        "pattern": "EMP-\\d{6}",
        "flags": "i"
      }
    ],
    "unredactedProviders": ["ollama"],
    "allowRawImagesToVision": false
  }
}
```

| 字段 | 默认 / 约束 | 说明 |
|---|---|---|
| `enabled` | 默认 `false` | 总开关；关闭时 Provider 直通，不做任何扫描 |
| `secrets` | 默认 `true` | 是否启用密钥类规则 |
| `pii` | 默认 `true` | 是否启用个人敏感信息规则 |
| `customWords` | 最多 200 个，单项最长 128 字符 | 自定义敏感词文字列表 |
| `wordsAnyCase` | 默认 `false` | 敏感词是否忽略大小写 |
| `wordsWhole` | 默认 `false` | 是否要求整词边界匹配 |
| `customRules` | 最多 64 条，`pattern` ≤ 256 字符 | 自定义正则；`flags` 仅保留 `i` / `m` / `u` |
| `unredactedProviders` | 例如 `["ollama"]` | 免脱敏的厂商分组键（本地 Ollama 等） |
| `allowRawImagesToVision` | 默认 `false` | 开启脱敏时是否允许向外部模型发送原始图片块 |

自定义正则经过 ReDoS 防护：空模式、超长模式与明显嵌套量词/分支回溯模式（如 `(a+)+`、`(a|aa)+`）会被拒绝加载，加载失败按 Fail-Closed 阻断请求。

## 与视觉模型的交互

隐私脱敏默认禁止任何 `ImageBlock` 或 `tool_result` 图片附件直发外部模型；命中时抛出 `PRIVACY_VISION_BLOCKED` 并记录 `privacy.blocked_fail_closed` 审计事件。需要把图片交给视觉模型时，必须在全局隐私设置中显式开启 `allowRawImagesToVision`，或把对应厂商加入 `unredactedProviders`。Vision Bridge 转述出的文字仍会进入隐私脱敏后再发给主模型。

## 桌面端入口

- **设置 → 隐私脱敏**：开关、规则大类、自定义敏感词、免脱敏厂商白名单与视觉原图门禁；页面内置「离线试测」沙盒，纯内存运行且不发起网络请求，可同时查看替换后的文本、回填结果与分类命中计数。
- **右侧工作台 → 上下文**：`PrivacyHitsCard` 实时展示当前会话脱敏条目数、分类命中与遮罩预览（不展示原值）；当当前活跃模型命中免脱敏白名单时，徽标会明确标注「当前模型免脱敏」而非 `Fail-Closed`。
- 保存配置会触发 `privacy.config_updated` 审计事件（仅记录布尔状态与规则类别数，不记录自定义敏感词原文）。

## 边界说明

- 脱敏是发往外部服务商前的最后一道本地过滤器，不替代本地文件系统权限与密钥环境变量管理。
- 脱敏不作用于本地终端输出、工具执行结果原文或外部代理 CLI 自身直连服务商的流量；外部代理（`claude-cli`、`codex-app-server` 等）由各自 CLI 管理凭据与上下文。
- 修改 `privacy` 配置后仅影响后续模型请求；已建立的会话映射表仍按进程生命周期保存在内存中，重启进程后重新生成。
