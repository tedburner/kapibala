import { randomUUID } from 'node:crypto';
import type { ExternalSessionService } from '@kiturone/kapibala-host/internal';
import type { ViewExternalSnapshot } from '@kiturone/kapibala-host/view-model';
import {
  ExternalApproveParams,
  ExternalAttachParams,
  ExternalCancelParams,
  ExternalDeleteParams,
  ExternalListParams,
  ExternalOpenParams,
  ExternalPromptParams,
  ExternalSetConfigParams,
  HarnessListParams,
  REMOTE_EVENTS,
  type RemoteExternalSessionSummary,
  type RemoteExternalSnapshot,
  type RemoteHarnessEntry,
} from '@kiturone/kapibala-protocol/remote';
import type { z } from 'zod';
import {
  isExternalApprovalObscured,
  projectExternalSessionSummary,
  projectExternalSnapshot,
  projectHarnesses,
} from './external-projection.js';
import type { RemoteCallContext } from './host-endpoint.js';
import type { RemoteServiceHost } from './subscription.js';

export {
  projectExternalSessionSummary,
  projectExternalSnapshot,
  projectHarnesses,
} from './external-projection.js';

interface ExternalSubscription {
  readonly id: string;
  readonly connectionId: string;
  readonly deviceKey: string;
  readonly workspaceId: string;
  readonly workspaceRoot: string;
  readonly sessionId: string;
  unsubscribe: () => void;
  /** 合并高频流式快照推送的定时器，防止大快照撑爆远端数据窗口或 Relay 背压。 */
  flushTimer?: ReturnType<typeof setTimeout>;
  inFlight: boolean;
  pending?: ViewExternalSnapshot;
}

/** 远程外部代理流式快照合并窗口（毫秒）；非运行态或存在待审批时跳过等待立即推送。 */
const REMOTE_EXTERNAL_COALESCE_MS = 100;

/**
 * 远程外部代理（ACP / CLI）会话协调器。
 *
 * 前置约束：
 * - 所有读写操作均校验设备授权（`allowsWorkspace` / `allowsSend` / `allowsApprove`）；
 * - 同一连接同时最多保有一条外部会话订阅，切入新会话前自动释放旧订阅。
 *
 * 失败边界：宿主未装配 `external` 时一律返回 `UNSUPPORTED_METHOD`；订阅失效时自动退订并不影响本机。
 */
export class RemoteExternalCoordinator {
  private readonly subscriptions = new Map<string, ExternalSubscription>();
  private readonly byConnection = new Map<string, string>();

  constructor(
    private readonly host: RemoteServiceHost,
    private readonly onDropNativeForConnection: (connectionId: string) => void,
    private readonly onSummaryBump: (workspaceId: string) => void,
  ) {}

  private requireExternal(): ExternalSessionService {
    if (!this.host.external) throw new Error('UNSUPPORTED_METHOD');
    return this.host.external;
  }

  private requireWorkspace(deviceKey: string, workspaceId: string) {
    if (!this.host.grants.allowsWorkspace(deviceKey, workspaceId, this.host.workspaces))
      throw new Error('WORKSPACE_NOT_FOUND');
    return this.host.workspaces.get(workspaceId, true);
  }

  private requireSubscription(
    subscriptionId: string,
    context: RemoteCallContext,
  ): ExternalSubscription {
    const sub = this.subscriptions.get(subscriptionId);
    if (
      !sub ||
      sub.connectionId !== context.connection.connectionId ||
      sub.deviceKey !== context.connection.deviceKey ||
      this.host.grants.device(sub.deviceKey)?.grantGeneration !== context.connection.grantGeneration
    )
      throw new Error('SUBSCRIPTION_UNKNOWN');
    this.requireWorkspace(sub.deviceKey, sub.workspaceId);
    return sub;
  }

  /** 将外部代理与 `harness.list` 方法统一登记到远程白名单。 */
  register(
    reg: <T, R>(
      name: string,
      schema: z.ZodType<T>,
      fn: (ctx: RemoteCallContext, p: T, key: string) => R,
    ) => void,
  ): void {
    reg('harness.list', HarnessListParams, (_c, _p, key) => this.listHarnesses(key));
    reg('external.list', ExternalListParams, (_c, p, key) => this.listSessions(p, key));
    reg('external.open', ExternalOpenParams, (c, p, key) => this.open(c, p, key));
    reg('external.attach', ExternalAttachParams, (c, p, key) => this.attach(c, p, key));
    reg('external.prompt', ExternalPromptParams, (c, p, key) => this.prompt(c, p, key));
    reg('external.setConfig', ExternalSetConfigParams, (c, p, key) => this.setConfig(c, p, key));
    reg('external.approve', ExternalApproveParams, (c, p, key) => this.approve(c, p, key));
    reg('external.cancel', ExternalCancelParams, (c, p, key) => this.cancel(c, p, key));
    reg('external.delete', ExternalDeleteParams, (_c, p, key) => this.delete(p, key));
  }

