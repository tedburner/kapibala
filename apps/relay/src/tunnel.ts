import {
  RELAY_HANDSHAKE_MS,
  RELAY_REGISTER_MS,
  type RelayFrame,
} from '@kiturone/kapibala-protocol/relay';
import {
  type RelayClientAttachment,
  decodeAttachment,
  writeClientAttachment,
  writeHostAttachment,
} from './core/attachment.js';
import {
  type CreditLedger,
  type RelayFlowDirection,
  applyAck,
  collectDueAcks,
  createCreditLedger,
  dropChild as dropLedgerChild,
  hasInflight,
  nextAckDeadline,
  noteSend,
} from './core/credit.js';
import { planRestore } from './core/restore.js';
import { RELAY_KIND_HEADER } from './core/route.js';
import {
  type RelaySlotPhase,
  type SlotTable,
  createSlotTable,
  findSlot,
  moveSlot,
  occupySlot,
  releaseSlot,
  renameSlot,
  slotKeys,
} from './core/slots.js';
import { constantTimeEqual } from './core/token.js';
import {
  RELAY_CLOSE_NORMAL,
  RELAY_CLOSE_POLICY,
  RELAY_CLOSE_STATE_LOST,
  errorResponse,
  readRelayFrame,
  upgradeResponse,
} from './core/wire.js';

/**
 * 配对人工确认期限，即待确认槽位的最长占用时间。
 *
 * 协议包只导出注册、握手与空闲三个期限，配对窗口写在本 Worker 里：它约束的是
 * 人工确认这一步，与端点握手的 10 秒是两件事，混用会让用户来不及在手机上确认。
 */
const RELAY_PAIRING_MS = 120_000;

/**
 * Worker 代发批量确认的方向。
 *
 * 设计取舍：访问端到主机的方向由 Worker 代主机确认（主机实现不需要回确认帧）；
 * 主机到访问端的方向由访问端自己发 `credit`，Worker 只做转发，这样慢访问端的
 * 欠账会真实堆在主机这一侧，才能把慢端隔离在单条子连接上。
 */
const WORKER_ACK_DIRECTIONS: readonly RelayFlowDirection[] = ['c'];

type RegisterFrame = Extract<RelayFrame, { t: 'register' }>;
type PhaseFrame = Extract<RelayFrame, { t: 'phase' }>;
type DataFrame = Extract<RelayFrame, { t: 'data' }>;
type CreditFrame = Extract<RelayFrame, { t: 'credit' }>;
type RelayCloseReason = Extract<RelayFrame, { t: 'close' }>['reason'];

/** 连接用途；与 Worker 入口写入的请求头取值一致。 */
export type RelayConnectionKind = 'host' | 'client';

/**
 * 注入点，只为无网络单元测试服务。
 *
 * 生产环境由 Workers 运行时提供全局 `WebSocketPair` 与 `Date.now`；测试注入
 * 成对套接字工厂和可控时钟，避免真的起网络服务。
 */
export interface TunnelDependencies {
  readonly createPair?: () => RelaySocketPair;
  readonly now?: () => number;
}

/**
 * 单路由转发 Durable Object。
 *
 * 前置约束：实例由路由键（`routeId` 的 SHA-256 摘要）派生，同一路由的全部连接都落在
 * 同一实例；因此这里的内存状态就是该路由的权威状态，不能跨实例共享。
 *
 * 失败边界：所有帧解析、分发与代发确认都不允许把异常冒泡到运行时——一条连接的
 * 坏帧只能关闭这条连接；`fetch` 与 `alarm` 各自兜底，异常时返回固定错误码或空操作。
 *
 * 设计取舍：可休眠连接（Hibernation）意味着内存随时失效，所以逐连接状态只写进
 * WebSocket attachment；唤醒时按 attachment 重建槽位与期限，带在途标记的子连接
 * 直接关闭让端点重新附着，而不是试图恢复逐帧计数。
 */
