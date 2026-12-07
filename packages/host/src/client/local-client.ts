import { randomUUID } from 'node:crypto';
import { DEFAULT_LIMITS, PROTOCOL_VERSION, validateSnapshotBody } from '../protocol/index.js';
import type {
  ApprovalChoice,
  ApprovalPrompt,
  ClientResult,
  ClientSnapshot,
  ExternalWireEvent,
  ProtocolLimits,
  ProtocolOffer,
  RequestParams,
  RequestResults,
  SnapshotPage,
  WireEvent,
  WireImageAttachment,
  WireImageMediaType,
  WireMethod,
  WireSnapshot,
} from '../protocol/index.js';
import { RpcPeer } from '../transport/rpc.js';
import type { LocalTransport } from '../transport/types.js';

/** 媒体分片传输的单帧安全上限（512 KiB 字符，留足 JSON 封装余量，严守 1 MiB `maxFrameBytes` 硬限）。 */
const MEDIA_WIRE_CHUNK_CHARS = 512_000;
/** 单张图片完整 Data URL 组装上限（覆盖 10 MiB 二进制的 Base64 与 MIME 前缀，防恶意服务端无限续页）。 */
const MAX_READ_BLOB_DATA_URL_CHARS = 15_000_000;

/** 客户端人工审批入口；缺省取消，不能从模型输出自动推导允许。 */
export interface LocalClientOptions {
  approval?(request: ApprovalPrompt, signal: AbortSignal): Promise<ApprovalChoice>;
}

const limitKeys = Object.keys(DEFAULT_LIMITS) as (keyof ProtocolLimits)[];
/**
 * 服务端可收紧任一预算，但不能放大客户端声明的硬上限；非法字段由结果 Schema 拒绝。
 * 协议版本严格相等、能力必须是客户端声明集合的超集：缺失任一依赖都视为不兼容，
 * 不做降级重连，也不自动放宽预算。
 */
function negotiateLimits(
  result: RequestResults['initialize'],
  offer: ProtocolOffer,
): ProtocolLimits {
  if (
    result.protocolVersion !== PROTOCOL_VERSION ||
    !offer.capabilities.every((value) => result.capabilities.includes(value)) ||
    limitKeys.some((key) => result.limits[key] > DEFAULT_LIMITS[key])
  )
    throw new Error('PROTOCOL_MISMATCH');
  return Object.freeze(
    Object.fromEntries(limitKeys.map((key) => [key, result.limits[key]])) as ProtocolLimits,
  );
}
interface Attaching {
  events: WireEvent[];
  bytes: number;
}
interface Cursor {
  session: string;
  epoch: string;
  instance: string;
  seq: number;
}

/**
 * 显式 Node 客户端；缺号与 attach 失败使整个连接失效，所有会话必须新建连接后重新 attach。
 * 不自动恢复控制权、不重发写请求；协商预算同时驱动传输、RPC、分块与审批。
 */
export class LocalClient {
  private readonly peer: RpcPeer;
  private readonly attaching = new Map<string, Attaching>();
  private readonly approvalControllers = new Map<
    string,
    { controller: AbortController; sessionId: string }
  >();
  private readonly subscribers = new Set<(event: WireEvent) => void>();
  private readonly externalSubscribers = new Set<(event: ExternalWireEvent) => void>();
  private readonly cursors = new Map<string, Cursor>();
  private limits: ProtocolLimits = DEFAULT_LIMITS;
  private snapshotBytes = 0;
  private failure?: Error;

