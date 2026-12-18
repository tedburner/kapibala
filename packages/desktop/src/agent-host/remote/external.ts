import { randomUUID } from 'node:crypto';
import type { ExternalSessionService } from '@kiturone/kapibala-host/internal';
import type {
  ViewExternalConfigOption,
  ViewExternalSession,
  ViewExternalSnapshot,
} from '@kiturone/kapibala-host/view-model';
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
  type RemoteExternalApproval,
  type RemoteExternalSessionSummary,
  type RemoteExternalSnapshot,
  type RemoteHarnessEntry,
} from '@kiturone/kapibala-protocol/remote';
import type { z } from 'zod';
import { clampText, remoteText } from './display-text.js';
import type { RemoteCallContext } from './host-endpoint.js';
import { toRemoteMessage } from './projection.js';
import type { RemoteServiceHost } from './subscription.js';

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

/** 投影外部代理配置项：剥离本机路径与敏感串，按协议长度上限截断。 */
function projectConfigOptions(
  options: readonly ViewExternalConfigOption[] | undefined,
  redact: (text: string) => string,
): RemoteExternalSnapshot['configOptions'] {
  if (!options || options.length === 0) return undefined;
  return options.slice(0, 16).map((opt) => ({
    id: opt.id.slice(0, 256),
    name: clampText(remoteText(redact(opt.name)), 256),
    category: opt.category,
    ...(opt.currentValue ? { currentValue: opt.currentValue.slice(0, 256) } : {}),
    options: opt.options.slice(0, 256).map((choice) => ({
      value: choice.value.slice(0, 256),
      name: clampText(remoteText(redact(choice.name)), 256),
      ...(choice.description
        ? { description: clampText(remoteText(redact(choice.description)), 1_024) }
        : {}),
      ...(choice.group ? { group: clampText(remoteText(redact(choice.group)), 128) } : {}),
      ...(choice.supportedThoughtLevels
        ? {
            supportedThoughtLevels: choice.supportedThoughtLevels
              .slice(0, 32)
              .map((level) => level.slice(0, 64)),
          }
        : {}),
      ...(choice.defaultThoughtLevel
        ? { defaultThoughtLevel: choice.defaultThoughtLevel.slice(0, 64) }
        : {}),
    })),
  }));
}

/** 投影单条外部代理会话摘要，确保不泄露 `workspaceRoot` 等本机绝对路径。 */
export function projectExternalSessionSummary(
  session: ViewExternalSession,
  redact: (text: string) => string,
): RemoteExternalSessionSummary {
  return {
    id: session.id,
    harnessId: session.harnessId,
    harnessName: clampText(remoteText(redact(session.harnessName)), 256),
    transport: session.transport,
    title: clampText(remoteText(redact(session.title)) || session.harnessName, 512),
    status: session.status,
    canContinue: session.canContinue,
    pendingApprovalCount: session.pendingApprovalCount,
    ...(session.modelLabel
      ? { modelLabel: clampText(remoteText(redact(session.modelLabel)), 256) }
      : {}),
    ...(session.modeLabel
      ? { modeLabel: clampText(remoteText(redact(session.modeLabel)), 128) }
      : {}),
    ...(session.thoughtLevelLabel
      ? { thoughtLevelLabel: clampText(remoteText(redact(session.thoughtLevelLabel)), 128) }
      : {}),
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    ...(session.lastError
      ? { lastError: clampText(remoteText(redact(session.lastError)), 1_024) }
      : {}),
  };
}

/** 投影外部代理完整快照（消息、运行态、审批项与可切换配置目录），全文经脱敏管线处理。 */
export function projectExternalSnapshot(
  snapshot: ViewExternalSnapshot,
  redact: (text: string) => string,
  subscriptionId?: string,
): RemoteExternalSnapshot {
  const approvals: RemoteExternalApproval[] = snapshot.approvals.slice(0, 32).map((item) => ({
    approvalId: item.approvalId,
    sessionId: item.sessionId,
    toolCallId: item.toolCallId,
    toolTitle: clampText(remoteText(redact(item.toolTitle)), 256),
    ...(item.target ? { target: clampText(remoteText(redact(item.target)), 512) } : {}),
    ...(item.warning ? { warning: clampText(remoteText(redact(item.warning)), 1_024) } : {}),
    options: item.options.slice(0, 16).map((opt) => ({
      optionId: opt.optionId.slice(0, 256),
      label: clampText(remoteText(redact(opt.label)), 256),
      kind: opt.kind.slice(0, 64),
    })),
    expiresAt: item.expiresAt,
  }));

  const notices = snapshot.notices.slice(0, 64).map((notice) => ({
    id: notice.id.slice(0, 256),
    level: notice.level,
    text: clampText(remoteText(redact(notice.text)), 4 * 1024),
  }));

  const configOptions = projectConfigOptions(snapshot.configOptions, redact);

  return {
    ...(subscriptionId ? { subscriptionId } : {}),
    session: projectExternalSessionSummary(snapshot.session, redact),
    sequence: snapshot.sequence,
    messages: snapshot.messages.slice(-512).map((msg) => toRemoteMessage(msg, redact)),
    ...(snapshot.operation
      ? {
          operation: {
            id: snapshot.operation.id.slice(0, 256),
            phase: snapshot.operation.phase,
            ...(snapshot.operation.result ? { result: snapshot.operation.result } : {}),
          },
        }
      : {}),
    approvals,
    notices,
    ...(configOptions ? { configOptions } : {}),
  };
}