export class Tunnel {
  private slots: SlotTable = createSlotTable();
  private ledger: CreditLedger = createCreditLedger();
  private readonly clients = new Map<string, RelaySocket>();
  private hostSocket: RelaySocket | null = null;
  private hostGeneration = 0;
  private generationSeq = 0;
  private alarmAt: number | null = null;
  private restored = false;

  constructor(
    private readonly state: RelayState,
    private readonly env: RelayEnv,
    private readonly deps: TunnelDependencies = {},
  ) {}

  /** Worker 入口的转发目标：校验升级意图与用途后接受连接。 */
  async fetch(request: Request): Promise<Response> {
    try {
      this.ensureRestored();
      if ((request.headers.get('upgrade') ?? '').toLowerCase() !== 'websocket') {
        return errorResponse(426, 'UPGRADE_REQUIRED');
      }
      const kind = request.headers.get(RELAY_KIND_HEADER);
      if (kind !== 'host' && kind !== 'client') return errorResponse(400, 'BAD_REQUEST');
      const accepted = await this.attach(kind);
      if ('error' in accepted) return errorResponse(accepted.error, accepted.code);
      return upgradeResponse(accepted.client);
    } catch {
      return errorResponse(500, 'INTERNAL');
    }
  }

  /**
   * 接受一条新连接。
   *
   * 前置约束：主机侧同一时刻只保留一条注册连接；未注册的旧主机连接会被让位。
   * 失败边界：主机冲突返回 409、握手槽满返回 503，两种情况都不创建套接字，
   * 避免把「暂时无位」变成客户端的悬挂连接。
   */
  async attach(kind: RelayConnectionKind): Promise<
    | { readonly client: RelaySocket }
    | {
        readonly error: number;
        readonly code: string;
      }
  > {
    this.ensureRestored();
    if (kind === 'host') {
      if (this.hostGeneration > 0) return { error: 409, code: 'HOST_CONFLICT' };
      if (this.hostSocket) {
        this.closeSocket(this.hostSocket, RELAY_CLOSE_NORMAL, 'REPLACED');
        this.hostSocket = null;
      }
      const pair = this.pair();
      this.state.acceptWebSocket(pair[1]);
      this.hostSocket = pair[1];
      writeHostAttachment(this.hostSocket, 0, this.now() + RELAY_REGISTER_MS);
      await this.scheduleAlarm();
      return { client: pair[0] };
    }

    const temporaryId = this.newChildId();
    if (!occupySlot(this.slots, 'handshake', temporaryId)) return { error: 503, code: 'BUSY' };
    const pair = this.pair();
    this.state.acceptWebSocket(pair[1]);
    this.clients.set(temporaryId, pair[1]);
    writeClientAttachment(
      pair[1],
      temporaryId,
      'handshake',
      this.now() + RELAY_HANDSHAKE_MS,
      0,
      true,
    );
    await this.scheduleAlarm();
    return { client: pair[0] };
  }

  /** 处理一帧文本；非法输入只关闭发送方这条连接。 */
  async webSocketMessage(socket: RelaySocket, message: string | ArrayBuffer): Promise<void> {
    try {
      this.ensureRestored();
      const read = readRelayFrame(message);
      if (read.ok) this.dispatch(socket, read.frame);
      else this.forgetSocket(socket, read.closeCode, read.label);
      await this.settle();
    } catch {
      // 转发异常不得冒泡：一条连接的坏帧不应影响同路由的其它子连接。
    }
  }

  /** 连接关闭：主机离开则收尾全部子连接，访问端离开则只回收自己。 */
  async webSocketClose(socket: RelaySocket): Promise<void> {
    try {
      this.ensureRestored(socket);
      this.forgetSocket(socket, RELAY_CLOSE_NORMAL, 'CLOSED');
      await this.settle();
    } catch {
      // 关闭路径同样兜底。
    }
  }

  /** Cloudflare 在异常断开时也会走 close；这里保持同一套收尾逻辑。 */
  async webSocketError(socket: RelaySocket): Promise<void> {
    await this.webSocketClose(socket);
  }

