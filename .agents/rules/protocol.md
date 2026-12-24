---
paths:
  - "packages/protocol/**"
  - "packages/host/src/protocol/**"
  - "packages/client/**"
  - "packages/cli/src/protocol/**"
---

# 协议与客户端契约规则

- **协议向后兼容**：Protocol v2 契约受 `pnpm check-protocol-contract` 与 `pnpm verify:compat --prepare` 保护，新增字段须向后兼容，禁止破坏既有 stdio / socket 线格式。
- **单向依赖边界**：`packages/protocol` 与 `packages/client` 严禁反向依赖 `packages/host` 或 Node 专有宿主实现（由 `pnpm check-client-boundary`、`pnpm check-local-boundary` 门禁校验）。
- **CLI 兼容转发桶**：`packages/cli/src/{protocol,client,view-model,host}/index.ts` 只做纯 re-export，严禁写入业务逻辑。
- **改动必验**：完成基础 `pnpm verify` 后，必须追加 `pnpm verify:compat --prepare` 核对跨版本客户端与宿主互通。
