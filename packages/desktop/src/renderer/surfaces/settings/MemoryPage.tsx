import { EmptyState, SettingSection } from '../../ui/index.js';

/** `MemoryPage` 入参契约：查看与维护用户主目录下按项目哈希隔离的 `MEMORY.md`。 */
export interface MemoryPageProps {
  readonly workspaceId?: string;
}

/** 壳内设置中心「记忆」独立设置页（M4 记忆管理面板挂载入口）。 */
export function MemoryPage({ workspaceId }: MemoryPageProps) {
  return (
    <div className="kpbl-settings-stack">
      <SettingSection
        title="项目持久化记忆（MEMORY.md）"
        description="记忆文件保存在用户主目录 `~/.kapibala/projects/<project-key>/memory/MEMORY.md`，零 Git 污染且同一仓库全部 Worktree 自动共享。"
      >
        <EmptyState
          icon="brain"
          title={workspaceId ? '记忆管理入口已就绪' : '暂无可用工作区上下文'}
          description="支持通过 CLI `/memory` 或 `memory_read` / `memory_write` 工具查看与编辑（200 行 / 25 KB 注入预算控制）。"
        />
      </SettingSection>
    </div>
  );
}