  /**
   * 统一期限清理：注册超时、握手/配对超时与尾部确认。
   *
   * 设计取舍：只为「有期限」的连接排 alarm，已认证且无欠账的连接不参与轮询，
   * 因此稳定连接在休眠后不会被无谓唤醒。
   */
  async alarm(): Promise<void> {
    try {
      this.ensureRestored();
      this.alarmAt = null;
      const now = this.now();
      const host = this.hostSocket;
      if (host) {
        const attachment = decodeAttachment(host.deserializeAttachment());
        if (attachment?.r === 'host' && attachment.g === 0 && attachment.e <= now) {
          this.dropHost(RELAY_CLOSE_POLICY, 'TIMEOUT');
        }
      }
      for (const [childId, socket] of [...this.clients]) {
        const attachment = decodeAttachment(socket.deserializeAttachment());
        if (!attachment || attachment.r !== 'client') {
          this.removeChild(childId, 'WORKER_RESTART', 'evict');
          continue;
        }
        if (attachment.p !== 'authorized' && attachment.e > 0 && attachment.e <= now) {
          this.removeChild(childId, 'TIMEOUT', 'evict');
        }
      }
      await this.settle();
    } catch {
      // alarm 失败由下一次期限重新触发，不在日志里输出细节。
    }
  }

  private dispatch(socket: RelaySocket, frame: RelayFrame): void {
    const role = decodeAttachment(socket.deserializeAttachment());
    if (!role) {
      this.closeSocket(socket, RELAY_CLOSE_STATE_LOST, 'STATE_LOST');
      return;
    }
    if (role.r === 'host') {
      if (this.hostSocket !== socket) {
        this.closeSocket(socket, RELAY_CLOSE_POLICY, 'STALE_HOST');
        return;
      }
      this.dispatchHost(socket, frame);
      return;
    }
    if (this.clients.get(role.id) !== socket) {
      this.closeSocket(socket, RELAY_CLOSE_STATE_LOST, 'STATE_LOST');
      return;
    }
    this.dispatchClient(socket, role, frame);
  }

  private dispatchHost(socket: RelaySocket, frame: RelayFrame): void {
    // 主机首帧必须是注册帧：未注册的连接不得驱动任何转发。
    if (frame.t !== 'register' && this.hostGeneration === 0) {
      this.forgetSocket(socket, RELAY_CLOSE_POLICY, 'UNREGISTERED');
      return;
    }
    switch (frame.t) {
      case 'registered':
        this.forgetSocket(socket, RELAY_CLOSE_POLICY, 'ROLE');
        return;
      case 'register':
        this.onRegister(socket, frame);
        return;
      case 'phase':
        this.onPhase(frame);
        return;
      case 'data':
        this.onHostData(frame);
        return;
      case 'close':
        this.removeChild(frame.childId, frame.reason, 'host-closed');
        return;
      case 'credit':
        this.onHostCredit(frame);
        return;
      case 'ping':
        this.send(socket, { t: 'pong', at: frame.at });
        return;
      case 'pong':
        return;
    }
  }

  private dispatchClient(
    socket: RelaySocket,
    role: RelayClientAttachment,
    frame: RelayFrame,
  ): void {
    if (frame.t === 'ping') {
      this.send(socket, { t: 'pong', at: frame.at });
      return;
    }
    if (frame.t === 'pong') return;
    if (frame.t === 'registered' || frame.t === 'register' || frame.t === 'phase') {
      // 阶段与注册只由主机上报；访问端发了就是角色越界。
      this.forgetSocket(socket, RELAY_CLOSE_POLICY, 'ROLE');
      return;
    }
    const childId = this.bindChild(socket, role, frame.childId);
    if (childId === null) return;
    switch (frame.t) {
      case 'data':
        this.onClientData(socket, childId, frame);
        return;
      case 'close':
        this.removeChild(childId, frame.reason, 'peer-gone');
        return;
      case 'credit':
        this.onClientCredit(childId, frame);
        return;
    }
  }

