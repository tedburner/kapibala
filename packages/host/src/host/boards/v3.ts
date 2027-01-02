import { redactCommonSecrets } from '../redaction.js';
import type { BoardCard, BoardsLedgerFile } from './types.js';

const fields = [
  'assignee',
  'executionSpec',
  'sourceKey',
  'sourceInboxItemId',
  'bindingState',
  'assigneeLabel',
  'sharedOrigin',
] as const;
/** 识别旧执行器无法解释的字段，包括未知或损坏的绑定。 */
export function requiresV3(card: BoardCard) {
  return fields.some((k) => card[k] !== undefined);
}
const id = (value: unknown) => typeof value === 'string' && /^[A-Za-z0-9_.-]{1,128}$/.test(value);
const bot = (value: unknown) =>
  typeof value === 'string' && /^bot_[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);
const team = (value: unknown) =>
  typeof value === 'string' && /^team_[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);
/** 识别需升级至 v4 的 Team 绑定、改派代次、冻结态或群聊快照字段。 */
export function requiresV4(card: BoardCard): boolean {
  return (
    card.assignee?.kind === 'team' ||
    card.bindingState === 'unbound_team' ||
    card.assignmentRevision !== undefined ||
    card.freezeState !== undefined ||
    card.originSnapshotId !== undefined
  );
}
/** 集中计算账本所需最低版本并保持单向不降级（v4 一旦写入永不自动降回 v3/v2/v1）。 */
export function requiredLedgerVersion(
  previousVersion: BoardsLedgerFile['version'],
  ledger: BoardsLedgerFile,
): BoardsLedgerFile['version'] {
  if (previousVersion === 4 || ledger.version === 4 || ledger.cards.some(requiresV4)) return 4;
  if (previousVersion === 3 || ledger.version === 3 || ledger.cards.some(requiresV3)) return 3;
  if (previousVersion === 2 || ledger.version === 2 || ledger.cards.some((c) => c.swarmRunId))
    return 2;
  return 1;
}
function invalid(): never {
  throw Error('BOARD_LEDGER_INVALID');
}
/** 同时校验读取和落盘，禁止把未绑定或未知分支降为普通卡。 */
export function validateBindings(ledger: BoardsLedgerFile) {
  if (![1, 2, 3, 4].includes(ledger.version)) invalid();
  const active = new Set<string>();
  for (const card of ledger.cards) {
    if (requiresV4(card) && ledger.version !== 4) invalid();
    if (!requiresV3(card) && !requiresV4(card)) continue;
    if (ledger.version < 3) invalid();
    const { assignee: a, executionSpec: e, bindingState, sharedOrigin: o } = card;
    if (a !== undefined) {
      if (!a || !['bot', 'agent', 'user', 'team'].includes(a.kind)) invalid();
      if (a.kind === 'bot' && !bot(a.botId)) invalid();
      if (a.kind === 'team' && !team(a.teamId)) invalid();
      if (a.kind === 'agent' && !id(a.agentId)) invalid();
    }
    if (
      bindingState !== undefined &&
      ((bindingState !== 'unbound_bot' && bindingState !== 'unbound_team') ||
        a !== undefined ||
        card.readiness !== 'draft' ||
        card.column !== 'todo')
    )
      invalid();
    if (
      card.assignmentRevision !== undefined &&
      (!Number.isSafeInteger(card.assignmentRevision) || card.assignmentRevision < 0)
    )
      invalid();
    if (
      card.freezeState !== undefined &&
      (!Number.isSafeInteger(card.freezeState.freezeGeneration) ||
        card.freezeState.freezeGeneration < 0)
    )
      invalid();
    if (
      card.assigneeLabel !== undefined &&
      (typeof card.assigneeLabel !== 'string' || card.assigneeLabel.length > 128)
    )
      invalid();
    if (
      o !== undefined &&
      (!o ||
        o.boardId !== card.boardId ||
        o.cardId !== card.id ||
        !id(o.boardId) ||
        !id(o.cardId) ||
        ![o.digest, o.ownership, o.localDigest].every(
          (x) => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x),
        ))
    )
      invalid();
    if (e !== undefined) {
      if (!e || !['single', 'swarm'].includes(e.kind)) invalid();
      if (e.kind === 'single' && e.agentId !== undefined && !id(e.agentId)) invalid();
      if (e.kind === 'swarm') {
        if (e.templateId !== undefined && !id(e.templateId)) invalid();
        if (
          e.memberSources !== undefined &&
          (!e.memberSources ||
            typeof e.memberSources !== 'object' ||
            Array.isArray(e.memberSources))
        )
          invalid();
        for (const [name, m] of Object.entries(e.memberSources ?? {})) {
          if (
            !id(name) ||
            !m ||
            !(m.kind === 'agent'
              ? id(m.agentId)
              : m.kind === 'bot' &&
                bot(m.botId) &&
                Number.isSafeInteger(m.profileRevision) &&
                m.profileRevision > 0)
          )
            invalid();
        }
      }
    }
    if (card.sourceInboxItemId !== undefined && !id(card.sourceInboxItemId)) invalid();
    if (card.sourceKey !== undefined) {
      if (typeof card.sourceKey !== 'string' || !card.sourceKey || card.sourceKey.length > 512)
        invalid();
      const key = JSON.stringify([
        a?.kind === 'bot' ? a.botId : a?.kind === 'team' ? a.teamId : null,
        card.sourceKey,
      ]);
      if (card.column !== 'done') {
        if (active.has(key)) throw Error('BOARD_SOURCE_CONFLICT');
        active.add(key);
      }
    }
  }
}
/** 对共享展示文本脱敏，内部身份、运行引用和项目路径不应进入仓库。 */
export function sharedText(value: string) {
  return redactCommonSecrets(value)
    .replace(/bot_[a-f\d-]{36}/gi, '[Bot]')
    .replace(/team_[a-f\d-]{36}/gi, '[Team]')
    .replace(/(?:[a-z]:[\\/]|\\\\|\/(?:home|Users|tmp|var|etc)\/)\S+/gi, '[路径]');
}
/** 按公开归属投影，执行成员、来源和本机身份始终不出现在共享文件中。 */
export function sharedAssignee(card: BoardCard) {
  const assigneeKind =
    card.bindingState === 'unbound_bot'
      ? 'bot'
      : card.bindingState === 'unbound_team'
        ? 'team'
        : card.assignee?.kind;
  return assigneeKind
    ? { assigneeKind, assigneeLabel: sharedText(card.assigneeLabel ?? assigneeKind) }
    : {};
}
