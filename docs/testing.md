# 测试纪律与 E2E 分层指南

本指南定义 Kapibala 的测试准入门槛（Keep Bar）、反 Flaky 约束与分层验证策略。

## 1. Keep Bar：证明（Proof）不等于永久测试

修复缺陷必须提供可复现的验证证据（复现命令、临时测试、日志或前后截图），但**临时证明脚本不应无脑沉淀为永久测试**。新增一条永久测试（或表驱动用例行）需同时满足：

1. 它能捕捉 TypeScript 类型、Schema、Lint 与现有测试漏掉的真实回归；
2. 普通用户会命中，或它守护高危域（安全/权限/脱敏、数据持久化、协议兼容、会话卡死/丢失、桌面 IPC、发版打包）。

优先在既有测试文件或表驱动用例中扩展一行，不为单点小修复轻易新建独立测试文件（尤其是启动成本高的 Playwright E2E 文件）。

## 2. 先看红，再看绿

- 修复 Bug 或新增门禁脚本时，必须先在未修复代码（或已知坏样本）上亲眼确认新测试/门禁**因预期行为失败**（不能是编译错或 skip），再应用修复确认变绿。
- 涉及线上或验收缺陷的修复，在同一改动中向 [docs/incidents.md](./incidents.md) 追加一行事故记录。

## 3. 反 Flaky 与反假绿纪律

- **禁止用 `sleep` / 轮询 / 墙钟差值替代事件同步**：优先等待明确的状态变更、Promise/事件回调或可注入时钟。
- **禁止无原因跳过测试**：`it.skip` / `test.skip` 必须在上一行注明跟踪原因或 issue。
- **禁止把测试/门禁命令直接管道给 `tail` 或 `head`**：管道默认吞掉上游非零退出码，导致红单显示为绿；需要截断日志时先落盘或开启 `set -o pipefail` 并检查退出码。
- **区分四个真相面**：`代码改完` ≠ `本地 verify 通过` ≠ `真实路径/CI 精准 SHA 绿` ≠ `已发布`；CI 中被新推送顶掉的 `cancelled` 状态不是通过证据。

## 4. 分层验证矩阵

| 层级 | 命令 | 适用场景 |
|---|---|---|
| 基础门禁（每次必跑） | `pnpm verify` | `typecheck → test → lint`（含 13 项边界/契约/公钥/可观测/事故/不变量脚本 + Biome） |
| 风险路径路由 | `pnpm risk-tier` | 按当前改动文件自动列出需要追加的高危门禁 |
| 桌面端与 E2E | `pnpm verify:desktop` | 改动 `packages/desktop/**` 时必跑；时序/交互改动追加 `pnpm e2e:desktop:repeat` |
| 跨版本协议兼容 | `pnpm verify:compat --prepare` | 改动 `packages/protocol/**`、`packages/host/src/protocol/**`、`packages/client/**` |
| 平台与长稳验收 | `pnpm verify:platform` / `pnpm verify:soak` | 发版候选、平台特性或长稳回归 |
| 发版证据核验 | `pnpm verify:release-evidence` | 正式发版前通过 `pnpm release` 统一编排 |
