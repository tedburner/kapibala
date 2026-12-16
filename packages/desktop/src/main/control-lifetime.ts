/** 控制连接管理本期异步回复与通知撤销；调用方每次等待 Host 前都需经过同一期实例。 */
export class ControlLifetime {
  private active = true;
  constructor(
    private readonly current: () => boolean,
    private readonly resetNotices: () => void,
  ) {}
  /** 回复仅能由发起它的 Renderer 和 Host 继续消费；断连不得提交本地状态或后续操作。 */
  async wait<T>(operation: () => Promise<T>, resourceCurrent: () => boolean): Promise<T> {
    this.assertCurrent(resourceCurrent);
    const result = await operation();
    this.assertCurrent(resourceCurrent);
    return result;
  }
  /** 连接关闭入口同步撤销本期通知，独立于稍后才能完成的 Host 清理。 */
  detach(): void {
    this.active = false;
    this.resetNotices();
  }
  private assertCurrent(resourceCurrent: () => boolean): void {
    if (!this.active || !this.current() || !resourceCurrent()) throw new Error('HOST_UNAVAILABLE');
  }
}

/**
 * 判断主进程 ↔ 渲染层控制通道异常关闭后是否应自动重连仍存活的 Host：
 * 主动关闭（`PEER_CLOSED` / `CONTROL_CLOSED`）、渲染层导航或崩溃后由页面自行重连
 * （`RENDERER_NAVIGATED` / `RENDERER_GONE`）、退出中或处于故障阻断态时一律不自动重连，
 * 避免主进程主动 reload 与页面刷新并发导致导航被取消。
 */
export function shouldAutoReconnectControl(
  reason: string,
  quitting: boolean,
  blocked: boolean,
  hostAlive: boolean,
): boolean {
  return (
    !quitting &&
    !blocked &&
    hostAlive &&
    !['PEER_CLOSED', 'CONTROL_CLOSED', 'RENDERER_NAVIGATED', 'RENDERER_GONE'].includes(reason)
  );
}

/** 返回重连失败原生弹窗的双语标题与正文。 */
export function reconnectErrorCopy(locale: 'zh-CN' | 'en'): readonly [string, string] {
  return locale === 'en'
    ? [
        'Unable to Reconnect',
        'Check the previous Agent Host and any remaining tool processes, then try reconnecting again.',
      ]
    : ['无法重新连接', '请核查旧 Agent Host 和可能残留的工具进程，再尝试重新连接。'];
}
