# AGENTS.md — Kapibala

- **自动化权限**：在用户要求的任务范围内，可自动运行测试、执行 `git add`、`git commit`、`git push` 和发布，无需逐项确认。
- **版本号推导**：用户明确指定时以指定版本为准。继续已有版本时沿用当前版本分支。规划下一版且未指定版本号时，核对仓库版本、正式发布标签与已有版本分支，默认将最新正式版本的补丁号加一，已有对应分支则复用，无需逐次询问。仅在基线冲突且无法判断目标时询问。规划不修改包版本或创建标签。
- **版本分支**：一个版本一个分支（`v<版本号>`），新版本规划与编码禁止直接在 `main` 开展；发版统一走 `pnpm release`，推送先 `main` 后 `refs/tags/v<版本号>`。
- **完成门禁**：`pnpm verify`（`typecheck → test → lint`，含边界/公钥/协议/可观测/事故/不变量门禁）；改动后先跑 `pnpm risk-tier` 核对高危路径必跑项（桌面改动必跑 `pnpm verify:desktop`，协议改动必跑 `pnpm verify:compat --prepare`）。
- **受保护文档**：`docs/design/001-agent-framework-design.md` 由用户本人维护，勿擅改章节编号与交叉引用。
- **全栈日志**：新增或修改内置工具、宿主子系统或 MCP 能力时，同步登记 `LOG_DOMAINS` / `HOST_SUBSYSTEM_LOG_MANIFEST` 与审计事件（严禁明文密钥或裸绝对路径）。
- **注释规范**：所有导出符号与复杂私有逻辑配简体中文 JSDoc，写清**前置约束、失败边界与设计取舍**（禁复述腔，禁提 PR/日期）。
- **多端联动核对**：改动共享契约或用户可见能力时，逐一核对受影响面（`core` / `protocol` / `host` / `client` / `cli` / `desktop` / `apps/mobile` / `apps/relay` / `mcp`），并在汇报中明确已测项与未测项。
- **测试、事故与反假绿**：遵循 [docs/testing.md](docs/testing.md)（Keep Bar、先看红再看绿、禁止把测试/门禁管道给 `tail`/`head` 吞退出码）；修复线上或验收缺陷时同步登记 [docs/incidents.md](docs/incidents.md)；跨阶段临时计划放 `docs/exec-plans/active/`，完成后删除。
- **领域规则按路径加载（统一归口 `.agents/rules/`，不使用 `.claude/`）**：编辑对应目录前先读匹配规则：
  - `.agents/rules/protocol.md`：`packages/protocol/**`、`packages/host/src/protocol/**`、`packages/client/**`
  - `.agents/rules/host-core.md`：`packages/core/**`、`packages/host/**`、`packages/mcp/**`
  - `.agents/rules/desktop-e2e.md`：`packages/desktop/**`
  - `.agents/rules/release.md`：发版工作流与 `scripts/release.ts` / `scripts/flow*.ts` / `scripts/desktop-package.ts`
