import { createHash } from 'node:crypto';
import type { SwarmState } from '@kiturone/kapibala';
import { redactCommonSecrets } from '../redaction.js';
import { appendHistory, unmetDependencies } from './helpers.js';
import type { BoardCard } from './types.js';

/** 蜂群审批后再检查依赖，删除和跨看板引用不能被视作自动通过。 */
export function assertSwarmDependencies(cards: BoardCard[], card: BoardCard) {
  if (
    unmetDependencies(cards, card).length ||
    card.dependsOn.some((id) => !cards.some((c) => c.id === id && c.boardId === card.boardId))
  )
    throw new Error('SWARM_DEPENDENCY');
}

/** 预览绑定完整卡片，避免同毫秒修改后复用原确认。 */
export function swarmCardRevision(card: BoardCard) {
  return createHash('sha256').update(JSON.stringify(card)).digest('hex');
}

/** 根卡绑定所有者和执行标识，禁止旧运行覆盖新交付。 */
export interface SwarmProjection {
  cardId: string;
  projectKey: string;
  revision: string;
  runId: string;
  sessionId: string;
  status: SwarmState['status'];
  result?: string;
  reserve?: boolean;
}

/** 调用方持有看板事务锁，终态重复投影不会重复追加历史。 */
export function projectSwarmCard(card: BoardCard, update: SwarmProjection, now: number): BoardCard {
  const { runId, sessionId, status, result } = update;
  const bound = card.swarmRunId === runId && card.sessionId === sessionId;
  if (update.reserve && !bound) {
    if (
      card.column !== 'todo' ||
      card.readiness !== 'ready' ||
      swarmCardRevision(card) !== update.revision
    )
      throw new Error('STALE_CARD');
    return {
      ...card,
      swarmRunId: runId,
      dispatchId: runId,
      ownerPid: process.pid,
      sessionId,
      startedAt: now,
      updatedAt: now,
      column: 'doing',
      runStatus: 'running',
      needsYou: false,
      error: undefined,
      history: appendHistory(card.history, {
        at: now,
        event: 'started',
        from: 'todo',
        to: 'doing',
      }),
    };
  }
  // 取消只负责释放自己的占位。上次已释放或根卡已改派时，重放不能影响新任务。
  if (!bound && status === 'cancelled') return card;
  if (!bound) throw new Error('STALE_CARD');
  if (card.column !== 'doing') {
    if (status === 'ready_for_review' && (card.column === 'review' || card.column === 'done'))
      return card;
    throw new Error('STALE_CARD');
  }
  if (status === 'ready_for_review') {
    if (!result?.trim()) throw new Error('SWARM_MISSING_VERDICT');
    return {
      ...card,
      column: 'review',
      runStatus: 'idle',
      updatedAt: now,
      needsYou: false,
      error: undefined,
      lastReply: redactCommonSecrets(result).slice(0, 2000),
      history: appendHistory(card.history, {
        at: now,
        event: 'submitted',
        from: 'doing',
        to: 'review',
      }),
    };
  }
  if (status === 'cancelled') {
    return {
      ...card,
      column: 'todo',
      readiness: 'draft',
      needsYou: true,
      runStatus: 'idle',
      sessionId: undefined,
      ownerPid: undefined,
      swarmRunId: undefined,
      dispatchId: undefined,
      updatedAt: now,
      history: appendHistory(card.history, {
        at: now,
        event: 'moved',
        from: 'doing',
        to: 'todo',
        note: '蜂群已停止',
      }),
    };
  }
  const waiting = status === 'needs_user' || status === 'paused';
  if (card.needsYou === waiting && card.ownerPid === process.pid && card.dispatchId === runId)
    return card;
  return {
    ...card,
    needsYou: waiting,
    ownerPid: process.pid,
    dispatchId: runId,
    runStatus: waiting ? 'waiting' : 'running',
    updatedAt: now,
  };
}

/** 将待验收的蜂群根卡退回待办列并记录打回反馈，保留原运行 ID 供后继蜂群计划关联。 */
export function reopenSwarmCard(
  card: BoardCard,
  feedback: string,
  now: number,
): { card: BoardCard; previousRunId: string } {
  if (card.column !== 'review' || !card.swarmRunId)
    throw new Error('仅待验收的蜂群根卡支持返工打回');
  const previousRunId = card.swarmRunId;
  const note = redactCommonSecrets(feedback.trim() || '请按验收意见修改。').slice(0, 2000);
  return {
    previousRunId,
    card: {
      ...card,
      column: 'todo',
      readiness: 'ready',
      runStatus: 'idle',
      needsYou: true,
      error: undefined,
      swarmRunId: undefined,
      dispatchId: undefined,
      ownerPid: undefined,
      updatedAt: now,
      history: appendHistory(card.history, {
        at: now,
        event: 'rejected',
        from: 'review',
        to: 'todo',
        note,
      }),
    },
  };
}
