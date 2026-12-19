import { ResourceSettings, type ResourcesPageProps } from './ResourcesPage.js';

/** 独立 MCP 入口只使用服务器管理参数，保留原有组件契约。 */
export interface McpPageProps
  extends Omit<ResourcesPageProps, 'hooksWorkspaceId' | 'initialSkills'> {}

/** 独立设置页缺少工作区时只展示引导，不提供写操作。 */
export function McpPage(props: McpPageProps) {
  return <ResourceSettings {...props} mcpOnly />;
}
