/**
 * @fileoverview v0.1.19 新增子系统（Boards）与 10 个受控工具的 `HOST_SUBSYSTEM_LOG_MANIFEST` 片段。
 */

/** v0.1.19 子系统与内置工具的可观测性登记项（与 `HOST_SUBSYSTEM_LOG_MANIFEST` 契约对齐）。 */
export const V0119_LOG_MANIFEST = {
  boards: {
    kind: 'subsystem',
    domain: 'host.boards',
    auditEvents: ['board.card_dispatched', 'board.card_rejected'],
    description: 'Boards 四列看板自动调度、WIP 并发闸门、依赖阻塞与项目共享同步',
  },
  exit_plan_mode: {
    kind: 'tool',
    domain: 'host.permission',
    auditEvents: ['permission.plan_mode_changed', 'permission.plan_exit_decided'],
    description: 'Plan Mode 提交结构化实施计划并等待用户审批放宽工具面',
  },
  board_list: {
    kind: 'tool',
    domain: 'host.boards',
    auditEvents: ['tool.requested', 'tool.decided', 'tool.finished'],
    description: '只读查询当前看板四列快照、阻塞依赖与剩余 WIP 名额',
  },
  board_add: {
    kind: 'tool',
    domain: 'host.boards',
    auditEvents: ['tool.requested', 'tool.decided', 'tool.finished'],
    description: '向看板待办列新增默认草稿态任务卡片',
  },
  board_claim: {
    kind: 'tool',
    domain: 'host.boards',
    auditEvents: ['board.card_dispatched', 'board.card_rejected'],
    description: '认领待认领卡片并按 WIP 与依赖闸门启动受管会话',
  },
  board_submit: {
    kind: 'tool',
    domain: 'host.boards',
    auditEvents: ['tool.requested', 'tool.decided', 'tool.finished'],
    description: '提交卡片交付说明至待验收列并释放 WIP 名额',
  },
  lsp_query: {
    kind: 'tool',
    domain: 'host.lsp',
    auditEvents: ['lsp.query_executed'],
    description: '按需查询语言服务器诊断、定义、引用、悬停与符号信息',
  },
  history_list: {
    kind: 'tool',
    domain: 'host.memory.index',
    auditEvents: ['tool.requested', 'tool.decided', 'tool.finished'],
    description: '列出当前项目不可变会话历史清单与轮数',
  },
  history_search: {
    kind: 'tool',
    domain: 'host.memory.index',
    auditEvents: ['tool.requested', 'tool.decided', 'tool.finished'],
    description: '对派生 SQLite FTS5 历史与记忆索引执行 BM25 全文检索',
  },
  history_read: {
    kind: 'tool',
    domain: 'host.memory.index',
    auditEvents: ['tool.requested', 'tool.decided', 'tool.finished'],
    description: '按会话与回合范围读取有界原始历史窗口',
  },
  history_query: {
    kind: 'tool',
    domain: 'host.memory.index',
    auditEvents: ['tool.requested', 'tool.decided', 'tool.finished', 'memory.sql_blocked'],
    description: '在四重只读安全锁下对派生历史与记忆表执行受控 SQL 查询',
  },
} as const;
