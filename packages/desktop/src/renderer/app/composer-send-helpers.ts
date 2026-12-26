/**
 * @fileoverview 输入坞协作意图映射、即时委派命令构造与 `@引用` 胶囊结构化提取纯函数。
 *
 * 从 `desktop-helpers.tsx` 独立拆出以严守桌面渲染层单文件 ≤ 450 行硬门禁。
 */

import type {
  DesktopInlineCollaborationIntent,
  DesktopReferenceSelection,
} from '../../shared/contracts.js';
import type { ReferenceChip } from '../stores/index.js';
import type { CollaborationIntentDraft } from '../surfaces/composer/index.js';

/**
 * 将输入坞单行协作条草稿映射为宿主原子绑定契约 `DesktopInlineCollaborationIntent`；
 * `delegate_now` 为显式即时委派（非轮后审查），返回 `undefined` 由调用方按委派路径处理。
 */
export function toInlineCollaborationIntent(
  draft: CollaborationIntentDraft | undefined,
): DesktopInlineCollaborationIntent | undefined {
  if (!draft || draft.action === 'delegate_now') return undefined;
  return {
    action: draft.action,
    reviewer: {
      kind: draft.reviewerKind,
      id: draft.reviewerId,
      label: draft.reviewerName,
    },
    targetKind: draft.scope,
    ...(draft.scope === 'commit' && draft.commitSha?.trim()
      ? { commitSha: draft.commitSha.trim() }
      : {}),
    maxRounds: draft.maxRounds,
    autoFix: draft.autoFix,
  };
}

/**
 * 将 `delegate_now` 立即委派草稿格式化为宿主可执行的委派斜杠命令：
 * - 外部代理：`external` → `/external start <harnessId> <任务>`；
 * - 自定义代理：`custom_agent` → `/delegate <任务> --agent <id>`；
 * - 原生模型：`native` → `/delegate <任务> --model <id>`。
 * 非 `delegate_now` 或任务正文为空时返回 `undefined`。
 */
export function buildDelegateNowCommand(
  draft: CollaborationIntentDraft | undefined,
  taskText: string,
): string | undefined {
  if (!draft || draft.action !== 'delegate_now') return undefined;
  const trimmed = taskText.trim();
  if (!trimmed) return undefined;
  if (draft.reviewerKind === 'external') {
    return `/external start ${draft.reviewerId} ${trimmed}`;
  }
  if (draft.reviewerKind === 'custom_agent') {
    return `/delegate ${trimmed} --agent ${draft.reviewerId}`;
  }
  return `/delegate ${trimmed} --model ${draft.reviewerId}`;
}

/**
 * 将输入坞挂载的 `@引用` 胶囊拆分为宿主结构化 `DesktopReferenceSelection[]`（支持跨项目会话与文件/行段）：
 * - `kind === 'session'`：解析 `sessionId`、`recordId`、`branchId` 及可选 `sourceProjectKey`、`untilRecordId`；
 * - `kind === 'file'`：剥离 `#Lstart-Lend` 行段元数据构造 `{ kind: 'file', relativePath, startLine?, endLine?, sourceProjectKey? }`。
 */
export function extractComposerSendReferences(
  rawText: string,
  chips: readonly ReferenceChip[],
): {
  readonly input: string;
  readonly references: readonly DesktopReferenceSelection[];
} {
  const references: DesktopReferenceSelection[] = [];
  const symbolMentions: string[] = [];

  for (const chip of chips) {
    if (chip.kind === 'session') {
      const hashIdx = chip.target.indexOf('#');
      if (hashIdx < 0) {
        if (chip.target) {
          references.push({
            kind: 'session',
            sessionId: chip.target,
            ...(chip.sourceProjectKey ? { sourceProjectKey: chip.sourceProjectKey } : {}),
            ...(chip.branchId ? { branchId: chip.branchId } : {}),
            ...(chip.untilRecordId ? { untilRecordId: chip.untilRecordId } : {}),
          });
        }
      } else {
        const sessionId = chip.target.slice(0, hashIdx);
        const rest = chip.target.slice(hashIdx + 1);
        const atIdx = rest.indexOf('@');
        const recordId = atIdx >= 0 ? rest.slice(0, atIdx) : rest;
        const branchId = (atIdx >= 0 ? rest.slice(atIdx + 1) : undefined) || chip.branchId;
        if (sessionId) {
          references.push({
            kind: 'session',
            sessionId,
            ...(recordId ? { recordId } : {}),
            ...(branchId ? { branchId } : {}),
            ...(chip.sourceProjectKey ? { sourceProjectKey: chip.sourceProjectKey } : {}),
            ...(chip.untilRecordId ? { untilRecordId: chip.untilRecordId } : {}),
          });
        }
      }
    } else if (chip.kind === 'file' && chip.target) {
      const lineMatch = /^(.+?)#L(\d+)(?:-L(\d+))?$/.exec(chip.target);
      const relativePath = lineMatch ? lineMatch[1]! : chip.target;
      const startLine = chip.startLine ?? (lineMatch ? Number(lineMatch[2]) : undefined);
      const endLine =
        chip.endLine ?? (lineMatch ? Number(lineMatch[3] ?? lineMatch[2]) : startLine);
      references.push({
        kind: 'file',
        relativePath,
        ...(chip.sourceProjectKey ? { sourceProjectKey: chip.sourceProjectKey } : {}),
        ...(startLine ? { startLine } : {}),
        ...(endLine ? { endLine } : {}),
      });
    } else if (chip.kind === 'symbol' && chip.target && !rawText.includes(`@${chip.target}`)) {
      symbolMentions.push(`@${chip.target}`);
    }
  }

  const input =
    symbolMentions.length > 0 ? `${symbolMentions.join(' ')} ${rawText}`.trim() : rawText.trim();
  return { input, references };
}
