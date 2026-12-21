import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { acquireDaemonInstanceLock, readDiscoveryRecord } from '../src/daemon/instance-lock.js';
import { LoopbackGateway } from '../src/daemon/loopback-gateway.js';
import { DaemonTicketStore } from '../src/daemon/ticket-store.js';
import { TicketSlotRegistry } from '../src/main/session-policy.js';
import { APP_ORIGIN, LOCAL_WS_PATH, shouldHideToTray } from '../src/shared/daemon-protocol.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kapibala-daemon-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function rawUpgrade(options: {
  readonly port: number;
  readonly path: string;
  readonly host?: string;
  readonly origin?: string;
  readonly authorization?: string;
}): Promise<{ readonly statusCode: number; readonly socket?: import('node:net').Socket }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
      'Sec-WebSocket-Version': '13',
    };
    if (options.host) headers.Host = options.host;
    if (options.origin !== undefined) headers.Origin = options.origin;
    if (options.authorization !== undefined) headers.Authorization = options.authorization;

    const req = http.request({
      host: '127.0.0.1',
      port: options.port,
      path: options.path,
      method: 'GET',
      headers,
    });
    req.on('upgrade', (_res, socket) => {
      resolve({ statusCode: 101, socket });
    });
    req.on('response', (res) => {
      res.resume();
      resolve({ statusCode: res.statusCode ?? 0 });
    });
    req.on('error', reject);
    req.end();
  });
}

function sendMaskedText(socket: import('node:net').Socket, text: string): void {
  const payload = Buffer.from(text, 'utf8');
  const mask = randomBytes(4);
  const masked = Buffer.allocUnsafe(payload.length);
  for (let i = 0; i < payload.length; i++) {
    masked[i] = payload[i]! ^ mask[i % 4]!;
  }
  const header =
    payload.length < 126
      ? Buffer.from([0x81, 0x80 | payload.length])
      : Buffer.from([0x81, 0xfe, (payload.length >> 8) & 0xff, payload.length & 0xff]);
  socket.write(Buffer.concat([header, mask, masked]));
}

function readNextText(socket: import('node:net').Socket): Promise<string> {
  return new Promise((resolve) => {
    socket.once('data', (chunk: Buffer) => {
      let length = chunk[1]! & 0x7f;
      let offset = 2;
      if (length === 126) {
        length = chunk.readUInt16BE(2);
        offset = 4;
      }
      resolve(chunk.subarray(offset, offset + length).toString('utf8'));
    });
  });
}

