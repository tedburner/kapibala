import type { RemoteTeamSummary } from '@kiturone/kapibala-protocol/remote';

/**
 * 跨端 Team 只读与增量状态存储（与会话时间线解耦）：
 * - 拒绝乱序/过期快照覆盖最新基线；
 * - 发生断档时暂停增量合并直至权威快照重新校准，撤权时彻底清空缓存。
 */
export class TeamsStore {
  private teams = new Map<string, RemoteTeamSummary>();
  private lastEventSeq = 0;
  private highestObservedSeq = 0;
  private resyncTargetSeq = 0;
  private snapshotSeq = -1;
  private resyncPending = false;
  private revisions = new Map<string, number>();

  /** 用权威快照整体替换可见团队列表；过期或不足以覆盖断档目标的快照直接忽略。 */
  applySnapshot(items: readonly RemoteTeamSummary[], eventSeq = 0): boolean {
    const minRequired = Math.max(this.snapshotSeq, this.highestObservedSeq, this.resyncTargetSeq);
    if (eventSeq < minRequired) return false;
    this.teams.clear();
    this.revisions.clear();
    for (const item of items) {
      this.teams.set(item.teamId, item);
    }
    this.snapshotSeq = eventSeq;
    if (eventSeq > this.lastEventSeq) this.lastEventSeq = eventSeq;
    if (eventSeq > this.highestObservedSeq) this.highestObservedSeq = eventSeq;
    this.resyncTargetSeq = 0;
    this.resyncPending = false;
    return true;
  }

  /** 应用单个团队摘要更新（断档待恢复或过期 stateRevision 一律忽略）。 */
  applySummary(item: RemoteTeamSummary, stateRevision?: number): boolean {
    if (this.resyncPending) return false;
    if (stateRevision !== undefined) {
      const prev = this.revisions.get(item.teamId) ?? -1;
      if (stateRevision <= prev) return false;
      this.revisions.set(item.teamId, stateRevision);
    }
    this.teams.set(item.teamId, item);
    return true;
  }

  /** 检测增量事件是否出现序号断档；断档后置位 resyncPending，停止增量合并直至覆盖断档目标的新快照到达。 */
  observeEventSeq(eventSeq: number): {
    readonly ignored: boolean;
    readonly resyncRequired: boolean;
  } {
    if (eventSeq > this.highestObservedSeq) this.highestObservedSeq = eventSeq;
    if (eventSeq <= this.lastEventSeq) return { ignored: true, resyncRequired: false };
    const gap = this.lastEventSeq > 0 && eventSeq > this.lastEventSeq + 1;
    if (gap) {
      this.resyncPending = true;
      if (eventSeq > this.resyncTargetSeq) this.resyncTargetSeq = eventSeq;
      return { ignored: false, resyncRequired: true };
    }
    this.lastEventSeq = eventSeq;
    return { ignored: false, resyncRequired: false };
  }

  /** 撤权或断开连接时立即清空本地缓存与基线，防止残留未授权数据。 */
  clear(): void {
    this.teams.clear();
    this.revisions.clear();
    this.lastEventSeq = 0;
    this.highestObservedSeq = 0;
    this.resyncTargetSeq = 0;
    this.snapshotSeq = -1;
    this.resyncPending = false;
  }

  list(): RemoteTeamSummary[] {
    return [...this.teams.values()];
  }

  get(teamId: string): RemoteTeamSummary | undefined {
    return this.teams.get(teamId);
  }
}
