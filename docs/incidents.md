# Incidents（线上与验收事故评测集）

记录到达用户、已发布版本或集成验收阶段的真实缺陷（"Incidents are the eval"）。修复此类缺陷时，**必须在同一个改动中向本表追加一行**，明确：

- `Introduced`：确认引入该缺陷的 commit 短哈希；未确认时填 `unknown`。
- `Fixed`：修复 commit 短哈希；本地尚未提交的改动可先填 `pending`，合入前替换为实际提交或由发版前复核补齐。
- `Layer`：本应拦截该缺陷的**最早层级**，必须取自下表枚举值。
- `Caught by`：现在锁住该缺陷的真实测试文件、门禁脚本路径或具体测试名（用反引号包裹）。

`scripts/check-incidents.ts` 会在 `pnpm lint` 中自动校验每行格式、层级合法性、提交存在性（完整历史下）以及 `Caught by` 指向的文件或测试真实存在。

## 拦截层级（从早到晚）

- `write-time`：编写阶段的自查、同类点位排查、类型约束或本地预提交检查。
- `check`：静态门禁（`pnpm typecheck` 与 `pnpm lint` 中的边界/契约/公钥/可观测/不变量脚本）。
- `unit`：单元与模块集成测试（`pnpm test`）。
- `compat`：跨版本协议兼容门禁（`pnpm verify:compat`）。
- `desktop-e2e`：桌面端与打包产物 E2E（`pnpm verify:desktop` / `packaged-e2e`）。
- `soak`：长稳运行与平台验收（`pnpm verify:soak` / `pnpm verify:platform`）。
- `review`：人工/Agent diff 审阅或专项安全/架构审计。
- `field`：仅真实用户环境、网络或操作系统配置才会暴露的问题。

## Incidents

