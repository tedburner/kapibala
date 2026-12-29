import { type RemoteSwarmProgress, RemoteSwarmResult } from '@kiturone/kapibala-protocol/remote';

/** 只观察已附着的原生会话。旧主机未声明能力时不发起请求，换连接后由调用方重建订阅。 */
export function observeRemoteSwarm(
  request: (
    method: 'remote.capabilities' | 'swarm.status',
    params: Record<string, string>,
  ) => Promise<unknown>,
  subscriptionId: string,
  update: (run: RemoteSwarmProgress) => void,
) {
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let prior: RemoteSwarmProgress = null;
  let probeRetries = 0;
  const maxProbeRetries = 4;
  const read = async () => {
    if (closed) return;
    try {
      const { run } = RemoteSwarmResult.parse(await request('swarm.status', { subscriptionId }));
      if (closed) return;
      if (
        run !== prior &&
        (!run || !prior || prior.id !== run.id || run.revision > prior.revision)
      ) {
        prior = run;
        update(run);
      }
    } catch {
      if (closed) return;
      prior = null;
      update(null);
    }
    if (!closed) timer = setTimeout(read, prior?.status === 'running' ? 2000 : 8000);
  };
  const probe = () => {
    if (closed) return;
    void request('remote.capabilities', {})
      .then((raw) => {
        if (closed) return;
        const caps = raw as { features?: unknown };
        if (Array.isArray(caps?.features) && caps.features.includes('swarm_read')) {
          return read();
        }
      })
      .catch(() => {
        if (closed) return;
        prior = null;
        update(null);
        if (probeRetries < maxProbeRetries) {
          const delay = 2000 * 2 ** probeRetries++;
          timer = setTimeout(probe, delay);
        }
      });
  };
  probe();
  return () => {
    closed = true;
    clearTimeout(timer);
  };
}

/** 进度只对应宿主报告的交付数量，待验收不等同于测试通过。 */
export function remoteSwarmLabel(run: NonNullable<RemoteSwarmProgress>, en = false) {
  const status = {
    preview: ['待确认', 'Preview'],
    paused: ['已暂停', 'Paused'],
    pausing: ['正在暂停', 'Pausing'],
    running: ['执行中', 'Running'],
    needs_user: ['需要处理', 'Needs attention'],
    cancelled: ['已停止', 'Stopped'],
    ready_for_review: ['待验收', 'Ready for review'],
  };
  return `${en ? 'Swarm' : '蜂群'} · ${status[run.status][en ? 1 : 0]} · ${run.done}/${run.total}`;
}
