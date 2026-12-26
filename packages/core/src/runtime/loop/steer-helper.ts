/**
 * @fileoverview AgentLoop 运行中 Steer 纠偏消息构造与可中止退避休眠辅助函数。
 */

import { AbortError } from '../../errors/index.js';
import { createMessageId } from '../../types/identity.js';
import type { CanonicalMessage } from '../../types/index.js';

/** 绑定 AbortSignal 的退避休眠：取消触发时立即唤醒并移除监听器，防止长退避残留闭包或定时器。 */
export async function sleepWithAbort(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new AbortError();
  if (delayMs <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** 将一批排队的运行中纠偏文本合并为规范 `user` 消息；全部为空白时返回 `null`。 */
export function buildSteerCanonicalMessage(
  steerTexts: readonly string[],
  interactionId?: string,
): CanonicalMessage | null {
  const merged = steerTexts
    .map((t) => t.trim())
    .filter(Boolean)
    .join('\n\n');
  if (!merged) return null;
  return {
    id: createMessageId(),
    interactionId,
    state: 'completed',
    role: 'user',
    content: [{ type: 'text', text: merged }],
    timestamp: Date.now(),
  };
}
