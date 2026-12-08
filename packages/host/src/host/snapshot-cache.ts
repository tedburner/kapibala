import type { PresentationState } from '../view-model/index.js';
import { type PublicTextRedactor, redactPresentationState } from './public-projection.js';

/**
 * 创建按 `sequence` 记忆化的脱敏快照读取器。
 *
 * 前置约束与设计取舍：
 * - `PresentationStore` 每次状态变更都会严格递增 `sequence`；同一 `sequence` 下底层快照不可变；
 * - 命中同 `sequence` 与同一分支时跳过全量正则脱敏遍历，避免长会话频繁 `snapshot()` 退化为 O(N^2)。
 */
export function createRedactedSnapshotReader(
  readRaw: () => PresentationState,
  redact: PublicTextRedactor,
): () => PresentationState {
  let cachedSequence = -1;
  let cachedBranchId: string | undefined;
  let cachedState: PresentationState | undefined;

  return () => {
    const raw = readRaw();
    if (
      cachedState &&
      raw.sequence === cachedSequence &&
      raw.identity.branchId === cachedBranchId &&
      raw.messages.length === cachedState.messages.length
    ) {
      return cachedState;
    }
    const next = redactPresentationState(raw, redact);
    cachedSequence = raw.sequence;
    cachedBranchId = raw.identity.branchId;
    cachedState = next;
    return next;
  };
}
