import { useI18n } from '../../i18n.js';
import { SettingRow, SettingSection } from '../../ui/index.js';

/** 代码诊断说明使用当前工作区上下文，具体状态与摘要批准由 CLI 管理。 */
export interface LspPageProps {
  readonly workspaceId?: string;
}

/** 说明写后诊断反馈并引导用户在项目终端查询或批准语言服务器。 */
export function LspPage({ workspaceId }: LspPageProps) {
  const { locale } = useI18n();
  const english = locale === 'en';
  return (
    <div className="kpbl-settings-stack">
      <SettingSection
        title={english ? 'Language servers' : '语言服务器'}
        description={
          english
            ? 'Enabled language servers report errors and warnings after an agent edits a file.'
            : '启用的语言服务器会在智能体修改文件后报告错误和警告。'
        }
      >
        <SettingRow
          title={english ? 'Check status in the terminal' : '在终端查看状态'}
          description={
            english ? (
              <>
                {workspaceId
                  ? 'In the project terminal, start'
                  : 'Open the project in a terminal, then start'}{' '}
                <code>kpbl</code> and run <code>/lsp status</code>.
              </>
            ) : (
              <>
                {workspaceId ? '在项目终端启动' : '在终端进入项目目录后启动'} <code>kpbl</code>
                ，运行 <code>/lsp status</code> 查看语言服务器。
              </>
            )
          }
        />
      </SettingSection>
    </div>
  );
}
