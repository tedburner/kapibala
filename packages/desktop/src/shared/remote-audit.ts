/** 仅主进程远程服务的安全事件走审计分片，窗口生命周期仍保留在普通日志中。 */
export function isRemoteAudit(event: string): boolean {
  return event.startsWith('remote.') && !event.startsWith('remote.window_');
}
