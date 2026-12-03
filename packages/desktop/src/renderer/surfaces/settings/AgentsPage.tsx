import { EmptyState, SettingSection } from '../../ui/index.js';

/** `AgentsPage` 入参契约：管理 `.kapibala/agents` 与 `.agents/agents` 声明式自定义子代理。 */
export interface AgentsPageProps {
  readonly workspaceId?: string;
}

/** 壳内设置中心「自定义代理」独立设置页（M2 完整交互面板挂载入口）。 */
export function AgentsPage({ workspaceId }: AgentsPageProps) {
  return (
    <div className="kpbl-settings-stack">
      <SettingSection
        title="自定义代理（Custom Agents）"
        description="按 4 层优先级扫描 `.kapibala/agents/*.md`、`.agents/agents/*.md`、已激活插件包与内置角色（explore / plan / verifier）。"
      >
        <EmptyState
          icon="cpu"
          title={workspaceId ? '自定义代理面板已就绪' : '暂无可用工作区上下文'}
          description="支持在对话中通过 `@agent` 或 CLI `/delegate --agent <name>` 触发专业子代理；完整增删改与跨工具导入面板将在自定义代理模块接入后呈现。"
        />
      </SettingSection>
    </div>
  );
}
