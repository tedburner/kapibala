import type {
  ViewCheckpointItem,
  ViewEvidence,
  ViewEvidenceChangeFile,
} from '@kiturone/kapibala-host/view-model';
import { type UnifiedProcessStep, type UnifiedTurn, relativizeWorkspaceText } from './index.js';

const writes = new Set(['write_file', 'edit_file', 'multi_edit', 'apply_patch']);

/** 按调用建立多值索引。宿主用检查点替代已覆盖轮次的工具事实，未归因的文件有独立轮次键。 */
export function indexTurnChanges(evidence?: ViewEvidence) {
  const byCall = new Map<string, ViewEvidenceChangeFile[]>();
  for (const item of evidence?.changes ?? []) {
    const list = byCall.get(item.callId);
    if (list) list.push(item);
    else byCall.set(item.callId, [item]);
  }
  return byCall;
}

/** 检查点给出净变化，旧会话按成功调用累计。重复路径仅展示一次，缺失行数时不虚报总数。 */
export function summarizeTurnChanges(
  steps: readonly UnifiedProcessStep[],
  byCall: ReturnType<typeof indexTurnChanges>,
  checkpoint?: ViewCheckpointItem,
  root?: string,
): UnifiedTurn['changes'] {
  if (checkpoint?.changedFilesCount === 0) return;
  const files = new Map<string, string>();
  const seen = new Set<string>();
  let additions = 0;
  let deletions = 0;
  let complete = true;
  const append = (id: string) => {
    if (seen.has(id)) return;
    seen.add(id);
    for (const file of byCall.get(id) ?? []) {
      files.set(relativizeWorkspaceText(file.path, root), id);
      if (file.additions === null || file.deletions === null) complete = false;
      else {
        additions += file.additions;
        deletions += file.deletions;
      }
    }
  };
  if (checkpoint) append(`checkpoint:turn-${checkpoint.ordinal}`);
  for (const step of steps) {
    if (step.kind !== 'tool_group') continue;
    for (const tool of step.tools) {
      if (tool.status !== 'succeeded' && !checkpoint) continue;
      if (byCall.has(tool.callId)) {
        append(tool.callId);
        continue;
      }
      if (checkpoint || !writes.has(tool.name)) continue;
      const target = tool.primaryTarget;
      const path =
        target.kind === 'diff' || target.kind === 'preview' ? target.filePath : undefined;
      if (path) {
        files.set(path, tool.callId);
        complete = false;
      }
    }
  }
  const count = checkpoint?.changedFilesCount ?? files.size;
  if (!count) return;
  return {
    count,
    files: Array.from(files, ([path, callId]) => ({ path, callId })).slice(0, Math.min(count, 3)),
    additions: checkpoint?.additions ?? (complete ? additions : undefined),
    deletions: checkpoint?.deletions ?? (complete ? deletions : undefined),
  };
}
