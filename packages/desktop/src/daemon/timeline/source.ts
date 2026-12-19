import type { ViewMessage } from '@kiturone/kapibala-host/view-model';
import type { TimelineItem } from '@kiturone/kapibala-protocol/remote';
import { remoteText } from '../../agent-host/remote/display-text.js';
import type { Slot } from '../../agent-host/session-kernel/types.js';
import type { TimelineAuditLogger } from './audit.js';
import { type CoalescedRecord, type CoalescerInput, TimelineCoalescer } from './coalescer.js';
import type { TimelineSubscriptionHub } from './hub.js';
import { StatefulBlockRedactor } from './redactor.js';
import type { TimelineStore } from './store.js';

/** 宿主持有唯一增量源，订阅寿命与会话一致。窗口切换不重复登记，写盘失败只暂停对应会话。 */
export class TimelineSource {
  private readonly safe = new WeakMap<TimelineItem, TimelineItem>();
  private readonly redactor = new StatefulBlockRedactor();
  private readonly native = new Map<string, Slot>();
  private readonly streams = new Map<string, TimelineCoalescer>();
  private readonly failed = new Set<string>();
  constructor(
    readonly store: TimelineStore,
    readonly hub: TimelineSubscriptionHub,
    private readonly audit: TimelineAuditLogger,
  ) {}

  /** 合并完成后先落盘再广播。故障期间禁止继续发布不连续的水位。 */
  push(event: Omit<CoalescerInput, 'epoch'>): void {
    const { sessionId } = event;
    if (this.failed.has(sessionId)) return;
    this.streamFor(sessionId).push({ ...event, epoch: this.store.headOf(sessionId).epoch });
  }

  private streamFor(sessionId: string): TimelineCoalescer {
    let stream = this.streams.get(sessionId);
    if (!stream) {
      stream = new TimelineCoalescer((records) => {
        this.commit(sessionId, records);
      });
      this.streams.set(sessionId, stream);
    }
    return stream;
  }

  /** 正常流和淘汰后的重建共用同步提交边界，避免读取到尚未脱敏的半份基线。 */
  private commit(sessionId: string, records: readonly CoalescedRecord[], publish = true): void {
    if (this.failed.has(sessionId)) return;
    try {
      const commit = this.store.commit(sessionId, records);
      if (!commit.items.length) return;
      const slot = this.native.get(sessionId);
      for (const item of commit.items) {
        // 仅远端可见的安全投影与本地行同寿命。历史补页复用完成后的投影，不在分页时重复推进脱敏状态。
        const { payload, text, ...base } = item;
        const projected = this.redactor.projectItem({
          ...base,
          ...(text !== undefined && item.kind !== 'tool_call' ? { text } : {}),
        });
        if (projected.text !== undefined) {
          projected.text = remoteText(slot ? slot.redact(projected.text) : projected.text);
        }
        this.safe.set(item, projected);
      }
      this.audit.recordCoalesce(sessionId, commit.epoch, commit.items.length);
      if (publish) this.hub.publishCommit({ sessionId, ...commit });
    } catch {
      this.failed.add(sessionId);
      this.audit.recordResync(sessionId, this.store.headOf(sessionId).epoch, 0, 'storage_failed');
      this.hub.invalidateSession(sessionId, 'session_closed');
    }
  }

  /**
   * 远程安全投影：优先复用提交期生成的有状态脱敏结果；对于重启后从持久化加载或外部会话条目，
   * 现场执行确定性全量脱敏并缓存到 `WeakMap`，既绝不泄露明文又避免误报 `PROJECTION_UNAVAILABLE`。
   */
  readonly project = (item: TimelineItem): TimelineItem => {
    const cached = this.safe.get(item);
    if (cached) return cached;
    const { payload, text, ...base } = item;
    const projected = this.redactor.projectItem({
      ...base,
      ...(text !== undefined && item.kind !== 'tool_call' ? { text } : {}),
    });
    if (projected.text !== undefined) {
      const slot = this.native.get(item.sessionId);
      projected.text = remoteText(slot ? slot.redact(projected.text) : projected.text);
    }
    this.safe.set(item, projected);
    return projected;
  };

  /** 释放外部代理会话对应的 Coalescer 与脱敏状态，防止长时运行内存泄露。 */
  detachExternal(sessionId: string): void {
    if (this.native.has(sessionId)) return;
    this.redactor.clearSession(sessionId);
    this.failed.delete(sessionId);
    const stream = this.streams.get(sessionId);
    this.streams.delete(sessionId);
    void stream?.close();
  }

