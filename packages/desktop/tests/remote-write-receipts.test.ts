import { randomUUID } from 'node:crypto';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { RemoteWindowBridge } from '../src/renderer/remote/bridge.js';
import {
  INITIAL_REMOTE_STATE,
  type RemoteClientState,
} from '../src/renderer/remote/remote-model.js';
import { useRemoteActions } from '../src/renderer/remote/useRemoteActions.js';
import { useRemoteNativeTurn } from '../src/renderer/remote/useRemoteNativeTurn.js';

/** 仅替换窗口桥。模拟主机收到写请求后丢失 ACK，重新连接只允许核对原始操作。 */
function mountActions(method: 'external.prompt' | 'approval.reply') {
  const writes: Array<{ operationId?: string }> = [];
  const lookups: unknown[] = [];
  const call: RemoteWindowBridge['call'] = async (name, params) => {
    if (name === method) {
      writes.push(params as { operationId?: string });
      throw new Error('TRANSPORT_CLOSED');
    }
    if (name === 'operation.get') {
      lookups.push(params);
      return { status: 'accepted' };
    }
    throw new Error(`Unexpected request ${name}`);
  };
  const bridge: RemoteWindowBridge = {
    call,
    binding: vi.fn(),
    close: vi.fn(),
    reconnect: vi.fn(),
    onEvent: vi.fn(),
    onPhase: vi.fn(),
  };
  const stateRef: { current: RemoteClientState } = {
    current: {
      ...INITIAL_REMOTE_STATE,
      phase: 'connected',
      attached: true,
      workspaceId: 'ws',
      ...(method === 'external.prompt'
        ? { activeSessionKind: 'external', externalSessionId: 'ext' }
        : { activeSessionKind: 'native', conversationId: 'conv' }),
    },
  };
  const subscription = { current: randomUUID() as string | undefined };
  const patch = (changes: Partial<RemoteClientState>) => {
    stateRef.current = { ...stateRef.current, ...changes };
  };
  const options = {
    bridge,
    stateRef,
    subscription,
    patch,
    pending: new Map<string, string>(),
    generation: { current: 1 },
    fail: () => patch({ busy: false }),
    setState: (update: (state: RemoteClientState) => RemoteClientState) => {
      stateRef.current = update(stateRef.current);
    },
    detach: vi.fn(),
    openSession: vi.fn(),
    refreshModels: vi.fn(),
    refreshAllSessions: vi.fn(),
    sendNative: vi.fn(),
  };
  let send!: ReturnType<typeof useRemoteActions>['sendMessage'];
  let reply!: ReturnType<typeof useRemoteNativeTurn>['reply'];
  function Probe() {
    send = useRemoteActions(options).sendMessage;
    reply = useRemoteNativeTurn(options).reply;
    return null;
  }
  renderToStaticMarkup(createElement(Probe));
  return { send, reply, subscription, writes, lookups };
}

it.each(['external.prompt', 'approval.reply'] as const)(
  '%s 丢失回执后再提交同一意图，先向新订阅查询原操作号，不重复派发',
  async (method) => {
    const { send, reply, subscription, writes, lookups } = mountActions(method);
    const approval = {
      approvalId: randomUUID(),
      runId: 'run',
      toolName: 'test',
      capabilities: [],
      description: 'test',
      remoteSettleable: true,
      sessionAllowed: false,
      projectRuleAllowed: false,
      expiresAt: Date.now() + 60_000,
    };
    const submit = () =>
      method === 'external.prompt' ? send('hello') : reply(approval, 'allow_once');
    await submit();
    subscription.current = randomUUID();
    await submit();
    expect.soft(writes).toHaveLength(1);
    const operationId = writes[0]?.operationId;
    expect.soft(operationId).toMatch(/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i);
    expect(lookups).toContainEqual({ subscriptionId: subscription.current, operationId });
  },
);
