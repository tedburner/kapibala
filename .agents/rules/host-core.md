---
paths:
  - "packages/core/**"
  - "packages/host/**"
  - "packages/mcp/**"
---

# Core / Host / MCP 领域规则

- **无头内核边界**：`packages/core` 保持 Headless 与零运行时外泄（由 `pnpm check-core-boundary` 与 `pnpm check-public-api` 守卫）。
- **全栈日志与脱敏**：新增或修改内置工具、宿主子系统或 MCP 能力时，必须同步登记 `LOG_DOMAINS` / `HOST_SUBSYSTEM_LOG_MANIFEST` 与审计事件，严禁打印明文密钥、凭据或裸绝对路径（`pnpm check-observability`、`pnpm check-secrets`）。
- **配置读写隔离**：禁止把 `loadSettings()` 的合并态结果直接传入 `saveGlobalSettings()`，写回全局配置必须走 `loadGlobalSettingsForWrite()`。
- **文件系统与内部导出**：路径规范化一律使用 `fs.realpathSync.native`；`packages/host/src/host/internal.ts` 禁止 `export *`。
- **单文件行数上限**：新增源码文件不得超过 600 行，存量白名单只准减不准增（`pnpm check-invariants`）。