  /**
   * 绑定访问端声明的子连接标识。
   *
   * 前置约束：访问端在首帧里给出自己生成的 `childId`，Worker 用临时键占位，
   * 这里就地把临时键换成它，避免换键时多占一个握手槽。
   * 失败边界：只在握手阶段允许换键；键已被其它在线连接占用、换键失败或阶段已推进
   * 都视为协议违规，关闭该连接而不是覆盖别人的绑定。
   */
  private bindChild(
    socket: RelaySocket,
    role: RelayClientAttachment,
    childId: string,
  ): string | null {
    if (!role.temporary && role.id === childId) return childId;
    if (
      !role.temporary ||
      role.p !== 'handshake' ||
      this.clients.has(childId) ||
      !renameSlot(this.slots, role.id, childId)
    ) {
      this.forgetSocket(socket, RELAY_CLOSE_POLICY, 'CHILD_ID');
      return null;
    }
    this.clients.delete(role.id);
    this.clients.set(childId, socket);
    writeClientAttachment(socket, childId, role.p, role.e, role.f);
    return childId;
  }

  private onRegister(socket: RelaySocket, frame: RegisterFrame): void {
    if (this.hostGeneration > 0) return;
    const expected = this.env.RELAY_TOKEN ?? '';
    if (expected.length === 0 || !constantTimeEqual(frame.token, expected)) {
      this.closeSocket(socket, RELAY_CLOSE_POLICY, 'BAD_TOKEN');
      if (this.hostSocket === socket) this.hostSocket = null;
      return;
    }
    this.generationSeq += 1;
    this.hostGeneration = this.generationSeq;
    writeHostAttachment(this.hostSocket, this.hostGeneration, 0);
    this.send(socket, { t: 'registered', v: 1 });
  }

  private onPhase(frame: PhaseFrame): void {
    const socket = this.clients.get(frame.childId);
    if (!socket) return;
    if (findSlot(this.slots, frame.childId) === null) return;
    const moved = moveSlot(this.slots, frame.childId, frame.phase);
    if (moved === 'exhausted') {
      this.removeChild(frame.childId, 'SLOT_EXHAUSTED', 'evict');
      return;
    }
    if (moved === 'missing') return;
    writeClientAttachment(
      socket,
      frame.childId,
      frame.phase,
      this.deadlineFor(frame.phase),
      this.inflightFlag(frame.childId),
    );
  }

  private onHostData(frame: DataFrame): void {
    if (frame.d !== 'h') {
      this.dropHost(RELAY_CLOSE_POLICY, 'DIRECTION');
      return;
    }
    const socket = this.clients.get(frame.childId);
    if (!socket) return;
    const verdict = noteSend(this.ledger, frame.childId, 'h', frame.payload.length, this.now());
    if (verdict === 'backpressure') {
      this.removeChild(frame.childId, 'BACKPRESSURE', 'evict');
      return;
    }
    this.send(socket, frame);
    this.syncInflight(frame.childId);
  }

  private onClientData(socket: RelaySocket, childId: string, frame: DataFrame): void {
    if (frame.d !== 'c') {
      this.forgetSocket(socket, RELAY_CLOSE_POLICY, 'DIRECTION');
      return;
    }
    const host = this.hostGeneration > 0 ? this.hostSocket : null;
    if (!host) {
      this.removeChild(childId, 'HOST_GONE', 'evict');
      return;
    }
    const verdict = noteSend(this.ledger, childId, 'c', frame.payload.length, this.now());
    if (verdict === 'backpressure') {
      this.removeChild(childId, 'BACKPRESSURE', 'evict');
      return;
    }
    this.send(host, frame);
    this.syncInflight(childId);
  }

  /** 访问端确认主机方向的数据：释放主机额度并把确认转给主机，绝不回给访问端自己。 */
  private onClientCredit(childId: string, frame: CreditFrame): void {
    applyAck(this.ledger, childId, 'h', frame.bytes, frame.frames);
    this.syncInflight(childId);
    if (this.hostGeneration > 0) this.send(this.hostSocket, frame);
  }