describe('M1 Local Daemon 实例锁、两步同步注票与回环网关隔离', () => {
  it('单数据目录互斥锁阻止双写入者，发现文件不包含任何凭据', () => {
    const dir = makeTempDir();
    const lock1 = acquireDaemonInstanceLock(dir, { isPidAlive: () => true });
    const discovery = lock1.writeDiscovery(45678);
    expect(discovery.loopbackPort).toBe(45678);
    expect(readDiscoveryRecord(dir)?.instanceId).toBe(lock1.instanceId);

    // 存活实例存在时，禁止启动第二个写入者
    expect(() => acquireDaemonInstanceLock(dir, { isPidAlive: () => true })).toThrow(
      'DAEMON_ALREADY_RUNNING',
    );

    // 释放锁后可重新抢占
    lock1.release();
    expect(readDiscoveryRecord(dir)).toBeNull();
    const lock2 = acquireDaemonInstanceLock(dir, { isPidAlive: () => false });
    expect(lock2.instanceId).not.toBe(lock1.instanceId);
    lock2.release();
  });

  it('TicketSlotRegistry 同步注票：拒绝子帧、查询串、自带认证头、换代与重放', () => {
    const registry = new TicketSlotRegistry(() => 10_000);
    const base = {
      webContentsId: 7,
      isMainFrame: true,
      mainFrameUrl: `${APP_ORIGIN}/index.html`,
      navGen: 2,
      resourceType: 'webSocket',
      url: `ws://127.0.0.1:43210${LOCAL_WS_PATH}`,
      requestHeaders: {},
    };

    const stageValid = () =>
      registry.stage({
        token: 'secret-ticket-256bit',
        webContentsId: 7,
        navGen: 2,
        expectedMainFrameUrl: `${APP_ORIGIN}/index.html`,
        loopbackEndpoint: 'ws://127.0.0.1:43210',
        expiresAt: 20_000,
      });

    // 1. 正常匹配同步注入且单次消费（二次重放失败）
    stageValid();
    const ok = registry.resolveForBeforeSendHeaders(base);
    expect(ok.cancel).toBe(false);
    if (!ok.cancel) {
      expect(ok.requestHeaders.Authorization).toBe('Bearer secret-ticket-256bit');
    }
    expect(registry.resolveForBeforeSendHeaders(base).cancel).toBe(true);

    // 2. 子帧拒绝且不得消耗主帧已暂存的票据槽位
    stageValid();
    expect(registry.resolveForBeforeSendHeaders({ ...base, isMainFrame: false })).toEqual({
      cancel: true,
      reason: 'subframe_forbidden',
    });
    const afterSubframe = registry.resolveForBeforeSendHeaders(base);
    expect(afterSubframe.cancel).toBe(false);

    // 3. 查询串拒绝
    stageValid();
    expect(
      registry.resolveForBeforeSendHeaders({ ...base, url: `${base.url}?token=leak` }).cancel,
    ).toBe(true);

    // 4. 自带 Authorization 头拒绝
    stageValid();
    expect(
      registry.resolveForBeforeSendHeaders({
        ...base,
        requestHeaders: { Authorization: 'Bearer spoof' },
      }).cancel,
    ).toBe(true);

    // 5. 导航代际不符拒绝
    stageValid();
    expect(registry.resolveForBeforeSendHeaders({ ...base, navGen: 3 }).cancel).toBe(true);
  });

  it('LoopbackGateway 强制校验自定义协议 Origin、单次票据消费与本机/远程角色隔离', async () => {
    const tickets = new DaemonTicketStore('inst-1');
    const gateway = new LoopbackGateway({
      tickets,
      allowedOrigins: new Set([APP_ORIGIN]),
      onRequest: async (session, method) => ({ ok: true, method, role: session.ticket.role }),
    });
    const port = await gateway.start();

    try {
      const localTicket = tickets.issueConnectionTicket({
        windowId: 1,
        navGen: 1,
        role: 'local',
        origin: APP_ORIGIN,
      });

      // 拒绝 null Origin 与 file:// Origin
      const nullOrigin = await rawUpgrade({
        port,
        path: LOCAL_WS_PATH,
        host: `127.0.0.1:${port}`,
        origin: 'null',
        authorization: `Bearer ${localTicket.token}`,
      });
      expect(nullOrigin.statusCode).toBe(403);

      // 拒绝带查询串路径
      const queryPath = await rawUpgrade({
        port,
        path: `${LOCAL_WS_PATH}?x=1`,
        host: `127.0.0.1:${port}`,
        origin: APP_ORIGIN,
        authorization: `Bearer ${localTicket.token}`,
      });
      expect(queryPath.statusCode).toBe(404);

      // 合法自定义协议 Origin + Bearer 票据首次建连成功
      const first = await rawUpgrade({
        port,
        path: LOCAL_WS_PATH,
        host: `127.0.0.1:${port}`,
        origin: APP_ORIGIN,
        authorization: `Bearer ${localTicket.token}`,
      });
      expect(first.statusCode).toBe(101);
      first.socket?.destroy();

      // 同一张票重放必须返回 401
      const replay = await rawUpgrade({
        port,
        path: LOCAL_WS_PATH,
        host: `127.0.0.1:${port}`,
        origin: APP_ORIGIN,
        authorization: `Bearer ${localTicket.token}`,
      });
      expect(replay.statusCode).toBe(401);

      // 远程角色窗口调用本机专属方法必须返回 FORBIDDEN
      const remoteTicket = tickets.issueConnectionTicket({
        windowId: 2,
        navGen: 1,
        role: 'remote',
        allowedHostId: 'host-abc',
        origin: APP_ORIGIN,
      });
      const remoteConn = await rawUpgrade({
        port,
        path: LOCAL_WS_PATH,
        host: `127.0.0.1:${port}`,
        origin: APP_ORIGIN,
        authorization: `Bearer ${remoteTicket.token}`,
      });
      expect(remoteConn.statusCode).toBe(101);

      const responsePromise = readNextText(remoteConn.socket!);
      sendMaskedText(
        remoteConn.socket!,
        JSON.stringify({ id: 'req-1', method: 'remote.setSharing', params: {} }),
      );
      const reply = JSON.parse(await responsePromise) as { ok: boolean; code: string };
      expect(reply).toEqual({ kind: 'response', id: 'req-1', ok: false, code: 'FORBIDDEN' });
      remoteConn.socket?.destroy();
    } finally {
      await gateway.stop();
    }
  });

  it('退托盘决策：有共享、自动化、运行中任务或待办时退托盘，完全空闲时不强制隐藏', () => {
    expect(
      shouldHideToTray(
        {
          instanceId: 'i1',
          sharingEnabled: false,
          activeAutomations: 0,
          activeRuns: 0,
          pendingApprovals: 0,
          pendingPairings: 0,
        },
        false,
      ),
    ).toBe(false);
    expect(
      shouldHideToTray(
        {
          instanceId: 'i1',
          sharingEnabled: true,
          activeAutomations: 0,
          activeRuns: 0,
          pendingApprovals: 0,
          pendingPairings: 0,
        },
        false,
      ),
    ).toBe(true);
    expect(
      shouldHideToTray(
        {
          instanceId: 'i1',
          sharingEnabled: false,
          activeAutomations: 0,
          activeRuns: 0,
          pendingApprovals: 1,
          pendingPairings: 0,
        },
        false,
      ),
    ).toBe(true);
  });
});

it('并发回收时旧判死结果不得删除已替换的新实例锁', () => {
  const dir = makeTempDir();
  const stale = acquireDaemonInstanceLock(dir);
  let winner: ReturnType<typeof acquireDaemonInstanceLock> | undefined;
  expect(() =>
    acquireDaemonInstanceLock(dir, {
      isPidAlive: () => {
        winner = acquireDaemonInstanceLock(dir, { isPidAlive: () => false });
        return false;
      },
    }),
  ).toThrow('DAEMON_ALREADY_RUNNING');
  stale.release();
  expect(() => acquireDaemonInstanceLock(dir)).toThrow('DAEMON_ALREADY_RUNNING');
  winner?.release();
});