  /** 列出主机已启用的外部代理目录；未获准任何工作区的设备返回空列表。 */
  listHarnesses(deviceKey: string): { harnesses: RemoteHarnessEntry[] } {
    const external = this.requireExternal();
    if (this.host.grants.listWorkspaces(deviceKey, this.host.workspaces).workspaces.length === 0) {
      return { harnesses: [] };
    }
    const redact = (text: string) => this.host.settings.redact(text);
    return { harnesses: projectHarnesses(external, redact) };
  }

  /** 列出授权工作区下的外部代理会话摘要。 */
  listSessions(
    params: { workspaceId: string },
    deviceKey: string,
  ): { items: RemoteExternalSessionSummary[] } {
    const external = this.requireExternal();
    const ws = this.requireWorkspace(deviceKey, params.workspaceId);
    const redact = this.host.settings.captureRedactor(params.workspaceId);
    const items = external
      .listSessions(ws.root)
      .slice(0, 100)
      .map((item) => projectExternalSessionSummary(item, redact));
    return { items };
  }

  /** 创建并附着一条外部代理会话；带 `prompt` 时首轮直接派发。 */
  async open(
    context: RemoteCallContext,
    params: {
      workspaceId: string;
      harnessId: string;
      deltas?: true;
      prompt?: string;
      modelId?: string;
      modeId?: string;
      thoughtLevel?: string;
    },
    deviceKey: string,
  ): Promise<RemoteExternalSnapshot> {
    if (!this.host.grants.allowsSend(deviceKey)) throw new Error('FORBIDDEN');
    const external = this.requireExternal();
    const ws = this.requireWorkspace(deviceKey, params.workspaceId);
    const initialPrompt = params.prompt?.trim();
    const opened = await external.openSession({
      workspaceRoot: ws.root,
      harnessId: params.harnessId,
      ...(params.modelId ? { modelId: params.modelId } : {}),
      ...(params.modeId ? { modeId: params.modeId } : {}),
      ...(params.thoughtLevel ? { thoughtLevel: params.thoughtLevel } : {}),
      ...(initialPrompt ? { requireIdleWorkspace: true } : {}),
    });
    let latest = opened;
    // 子进程启动期间可能发生撤权或工作区收窄，派发首轮输入与建立订阅前必须复核当前授权。
    const currentDevice = this.host.grants.device(deviceKey);
    const stillAuthorized =
      currentDevice?.grantGeneration === context.connection.grantGeneration &&
      this.host.grants.allowsSend(deviceKey) &&
      this.host.grants.allowsWorkspace(deviceKey, params.workspaceId, this.host.workspaces);
    if (!stillAuthorized) {
      await external.deleteSession(opened.session.id, ws.root).catch(() => {});
      if (currentDevice?.grantGeneration !== context.connection.grantGeneration) {
        throw new Error('UNAUTHENTICATED');
      }
      if (!this.host.grants.allowsSend(deviceKey)) throw new Error('FORBIDDEN');
      throw new Error('WORKSPACE_NOT_FOUND');
    }
    if (initialPrompt) {
      try {
        latest = await external.dispatchPrompt({
          sessionId: opened.session.id,
          text: initialPrompt,
          expectedWorkspaceRoot: ws.root,
        });
      } catch (err) {
        await external.deleteSession(opened.session.id, ws.root).catch(() => {});
        throw err;
      }
    }
    this.onSummaryBump(params.workspaceId);
    return this.subscribe(context, params.workspaceId, ws.root, latest, deviceKey, params.deltas);
  }

  /** 附着已有外部代理会话并订阅其后续快照更新。 */
  attach(
    context: RemoteCallContext,
    params: { workspaceId: string; sessionId: string; deltas?: true },
    deviceKey: string,
  ): RemoteExternalSnapshot {
    const external = this.requireExternal();
    const ws = this.requireWorkspace(deviceKey, params.workspaceId);
    const snap = external.getSnapshot(params.sessionId, ws.root);
    return this.subscribe(context, params.workspaceId, ws.root, snap, deviceKey, params.deltas);
  }