  /** 主机确认访问端方向的数据：释放访问端额度并把确认转给访问端。 */
  private onHostCredit(frame: CreditFrame): void {
    applyAck(this.ledger, frame.childId, 'c', frame.bytes, frame.frames);
    this.syncInflight(frame.childId);
    const socket = this.clients.get(frame.childId);
    if (socket) this.send(socket, frame);
  }

  private removeChild(
    childId: string,
    reason: RelayCloseReason,
    mode: 'evict' | 'host-closed' | 'peer-gone',
  ): void {
    const socket = this.clients.get(childId);
    if (!socket) return;
    if (mode !== 'host-closed' && this.hostGeneration > 0) {
      this.send(this.hostSocket, { t: 'close', childId, reason });
    }
    if (mode !== 'peer-gone') this.send(socket, { t: 'close', childId, reason });
    releaseSlot(this.slots, childId);
    dropLedgerChild(this.ledger, childId);
    this.clients.delete(childId);
    this.closeSocket(socket, RELAY_CLOSE_POLICY, reason);
  }

  private dropHost(code: number, label: string): void {
    const host = this.hostSocket;
    this.hostSocket = null;
    this.hostGeneration = 0;
    for (const childId of slotKeys(this.slots)) {
      this.removeChild(childId, 'HOST_GONE', 'host-closed');
    }
    if (host) this.closeSocket(host, code, label);
  }

  private forgetSocket(socket: RelaySocket, code: number, label: string): void {
    if (this.hostSocket === socket) {
      this.dropHost(code, label);
      return;
    }
    const role = decodeAttachment(socket.deserializeAttachment());
    if (!role || role.r !== 'client') {
      this.closeSocket(socket, code, label);
      return;
    }
    // 关闭回调可能迟于同 ID 的重新注册，只能回收仍由原套接字占用的槽。
    if (this.clients.get(role.id) === socket) this.removeChild(role.id, 'CLIENT_GONE', 'peer-gone');
  }

  /** 代发到期确认：只给发送端，接收端不会收到自己的确认。 */
  private emitAcks(now: number): void {
    for (const grant of collectDueAcks(this.ledger, now, WORKER_ACK_DIRECTIONS)) {
      const socket = this.clients.get(grant.childId);
      if (!socket) continue;
      this.send(socket, {
        t: 'credit',
        childId: grant.childId,
        bytes: grant.bytes,
        frames: grant.frames,
      });
      this.syncInflight(grant.childId);
    }
  }

  private async settle(): Promise<void> {
    this.emitAcks(this.now());
    await this.scheduleAlarm();
  }

  /**
   * 把最近的期限写进 alarm。
   *
   * 设计取舍：内存里缓存上次写入的时刻，只有期限真的变化才写存储——稳定连接上
   * 每帧都写 alarm 会白白消耗 Durable Object 的存储写入。
   */
  private async scheduleAlarm(): Promise<void> {
    const now = this.now();
    let next = Number.POSITIVE_INFINITY;
    const host = this.hostSocket;
    if (host) {
      const attachment = decodeAttachment(host.deserializeAttachment());
      if (attachment?.r === 'host' && attachment.g === 0 && attachment.e > 0) {
        next = Math.min(next, attachment.e);
      }
    }
    for (const socket of this.clients.values()) {
      const attachment = decodeAttachment(socket.deserializeAttachment());
      if (!attachment || attachment.r !== 'client') continue;
      if (attachment.p !== 'authorized' && attachment.e > 0) next = Math.min(next, attachment.e);
    }
    const ackDeadline = nextAckDeadline(this.ledger, WORKER_ACK_DIRECTIONS);
    if (ackDeadline !== null) next = Math.min(next, ackDeadline);
    if (!Number.isFinite(next)) {
      if (this.alarmAt !== null) {
        this.alarmAt = null;
        await this.state.storage.deleteAlarm();
      }
      return;
    }
    if (this.alarmAt === next) return;
    this.alarmAt = next;
    await this.state.storage.setAlarm(next);
  }