| ID | Reported | Symptom | Introduced | Fixed | Layer | Caught by |
|---|---|---|---|---|---|---|
| I-01 | 2026-12-07 | 根目录误建 `CLAUDE.md` 会屏蔽 `AGENTS.md` 与嵌套规则链路 | unknown | `8bcf2f8` | check | `scripts/check-repo-invariants.ts`, `scripts/tests/repo-invariants.test.ts` |
| I-02 | 2026-12-26 | 桌面时间线审查卡片把轮数用尽且仍有未决问题的运行（`completed_with_findings`）显示为「审查通过」 | `b1707f1` | `1317a66` | unit | `packages/desktop/tests/v0116-ux-fixes.test.ts`, `审查卡片：轮数用尽且仍有未决问题的运行显示警示徽标而不是「审查通过」，真正通过的运行文案不变` |
| I-03 | 2026-12-26 | 桌面端轮后自动审查启动失败（如默认范围缺轮前基线）时被静默跳过，用户得不到任何反馈 | `b1707f1` | `1317a66` | unit | `packages/desktop/tests/v0116-ux-fixes.test.ts`, `审查自动启动失败不再静默：落盘 review_failed 运行、广播可通过校验的通知，并且可以被终止` |
| I-04 | 2026-12-26 | 发布工作流用原生 Node 直接执行 `scripts/release.ts` 时，相对导入 `.ts` 模块的 `.js` 说明符导致 `ERR_MODULE_NOT_FOUND` 并在 `prepare` 阶段失败 | `ec976ed` | `03d8e99` | unit | `scripts/tests/release.test.ts`, `release.ts 不经 tsx 也能被原生 Node 加载并完成 check（发布工作流的调用方式）` |
| I-05 | 2026-12-26 | 桌面端协作审查桥接层写死项目内侧挂仓路径且未透传原生轮前基线与助手回复，导致默认本轮/提交审查失败、未提交审查污染项目目录及立即委派退化为普通提问（027 §8 D1–D7） | `ec976ed` | `f305c85` | unit | `packages/desktop/tests/v0116-ux-fixes.test.ts`, `v0.1.17 M0 回归：侧挂仓路径不污染项目目录、立即委派命令映射、文件引用气泡剥离、跨项目标志与助手回复提取` |
| I-06 | 2026-12-26 | 外部委派、提权、定时任务和不完整的请求可进入自动审批，摘要可能泄漏凭据 | `1ea149d` | `a017b51` | unit | `packages/desktop/tests/v0118-cdp-browser-and-m0.test.ts`, `审批守卫保留人工边界、完整目标和凭据隔离` |
| I-07 | 2026-12-26 | 空闲及纯文本回合可误报纠偏成功，导致消息遗漏或跨回合投递 | `1ea149d` | `a017b51` | unit | `packages/core/tests/v0118-steer-loop.test.ts`, `空闲不受理，纯文本回合归还未消费的 Steer，不带入后续回合` |
| I-08 | 2026-12-26 | 浏览器诊断保留 Cookie 和 JSON 凭据，阻断合法本机 WebSocket | `1ea149d` | `a017b51` | unit | `packages/desktop/tests/v0118-cdp-browser-and-m0.test.ts`, `诊断摘要不含多段 Cookie、JSON 密码或令牌，并仅允许安全开发端口 WebSocket` |
| I-09 | 2026-12-26 | 同 ID 的旧快照可覆盖实时消息 | `1ea149d` | `a017b51` | unit | `packages/desktop/tests/v0118-cdp-browser-and-m0.test.ts`, `较早发起的重连快照不能覆盖同 ID 的新文本` |
| I-10 | 2026-12-26 | CLI 握手声明桌面专属能力，纠偏与收件箱缺少分发 | `1ea149d` | `a017b51` | unit | `packages/cli/tests/local-host-logs.test.ts`, `仅协商真实可调用的分诊与纠偏能力，执行前校验控制权` |
| I-11 | 2026-12-26 | 确认队列为空时原生浏览器仍隐藏，工作台无法截图或执行页面交互 | `1ea149d` | `a017b51` | desktop-e2e | `packages/desktop/e2e/v0118-features.spec.ts`, `v0.1.18：守卫与分诊持久化、CDP 遮挡与导航隔离、模型截图与人工交互、Steer 及分屏切换` |
| I-12 | 2026-12-27 | GTD 账本写入失败仍展示已结清与撤销提示 | `1ea149d` | `a017b51` | desktop-e2e | `packages/desktop/e2e/v0118-features.spec.ts`, `v0.1.18：守卫与分诊持久化、CDP 遮挡与导航隔离、模型截图与人工交互、Steer 及分屏切换` |
| I-13 | 2026-12-27 | Plan 展示与执行权限不一致，命令未切换只读状态，重新打开会话丢失规划状态 | unknown | `4767eca` | unit | `packages/core/tests/v0119-plan-mode.test.ts`, `packages/cli/tests/permissions-command.test.ts`, `packages/host/tests/turn-model-binding.test.ts` |
| I-14 | 2026-12-27 | 历史检索误读会话信封与项目归属，删除后仍可命中，查询预算未生效 | unknown | `4767eca` | unit | `packages/host/tests/v0119-sqlite-memory.test.ts`, `packages/host/tests/turn-model-binding.test.ts` |
| I-15 | 2026-12-27 | 看板并发覆盖、虚假派发与非法提交，删除最后一块看板后共享文件仍有残留 | unknown | `4767eca` | unit | `packages/host/tests/v0119-boards.test.ts` |
| I-16 | 2026-12-27 | 外部代理快照使用了错误的远程事件，丢帧或重排时本机消息不完整 | unknown | `4767eca` | compat | `packages/desktop/tests/remote-windows.test.ts`, `packages/desktop/tests/m3-timeline-and-receipts.test.ts` |
| I-17 | 2026-12-27 | 计划审批、看板、诊断和记忆索引缺少桌面操作入口，语义查询未接通语言服务 | unknown | `4767eca` | desktop-e2e | `packages/desktop/e2e/v0119-features.spec.ts`, `packages/host/tests/v0119-lsp-query.test.ts` |
| I-18 | 2026-12-27 | 无 SQLite 的运行时请求完整能力集导致基础会话握手被拒 | `4767eca` | `4d52dcc` | unit | `packages/cli/tests/local-host-logs.test.ts` |
| I-19 | 2026-12-27 | macOS Intel 慢启动耗尽 SQL 查询预算，简单查询也超时 | `4767eca` | `90709e1` | unit | `packages/host/tests/v0119-sql-startup.test.ts`, `packages/host/tests/v0119-sqlite-memory.test.ts` |
| I-20 | 2026-12-28 | 蜂群将沙箱拒绝或无退出码的组合测试归类为代码失败，可能误派返工 | unknown | `c2a509f` | unit | `packages/host/tests/swarm-verification.test.ts` |
| I-21 | 2026-12-29 | Cron 显式选择 Plan 时误入交互审批，受管会话在首轮前失败 | `cfd5c0b` | `27c7c9f` | unit | `packages/host/tests/turn-model-binding.test.ts` |
| I-22 | 2026-12-30 | 最小窗口下设置导航截断，英文模型与服务商页混入中文控件和状态 | unknown | `ca3fc3d` | desktop-e2e | `packages/desktop/e2e/visual-matrix.spec.ts` |
| I-23 | 2026-12-30 | 窄窗下助手通道与看板长标题溢出，输入法确认误提交草稿，对话输入焦点和会话热区不达标 | unknown | `ca3fc3d` | desktop-e2e | `packages/desktop/e2e/bots.spec.ts`、`packages/desktop/e2e/v0119-features.spec.ts`、`packages/desktop/e2e/desktop.spec.ts` |
