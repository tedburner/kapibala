import type { UnifiedTurn, UnifiedWorkbenchTarget } from '../../adapters/index.js';
import { useI18n } from '../../i18n.js';
import { Icon } from '../../ui/index.js';

/** `TurnModifiedBar` 入参契约：展示单轮回答成功修改的文件紧凑摘要条并支持点击直跳 Diff。 */
export interface TurnModifiedBarProps {
  readonly turn: UnifiedTurn;
  readonly onOpenWorkbenchTarget?: (target: UnifiedWorkbenchTarget) => void;
}

/** 回答级修改摘要条：提取本轮成功的文件写入/编辑工具路径，展示前 3 个文件名 pill 并支持一键定位 Diff。 */
export function TurnModifiedBar({ turn, onOpenWorkbenchTarget }: TurnModifiedBarProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  if (turn.state === 'streaming' || !turn.changes) return null;
  const { count, files: visible, additions, deletions } = turn.changes;
  const overflow = count - visible.length;
  return (
    <div
      className="kpbl-turn-modified-bar"
      aria-label={isEn ? 'Modified files in this turn' : '本轮修改文件摘要'}
    >
      <Icon name="git-diff" size={13} />
      <span>
        {isEn ? `${count} file${count === 1 ? '' : 's'} changed` : `本轮变更 ${count} 个文件`}
      </span>
      {additions !== undefined && deletions !== undefined && (
        <span>
          +{additions} −{deletions}
        </span>
      )}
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
      {visible.length > 0 && overflow > 0 ? (
        <span className="kpbl-turn-modified-more">{`+${overflow}`}</span>
      ) : null}
    </div>
  );
}