  /** 休眠唤醒后按 attachment 重建槽位、期限与角色；带在途标记的子连接直接关闭。 */
  private ensureRestored(closing?: RelaySocket): void {
    if (this.restored) return;
    this.restored = true;
    this.alarmAt = null;
    const now = this.now();
    // 关闭事件本身也可能唤醒实例，此时系统快照里可能已没有这条连接。
    const sockets = this.state.getWebSockets();
    const plan = planRestore(
      sockets.filter((socket) => socket !== closing && socket.readyState === 1),
      now,
      {
        policy: RELAY_CLOSE_POLICY,
        stateLost: RELAY_CLOSE_STATE_LOST,
      },
    );
    const [host] = plan.hosts;
    if (host) {
      this.hostSocket = host.socket;
      this.hostGeneration = this.generationSeq = host.generation;
      if (!host.generation && host.deadline <= now) this.dropHost(RELAY_CLOSE_POLICY, 'TIMEOUT');
    }
    // 先确定保留的连接，再通知主机丢弃的标识，避免误伤同名的有效订阅。
    const discarded = new Set<string>();
    if (closing) {
      const role = decodeAttachment(closing.deserializeAttachment());
      if (role?.r === 'client' && !role.temporary) discarded.add(role.id);
    }
    for (const item of plan.discard) {
      const role = decodeAttachment(item.socket.deserializeAttachment());
      if (role?.r === 'client' && !role.temporary) discarded.add(role.id);
      this.closeSocket(item.socket, item.code, item.label);
    }
    for (const { socket, attachment } of plan.children) {
      if (!this.hostGeneration) {
        this.closeSocket(socket, RELAY_CLOSE_POLICY, 'HOST_GONE');
        continue;
      }
      if (!occupySlot(this.slots, attachment.p, attachment.id)) {
        this.closeSocket(socket, RELAY_CLOSE_POLICY, 'SLOT_EXHAUSTED');
        if (!attachment.temporary) discarded.add(attachment.id);
        continue;
      }
      this.clients.set(attachment.id, socket);
    }
    if (this.hostGeneration)
      for (const childId of discarded) {
        if (!this.clients.has(childId))
          this.send(this.hostSocket, { t: 'close', childId, reason: 'WORKER_RESTART' });
      }
  }

  private syncInflight(childId: string): void {
    const socket = this.clients.get(childId);
    if (!socket) return;
    const attachment = decodeAttachment(socket.deserializeAttachment());
    if (!attachment || attachment.r !== 'client') return;
    const flag = this.inflightFlag(childId);
    if (attachment.f === flag) return;
    writeClientAttachment(socket, childId, attachment.p, attachment.e, flag);
  }

  private inflightFlag(childId: string): 0 | 1 {
    return hasInflight(this.ledger, childId) ? 1 : 0;
  }

  private deadlineFor(phase: RelaySlotPhase): number {
    if (phase === 'handshake') return this.now() + RELAY_HANDSHAKE_MS;
    if (phase === 'pairing') return this.now() + RELAY_PAIRING_MS;
    return 0;
  }

  private send(socket: RelaySocket | null, frame: RelayFrame): void {
    if (!socket) return;
    try {
      socket.send(JSON.stringify(frame));
    } catch {
      // 发送失败说明连接已断，后续由 close 路径回收，这里不重复关闭。
    }
  }

  private closeSocket(socket: RelaySocket | null, code: number, label: string): void {
    if (!socket) return;
    try {
      socket.close(code, label);
    } catch {
      // 已经关闭的连接再次 close 会抛错，忽略即可。
    }
  }

  private pair(): RelaySocketPair {
    const factory = this.deps.createPair;
    return factory ? factory() : new WebSocketPair();
  }

  private newChildId(): string {
    return crypto.randomUUID();
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }
}
