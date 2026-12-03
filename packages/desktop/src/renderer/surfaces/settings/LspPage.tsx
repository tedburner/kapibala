import { EmptyState, SettingSection } from '../../ui/index.js';

/** `LspPage` 入参契约：管理写后被动式轻量 LSP 诊断语言服务器与项目覆写信任批准。 */
export interface LspPageProps {
  readonly workspaceId?: string;
}

/** 壳内设置中心「代码诊断」独立设置页（M5 被动式 LSP 管理面板挂载入口）。 */
export function LspPage({ workspaceId }: LspPageProps) {
  return (
    <div className="kpbl-settings-stack">
      <SettingSection
        title="代码诊断（LSP Diagnostics）"
        description="在写后工具回填阶段被动推送精准编译与类型诊断（零模型工具表膨胀），支持项目自定义服务器 SHA-256 信任门禁与熔断控制。"
      >
        <EmptyState
          icon="file-code"
          title={workspaceId ? 'LSP 诊断配置入口已就绪' : '暂无可用工作区上下文'}
          description="内置支持 TypeScript / Python / Rust / Go / C/C++ / Java / Bash / JSON / YAML / Lua，写后诊断面板将在 LSP 模块接入后呈现实时状态。"
        />
      </SettingSection>
    </div>
  );
}
