# Kapibala Core SDK

`@kiturone/kapibala` 是 Kapibala 的 Headless Agent Harness，运行时依赖仅限受控白名单（当前只有 `webxtract`，供 `web_fetch` 提取网页正文），提供会话循环、原生多协议模型接入、工具与风险分级权限裁决、路径硬禁区、JSONL 因果树历史存储、两级上下文压缩与按需技能加载，不绑定任何终端或 GUI。

环境要求：Node.js 20 或更高版本。

```bash
npm install @kiturone/kapibala
```

- **显式工作区身份**：构造 `AgentSession` 时必须传入绝对路径 `workspaceRoot`，Core 不隐式读取 `process.cwd()`；
- **事务、安全与自动化不变量**：`tool_use` 与 `tool_result` 强制成对闭合落盘，异常恢复只补写 `OUTCOME_UNKNOWN` 占位而不重放写操作；内置原子编辑（`apply_patch` / `multi_edit` 按模型族路由）、SSRF 防护 `web_fetch`、`ask_question`、后台进程句柄登记表、三级权限规则与 `.git/**` / `.env*` / `.kapibala/**` / `.agents/**` 路径硬禁区，自定义工具通过 `metadata.permissions` 参与统一裁决；
- **原生多协议、缓存计费与多模态**：内置 `OpenAICompatibleProvider`、`AnthropicProvider`（含自动 `cache_control` 断点）、`OpenAIResponsesProvider`，支持光栅图片多模态与非视觉模型自动降级、分币种缓存计费、四事件生命周期钩子与 `StructuredLogger` 运行/审计日志。

完整示例与架构文档见 [Kapibala 项目主页](https://github.com/tedburner/kapibala) 与 [SDK 使用指南](https://github.com/tedburner/kapibala/blob/main/docs/sdk.md)；公开导出面差异与升级指南见 [SDK 兼容性说明](https://github.com/tedburner/kapibala/blob/main/docs/sdk-compatibility.md)。交互式终端与本地守护进程请使用 [`@kiturone/kapibala-cli`](https://www.npmjs.com/package/@kiturone/kapibala-cli)。
