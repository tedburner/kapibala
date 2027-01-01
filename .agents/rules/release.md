---
paths:
  - ".github/workflows/release.yml"
  - ".github/workflows/desktop-package.yml"
  - "scripts/release.ts"
  - "scripts/flow.ts"
  - "scripts/flow-release-gate.ts"
  - "scripts/desktop-package.ts"
  - "scripts/check-release-evidence.ts"
---

# 发版与交付门禁规则

- **统一发版入口**：发版严格走 `pnpm release`（由 `scripts/flow.ts` 编排），推送顺序先 `main` 后 `refs/tags/v<版本号>`；禁止改写已发布 tag 可达的提交历史。
- **授权后自动闭环**：用户一旦明确授权走发布流程，即授权全自动闭环推进——在版本分支自动补齐发布说明、修复 CI/门禁阻塞项、展示摘要后直接提交并推送、重跑非代码原因（如 runner 排队超时）失败的 CI、执行 `pnpm release --yes` 并在完成后按顺序推送 `main` 与 `refs/tags/v<版本号>`，循环跟踪直至发布完成并核对全部产物；遇兼容性、数据安全、版本冲突或需人工决策的阻塞再停下询问。
- **多真相面独立核对**：分别确认源码提交/Tag、精准 SHA 的 CI 结论（不把 `cancelled` 当通过）、GitHub Release 资产与发布包状态，禁止用一个绿推断另一个已发布。
- **公共发布包隔离**：发布包的 `files` 白名单严禁漏入 `AGENTS.md` 或 `.agents/` 目录（由 `pnpm check-invariants` 强制拦截）。
- **改动必验**：除 `pnpm verify` 外，发版链路改动须通过 `pnpm verify:release-evidence` 与 `pnpm verify:soak:release`。
