import type { UnifiedTurn, UnifiedWorkbenchTarget } from '../../adapters/index.js';
import { useI18n } from '../../i18n.js';
import { Icon } from '../../ui/index.js';

const WRITE_TOOL_NAMES = new Set(['write_file', 'edit_file', 'multi_edit', 'apply_patch']);

/** `TurnModifiedBar` 入参契约：展示单轮回答成功修改的文件紧凑摘要条并支持点击直跳 Diff。 */
export interface TurnModifiedBarProps {
  readonly turn: UnifiedTurn;
  readonly onOpenWorkbenchTarget?: (target: UnifiedWorkbenchTarget) => void;
}

/** 回答级修改摘要条：提取本轮成功的文件写入/编辑工具路径，展示前 3 个文件名 pill 并支持一键定位 Diff。 */
export function TurnModifiedBar({ turn, onOpenWorkbenchTarget }: TurnModifiedBarProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  if (turn.state === 'streaming') return null;
  const modifiedFiles: Array<{ readonly path: string; readonly callId: string }> = [];
  const seen = new Set<string>();
  for (const step of turn.processSteps) {
    if (step.kind !== 'tool_group') continue;
    for (const tool of step.tools) {
      if (tool.status !== 'succeeded' || !WRITE_TOOL_NAMES.has(tool.name)) continue;
      const rawPath =
        tool.primaryTarget.kind === 'diff' ? tool.primaryTarget.filePath : tool.targetLabel?.trim();
      if (!rawPath || seen.has(rawPath)) continue;
      seen.add(rawPath);
      modifiedFiles.push({ path: rawPath, callId: tool.callId });
    }
  }
  if (modifiedFiles.length === 0) return null;
  const visible = modifiedFiles.slice(0, 3);
  const overflow = modifiedFiles.length - visible.length;
  return (
    <div
      className="kpbl-turn-modified-bar"
      aria-label={isEn ? 'Modified files in this turn' : '本轮修改文件摘要'}
    >
      <Icon name="git-diff" size={13} />
      <span>
        {isEn
          ? `${modifiedFiles.length} file${modifiedFiles.length === 1 ? '' : 's'} changed`
          : `本轮变更 ${modifiedFiles.length} 个文件`}
      </span>
      {visible.map(({ path: filePath, callId }) => {
        const base = filePath.split(/[\\/]/).at(-1) || filePath;
        return (
          <button
            key={filePath}
            type="button"
            className="kpbl-turn-modified-pill"
            title={filePath}
            onClick={() =>
              onOpenWorkbenchTarget?.({
                kind: 'diff',
                callId,
                filePath,
                checkpointOrdinal: turn.checkpointOrdinal,
              })
            }
          >
            {base}
          </button>
        );
      })}
      {overflow > 0 ? <span className="kpbl-turn-modified-more">{`+${overflow}`}</span> : null}
    </div>
  );
}
