import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CanonicalMessage } from '@kiturone/kapibala';
import type { PresentationEvent } from '@kiturone/kapibala-host/view-model';
import {
  INVITATION_CODE_LENGTH,
  NkHandshake,
  decodeDeviceIntroduction,
  deviceFingerprint,
  ed25519PublicKey,
  encodeDeviceIntroduction,
  formatFingerprintDigest,
  sha256Hex,
  shortDeviceFingerprint,
  x25519PublicKey,
} from '@kiturone/kapibala-protocol/noise';
import {
  REMOTE_EVENTS,
  REMOTE_LIMITS,
  RemotePeer,
  type RemoteWire,
} from '@kiturone/kapibala-protocol/remote';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StreamingTextRedactor } from '../src/agent-host/remote/display-text.js';
import { RemoteGrantStore as HostGrants } from '../src/agent-host/remote/grants.js';
import { RemoteHistory, projectCanonical } from '../src/agent-host/remote/history.js';
import { RemoteMethodTable } from '../src/agent-host/remote/host-endpoint.js';
import { RemoteService, type RemoteServiceHost } from '../src/agent-host/remote/service.js';
import { RunLedger, type RunLedgerHost } from '../src/agent-host/session-kernel/run-ledger.js';
import type { Slot } from '../src/agent-host/session-kernel/types.js';
import type { Workspaces } from '../src/agent-host/workspaces.js';
import { TimelineAuditLogger } from '../src/daemon/timeline/audit.js';
import { TimelineSubscriptionHub } from '../src/daemon/timeline/hub.js';
import { TimelineSource } from '../src/daemon/timeline/source.js';
import { TimelineStore } from '../src/daemon/timeline/store.js';
import { RemoteGrantStore } from '../src/main/remote/grants.js';
import { RemoteHostStore } from '../src/main/remote/hosts.js';
import { startWebSocketServer } from '../src/main/remote/websocket.js';
import {
  projectRemotePickerOptions,
  projectRemoteSidebar,
  remoteSessionKey,
} from '../src/renderer/remote/remote-model.js';
import { RemoteRefreshCoalescer } from '../src/renderer/remote/useRemoteLists.js';
import { LIMITS } from '../src/shared/contracts.js';
import { RemoteGrantsSync, type RemoteHostEvent } from '../src/shared/remote-contracts.js';
import { formatShortFingerprint } from '../src/shared/remote-window.js';
import type { Lane } from '../src/shared/wire-peer.js';

const directories: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createGrantStore(): RemoteGrantStore {
  const dir = mkdtempSync(join(tmpdir(), 'kapibala-review-grants-'));
  directories.push(dir);
  return new RemoteGrantStore(dir);
}

describe('P1-1: 流式消息跨片段本机路径与凭据脱敏', () => {
  it('覆盖 POSIX、Windows、UNC 与 file URI 跨片段场景并保留正常文本', () => {
    const redactor = new StreamingTextRedactor((s) => s.replace(/sk-secret-1234/g, '[SECRET]'));
    const runChunks = (chunks: string[], blockId: string): string => {
      let out = '';
      for (const chunk of chunks) out += redactor.push('m1', blockId, 'text', chunk);
      const tail = redactor.flushBlock(blockId);
      if (tail) out += tail.text;
      return out;
    };

    expect(runChunks(['查看 ', '/Users', '/sample', '/notes.txt', ' 完成'], 'b1')).toBe(
      '查看 [REDACTED] 完成',
    );
    expect(runChunks(['路径 ', 'C', ':', '\\Users', '\\Alice\\a.txt', '。'], 'b2')).toBe(
      '路径 [REDACTED]。',
    );
    expect(runChunks(['共享 ', '\\', '\\server', '\\share\\doc.md'], 'b3')).toBe('共享 [REDACTED]');
    expect(runChunks(['打开 ', 'file', '://', '/tmp/a.log', '\n'], 'b4')).toBe('打开 [REDACTED]\n');
    expect(runChunks(['密钥 ', 'sk-sec', 'ret-1234', ' 结束'], 'b5')).toBe('密钥 [SECRET] 结束');
    expect(runChunks(['访问 ', 'https://', 'example.com/a/b', ' 正常'], 'b6')).toBe(
      '访问 https://example.com/a/b 正常',
    );
  });
});

