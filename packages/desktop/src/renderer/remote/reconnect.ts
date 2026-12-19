import { computeBackoffMs } from '@kiturone/kapibala-client';

/** 每个窗口只允许一项重连任务，连接稳定三十秒后再重置退避，复用共享客户端带抖动退避算法。 */
export function reconnectBackoff() {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let count = 0;
  let connectedAt = 0;
  function cancel() {
    clearTimeout(timer);
    timer = undefined;
  }
  return {
    cancel,
    connected() {
      cancel();
      connectedAt = Date.now();
    },
    schedule(reconnect: () => void) {
      if (timer !== undefined) return;
      if (connectedAt && Date.now() - connectedAt > 30_000) count = 0;
      connectedAt = 0;
      timer = setTimeout(
        () => {
          timer = undefined;
          reconnect();
        },
        computeBackoffMs('remote', count++),
      );
    },
  };
}