  private constructor(transport: LocalTransport, options: LocalClientOptions) {
    this.peer = new RpcPeer(transport, {
      prefix: 'c',
      request: async (request) => {
        if (request.method !== 'approval/request' || this.failure) throw new Error('UNAUTHORIZED');
        const prompt = request.params;
        if (
          this.approvalControllers.has(prompt.approvalId) ||
          [...this.approvalControllers.values()].filter(
            (entry) => entry.sessionId === prompt.sessionId,
          ).length >= this.limits.maxPendingApprovals
        )
          throw new Error('RESOURCE_LIMIT');
        const controller = new AbortController();
        this.approvalControllers.set(prompt.approvalId, {
          controller,
          sessionId: prompt.sessionId,
        });
        const timeout = Math.max(
          0,
          Math.min(this.limits.approvalTimeoutMs, prompt.expiresAt - Date.now()),
        );
        let timer: ReturnType<typeof setTimeout> | undefined;
        let onAbort: () => void = () => {};
        const cancelled = new Promise<ApprovalChoice>((resolve) => {
          onAbort = () => resolve('cancel');
          controller.signal.addEventListener('abort', onAbort, { once: true });
          timer = setTimeout(() => controller.abort(), timeout);
        });
        try {
          if (timeout === 0) controller.abort();
          const choice = await Promise.race([
            Promise.resolve().then(() =>
              controller.signal.aborted
                ? ('cancel' as const)
                : (options.approval?.(prompt, controller.signal) ?? 'cancel'),
            ),
            cancelled,
          ]);
          return { choice };
        } finally {
          clearTimeout(timer);
          controller.signal.removeEventListener('abort', onAbort);
          this.approvalControllers.delete(prompt.approvalId);
        }
      },
      event: (event) => {
        if (this.failure) return;
        if (event.type === 'approval_closed')
          this.approvalControllers.get(event.payload.approvalId)?.controller.abort();
        const buffer = this.attaching.get(event.sessionId);
        if (buffer) {
          try {
            const bytes = Buffer.byteLength(JSON.stringify(event)) + 1;
            this.reserve(bytes);
            buffer.bytes += bytes;
            buffer.events.push(event);
          } catch (error) {
            this.invalidate(error);
          }
          return;
        }
        const cursor = this.cursors.get(event.sessionId);
        if (!cursor || !this.belongs(event, cursor) || event.seq <= cursor.seq) return;
        if (event.seq !== cursor.seq + 1) {
          this.invalidate(new Error('RESYNC_REQUIRED'));
          return;
        }
        cursor.seq = event.seq;
        this.publish(event);
      },
      externalEvent: (event) => {
        if (this.failure) return;
        for (const subscriber of this.externalSubscribers) {
          try {
            subscriber(event);
          } catch {
            /* 外部会话展示订阅异常不改变协议状态 */
          }
        }
      },
      closed: async () => {
        this.invalidate(new Error('RPC closed'));
      },
    });
  }

  private belongs(event: WireEvent, cursor: Cursor): boolean {
    return (
      event.sessionId === cursor.session &&
      event.streamEpoch === cursor.epoch &&
      event.serverInstanceId === cursor.instance
    );
  }
  private publish(event: WireEvent): void {
    for (const subscriber of this.subscribers) {
      try {
        subscriber(event);
      } catch {
        /* 展示异常不改变协议状态。 */
      }
    }
  }
  private reserve(bytes: number): void {
    if (this.snapshotBytes + bytes > this.limits.maxSnapshotBytes)
      throw new Error('RESOURCE_LIMIT');
    this.snapshotBytes += bytes;
  }
  private invalidate(error: unknown): void {
    this.failure ??= error instanceof Error ? error : new Error('PROTOCOL_MISMATCH');
    for (const entry of this.approvalControllers.values()) entry.controller.abort();
    this.approvalControllers.clear();
    this.attaching.clear();
    this.cursors.clear();
    this.subscribers.clear();
    this.externalSubscribers.clear();
    this.snapshotBytes = 0;
    this.peer?.abort(this.failure);
  }
  private check(signal?: AbortSignal): void {
    if (this.failure) throw this.failure;
    if (signal?.aborted) throw new Error('RPC cancelled');
  }

  /** EOF 或失败时收敛；取消请求的返回不等于会话存储锁释放。 */
  get whenClosed(): Promise<void> {
    return this.peer.done;
  }

  /** 握手失败释放整个连接；成功前不允许业务请求，预算在所有消费点实际生效。 */
  static async connect(
    transport: LocalTransport,
    offer: ProtocolOffer,
    options: LocalClientOptions = {},
  ): Promise<LocalClient> {
    const client = new LocalClient(transport, options);
    try {
      const result = await client.peer.call('initialize', offer);
      client.check();
      client.limits = negotiateLimits(result, offer);
      client.peer.setLimits(client.limits);
      return client;
    } catch (error) {
      await client.close();
      throw error;
    }
  }

