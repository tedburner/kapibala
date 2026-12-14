/** 握手与人工确认分别计时，超时后由调用方关闭底层连接；定时器不阻止应用退出。 */
export async function withTimeout<T>(
  task: Promise<T>,
  ms: number,
  code: 'HANDSHAKE_TIMEOUT' | 'HOST_UNAVAILABLE',
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      task,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(code)), ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
