import { HooksSection } from './HooksSection.js';

/** `HooksPage` 入参契约：在「工作流与代码」分组下独立承载声明式生命周期钩子管理。 */
export interface HooksPageProps {
  readonly workspaceId?: string;
  readonly hostDown?: boolean;
  readonly report?: (message: string) => void;
}

/** 壳内设置中心「钩子」独立设置页。 */
export function HooksPage({ workspaceId, hostDown = false, report }: HooksPageProps) {
  return (
    <div className="kpbl-settings-stack">
      <HooksSection workspaceId={workspaceId} hostDown={hostDown} report={report} />
    </div>
  );
}