  /** 在同一同步边界读取初始消息和订阅后续变化。历史重写必须换代，避免把旧分支拼到新分支。 */
  attach(slot: Slot): () => void {
    const { sessionId } = slot.scope;
    this.native.set(sessionId, slot);
    const blocks = new Map<
      string,
      { messageId: string; kind: 'assistant_delta' | 'thinking_delta' }
    >();
    const history = (messages: readonly ViewMessage[], seed = false, rebuild = false) => {
      const inputs: CoalescerInput[] = [];
      const { epoch } = this.store.headOf(sessionId);
      for (const message of messages)
        for (const block of message.blocks) {
          if (block.kind === 'image') continue;
          if (block.state === 'streaming' && block.kind !== 'tool') {
            blocks.set(block.id, {
              messageId: message.id,
              kind: block.kind === 'thinking' ? 'thinking_delta' : 'assistant_delta',
            });
          }
          inputs.push({
            epoch,
            sessionId,
            turnId: message.id,
            messageId: message.id,
            blockId: block.id,
            kind:
              message.role === 'user'
                ? 'user_message'
                : block.kind === 'thinking'
                  ? 'thinking_delta'
                  : block.kind === 'tool'
                    ? 'tool_call'
                    : message.role === 'system'
                      ? 'system_notice'
                      : 'assistant_delta',
            text: slot.redact(block.text),
            terminal: block.state !== 'streaming',
          });
        }
      const stream = this.streamFor(sessionId);
      if (rebuild) {
        const next = epoch + 1;
        if (!inputs.length) this.store.bumpEpoch(sessionId);
        // 重建仅同步写入新基线与安全投影，不先推 delta；由紧随其后的 epoch_changed 驱动客户端 reset 追齐。
        else
          this.commit(
            sessionId,
            inputs.map((input) => stream.normalize({ ...input, epoch: next })),
            false,
          );
        if (this.failed.has(sessionId)) throw new Error('TIMELINE_REBUILD_REQUIRED');
        stream.setEpoch(next);
        this.hub.invalidateSession(sessionId, 'epoch_changed');
      } else if (seed) {
        // 初始装载与历史重写同步落盘基线，避免先暴露 headSeq=0 的空白代际窗口或触发 40 项背压误暂停。
        if (inputs.length) {
          this.commit(
            sessionId,
            inputs.map((input) => stream.normalize(input)),
            false,
          );
        }
        stream.setEpoch(epoch);
      } else for (const input of inputs) stream.push(input);
    };
    // 重开会话以宿主历史为准，不将旧缓存再次追加到相同水位。
    if (this.store.headOf(sessionId).headSeq) this.store.bumpEpoch(sessionId);
    history(slot.handle.snapshot().messages, true);
    const unregister = this.store.registerRebuilder(sessionId, () => {
      this.redactor.clearSession(sessionId);
      history(slot.handle.snapshot().messages, true, true);
    });
    const off = slot.handle.subscribeEvents(({ operationId, change }) => {
      const base = { sessionId, turnId: operationId ?? sessionId };
      switch (change.type) {
        case 'block_stopped': {
          const active = blocks.get(change.blockId);
          if (active)
            this.push({ ...base, ...active, blockId: change.blockId, text: '', terminal: true });
          blocks.delete(change.blockId);
          break;
        }
        case 'append':
          blocks.set(change.blockId, {
            messageId: change.messageId,
            kind: change.kind === 'thinking' ? 'thinking_delta' : 'assistant_delta',
          });
          this.push({
            ...base,
            kind: change.kind === 'thinking' ? 'thinking_delta' : 'assistant_delta',
            messageId: change.messageId,
            blockId: change.blockId,
            text: slot.redact(change.text),
          });
          break;
        case 'tool_changed':
          this.push({
            ...base,
            kind: 'tool_call',
            messageId: change.messageId,
            blockId: change.block.id,
            toolCallId: change.block.tool?.callId,
            text: slot.redact(change.block.text),
            terminal: change.block.state !== 'streaming',
          });
          break;
        case 'message_committed':
          if (change.message.role === 'user' || change.message.role === 'system')
            history([change.message]);
          break;
        case 'operation_settled':
          this.push({ ...base, kind: 'turn_settled', terminal: true });
          break;
        case 'history_replaced':
          try {
            const { epoch } = this.store.bumpEpoch(sessionId);
            this.redactor.clearSession(sessionId);
            blocks.clear();
            this.streams.get(sessionId)?.setEpoch(epoch);
            history(change.messages, true);
            this.hub.invalidateSession(sessionId, 'epoch_changed');
          } catch {
            this.failed.add(sessionId);
            this.hub.invalidateSession(sessionId, 'session_closed');
          }
          break;
      }
    });
    return () => {
      off();
      unregister();
      this.native.delete(sessionId);
      this.redactor.clearSession(sessionId);
      this.failed.delete(sessionId);
      const stream = this.streams.get(sessionId);
      this.streams.delete(sessionId);
      void stream?.close();
      this.hub.invalidateSession(sessionId, 'session_closed');
    };
  }

  /** 仅在宿主完成会话清理后调用，等待最后的合并缓冲写入。 */
  async close(): Promise<void> {
    await Promise.all([...this.streams.values()].map((stream) => stream.close()));
    this.streams.clear();
  }
}
