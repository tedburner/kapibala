/**
 * Worker 运行时最小类型声明。
 *
 * 前置约束：本仓库不引入 `wrangler` 与 `@cloudflare/workers-types`，因此只声明
 * Relay 实际用到的成员。类型名一律加 `Relay` 前缀，避免与 `@types/node` 的全局
 * `WebSocket`/`Response` 声明合并出歧义。
 *
 * 失败边界：这里只有类型，没有运行时实现；`WebSocketPair` 在非 Workers 环境
 * （例如单元测试）不存在，因此 `Tunnel` 允许注入成对套接字工厂。
 */

/** Worker 运行时提供的可休眠 WebSocket 子集。 */
interface RelaySocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
}

/** `new WebSocketPair()` 的两端：`0` 交给访问端，`1` 交给 Durable Object 持有。 */
interface RelaySocketPair {
  readonly 0: RelaySocket;
  readonly 1: RelaySocket;
}

declare const WebSocketPair: new () => RelaySocketPair;

/** Durable Object 持久化子集，只用于 alarm 调度。 */
interface RelayStorage {
  setAlarm(at: number): Promise<void>;
  getAlarm(): Promise<number | null>;
  deleteAlarm(): Promise<void>;
}

/** Durable Object 状态：接受/枚举可休眠连接，并访问 alarm 存储。 */
interface RelayState {
  readonly storage: RelayStorage;
  acceptWebSocket(socket: RelaySocket): void;
  getWebSockets(): RelaySocket[];
}

interface RelayDurableObjectId {
  toString(): string;
}

interface RelayDurableObjectStub {
  fetch(input: Request): Promise<Response>;
}

interface RelayDurableObjectNamespace {
  idFromName(name: string): RelayDurableObjectId;
  get(id: RelayDurableObjectId): RelayDurableObjectStub;
}

/** 旧部署可能只配置了主机注册密钥。访问令牌缺失时必须拒绝访问端升级。 */
interface RelayEnv {
  readonly TUNNEL: RelayDurableObjectNamespace;
  readonly RELAY_TOKEN: string;
  readonly RELAY_ACCESS_TOKEN?: string;
}