  /** 按原请求返回结果；显式 cursor 为原始续块，无 cursor 为完整快照，失败不安装半份状态。 */
  async call<M extends WireMethod, P extends RequestParams[M]>(
    method: M,
    params: P,
    signal?: AbortSignal,
  ): Promise<ClientResult<M, P>> {
    this.check(signal);
    const sessionId = (params as { sessionId?: string }).sessionId;
    const isAttach = method === 'session/attach';
    const assemble =
      isAttach ||
      (method === 'session/snapshot' &&
        (params as RequestParams['session/snapshot']).cursor === undefined);
    let buffer: Attaching | undefined;
    let assemblingBytes = 0;
    if (isAttach) {
      if (this.attaching.has(sessionId!)) throw new Error('SESSION_BUSY');
      buffer = { events: [], bytes: 0 };
      this.attaching.set(sessionId!, buffer);
    }
    try {
      const raw = await this.peer.call(method, params, signal);
      this.check(signal);
      if (!assemble) return raw as ClientResult<M, P>;
      const metadata = raw as WireSnapshot;
      const expectedInstance = (params as { serverInstanceId?: string }).serverInstanceId;
      if (
        metadata.sessionId !== sessionId ||
        (expectedInstance !== undefined && metadata.serverInstanceId !== expectedInstance)
      )
        throw new Error('RESYNC_REQUIRED');
      let encoded = '';
      let highSurrogate = false;
      const append = (chunk: string) => {
        const first = chunk.charCodeAt(0);
        const bytes =
          Buffer.byteLength(chunk) - (highSurrogate && first >= 0xdc00 && first <= 0xdfff ? 2 : 0);
        this.reserve(bytes);
        assemblingBytes += bytes;
        encoded += chunk;
        if (chunk.length) {
          const last = chunk.charCodeAt(chunk.length - 1);
          highSurrogate = last >= 0xd800 && last <= 0xdbff;
        }
      };
      append(metadata.chunk);
      let cursor = metadata.cursor;
      const seen = new Set<string>();
      while (cursor !== null) {
        if (seen.has(cursor)) throw new Error('RESYNC_REQUIRED');
        seen.add(cursor);
        const page: SnapshotPage = await this.peer.call(
          'session/snapshot',
          { sessionId: sessionId!, cursor },
          signal,
        );
        this.check(signal);
        append(page.chunk);
        cursor = page.cursor;
      }
      const body: unknown = JSON.parse(encoded);
      if (
        !validateSnapshotBody(body) ||
        !body.live.every(
          (event) =>
            event.sessionId === metadata.sessionId &&
            event.streamEpoch === metadata.streamEpoch &&
            event.serverInstanceId === metadata.serverInstanceId,
        )
      )
        throw new Error('Invalid snapshot data');
      const flow: Cursor = {
        session: metadata.sessionId,
        epoch: metadata.streamEpoch,
        instance: metadata.serverInstanceId,
        seq: metadata.seq,
      };
      const replay: WireEvent[] = [];
      if (buffer) {
        for (const event of buffer.events) {
          if (!this.belongs(event, flow) || event.seq <= flow.seq) continue;
          if (event.seq !== flow.seq + 1) throw new Error('RESYNC_REQUIRED');
          flow.seq = event.seq;
          replay.push(event);
        }
      }
      this.check(signal);
      const result: ClientSnapshot = { ...metadata, ...body, chunk: '', cursor: null };
      if (isAttach) {
        this.cursors.set(sessionId!, flow);
        this.attaching.delete(sessionId!);
      }
      // 验证完成后在一个同步段发布；任何缺口都在此前失败，不产生部分回放。
      for (const event of replay) this.publish(event);
      return result as ClientResult<M, P>;
    } catch (error) {
      if (assemble) {
        this.invalidate(error);
        await this.peer.close();
      }
      throw error;
    } finally {
      if (buffer) this.attaching.delete(sessionId!);
      this.snapshotBytes = Math.max(0, this.snapshotBytes - assemblingBytes - (buffer?.bytes ?? 0));
    }
  }

  /** 订阅仅接收已经校验的事件；返回幂等解绑函数，不自动重连。 */
  subscribe(listener: (event: WireEvent) => void): () => void {
    this.subscribers.add(listener);
    return () => {
      this.subscribers.delete(listener);
    };
  }

