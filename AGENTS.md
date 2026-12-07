# AGENTS.md — Kapibala

- **禁止自动 `git add` / `git commit` / `git push`**，改动留工作区由用户审核。
- **版本分支**：一个版本一个分支（`v<版本号>`），新版本规划与编码禁止直接在 `main` 开展；发版统一走 `pnpm release`，推送先 `main` 后 `refs/tags/v<版本号>`。
- **完成门禁**：`pnpm verify`（`typecheck → test → lint`，含边界/公钥/协议/可观测/不变量门禁）；桌面改动额外跑 `pnpm verify:desktop`。
- **受保护文档**：`docs/design/001-agent-framework-design.md` 由用户本人维护，勿擅改章节编号与交叉引用。
- **全栈日志**：新增或修改内置工具、宿主子系统或 MCP 能力时，同步登记 `LOG_DOMAINS` / `HOST_SUBSYSTEM_LOG_MANIFEST` 与审计事件（严禁明文密钥或裸绝对路径）。
- **注释规范**：所有导出符号与复杂私有逻辑配简体中文 JSDoc，写清**前置约束、失败边界与设计取舍**（禁复述腔，禁提 PR/日期）。
