import { computeBackoffMs } from '@kiturone/kapibala-client';

/**
 * 每个窗口只允许一项重连任务，连接稳定三十秒后再重置退避，卸载和手动重试时必须取消。
 *
 * 前置约束：`random` 只用于注入确定性抖动源（单测），生产环境沿用 `Math.random`。
 * 设计取舍：复用共享客户端的远程线路退避（1s 起步、30s 封顶、±20% 抖动），与 `ClientRuntime`
 *   及移动端保持同一节奏，不再由各端各维护一套公式。
 */
export function reconnectBackoff(random: () => number = Math.random) {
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
        computeBackoffMs('remote', count++, random),
      );
    },
  };
}