  /** 订阅外部代理会话事件流（需握手时声明 `'external-session'` 且调用 `external/attach`）。 */
  subscribeExternal(listener: (event: ExternalWireEvent) => void): () => void {
    this.externalSubscribers.add(listener);
    return () => {
      this.externalSubscribers.delete(listener);
    };
  }

  /** 按多维过滤条件倒序查询宿主运行与审计日志（需握手时声明 `'logs'` 能力）。 */
  queryLogs(
    filter: RequestParams['logs/query'] = {},
    signal?: AbortSignal,
  ): Promise<RequestResults['logs/query']> {
    return this.call('logs/query', filter, signal);
  }

  /** 获取宿主日志与审计磁盘占用及今日告警/错误计数（需握手时声明 `'logs'` 能力）。 */
  getLogStats(signal?: AbortSignal): Promise<RequestResults['logs/stats']> {
    return this.call('logs/stats', {}, signal);
  }

  /** 按需查询本地已连接会话或外部代理会话的 8 维上下文构成与编队账本（需握手时声明 `'context-inspect'` 能力）。 */
  inspectContext(
    params: RequestParams['context/inspect'],
    signal?: AbortSignal,
  ): Promise<RequestResults['context/inspect']> {
    return this.call('context/inspect', params, signal);
  }

  /** 提交结构化澄清提问的答案或跳过指令（需握手时声明 `'question'` 能力且持有当前控制权）。 */
  answerQuestion(
    params: RequestParams['run/answerQuestion'],
    signal?: AbortSignal,
  ): Promise<RequestResults['run/answerQuestion']> {
    return this.call('run/answerQuestion', params, signal);
  }

