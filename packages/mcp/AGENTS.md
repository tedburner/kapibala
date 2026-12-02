# AGENTS.md — `@kiturone/kapibala-mcp` 生态适配包约束

- **跨包依赖方向**：作为独立 npm 公共发布包仅依赖 `@kiturone/kapibala`（Core）与 `@modelcontextprotocol/client`；Core 严禁反向依赖本包，严禁依赖私有包 `packages/host` 或客户端层。改动公共导出必须同步 `docs/sdk-compatibility.md` 与 `scripts/fixtures/public-api/`（由 `pnpm check-public-api` 拦截）。
- **双层授权与配置摘要铁律**：服务器**启动批准**与**工具调用审批**严格分离——MCP 服务器须按逐服务器配置摘要获批后才允许启动（配置变更即重新待批，非 TTY 环境拒绝未经批准的 Stdio 启动）；适配后的工具固定命名为 `mcp__<server>__<tool>`，声明 `external:call`（HTTP 另加 `net:outbound`）与 `dangerous: true`，经 `ToolRegistry.replaceSource` 原子上下线并统一走 Core `PermissionPolicy` 与身份四元组复核。
- **传输、网络与可观测边界**：Stdio 退出必须走进程树回收（`transports/process-tree.ts`）；Streamable HTTP 默认强制 HTTPS（仅回环允许显式 HTTP），严禁绕过 `transports/ip-security.ts`（实现真源已下沉至 `packages/core/src/capabilities/net/ip-security.ts`，本包兼容重导出）的全私网/CGNAT/云元数据 SSRF 拦截与重定向重验，工具入参展示与返回结果统一经脱敏器清洗；`packages/mcp/src` 接入 `host.mcp` 运行与审计日志，受 `pnpm check-observability` AST 扫描强约束。
