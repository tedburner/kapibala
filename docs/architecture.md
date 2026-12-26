# 架构设计

Kapibala 是 pnpm monorepo：`packages/core`（`@kiturone/kapibala`，运行时依赖仅限受控白名单的 Headless 核心）、`packages/host`（`@kiturone/kapibala-host`，私有可复用宿主层，不进 npm 发布集）、`packages/cli`（`kpbl` 终端应用与兼容转发子路径）、`packages/mcp`（MCP 扩展）与 `packages/desktop`（Electron 桌面客户端）。完整设计基线见 [docs/design/001-agent-framework-design.md](design/001-agent-framework-design.md)。

## 模块分层与依赖方向（单向依赖，禁止反向）

```text
types/ + errors/        协议契约与错误类型
models/                Provider / Router（原生 fetch + SSE）
capabilities/          Prompt / Instructions / Security / Tools / Shell / Skills / Net / Media
extensibility/         Hooks / Plugin / Logging
runtime/               AgentLoop / ToolExecutor / AgentRuntime / ChildProcessRegistry / Watch
context/               AgentSession / SessionManager / Store / History / Compaction

Session 协调各子系统；runtime 不导入具体 ContextManager 或 Store。
Core 保持 Headless，运行时依赖仅限受控白名单（当前只有 webxtract，供 web_fetch 提取网页正文；由 check-core-boundary 强制），公开 SDK 导出保持兼容。
```

## 核心执行循环时序 (AgentLoop)

```text
User Input ──► session.run() 
                    │
                    ▼
               AgentLoop ◄────────────────────────┐
                    │ (分层组装上下文与提示词)            │
                    ▼                             │
               ModelProvider (Messages/Responses/Chat) │ (模型生成 tool_use)
                    │                             │
                    ▼                             │
               ToolExecutor (超时 + 调度执行)    │
                    │                             │
                    ▼                             │
               回填规范 ToolResults ───────────────┘
                    │ (达到最终自然语言答复)
                    ▼
               持久记录交互终态 & 结束本次任务
```

## 宿主复用边界

所有宿主（CLI 终端、daemon、Electron 桌面端）都通过 `AgentSession` / `SessionEvent` 复用同一 Agent Harness：

- **Core 保持 Headless**：不依赖 CLI、不直接读写终端、不包含 ANSI/UI 渲染；`pnpm check-architecture` 已并入 lint 门禁，新增宿主能力不得绕过。
- **共享宿主层**：协议、纯展示模型、传输、客户端与受管会话装配的唯一真源在 `packages/host`（CLI 的同名子路径仅作 npm 兼容转发 barrel）；桌面端 `agent-host` 经 `@kiturone/kapibala-host/{host,view-model,internal}` 复用同一实现，`renderer` 仅允许导入 `@kiturone/kapibala-host/view-model`；原始历史仍是唯一耐久事实。
- **受控边界与可观测门禁**：桌面渲染层只接收白名单校验后的展示 DTO，进程域、导入边界、协议/公共 API 快照、密钥扫描与全栈可观测性覆盖由 `check-cli-boundary`、`check-local-boundary`、`check-view-model`、`check-host`、`check-public-api`、`check-protocol-contract`、`check-secrets`、`check-desktop`、`check-observability` 门禁在 `pnpm lint` / `pnpm verify` 中静态拦截。

公开 API 的兼容承诺与差异登记见 [SDK 兼容性说明](sdk-compatibility.md)。
