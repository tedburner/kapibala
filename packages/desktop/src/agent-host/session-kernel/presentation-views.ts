import { randomUUID } from 'node:crypto';
import type { PresentationEvent } from '@kiturone/kapibala-host/view-model';
import { LIMITS, type Notification, type Params, encodedBytes } from '../../shared/contracts.js';
import { snapshotChunks } from '../../shared/snapshots.js';
import type { Lane } from '../../shared/transport.js';
import type { Slot, View } from './types.js';

/** 展示视图回读内核存活状态的窄接口；失联后不再向任何订阅投递。 */
export interface PresentationViewsKernel {
  readonly dead: boolean;
}

/**
 * 本地渲染层的展示订阅：快照分发、增量发布与订阅失效。
 * 前置约束：一个 Slot 同时只有一个本地视图；快照水位与订阅在同一段同步边界内捕获。
 * 失败边界：单帧超限、缓冲溢出或通知投递失败只让这一个订阅失效，不影响会话本身与其它订阅者。
 * 设计取舍：失效后不复用旧订阅身份，页面必须换新订阅重取快照，避免迟到分块覆盖新快照。
 */
export class PresentationViews {
  constructor(
    private readonly kernel: PresentationViewsKernel,
    private readonly notify: (event: Notification, lane?: Lane) => Promise<void>,
  ) {}

  /**
   * 为槽位建立新的本地视图订阅。
   * 前置约束：调用方已完成槽位归属校验；已有视图先被解除。
   * 失败边界：快照分片过大或投递失败使该视图失效并广播原因。
   */
  subscribe(slot: Slot, subscriptionId: string): void {
    slot.view?.unsubscribe();
    const view: View = {
      id: subscriptionId,
      unsubscribe: () => {},
      snapshotId: randomUUID(),
      sequence: 0,
      posted: false,
      valid: true,
      installed: false,
      buffer: [],
      bytes: 0,
    };
    slot.view = view;
    slot.inspectionStream?.subscribe(subscriptionId);
    view.unsubscribe = slot.handle.subscribeEvents((event) => {
      if (slot.view !== view || !view.valid) return;
      if (!view.installed) {
        const bytes = encodedBytes(event);
        if (view.bytes + bytes > LIMITS.dataWindow) {
          this.invalidate(slot, view, 'OUTPUT_CONGESTED');
          return;
        }
        view.buffer.push(event);
        view.bytes += bytes;
      } else this.publish(slot, view, event);
    });
    const state = slot.handle.snapshot();
    view.sequence = state.sequence;
    // 订阅与快照捕获同处同步边界；只缓存水位之后的增量，不从合并通知反推 delta。
    void (async () => {
      try {
        const chunks = [
          ...snapshotChunks({ ...slot.scope, subscriptionId: view.id }, view.snapshotId, state),
        ];
        for (const chunk of chunks) {
          if (slot.view !== view || !view.valid || this.kernel.dead) return;
          if (chunk.index === chunk.count - 1) view.posted = true;
          await this.notify({ ...chunk, subscriptionId: view.id }, 'data');
        }
      } catch (error) {
        this.invalidate(
          slot,
          view,
          error instanceof Error && error.message === 'SNAPSHOT_TOO_LARGE'
            ? 'SNAPSHOT_TOO_LARGE'
            : 'OUTPUT_CONGESTED',
        );
      }
    })();
  }

  /**
   * 页面确认快照已安装；随后把安装前缓存的增量按序放出。
   * 前置约束：订阅 ID、快照 ID 与水位必须与当前视图完全一致，否则抛 PRESENTATION_STALE。
   */
  install(slot: Slot, p: Params<'presentation.installed'>): void {
    const view = slot.view;
    if (
      !view ||
      p.subscriptionId !== view.id ||
      p.snapshotId !== view.snapshotId ||
      p.sequence !== view.sequence ||
      !view.posted ||
      !view.valid
    )
      throw new Error('PRESENTATION_STALE');
    view.installed = true;
    const buffered = view.buffer.splice(0);
    view.bytes = 0;
    for (const event of buffered) this.publish(slot, view, event);
  }

  /** 页面主动解除订阅；只对当前视图生效，迟到的解除请求不影响新视图。 */
  unsubscribe(slot: Slot, subscriptionId: string): void {
    if (slot.view?.id === subscriptionId) {
      slot.view.unsubscribe();
      slot.view = undefined;
      slot.inspectionStream?.unsubscribe(subscriptionId);
    }
  }

  /** 向已安装的视图发布一条增量；水位回退或重复的事件直接丢弃。 */
  publish(slot: Slot, view: View, event: PresentationEvent): void {
    if (slot.view !== view || !view.valid || event.sequence <= view.sequence) return;
    const notification: Notification = {
      type: 'presentation.event',
      ...slot.scope,
      subscriptionId: view.id,
      // 外层 `RpcEndpoint.sendEvent()` 已统一校验 `NOTIFICATION`（含 `PresentationEventSchema`），此处不重复 parse。
      event: event as Extract<Notification, { type: 'presentation.event' }>['event'],
    };
    if (encodedBytes(notification) > LIMITS.frame - 1024) {
      this.invalidate(slot, view, 'PRESENTATION_STALE');
      // 超大提交要求页面显式换订阅重同步；不复用旧身份，避免迟到分块覆盖新快照。
      return;
    }
    void this.notify(notification, 'data').catch(() =>
      this.invalidate(slot, view, 'OUTPUT_CONGESTED'),
    );
  }

  /** 使一个视图失效并通知页面；重复失效或对已被替换的视图调用均为空操作。 */
  invalidate(slot: Slot, view: View, reason: string): void {
    if (slot.view !== view || !view.valid) return;
    view.valid = false;
    view.installed = false;
    view.buffer = [];
    view.bytes = 0;
    view.unsubscribe();
    if (!this.kernel.dead)
      void this.notify(
        {
          type: 'presentation.invalidated',
          ...slot.scope,
          subscriptionId: view.id,
          reason,
        },
        'control',
      ).catch(() => {});
  }
}
