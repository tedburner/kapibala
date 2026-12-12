/**
 * 测试替身：假 WebSocket 与假 Durable Object 状态。
 *
 * 前置约束：只模拟 Relay 实际用到的成员（发送、关闭、attachment、alarm），
 * 不模拟网络和 Workers 运行时；自己实现的可休眠连接语义尽量与线上一致，
 * 以免测试通过而线上行为不同。
 */
import { RELAY_FRAME, type RelayFrame } from '@kiturone/kapibala-protocol/relay';
import type { Tunnel } from '../src/tunnel.js';

/** 记录发送与关闭的假套接字。 */
export class FakeSocket implements RelaySocket {
  readyState = 1;
  readonly sent: string[] = [];
  closed: { code?: number; reason?: string } | null = null;
  private attachment: unknown = null;

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closed = { code, reason };
    this.readyState = 3;
  }

  serializeAttachment(value: unknown): void {
    this.attachment = value;
  }

  deserializeAttachment(): unknown {
    return this.attachment;
  }

  /** 已发送的帧，按发送顺序反序列化。 */
  frames(): RelayFrame[] {
    return this.sent.map((raw) => RELAY_FRAME.parse(JSON.parse(raw)));
  }

  /** 最后一帧，没有则为 null。 */
  lastFrame(): RelayFrame | null {
    const frames = this.frames();
    return frames.length > 0 ? frames[frames.length - 1] : null;
  }
}

/** 假运行时：连接集合、alarm 记录与可控时钟。 */
export interface FakeRuntime {
  readonly state: RelayState;
  readonly sockets: FakeSocket[];
  readonly alarms: number[];
  readonly pairs: Array<{ client: FakeSocket; server: FakeSocket }>;
  readonly clock: { value: number };
  deletedAlarms(): number;
  createPair(): RelaySocketPair;
}

/** 创建一套假运行时。 */
export function createFakeRuntime(): FakeRuntime {
  const sockets: FakeSocket[] = [];
  const alarms: number[] = [];
  const pairs: Array<{ client: FakeSocket; server: FakeSocket }> = [];
  const clock = { value: 1_000_000 };
  let deleted = 0;
  let alarmAt: number | null = null;

  const state: RelayState = {
    storage: {
      async setAlarm(at: number): Promise<void> {
        alarmAt = at;
        alarms.push(at);
      },
      async getAlarm(): Promise<number | null> {
        return alarmAt;
      },
      async deleteAlarm(): Promise<void> {
        alarmAt = null;
        deleted += 1;
      },
    },
    acceptWebSocket(socket: RelaySocket): void {
      sockets.push(socket as FakeSocket);
    },
    getWebSockets(): RelaySocket[] {
      return sockets;
    },
  };

  return {
    state,
    sockets,
    alarms,
    pairs,
    clock,
    deletedAlarms: () => deleted,
    createPair(): RelaySocketPair {
      const pair = { client: new FakeSocket(), server: new FakeSocket() };
      pairs.push(pair);
      return { 0: pair.client, 1: pair.server };
    },
  };
}

/** 构造一个只带注册密钥的假环境绑定。 */
export function createFakeEnv(token: string): RelayEnv {
  return { TUNNEL: {} as RelayDurableObjectNamespace, RELAY_TOKEN: token };
}

/** 建立一条连接，返回两端套接字；服务端一侧由 Durable Object 持有。 */
export async function connect(
  tunnel: Tunnel,
  runtime: FakeRuntime,
  kind: 'host' | 'client',
): Promise<{ client: FakeSocket; server: FakeSocket }> {
  const result = await tunnel.attach(kind);
  if ('error' in result) throw new Error(`attach 失败：${result.error} ${result.code}`);
  const pair = runtime.pairs[runtime.pairs.length - 1];
  return { client: result.client as FakeSocket, server: pair.server };
}

/** 把一帧协议帧交给 Durable Object，等价于运行时投递一条文本消息。 */
export async function send(tunnel: Tunnel, socket: FakeSocket, frame: RelayFrame): Promise<void> {
  await tunnel.webSocketMessage(socket as RelaySocket, JSON.stringify(frame));
}