  /** 核对外部代理受理状态，不跨授权范围读取结果正文。 */
  lookupOperation(
    context: RemoteCallContext,
    id: string,
    operationId: string,
  ): { status: 'accepted' | 'unknown' } | undefined {
    if (!this.subscriptions.has(id)) return;
    const sub = this.requireSubscription(id, context);
    const record = this.host.ledger?.lookup(externalScope(sub), operationId);
    const allowed =
      record?.method === 'external.approve'
        ? this.host.grants.allowsApprove(sub.deviceKey)
        : this.host.grants.allowsSend(sub.deviceKey);
    if (!allowed) throw new Error('FORBIDDEN');
    return { status: record?.status === 'completed' ? 'accepted' : 'unknown' };
  }

  /** 向已附着的外部代理会话发送一轮文字输入。 */
  async prompt(
    context: RemoteCallContext,
    params: {
      subscriptionId: string;
      operationId?: string;
      text: string;
      configOverrides?: { modelId?: string; modeId?: string; thoughtLevel?: string };
    },
    deviceKey: string,
  ): Promise<RemoteExternalSnapshot> {
    if (!this.host.grants.allowsSend(deviceKey)) throw new Error('FORBIDDEN');
    const external = this.requireExternal();
    const sub = this.requireSubscription(params.subscriptionId, context);
    const ledger = this.host.ledger;
    const intent = params.operationId
      ? ledger?.register({
          ...externalScope(sub),
          operationId: params.operationId,
          method: 'external.prompt',
          params,
        })
      : undefined;
    if (intent?.duplicate) {
      if (intent.receipt.status !== 'completed')
        throw new Error(intent.receipt.errorCode ?? 'OPERATION_UNKNOWN');
      return projectExternalSnapshot(
        external.getSnapshot(sub.sessionId, sub.workspaceRoot),
        this.host.settings.captureRedactor(sub.workspaceId),
        sub.id,
      );
    }
    const next = await external
      .dispatchPrompt({
        sessionId: sub.sessionId,
        text: params.text,
        expectedWorkspaceRoot: sub.workspaceRoot,
        ...(params.configOverrides ? { configOverrides: params.configOverrides } : {}),
      })
      .catch((error) => {
        if (intent)
          ledger?.settle(intent.receipt.key, { status: 'failed', errorCode: 'OPERATION_FAILED' });
        throw error;
      });
    if (intent) ledger?.settle(intent.receipt.key, { status: 'completed' });
    this.onSummaryBump(sub.workspaceId);
    // 长耗时拉起子进程期间设备可能被撤权或收窄工作区，返回快照前必须复核订阅与授权。
    this.requireSubscription(params.subscriptionId, context);
    if (!this.host.grants.allowsSend(deviceKey)) throw new Error('FORBIDDEN');
    const redact = this.host.settings.captureRedactor(sub.workspaceId);
    return projectExternalSnapshot(next, redact, sub.id);
  }

  /** 实时切换已附着外部代理会话的模型/模式/推理档位。 */
  async setConfig(
    context: RemoteCallContext,
    params: {
      subscriptionId: string;
      configId: string;
      category: 'model' | 'mode' | 'thought_level';
      value: string;
    },
    deviceKey: string,
  ): Promise<RemoteExternalSnapshot> {
    if (!this.host.grants.allowsSend(deviceKey)) throw new Error('FORBIDDEN');
    const external = this.requireExternal();
    const sub = this.requireSubscription(params.subscriptionId, context);
    const next = await external.setSessionConfig({
      sessionId: sub.sessionId,
      configId: params.configId,
      category: params.category,
      value: params.value,
      expectedWorkspaceRoot: sub.workspaceRoot,
    });
    this.onSummaryBump(sub.workspaceId);
    this.requireSubscription(params.subscriptionId, context);
    if (!this.host.grants.allowsSend(deviceKey)) throw new Error('FORBIDDEN');
    const redact = this.host.settings.captureRedactor(sub.workspaceId);
    return projectExternalSnapshot(next, redact, sub.id);
  }

