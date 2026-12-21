import type { NdjsonChannel } from '../ndjson-channel.js';
import type { ExternalProcessSupervisor } from '../process.js';
import { type ExternalEvent, ExternalHarnessError, type ExternalTurnResult } from '../types.js';
import { DEFAULT_CANCEL_SETTLE_GRACE_MS, TurnWatchdog } from './shared.js';

/** 每个进程最多持有一个活动轮次。协议驱动可附加私有状态，退出与取消统一结算。 */
export interface ManagedTurn {
  cancelled: boolean;
  readonly watchdog: TurnWatchdog;
  bumpActivity: () => void;
  resolve: (result: ExternalTurnResult) => void;
  reject: (error: unknown) => void;
  cleanup: () => void;
}

/** 通道完成握手前即登记退出处理，先消费末尾帧再结算在途请求。超时和取消只允许收口原轮次。 */
export function superviseTurns(options: {
  name: string;
  timeoutName?: string;
  proc: ExternalProcessSupervisor;
  channel: NdjsonChannel;
  onEvent: (event: ExternalEvent) => void;
  hasApproval: () => boolean;
  clearApprovals: () => void;
  rejectPending?: (error: ExternalHarnessError) => void;
  current: () => ManagedTurn | undefined;
  clear: () => void;
  closing: () => boolean;
  markClosing: () => void;
}) {
  const { proc, channel, name } = options;
  function take() {
    const turn = options.current();
    options.clear();
    turn?.cleanup();
    return turn;
  }
  void proc.waitForClose().then(async (exit) => {
    const tail = exit.stderrTail ? `：${exit.stderrTail}` : '';
    const error = new ExternalHarnessError(
      'EXTERNAL_PROTOCOL_ERROR',
      `${name} 进程已退出（code=${exit.code ?? 'null'}${exit.signal ? `, signal=${exit.signal}` : ''}）${tail}`,
      { processTerminated: true },
    );
    await channel.drainAndClose(error);
    options.rejectPending?.(error);
    options.clearApprovals();
    const turn = take();
    if (turn) {
      if (turn.cancelled || options.closing())
        turn.resolve({ stopReason: 'cancelled', processTerminated: true });
      else turn.reject(error);
    }
    if (!options.closing())
      options.onEvent({
        type: 'closed',
        code: exit.code,
        signal: exit.signal,
        stderrTail: proc.getStderrTail() || undefined,
      });
  });
  /** 先摘除旧轮次，避免关闭进程的回调把超时误判为主动取消。 */
  function terminate(watchdog: TurnWatchdog, error?: ExternalHarnessError) {
    if (options.current()?.watchdog !== watchdog) return;
    const turn = take()!;
    options.clearApprovals();
    options.markClosing();
    channel.close(error);
    void proc.close().finally(() => {
      if (error) turn.reject(error);
      else turn.resolve({ stopReason: 'cancelled', processTerminated: true });
    });
  }
  return {
    cancelAfterGrace(turn: ManagedTurn) {
      turn.watchdog.armCancelGrace(DEFAULT_CANCEL_SETTLE_GRACE_MS, () => terminate(turn.watchdog));
    },
    start(
      timeoutMs: number,
      signal: AbortSignal | undefined,
      cancel: () => Promise<void>,
      resolve: ManagedTurn['resolve'],
      reject: ManagedTurn['reject'],
    ): ManagedTurn {
      const watchdog = new TurnWatchdog({
        timeoutMs,
        isPaused: options.hasApproval,
        onTimeout: () =>
          terminate(
            watchdog,
            new ExternalHarnessError(
              'EXTERNAL_TIMEOUT',
              `${options.timeoutName ?? name} 超过 ${Math.round(timeoutMs / 1000)} 秒无响应进展，已中止当前轮次`,
              { processTerminated: true },
            ),
          ),
      });
      const abort = () => {
        void cancel();
      };
      signal?.addEventListener('abort', abort, { once: true });
      return {
        cancelled: false,
        watchdog,
        bumpActivity: () => watchdog.bump(),
        resolve,
        reject,
        cleanup() {
          watchdog.dispose();
          signal?.removeEventListener('abort', abort);
        },
      };
    },
  };
}