describe('P1-2 & P1-3: 工作区信任失效清退与 IPC 拥塞/远程序列一致性', () => {
  function setupRemoteService(options: {
    timeline?: TimelineSource;
    shareable: () => boolean;
    emitResult?: (event: RemoteHostEvent, lane?: Lane) => Promise<boolean>;
  }) {
    const emitted: Array<{ event: RemoteHostEvent; lane: Lane }> = [];
    const grants = new HostGrants();
    const deviceKey = 'a'.repeat(64);
    grants.apply({
      kind: 'grants',
      revision: 1,
      sharingEnabled: true,
      devices: [
        {
          deviceKey,
          deviceName: 'Client',
          grantGeneration: 1,
          workspaces: ['ws-1'],
          canSend: true,
          canApprove: true,
        },
      ],
    });
    let listener: ((event: PresentationEvent) => void) | undefined;
    const slot = {
      redact: (s: string) => s,
      scope: { workspaceId: 'ws-1', sessionId: 'slot-1' },
      handle: {
        conversationId: 'conv-1',
        snapshot: () => ({
          sequence: 0,
          messages: [],
          pendingMessages: [],
          order: [],
        }),
        subscribeEvents: (fn: (event: PresentationEvent) => void) => {
          listener = fn;
          return () => {
            listener = undefined;
          };
        },
      },
    } as unknown as Slot;
    const service = new RemoteService({
      timeline: options.timeline,
      workspaces: {
        isShareable: () => options.shareable(),
        get: () => ({ id: 'ws-1', name: 'Demo', root: '/tmp/ws', trusted: options.shareable() }),
      } as unknown as RemoteServiceHost['workspaces'],
      settings: {
        captureRedactor: () => (s: string) => s,
      } as unknown as RemoteServiceHost['settings'],
      kernel: {
        watch: () => () => {},
        findSlot: () => slot,
        interactions: { approvalsOf: () => [] },
      } as unknown as RemoteServiceHost['kernel'],
      grants,
      history: {
        load: async () => ({ conversationId: 'conv-1', title: 'Test', epoch: 'e1', records: [] }),
        title: (t: string) => t,
        head: () => ({ messages: [], truncated: false }),
      } as unknown as RemoteServiceHost['history'],
      generation: () => ({ hostInstanceId: 'h1', controlEpoch: 1 }),
      logger: undefined,
      emit: (event, lane = 'data') => {
        emitted.push({ event, lane });
        return options.emitResult ? options.emitResult(event, lane) : Promise.resolve(true);
      },
    });
    const table = new RemoteMethodTable();
    service.register(table);
    const context = {
      generation: { hostInstanceId: 'h1', controlEpoch: 1 },
      connection: {
        connectionId: '11111111-1111-4111-8111-111111111111',
        deviceKey,
        deviceName: 'Client',
        transport: 'lan' as const,
        grantGeneration: 1,
      },
      params: { workspaceId: 'ws-1', conversationId: 'conv-1' },
    };
    return {
      slot,
      service,
      table,
      context,
      emitted,
      pushEvent: (event: PresentationEvent) => listener?.(event),
    };
  }

  it('附着快照与只读水位原子交付，恢复后正文只走增量，取消后仍可使用旧事件', async () => {
    const store = new TimelineStore();
    const hub = new TimelineSubscriptionHub(store);
    const timeline = new TimelineSource(store, hub, new TimelineAuditLogger());
    const { slot, service, context, table, emitted, pushEvent } = setupRemoteService({
      shareable: () => true,
      timeline,
    });
    const off = timeline.attach(slot);
    try {
      const push = (text: string) =>
        timeline.push({
          sessionId: 'slot-1',
          turnId: 'turn',
          kind: 'assistant_delta',
          messageId: 'm',
          blockId: 'b',
          text,
        });
      push('原文');
      push('缓冲');
      const attach = () =>
        table.get('session.attach')!({
          ...context,
          params: { ...context.params, withTimeline: true },
        });
      // 脱敏器暂存了未结束的词元，下一帧还会重发这段文本，不能与首屏直接拼接。
      expect(await attach()).not.toHaveProperty('timeline');
      push(' ');
      const snapshot = (await attach()) as {
        timeline: { headSeq: number; sessionId: string; subscriptionId: string; epoch: number };
      };
      expect(snapshot.timeline).toMatchObject({ sessionId: 'conv-1', headSeq: 3 });
      const { epoch, subscriptionId, headSeq } = snapshot.timeline;
      const resume = async () =>
        table.get('timeline.resume')!({
          ...context,
          params: { subscriptionId, epoch, throughSeq: headSeq },
        });
      await expect(resume()).resolves.toEqual({ status: 'live', headSeq });
      const append = (sequence: number) =>
        pushEvent({
          conversationId: 'conv-1',
          branchId: 'main',
          viewEpoch: 1,
          sequence,
          change: {
            type: 'append',
            messageId: 'm',
            blockId: 'b',
            kind: 'text',
            text: 'hello '.repeat(50),
          },
        });
      append(1);
      timeline.push({
        sessionId: 'slot-1',
        turnId: 'turn',
        kind: 'assistant_delta',
        messageId: 'm',
        blockId: 'b',
        text: '末尾',
        terminal: true,
      });
      await new Promise((r) => setImmediate(r));
      expect(emitted.some((e) => e.event.method === REMOTE_EVENTS.timelineDelta)).toBe(true);
      expect(emitted.some((e) => e.event.method === REMOTE_EVENTS.sessionEvent)).toBe(false);
      await table.get('timeline.unsubscribe')!({ ...context, params: { subscriptionId } });
      append(2);
      expect(
        emitted.find((e) => e.event.method === REMOTE_EVENTS.sessionEvent)?.event.params,
      ).toMatchObject({ seq: 1 });
      await expect(resume()).rejects.toThrow('SUBSCRIPTION_UNKNOWN');
    } finally {
      service.releaseConnection(context.connection.connectionId);
      off();
      await timeline.close();
      hub.close();
      store.close();
    }
  });

  it('真实方法表按已附着会话提供时间线并在断开时撤销', async () => {
    const store = new TimelineStore();
    const hub = new TimelineSubscriptionHub(store);
    const timeline = new TimelineSource(store, hub, new TimelineAuditLogger());
    const { service, slot, table, context } = setupRemoteService({
      shareable: () => true,
      timeline,
    });
    const detach = timeline.attach(slot);
    try {
      await table.get('session.attach')!(context);
      const subscribe = (sessionId: string) =>
        table.get('timeline.subscribe')!({
          ...context,
          params: { sessionId, workspaceId: 'ws-1' },
        });
      await expect(subscribe('other')).rejects.toThrow('FORBIDDEN');
      const { subscriptionId } = (await subscribe('conv-1')) as { subscriptionId: string };
      timeline.push({
        sessionId: 'slot-1',
        turnId: 'turn',
        kind: 'user_message',
        text: 'hello /Users/demo/private.txt',
        terminal: true,
      });
      await new Promise((resolve) => setImmediate(resolve));
      const fetchPage = async () =>
        table.get('timeline.fetch')!({
          ...context,
          params: { subscriptionId, sessionId: 'conv-1' },
        });
      const page = await fetchPage();
      expect(page).toMatchObject({
        headSeq: 1,
        items: [{ sessionId: 'conv-1', text: expect.stringContaining('hello') }],
      });
      expect(JSON.stringify(page)).not.toContain('/Users/demo');
      const { epoch, projectionId } = page as { epoch: number; projectionId: string };
      const history = async (projection = projectionId) =>
        table.get('timeline.history')!({
          ...context,
          params: { sessionId: 'conv-1', epoch, projectionId: projection },
        });
      await expect(history('wrong')).rejects.toThrow();
      const older = await history();
      expect(older).toMatchObject({
        items: [{ sessionId: 'conv-1', text: expect.stringContaining('hello') }],
      });
      expect(JSON.stringify(older)).not.toContain('/Users/demo');
      service.releaseConnection(context.connection.connectionId);
      await expect(history()).rejects.toThrow();
      await expect(fetchPage()).rejects.toThrow();
    } finally {
      detach();
      await timeline.close();
      hub.close();
    }
  });

  it('最后一条时间线增量被拒收时立即通知重建，不能依赖后续增量发现缺口', async () => {
    const store = new TimelineStore();
    const hub = new TimelineSubscriptionHub(store);
    const timeline = new TimelineSource(store, hub, new TimelineAuditLogger());
    const { slot, table, context, emitted } = setupRemoteService({
      shareable: () => true,
      timeline,
      emitResult: async (event) => event.method !== REMOTE_EVENTS.timelineDelta,
    });
    const detach = timeline.attach(slot);
    try {
      await table.get('session.attach')!(context);
      await table.get('timeline.subscribe')!({ ...context, params: { sessionId: 'conv-1' } });
      timeline.push({
        sessionId: 'slot-1',
        turnId: 'turn',
        kind: 'turn_settled',
        terminal: true,
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(
        emitted.find(({ event }) => event.method === REMOTE_EVENTS.sessionInvalidated),
      ).toMatchObject({ lane: 'control', event: { params: { reason: 'OUTPUT_CONGESTED' } } });
      expect(hub.activeSessionCount()).toBe(0);
    } finally {
      detach();
      await timeline.close();
      hub.close();
      store.close();
    }
  });

  it('工作区失去信任后，已有订阅立即终止且不再投递 session.event 与 run.changed', async () => {
    let trusted = true;
    const { service, table, context, emitted, pushEvent } = setupRemoteService({
      shareable: () => trusted,
    });
    await table.get('session.attach')!(context);

    trusted = false;
    pushEvent({
      conversationId: 'conv-1',
      branchId: 'main',
      viewEpoch: 1,
      sequence: 1,
      change: { type: 'append', messageId: 'm1', blockId: 'b1', kind: 'text', text: 'secret ' },
    });
    service.onNotification({
      type: 'run.changed',
      receipt: {
        workspaceId: 'ws-1',
        sessionId: 'slot-1',
        runId: 'r1',
        operationId: 'op1',
        phase: 'running',
        startedAt: 1,
      },
    });

    expect(emitted.some((item) => item.event.method === REMOTE_EVENTS.sessionEvent)).toBe(false);
    expect(emitted.some((item) => item.event.method === REMOTE_EVENTS.runChanged)).toBe(false);
    const invalidated = emitted.find(
      (item) => item.event.method === REMOTE_EVENTS.sessionInvalidated,
    );
    expect(invalidated?.lane).toBe('control');
    expect(invalidated?.event.params).toMatchObject({ reason: 'WORKSPACE_UNAVAILABLE' });
  });

  it('远程序列严格连续，且数据通道拥塞失败时经控制通道使订阅失效', async () => {
    let failNextData = false;
    const { table, context, emitted, pushEvent } = setupRemoteService({
      shareable: () => true,
      emitResult: (_event, lane) => {
        if (lane === 'data' && failNextData) return Promise.resolve(false);
        return Promise.resolve(true);
      },
    });
    await table.get('session.attach')!(context);

    // 宿主序号有跳号（如本地被过滤事件），远程仍输出严格连续的 1, 2
    pushEvent({
      conversationId: 'conv-1',
      branchId: 'main',
      viewEpoch: 1,
      sequence: 5,
      change: { type: 'append', messageId: 'm1', blockId: 'b1', kind: 'text', text: 'hello ' },
    });
    pushEvent({
      conversationId: 'conv-1',
      branchId: 'main',
      viewEpoch: 1,
      sequence: 9,
      change: { type: 'append', messageId: 'm1', blockId: 'b1', kind: 'text', text: 'world ' },
    });
    const seqs = emitted
      .filter((item) => item.event.method === REMOTE_EVENTS.sessionEvent)
      .map((item) => (item.event.params as { seq: number }).seq);
    expect(seqs).toEqual([1, 2]);

    // 模拟 IPC OUTPUT_CONGESTED：数据通道返回 false，应经控制通道发 session.invalidated
    failNextData = true;
    pushEvent({
      conversationId: 'conv-1',
      branchId: 'main',
      viewEpoch: 1,
      sequence: 10,
      change: { type: 'append', messageId: 'm1', blockId: 'b1', kind: 'text', text: 'dropped ' },
    });
    await Promise.resolve();
    const invalidated = emitted.find(
      (item) => item.event.method === REMOTE_EVENTS.sessionInvalidated,
    );
    expect(invalidated?.lane).toBe('control');
    expect(invalidated?.event.params).toMatchObject({ reason: 'OUTPUT_CONGESTED' });
  });
});

describe('P1-4: 授权快照上限与空设备名约束', () => {
  it('第 65 台设备在持久化前被拒绝且保留 64 台合法快照，空设备名同样拒绝', () => {
    const grants = createGrantStore();
    grants.updateSharing({ enabled: true, workspaces: ['w1'] });
    for (let i = 0; i < 64; i++) {
      grants.pairDevice({
        deviceKey: i.toString(16).padStart(64, '0'),
        deviceName: `Device-${i}`,
        workspaces: ['w1'],
      });
    }
    expect(RemoteGrantsSync.safeParse(grants.snapshot()).success).toBe(true);
    expect(() =>
      grants.pairDevice({
        deviceKey: 'f'.repeat(64),
        deviceName: 'Device-65',
        workspaces: ['w1'],
      }),
    ).toThrow('DEVICE_LIMIT_REACHED');
    expect(grants.devices).toHaveLength(64);
    expect(RemoteGrantsSync.safeParse(grants.snapshot()).success).toBe(true);

    expect(() =>
      grants.pairDevice({
        deviceKey: '0'.repeat(64),
        deviceName: '   ',
        workspaces: ['w1'],
      }),
    ).toThrow('INVALID_REQUEST');
  });

  it('Noise 设备介绍编码与解码均拒绝空设备名', () => {
    const empty = {
      deviceName: '',
      invitationCode: new Uint8Array(INVITATION_CODE_LENGTH),
      devicePublicKey: new Uint8Array(32),
      proof: new Uint8Array(64),
    };
    expect(() => encodeDeviceIntroduction(empty)).toThrow('INVALID_HANDSHAKE_PAYLOAD');
    const raw = new Uint8Array(2 + INVITATION_CODE_LENGTH + 32 + 64);
    raw[0] = 1;
    raw[1] = 0;
    expect(() => decodeDeviceIntroduction(raw)).toThrow('INVALID_HANDSHAKE_PAYLOAD');
  });
});

describe('P2-5: 主机端连接心跳超时释放', () => {
  it('开启 heartbeat 后 75 秒无有效入站帧以 HEARTBEAT_TIMEOUT 关闭连接', () => {
    vi.useFakeTimers();
    const closed: string[] = [];
    const wire: RemoteWire = {
      send: () => {},
      onRecord: () => () => {},
      close: (reason) => closed.push(reason),
    };
    const staticKey = new Uint8Array(32).fill(1);
    const initiator = new NkHandshake({
      role: 'initiator',
      remoteStatic: x25519PublicKey(staticKey),
      ephemeralKey: new Uint8Array(32).fill(2),
    });
    const responder = new NkHandshake({
      role: 'responder',
      staticKey,
      ephemeralKey: new Uint8Array(32).fill(3),
    });
    responder.readFirstMessage(initiator.writeFirstMessage(new Uint8Array(0)));
    const { complete: completed } = responder.writeSecondMessage(new Uint8Array(0));
    const peer = new RemotePeer(
      {
        send: completed.send,
        receive: completed.receive,
        handshakeHash: completed.handshakeHash,
        hostStaticKey: completed.hostStaticKey,
        maxRecordPlaintext: 16_384,
      },
      wire,
      { onClose: (reason) => closed.push(reason) },
      { requestTimeoutMs: 30_000, heartbeat: true, randomId: () => 'id-1' },
    );
    vi.advanceTimersByTime(REMOTE_LIMITS.heartbeatTimeoutMs - 1);
    expect(closed).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(closed).toContain('HEARTBEAT_TIMEOUT');
    peer.close('DONE');
  });
});

describe('P2-6: 达到容量上限时保留近期远程回执', () => {
  it('本地新操作触发容量淘汰时保留已结算的远程回执', async () => {
    const scope = { workspaceId: 'workspace', sessionId: 'session' };
    const slot = {
      scope,
      view: { installed: true, valid: true },
      handle: { isBusy: () => false, snapshot: () => ({}) },
    } as unknown as Slot;
    const ledger = new RunLedger(
      {
        dead: false,
        slot: () => slot,
        session: () => slot,
        counts: () => ({ runs: 0 }),
        runtimeChanged() {},
        inspectionChanged() {},
      },
      {
        workspaces: { get() {} },
        settings: { captureRedactor: () => String },
        notify: async () => {},
      } as unknown as RunLedgerHost,
    );
    const execute = vi.fn(async () => {});
    for (let i = 0; i < LIMITS.operations - 1; i++) {
      await ledger.start({ ...scope, input: 'local', operationId: `local-${i}` }, execute);
      await slot.running;
    }
    await ledger.start({ ...scope, input: 'remote', operationId: 'remote-latest' }, execute, {
      remote: { scope: 'remote-scope-latest', digest: 'd1' },
    });
    await slot.running;
    expect(ledger.size).toBe(LIMITS.operations);

    await ledger.start({ ...scope, input: 'local-overflow', operationId: 'local-extra' }, execute);
    await slot.running;
    expect(ledger.size).toBe(LIMITS.operations - Math.floor(LIMITS.operations / 4) + 1);
    expect(ledger.findRemote('remote-scope-latest', 'd1')).toMatchObject({
      operationId: 'remote-latest',
    });
    // 未被淘汰的较新本地回执必须保持幂等，重放不重新执行。
    const callsBefore = execute.mock.calls.length;
    await ledger.start(
      { ...scope, input: 'local', operationId: `local-${LIMITS.operations - 2}` },
      execute,
    );
    expect(execute.mock.calls.length).toBe(callsBefore);
  });
});

describe('审查修复回归：超长流式脱敏、存储校验、历史游标、通知合并与 WS 分片', () => {
  it('StreamingTextRedactor 超长待决词元不会泄漏路径尾段或凭据残片', () => {
    const redactor = new StreamingTextRedactor((s) => s.replace(/sk-[A-Za-z0-9]+/g, '[SECRET]'));
    const run = (chunks: string[], blockId: string): string => {
      let out = '';
      for (const chunk of chunks) out += redactor.push('m1', blockId, 'text', chunk);
      const tail = redactor.flushBlock(blockId);
      if (tail) out += tail.text;
      return out;
    };

    const longPathOut = run(
      [`中文无标点前缀C:\\Users\\Alice\\${'a'.repeat(4200)}`, '\\secret-tail.env', ' 完成'],
      'long-path',
    );
    expect(longPathOut).not.toContain('secret-tail.env');
    expect(longPathOut).not.toContain('Alice');
    expect(longPathOut).toContain('[REDACTED]');
    expect(longPathOut.endsWith(' 完成')).toBe(true);

    const longSecretOut = run([`sk-${'X'.repeat(4200)}`, 'TAILSECRET999', ' 结束'], 'long-secret');
    expect(longSecretOut).not.toContain('TAILSECRET999');
    expect(longSecretOut).toContain('[SECRET]');
    expect(longSecretOut.endsWith(' 结束')).toBe(true);
  });

  it('RemoteHostStore.read 遇到畸形字段直接抛 REMOTE_STORAGE_UNAVAILABLE', () => {
    const writeHosts = (hosts: unknown[]) => {
      const dir = mkdtempSync(join(tmpdir(), 'kapibala-hosts-bad-'));
      directories.push(dir);
      mkdirSync(join(dir, '.kapibala', 'remote'), { recursive: true });
      writeFileSync(
        join(dir, '.kapibala', 'remote', 'hosts.json'),
        JSON.stringify({ version: 1, hosts }),
      );
      return dir;
    };
    const validKey = new Uint8Array(32).fill(3);
    const validRecord = {
      hostId: sha256Hex(validKey),
      name: 'Host',
      url: 'ws://10.0.0.1:47831/kapibala',
      hostStaticKey: Buffer.from(validKey).toString('base64url'),
      pairedAt: Date.now(),
      lastSeenAt: null,
    };

    expect(() => new RemoteHostStore(writeHosts([{ ...validRecord, hostStaticKey: 'x' }]))).toThrow(
      'REMOTE_STORAGE_UNAVAILABLE',
    );
    expect(
      () => new RemoteHostStore(writeHosts([{ ...validRecord, url: 'http://evil.example' }])),
    ).toThrow('REMOTE_STORAGE_UNAVAILABLE');
    expect(
      () =>
        new RemoteHostStore(writeHosts([{ ...validRecord, relayUrl: 'wss://relay.example.com' }])),
    ).toThrow('REMOTE_STORAGE_UNAVAILABLE');
  });

  it('RemoteHistory 游标基于稳定消息 ID，兼容 live 增量与投影压缩', () => {
    const remote = new RemoteHistory({} as unknown as Workspaces);
    const canonical: CanonicalMessage[] = [];
    for (let i = 0; i < 45; i++) {
      canonical.push({
        id: `m${i}`,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: [{ type: 'text', text: `msg-${i}` }],
      } as CanonicalMessage);
    }
    const loaded = {
      conversationId: 'c1',
      branchId: 'main',
      title: '会话',
      epoch: 'e1',
      messages: canonical,
    };
    const diskProjected = projectCanonical(canonical, (v) => v, JSON.stringify(['c1', 'main']));
    // 模拟活跃槽位多出 2 条未落盘消息。
    const live = [
      ...diskProjected,
      { ...diskProjected[0]!, id: 'live-only-1' },
      { ...diskProjected[0]!, id: 'live-only-2' },
    ];
    const head = remote.head('w1', loaded, (v) => v, 'dev-1', live);
    expect(head.messages).toHaveLength(40);
    expect(head.nextCursor).toBeTruthy();

    const older = remote.page('w1', loaded, (v) => v, head.nextCursor!, 'dev-1');
    expect(older.messages).toHaveLength(7);
    const headIds = new Set(head.messages.map((m) => m.id));
    for (const msg of older.messages) expect(headIds.has(msg.id)).toBe(false);
    expect(older.nextCursor).toBeUndefined();
  });

  it('RemoteRefreshCoalescer 合并 250ms 内通知并保持单组在飞刷新', async () => {
    vi.useFakeTimers();
    const runs: Array<{ workspaces: boolean; sessions: boolean; models: boolean }> = [];
    let releaseFirst: (() => void) | undefined;
    const coalescer = new RemoteRefreshCoalescer(async (mask) => {
      runs.push({ ...mask });
      if (runs.length === 1) {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
    });

    for (let i = 0; i < 5; i++) coalescer.schedule('summary');
    coalescer.schedule('models');
    vi.advanceTimersByTime(249);
    expect(runs).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(runs).toEqual([{ workspaces: true, sessions: true, models: true }]);

    // 在飞期间再次到达通知，不并发重发，等在飞结束后按窗口补发一次。
    coalescer.schedule('summary');
    vi.advanceTimersByTime(500);
    expect(runs).toHaveLength(1);
    releaseFirst?.();
    await vi.advanceTimersByTimeAsync(250);
    expect(runs).toHaveLength(2);
    expect(runs[1]).toEqual({ workspaces: true, sessions: true, models: false });
  });

  it('WebSocket 服务端拒绝首帧为 0x0 续帧', async () => {
    let closeReason: string | undefined;
    const server = await startWebSocketServer({
      host: '127.0.0.1',
      port: 0,
      path: '/kapibala',
      onConnection: (ws) => {
        ws.onClose((reason) => {
          closeReason = reason;
        });
      },
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const client = net.createConnection({ host: '127.0.0.1', port: server.port }, () => {
          client.write(
            [
              'GET /kapibala HTTP/1.1',
              `Host: 127.0.0.1:${server.port}`,
              'Upgrade: websocket',
              'Connection: Upgrade',
              'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
              'Sec-WebSocket-Version: 13',
              '',
              '',
            ].join('\r\n'),
          );
        });
        let upgraded = false;
        client.on('data', (chunk) => {
          if (!upgraded && chunk.toString('utf8').includes('101 Switching Protocols')) {
            upgraded = true;
            // FIN=1, opcode=0x0 (continuation), MASK=1, len=0, mask=00000000
            client.write(Buffer.from([0x80, 0x80, 0, 0, 0, 0]));
          }
        });
        client.on('close', () => resolve());
        client.on('error', reject);
      });
      expect(closeReason).toBe('PROTOCOL_ERROR');
    } finally {
      await server.close();
    }
  });
});

describe('P2-7: 配对双方展示统一的设备短指纹格式', () => {
  it('主机摘要路径与访问端公钥路径产出逐字一致的短指纹', () => {
    const secret = new Uint8Array(32).fill(7);
    const pub = ed25519PublicKey(secret);
    const hostDigest = formatFingerprintDigest(sha256Hex(pub));
    const clientFull = deviceFingerprint(pub);
    expect(hostDigest).toBe(clientFull);
    expect(shortDeviceFingerprint(hostDigest)).toBe(shortDeviceFingerprint(clientFull));
    expect(formatShortFingerprint(hostDigest)).toBe(shortDeviceFingerprint(clientFull));
    expect(shortDeviceFingerprint(clientFull)).toMatch(/^[0-9A-F]{4}(?: [0-9A-F]{4}){3}$/);
  });
});

describe('远程侧栏复用本机 WorkspaceTree / InboxSection 投影', () => {
  it('按工作区投影层级树、分页快照与按优先级排序的活跃收件箱', () => {
    const projected = projectRemoteSidebar(
      [
        { id: 'ws-a', name: '默认空间' },
        { id: 'ws-b', name: 'kapibala' },
      ],
      {
        'ws-a': {
          page: 1,
          pages: 2,
          total: 25,
          items: [
            {
              conversationId: 'c1',
              title: '运行中的任务',
              lastActivityAt: 200,
              messageCount: 4,
              pinned: false,
              running: true,
              approvalCount: 0,
            },
          ],
        },
        'ws-b': {
          page: 1,
          pages: 1,
          total: 1,
          items: [
            {
              conversationId: 'c1',
              title: '待审批任务',
              lastActivityAt: 100,
              messageCount: 2,
              pinned: true,
              running: true,
              approvalCount: 2,
            },
          ],
        },
      },
    );

    expect(projected.spaces.map((s) => s.name)).toEqual(['默认空间', 'kapibala']);
    expect(projected.historiesByWorkspace['ws-a']?.pages).toBe(2);
    expect(projected.hierarchies['ws-a']?.rootNodes[0]?.sessionKey).toBe(
      remoteSessionKey('ws-a', 'c1'),
    );
    expect(projected.hierarchies['ws-b']?.rootNodes[0]?.sessionKey).toBe(
      remoteSessionKey('ws-b', 'c1'),
    );
    expect(projected.hierarchies['ws-b']?.rootNodes[0]?.canRename).toBe(true);
    expect(projected.hierarchies['ws-b']?.rootNodes[0]?.canArchive).toBe(true);
    expect(projected.hierarchies['ws-b']?.rootNodes[0]?.canPin).toBe(true);
    // 待审批优先于运行中，即使时间戳更早。
    expect(projected.inboxItems.map((item) => item.sessionKey)).toEqual([
      remoteSessionKey('ws-b', 'c1'),
      remoteSessionKey('ws-a', 'c1'),
    ]);
    expect(projected.inboxItems[0]?.badgeLabel).toBe('待审批 2');
    expect(projected.inboxItems[1]?.badgeLabel).toBe('运行中');
  });

  it('混合投影原生与 ACP 外部代理会话，并按厂商分组生成选择器目录', () => {
    const projected = projectRemoteSidebar(
      [{ id: 'ws-a', name: 'kapibala' }],
      {
        'ws-a': {
          page: 1,
          pages: 1,
          total: 1,
          items: [
            {
              conversationId: 'n1',
              title: '原生会话',
              lastActivityAt: 100,
              messageCount: 2,
              pinned: false,
              running: false,
              approvalCount: 0,
            },
          ],
        },
      },
      {
        'ws-a': [
          {
            id: 'e1',
            harnessId: 'claude-code',
            harnessName: 'Claude Code',
            transport: 'acp',
            title: 'ACP 远端会话',
            status: 'waiting_approval',
            canContinue: true,
            pendingApprovalCount: 1,
            createdAt: 150,
            updatedAt: 200,
          },
        ],
      },
    );

    const nodes = projected.hierarchies['ws-a']?.rootNodes ?? [];
    expect(nodes.map((n) => n.kind)).toEqual(['external', 'native']);
    expect(nodes[0]?.transportLabel).toBe('ACP');
    expect(nodes[0]?.harnessLabel).toBe('Claude Code');
    expect(projected.inboxItems[0]?.sessionKey).toBe(remoteSessionKey('ws-a', 'e1', 'external'));

    const picker = projectRemotePickerOptions(
      [
        {
          id: 'p1',
          name: 'GPT-5',
          modelName: 'gpt-5',
          providerKey: 'openai',
          vendorName: 'OpenAI',
        },
        {
          id: 'p2',
          name: 'Kimi K3',
          modelName: 'kimi-k3',
          providerKey: 'moonshot',
        },
      ],
      [{ key: 'openai', name: 'OpenAI' }],
      [
        {
          id: 'claude-code',
          name: 'Claude Code',
          transport: 'acp',
        },
      ],
    );
    expect(picker.providers.map((p) => p.key)).toEqual(['openai', 'moonshot']);
    expect(picker.models[0]?.providerKey).toBe('openai');
    expect(picker.harnesses[0]?.transport).toBe('acp');
  });
});