/** 投影主机已启用的外部代理目录；剥离命令路径、参数与环境变量名。 */
export function projectHarnesses(
  external: ExternalSessionService,
  redact: (text: string) => string,
): RemoteHarnessEntry[] {
  const listed = external.listHarnesses();
  return listed.harnesses
    .filter((item) => item.enabled)
    .slice(0, 64)
    .map((item) => {
      const cachedConfigOptions = projectConfigOptions(item.cachedConfigOptions, redact);
      return {
        id: item.id.slice(0, 256),
        name: clampText(remoteText(redact(item.name)), 256),
        transport: item.transport,
        ...(cachedConfigOptions ? { cachedConfigOptions } : {}),
        ...(item.cachedConfigUpdatedAt !== undefined
          ? { cachedConfigUpdatedAt: item.cachedConfigUpdatedAt }
          : {}),
      };
    });
}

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
    reg('harness.list', HarnessListParams, () => this.listHarnesses());
    reg('external.list', ExternalListParams, (_c, p, key) => this.listSessions(p, key));
    reg('external.open', ExternalOpenParams, (c, p, key) => this.open(c, p, key));
    reg('external.attach', ExternalAttachParams, (c, p, key) => this.attach(c, p, key));
    reg('external.prompt', ExternalPromptParams, (c, p, key) => this.prompt(c, p, key));
    reg('external.setConfig', ExternalSetConfigParams, (c, p, key) => this.setConfig(c, p, key));
    reg('external.approve', ExternalApproveParams, (c, p, key) => this.approve(c, p, key));
    reg('external.cancel', ExternalCancelParams, (c, p, key) => this.cancel(c, p, key));
    reg('external.delete', ExternalDeleteParams, (_c, p, key) => this.delete(p, key));
  }

  /** 列出主机已启用的外部代理目录。 */
  listHarnesses(): { harnesses: RemoteHarnessEntry[] } {
    const external = this.requireExternal();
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
    return this.subscribe(context, params.workspaceId, ws.root, latest, deviceKey);
  }

  /** 附着已有外部代理会话并订阅其后续快照更新。 */
  attach(
    context: RemoteCallContext,
    params: { workspaceId: string; sessionId: string },
    deviceKey: string,
  ): RemoteExternalSnapshot {
    const external = this.requireExternal();
    const ws = this.requireWorkspace(deviceKey, params.workspaceId);
    const snap = external.getSnapshot(params.sessionId, ws.root);
    return this.subscribe(context, params.workspaceId, ws.root, snap, deviceKey);
  }

  /** 核对外部代理受理状态，不跨授权范围读取结果正文。 */
  lookupOperation(
    context: RemoteCallContext,
    id: string,
    operationId: string,
  ): { status: 'accepted' | 'unknown' } | undefined {
    if (!this.subscriptions.has(id)) return;
    const sub = this.requireSubscription(id, context);
    if (!this.host.grants.allowsSend(sub.deviceKey)) throw new Error('FORBIDDEN');
    const record = this.host.ledger?.lookup(externalScope(sub), operationId);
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
    const redact = this.host.settings.captureRedactor(sub.workspaceId);
    return projectExternalSnapshot(next, redact, sub.id);
  }

  /** 结算外部代理审批请求。 */
  async approve(
    context: RemoteCallContext,
    params: { subscriptionId: string; approvalId: string; optionId?: string; cancel?: boolean },
    deviceKey: string,
  ): Promise<{ settled: boolean }> {
    if (!this.host.grants.allowsApprove(deviceKey)) throw new Error('FORBIDDEN');
    const external = this.requireExternal();
    const sub = this.requireSubscription(params.subscriptionId, context);
    await external.approveSession({
      sessionId: sub.sessionId,
      approvalId: params.approvalId,
      ...(params.optionId ? { optionId: params.optionId } : {}),
      ...(params.cancel !== undefined ? { cancel: params.cancel } : {}),
      expectedWorkspaceRoot: sub.workspaceRoot,
    });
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
    for (const [id, sub] of [...this.subscriptions]) {
      if (sub.sessionId === params.sessionId) this.drop(id);
    }
    const deleted = await external.deleteSession(params.sessionId, ws.root);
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
          method: REMOTE_EVENTS.externalSnapshotChanged,
          params: { ...projected, subscriptionId: id },
        },
        'data',
      );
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
    const redact = this.host.settings.captureRedactor(workspaceId);
    return projectExternalSnapshot(snap, redact, id);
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