  /** 结算外部代理审批请求；当审批目标或告警因脱敏/截断无法完整展示时，服务端拒绝远程放行，并接入幂等账本。 */
  async approve(
    context: RemoteCallContext,
    params: {
      subscriptionId: string;
      approvalId: string;
      operationId?: string;
      optionId?: string;
      cancel?: boolean;
    },
    deviceKey: string,
  ): Promise<{ settled: boolean }> {
    if (!this.host.grants.allowsApprove(deviceKey)) throw new Error('FORBIDDEN');
    const external = this.requireExternal();
    const sub = this.requireSubscription(params.subscriptionId, context);
    const ledger = this.host.ledger;
    const scope = {
      subject: deviceKey,
      workspaceId: sub.workspaceId,
      sessionId: sub.sessionId,
      epoch: 1,
    };
    const existing = params.operationId ? ledger?.lookup(scope, params.operationId) : undefined;
    if (existing && params.operationId) {
      ledger?.register({
        ...scope,
        method: 'external.approve',
        operationId: params.operationId,
        params,
      });
      if (existing.status !== 'completed')
        throw new Error(existing.errorCode ?? 'OPERATION_UNKNOWN');
      return { settled: true };
    }
    if (params.cancel !== true) {
      const snap = external.getSnapshot(sub.sessionId, sub.workspaceRoot);
      const pending = snap.approvals.find((item) => item.approvalId === params.approvalId);
      if (
        pending &&
        isExternalApprovalObscured(pending, this.host.settings.captureRedactor(sub.workspaceId))
      ) {
        throw new Error('FORBIDDEN');
      }
    }
    const intent = params.operationId
      ? ledger?.register({
          ...scope,
          method: 'external.approve',
          operationId: params.operationId,
          params,
        })
      : undefined;
    try {
      await external.approveSession({
        sessionId: sub.sessionId,
        approvalId: params.approvalId,
        ...(params.optionId ? { optionId: params.optionId } : {}),
        ...(params.cancel !== undefined ? { cancel: params.cancel } : {}),
        expectedWorkspaceRoot: sub.workspaceRoot,
      });
    } catch (error) {
      if (intent) {
        const errorCode =
          error instanceof Error && error.message ? error.message : 'OPERATION_FAILED';
        try {
          ledger?.settle(intent.receipt.key, { status: 'failed', errorCode });
        } catch {
          // 忽略账本写盘异常
        }
      }
      throw error;
    }
    if (intent) {
      try {
        ledger?.settle(intent.receipt.key, { status: 'completed' });
      } catch {
        // 忽略账本写盘异常
      }
    }
    this.onSummaryBump(sub.workspaceId);
    return { settled: true };
  }

  /** 取消正在运行的外部代理回合。 */
  async cancel(
    context: RemoteCallContext,
    params: { subscriptionId: string },
    deviceKey: string,
  ): Promise<{ cancelled: boolean }> {
    if (!this.host.grants.allowsSend(deviceKey)) throw new Error('FORBIDDEN');
    const external = this.requireExternal();
    const sub = this.requireSubscription(params.subscriptionId, context);
    await external.cancelSession(sub.sessionId, sub.workspaceRoot);
    this.onSummaryBump(sub.workspaceId);
    return { cancelled: true };
  }

  /** 删除外部代理会话并清理相关订阅。 */
  async delete(
    params: { workspaceId: string; sessionId: string },
    deviceKey: string,
  ): Promise<{ deleted: boolean }> {
    if (!this.host.grants.allowsSend(deviceKey)) throw new Error('FORBIDDEN');
    const external = this.requireExternal();
    const ws = this.requireWorkspace(deviceKey, params.workspaceId);
    // 先在授权工作区内解析完整会话 ID，且仅在 deleteSession 成功后清理同工作区订阅，
    // 防止跨工作区提前踢断他人订阅或因唯一前缀匹配漏清订阅。
    const matches = external
      .listSessions(ws.root)
      .filter((item) => item.id === params.sessionId || item.id.startsWith(params.sessionId));
    const resolvedId = matches.length === 1 ? matches[0]!.id : params.sessionId;
    const deleted = await external.deleteSession(params.sessionId, ws.root);
    if (deleted) {
      for (const [id, sub] of [...this.subscriptions]) {
        if (sub.workspaceId === params.workspaceId && sub.sessionId === resolvedId) this.drop(id);
      }
    }
    this.onSummaryBump(params.workspaceId);
    return { deleted };
  }

  /** 释放某条订阅（若属于外部会话则返回 true）。 */
  detachIfOwned(subscriptionId: string, context: RemoteCallContext): boolean {
    const sub = this.subscriptions.get(subscriptionId);
    if (!sub) return false;
    this.requireSubscription(subscriptionId, context);
    this.drop(subscriptionId);
    return true;
  }

  /** 释放连接名下的外部会话订阅。 */
  releaseConnection(connectionId: string): void {
    const id = this.byConnection.get(connectionId);
    if (id) this.drop(id);
  }

  /** 清空全部外部会话订阅（服务换代时调用）。 */
  clearAll(): void {
    for (const id of [...this.subscriptions.keys()]) this.drop(id);
  }

