import type { EventLogger, LogField } from '@kiturone/kapibala';

/**
 * Local Daemon 脱敏审计写入器：只允许固定事件名与标量字段，严禁记录裸路径、正文或密钥材料。
 */
export class DaemonAuditLogger {
  constructor(private readonly logger?: EventLogger) {}

  recordLifecycle(status: 'started' | 'stopping' | 'stopped', instanceId: string): void {
    void this.logger
      ?.recordAudit({
        level: 'info',
        domain: 'desktop.host',
        process: 'daemon',
        sessionId: 'daemon',
        event: 'daemon.lifecycle',
        fields: { status, instanceId },
      })
      .catch(() => {});
  }

  recordWsAuth(fields: Readonly<Record<string, LogField>>): void {
    void this.logger
      ?.recordAudit({
        level: fields.ok === true ? 'info' : 'warn',
        domain: 'desktop.host',
        process: 'daemon',
        sessionId: 'daemon',
        event: 'daemon.ws_auth',
        fields: { ...fields },
      })
      .catch(() => {});
  }

  recordRouteSwitch(fields: Readonly<Record<string, LogField>>): void {
    void this.logger
      ?.recordAudit({
        level: 'info',
        domain: 'desktop.host',
        process: 'daemon',
        sessionId: 'daemon',
        event: 'remote.route_switch',
        fields: { ...fields },
      })
      .catch(() => {});
  }

  recordSecurityAbort(fields: Readonly<Record<string, LogField>>): void {
    void this.logger
      ?.recordAudit({
        level: 'warn',
        domain: 'desktop.host',
        process: 'daemon',
        sessionId: 'daemon',
        event: 'remote.security_abort',
        fields: { ...fields },
      })
      .catch(() => {});
  }
}