  /**
   * 暂存图片 Base64 到宿主内容寻址 Blob 库（需握手时声明 `'multimodal'` 能力）。
   * 小于等于 `512 KiB` 字符时单次直传；超限时自动按 `512 KiB` 分片并在末尾块返回完整 `WireImageAttachment`，
   * 确保在默认 `1 MiB` `maxFrameBytes` 下可无损上传最高 `10 MiB` 栅格图片。
   */
  async stageBlob(
    params: { base64: string; name?: string; sourcePath?: string },
    signal?: AbortSignal,
  ): Promise<WireImageAttachment> {
    if (params.base64.length <= MEDIA_WIRE_CHUNK_CHARS) {
      const result = await this.call(
        'media/stageBlob',
        {
          base64: params.base64,
          ...(params.name !== undefined ? { name: params.name } : {}),
          ...(params.sourcePath !== undefined ? { sourcePath: params.sourcePath } : {}),
        },
        signal,
      );
      if ('staged' in result) throw new Error('PROTOCOL_MISMATCH');
      return result;
    }
    const uploadId = randomUUID();
    const totalChunks = Math.ceil(params.base64.length / MEDIA_WIRE_CHUNK_CHARS);
    for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex += 1) {
      const start = chunkIndex * MEDIA_WIRE_CHUNK_CHARS;
      const chunk = params.base64.slice(start, start + MEDIA_WIRE_CHUNK_CHARS);
      const result = await this.call(
        'media/stageBlob',
        {
          base64: chunk,
          uploadId,
          chunkIndex,
          totalChunks,
          ...(chunkIndex === 0 && params.name !== undefined ? { name: params.name } : {}),
          ...(chunkIndex === 0 && params.sourcePath !== undefined
            ? { sourcePath: params.sourcePath }
            : {}),
        },
        signal,
      );
      if (chunkIndex === totalChunks - 1) {
        if ('staged' in result) throw new Error('PROTOCOL_MISMATCH');
        return result;
      }
      if (!('staged' in result) || result.uploadId !== uploadId) {
        throw new Error('PROTOCOL_MISMATCH');
      }
    }
    throw new Error('PROTOCOL_MISMATCH');
  }

  /**
   * 按内容寻址哈希读取图片 `data:<mime>;base64,...` 预览串（需握手时声明 `'multimodal'` 能力）。
   * 自动按 `512 KiB` 游标分片拉取并重组，兼容高达 `10 MiB` 图片而无需放大 `maxFrameBytes`。
   */
  async readBlob(
    params: { blobSha256: string; mediaType: WireImageMediaType },
    signal?: AbortSignal,
  ): Promise<string | null> {
    const first = await this.call(
      'media/readBlob',
      {
        blobSha256: params.blobSha256,
        mediaType: params.mediaType,
        offset: 0,
        limit: MEDIA_WIRE_CHUNK_CHARS,
      },
      signal,
    );
    if (first.dataUrl === null) return null;
    if (first.totalLength !== undefined && first.totalLength > MAX_READ_BLOB_DATA_URL_CHARS) {
      throw new Error('RESOURCE_LIMIT');
    }
    const parts = [first.dataUrl];
    let assembledChars = first.dataUrl.length;
    let nextOffset = first.nextOffset ?? null;
    while (nextOffset !== null) {
      if (nextOffset < assembledChars || nextOffset > MAX_READ_BLOB_DATA_URL_CHARS) {
        throw new Error('PROTOCOL_MISMATCH');
      }
      const page = await this.call(
        'media/readBlob',
        {
          blobSha256: params.blobSha256,
          mediaType: params.mediaType,
          offset: nextOffset,
          limit: MEDIA_WIRE_CHUNK_CHARS,
        },
        signal,
      );
      if (page.dataUrl === null) return null;
      assembledChars += page.dataUrl.length;
      if (assembledChars > MAX_READ_BLOB_DATA_URL_CHARS) {
        throw new Error('RESOURCE_LIMIT');
      }
      parts.push(page.dataUrl);
      const advanced = page.nextOffset ?? null;
      if (advanced !== null && advanced <= nextOffset) {
        throw new Error('PROTOCOL_MISMATCH');
      }
      nextOffset = advanced;
    }
    return parts.join('');
  }

  /** 查询当前全局、项目与会话三级权限规则快照（需握手时声明 `'permission-rules'` 能力）。 */
  listPermissions(
    params: RequestParams['permissions/list'] = {},
    signal?: AbortSignal,
  ): Promise<RequestResults['permissions/list']> {
    return this.call('permissions/list', params, signal);
  }

  /** 新增或覆盖权限规则（需握手时声明 `'permission-rules'` 能力；带 `sessionId` 时须持有控制权）。 */
  upsertPermission(
    params: RequestParams['permissions/upsert'],
    signal?: AbortSignal,
  ): Promise<RequestResults['permissions/upsert']> {
    return this.call('permissions/upsert', params, signal);
  }

  /** 按 ID 移除权限规则（需握手时声明 `'permission-rules'` 能力；带 `sessionId` 时须持有控制权）。 */
  removePermission(
    params: RequestParams['permissions/remove'],
    signal?: AbortSignal,
  ): Promise<RequestResults['permissions/remove']> {
    return this.call('permissions/remove', params, signal);
  }

  /** 显式批准项目 `.kapibala/permissions.json` 当前 SHA-256 摘要（需握手时声明 `'permission-rules'` 能力）。 */
  approveProjectPermissions(
    params: RequestParams['permissions/approveProject'],
    signal?: AbortSignal,
  ): Promise<RequestResults['permissions/approveProject']> {
    return this.call('permissions/approveProject', params, signal);
  }

  /** 查询全局与项目声明式生命周期钩子快照（需握手时声明 `'hooks'` 能力）。 */
  listHooks(
    params: RequestParams['hooks/list'] = {},
    signal?: AbortSignal,
  ): Promise<RequestResults['hooks/list']> {
    return this.call('hooks/list', params, signal);
  }

  /** 启停指定声明式生命周期钩子（需握手时声明 `'hooks'` 能力；带 `sessionId` 时须持有控制权）。 */
  toggleHook(
    params: RequestParams['hooks/toggle'],
    signal?: AbortSignal,
  ): Promise<RequestResults['hooks/toggle']> {
    return this.call('hooks/toggle', params, signal);
  }

  /** 显式批准项目 `.kapibala/hooks.json` 当前 SHA-256 摘要（需握手时声明 `'hooks'` 能力）。 */
  approveProjectHooks(
    params: RequestParams['hooks/approveProject'],
    signal?: AbortSignal,
  ): Promise<RequestResults['hooks/approveProject']> {
    return this.call('hooks/approveProject', params, signal);
  }

  /** 查询四层声明式插件包目录快照（需握手时声明 `'plugins'` 能力）。 */
  listPlugins(
    params: RequestParams['plugins/list'] = {},
    signal?: AbortSignal,
  ): Promise<RequestResults['plugins/list']> {
    return this.call('plugins/list', params, signal);
  }

  /** 启停指定声明式插件包（需握手时声明 `'plugins'` 能力）。 */
  togglePlugin(
    params: RequestParams['plugins/toggle'],
    signal?: AbortSignal,
  ): Promise<RequestResults['plugins/toggle']> {
    return this.call('plugins/toggle', params, signal);
  }

  /** 逐插件批准项目级声明式插件 SHA-256 摘要（需握手时声明 `'plugins'` 能力）。 */
  approveProjectPlugin(
    params: RequestParams['plugins/approveProject'],
    signal?: AbortSignal,
  ): Promise<RequestResults['plugins/approveProject']> {
    return this.call('plugins/approveProject', params, signal);
  }

  /** 查询声明式自定义代理目录快照（需握手时声明 `'custom-agents'` 能力）。 */
  listAgents(
    params: RequestParams['agents/list'] = {},
    signal?: AbortSignal,
  ): Promise<RequestResults['agents/list']> {
    return this.call('agents/list', params, signal);
  }

  /** 查看单个自定义代理元数据与受控正文预览。 */
  inspectAgent(
    params: RequestParams['agents/inspect'],
    signal?: AbortSignal,
  ): Promise<RequestResults['agents/inspect']> {
    return this.call('agents/inspect', params, signal);
  }

  /** 预览跨生态代理导入候选；来源只以摘要标识。 */
  scanAgentImports(
    params: RequestParams['agents/importScan'],
    signal?: AbortSignal,
  ): Promise<RequestResults['agents/importScan']> {
    return this.call('agents/importScan', params, signal);
  }

  /** 执行跨生态代理导入；一次写入自有 `.kapibala/agents`。 */
  importAgents(
    params: RequestParams['agents/importRun'],
    signal?: AbortSignal,
  ): Promise<RequestResults['agents/importRun']> {
    return this.call('agents/importRun', params, signal);
  }

  /** 读取项目持久记忆主索引与文件清单；正文已按展示上限裁剪。 */
  memoryState(
    params: RequestParams['memory/state'],
    signal?: AbortSignal,
  ): Promise<RequestResults['memory/state']> {
    return this.call('memory/state', params, signal);
  }

  /** 写入或删除项目记忆文件；明显凭证由宿主拒绝。 */
  memoryWrite(
    params: RequestParams['memory/write'],
    signal?: AbortSignal,
  ): Promise<RequestResults['memory/write']> {
    return this.call('memory/write', params, signal);
  }

  /** 读取最近 N 天全局洞察快照。 */
  insightsSnapshot(
    params: RequestParams['insights/snapshot'],
    signal?: AbortSignal,
  ): Promise<RequestResults['insights/snapshot']> {
    return this.call('insights/snapshot', params, signal);
  }

  /** 从会话 JSONL 重建洞察派生缓存。 */
  rebuildInsights(
    params: RequestParams['insights/rebuild'],
    signal?: AbortSignal,
  ): Promise<RequestResults['insights/rebuild']> {
    return this.call('insights/rebuild', params, signal);
  }

  /** 读取语言服务器注册表、批准与熔断状态。 */
  lspStatus(
    params: RequestParams['lsp/status'],
    signal?: AbortSignal,
  ): Promise<RequestResults['lsp/status']> {
    return this.call('lsp/status', params, signal);
  }

  /** 批准指定语言的启动摘要。 */
  lspApprove(
    params: RequestParams['lsp/approve'],
    signal?: AbortSignal,
  ): Promise<RequestResults['lsp/approve']> {
    return this.call('lsp/approve', params, signal);
  }

  /** 撤销指定语言的启动摘要。 */
  lspRevoke(
    params: RequestParams['lsp/revoke'],
    signal?: AbortSignal,
  ): Promise<RequestResults['lsp/revoke']> {
    return this.call('lsp/revoke', params, signal);
  }

  /** 关闭所有请求、审批回调与临时快照；底层读取回调通过 abort 发起关闭，避免等待自身。 */
  async close(): Promise<void> {
    this.invalidate(new Error('RPC closed'));
    await this.peer.close();
  }
}