  private subscribe(
    context: RemoteCallContext,
    workspaceId: string,
    workspaceRoot: string,
    snap: ViewExternalSnapshot,
    deviceKey: string,
    deltas = false,
  ): RemoteExternalSnapshot {
    const external = this.requireExternal();
    this.onDropNativeForConnection(context.connection.connectionId);
    this.releaseConnection(context.connection.connectionId);
    const id = randomUUID();
    const sub: ExternalSubscription = {
      id,
      connectionId: context.connection.connectionId,
      deviceKey,
      workspaceId,
      workspaceRoot,
      sessionId: snap.session.id,
      unsubscribe: () => {},
      inFlight: false,
    };
    this.subscriptions.set(id, sub);
    this.byConnection.set(context.connection.connectionId, id);
    const initial = projectExternalSnapshot(
      snap,
      this.host.settings.captureRedactor(workspaceId),
      id,
    );
    let previous = initial;
    const flush = (): void => {
      if (this.subscriptions.get(id) !== sub || sub.inFlight || !sub.pending) return;
      if (!this.host.grants.allowsWorkspace(sub.deviceKey, sub.workspaceId, this.host.workspaces)) {
        this.drop(id);
        return;
      }
      const nextSnap = sub.pending;
      sub.pending = undefined;
      const redact = this.host.settings.captureRedactor(sub.workspaceId);
      const projected = projectExternalSnapshot(nextSnap, redact, id);
      const sent = this.host.emit(
        {
          kind: 'event',
          connectionId: sub.connectionId,
          method: deltas ? REMOTE_EVENTS.externalDelta : REMOTE_EVENTS.externalSnapshotChanged,
          params: deltas
            ? { ...projectRemoteDelta(previous, projected), subscriptionId: id }
            : { ...projected, subscriptionId: id },
        },
        'data',
      );
      previous = projected;
      if (sent && typeof (sent as PromiseLike<unknown>).then === 'function') {
        sub.inFlight = true;
        void Promise.resolve(sent as PromiseLike<unknown>)
          .catch(() => false)
          .then((ok) => {
            sub.inFlight = false;
            if (this.subscriptions.get(id) !== sub) return;
            if (ok === false) {
              this.drop(id);
              return;
            }
            if (sub.pending && !sub.flushTimer) {
              sub.flushTimer = setTimeout(() => {
                sub.flushTimer = undefined;
                flush();
              }, REMOTE_EXTERNAL_COALESCE_MS);
            }
          });
      }
    };
    sub.unsubscribe = external.subscribeSession(snap.session.id, (nextSnap) => {
      if (this.subscriptions.get(id) !== sub) return;
      sub.pending = nextSnap;
      const urgent =
        nextSnap.approvals.length > 0 ||
        (nextSnap.session.status !== 'running' && nextSnap.session.status !== 'starting');
      if (urgent) {
        if (sub.flushTimer) {
          clearTimeout(sub.flushTimer);
          sub.flushTimer = undefined;
        }
        flush();
        return;
      }
      if (!sub.inFlight && !sub.flushTimer) {
        sub.flushTimer = setTimeout(() => {
          sub.flushTimer = undefined;
          flush();
        }, REMOTE_EXTERNAL_COALESCE_MS);
      }
    });
    return initial;
  }

  private drop(subscriptionId: string): void {
    const sub = this.subscriptions.get(subscriptionId);
    if (!sub) return;
    this.subscriptions.delete(subscriptionId);
    if (this.byConnection.get(sub.connectionId) === subscriptionId)
      this.byConnection.delete(sub.connectionId);
    if (sub.flushTimer) {
      clearTimeout(sub.flushTimer);
      sub.flushTimer = undefined;
    }
    sub.pending = undefined;
    sub.unsubscribe();
  }
}

function externalScope(sub: ExternalSubscription) {
  return {
    subject: JSON.stringify([sub.deviceKey, 'external']),
    workspaceId: sub.workspaceId,
    sessionId: sub.sessionId,
    epoch: 0,
  };
}

/** 只比较已脱敏、已裁剪的相邻投影，避免泄漏完整历史或原文。 */
export function projectRemoteDelta(prev: RemoteExternalSnapshot, next: RemoteExternalSnapshot) {
  const { messages, subscriptionId: _, ...rest } = next;
  const old = new Map(prev.messages.map((m) => [m.id, JSON.stringify(m)]));
  const ids = new Set(messages.map((m) => m.id));
  return {
    ...rest,
    baseSequence: prev.sequence,
    messageOrder: messages.map((m) => m.id),
    upsertedMessages: messages.filter((m) => JSON.stringify(m) !== old.get(m.id)),
    removedMessageIds: [...old.keys()].filter((id) => !ids.has(id)),
  };
}
