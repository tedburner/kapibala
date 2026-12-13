/** 每个窗口只允许一项重连任务，连接稳定三十秒后再重置退避，卸载和手动重试时必须取消。 */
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
        Math.min(15_000, 500 * 2 ** Math.min(5, count++)),
      );
    },
  };
}
