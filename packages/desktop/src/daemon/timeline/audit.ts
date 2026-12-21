import type { EventLogger } from '@kiturone/kapibala';

/**
 * Timeline 子系统审计写入器：记录合并批量提交与背压恢复水位，不包含正文或敏感字段。
 */
export class TimelineAuditLogger {
  constructor(private readonly logger?: EventLogger) {}

  /** 高频 60ms 合并提交记入 `operation` 通道 `debug` 级，绝不走强制 `fsync` 的永久 `audit` 通道。 */
  recordCoalesce(sessionId: string, epoch: number, batchSize: number): void {
    void this.logger
      ?.record({
        level: 'debug',
        domain: 'desktop.host',
        process: 'daemon',
        sessionId,
        event: 'timeline.coalesce',
        fields: { epoch, batchSize },
      })
      .catch(() => {});
  }

  recordResync(sessionId: string, epoch: number, latestSeq: number, reason: string): void {
    void this.logger
      ?.recordAudit({
        level: 'warn',
        domain: 'desktop.host',
        process: 'daemon',
        sessionId,
        event: 'timeline.resync',
        fields: { epoch, latestSeq, reason },
      })
      .catch(() => {});
  }
}
