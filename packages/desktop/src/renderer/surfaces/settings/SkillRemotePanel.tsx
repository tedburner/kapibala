import { useEffect, useRef } from 'react';
import type { Output } from '../../../shared/contracts.js';
import { Button, Select, SettingRow, Switch, TextField } from '../../ui/index.js';

/** `SkillRemotePanel` 入参契约：远程安装抽屉的受控表单与结果回显。 */
export interface SkillRemotePanelProps {
  readonly projectTrusted: boolean;
  readonly scope: 'global' | 'project';
  readonly source: string;
  readonly skill: string;
  readonly force: boolean;
  readonly busy: boolean;
  readonly error?: string;
  readonly result?: Output<'resources.installRemoteSkill'>;
  readonly onClose: () => void;
  readonly onScopeChange: (scope: 'global' | 'project') => void;
  readonly onSourceChange: (source: string) => void;
  readonly onSkillChange: (skill: string) => void;
  readonly onForceChange: (force: boolean) => void;
  readonly onRun: () => void;
}

/**
 * 远程技能安装面板：只收集来源描述，不接收归档正文或凭证。
 *
 * 边界：项目作用域在未信任时禁用；来源校验、下载、解压与原子替换全部由宿主完成，
 * 页面仅展示稳定状态（安装/未变化/跳过）与文件数。
 */
export function SkillRemotePanel({
  projectTrusted,
  scope,
  source,
  skill,
  force,
  busy,
  error,
  result,
  onClose,
  onScopeChange,
  onSourceChange,
  onSkillChange,
  onForceChange,
  onRun,
}: SkillRemotePanelProps) {
  const titleRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    titleRef.current?.focus({ preventScroll: true });
    titleRef.current?.scrollIntoView({ block: 'center' });
  }, []);

  return (
    <section aria-label="远程安装技能" className="kpbl-setting-section">
      <div className="kpbl-setting-box">
        <SettingRow
          title={
            <h4 ref={titleRef} tabIndex={-1}>
              远程安装技能
            </h4>
          }
          description="从 GitHub 仓库或 codeload.github.com 的 tar.gz 安装技能；下载与解压均在宿主完成。"
          control={
            <Button variant="ghost" size="xs" disabled={busy} onClick={onClose}>
              关闭安装
            </Button>
          }
        />
        <SettingRow
          title="目标作用域"
          description="项目级写入需要当前项目已信任；未信任时只能安装到全局。"
          control={
            <Select
              aria-label="远程安装目标作用域"
              size="sm"
              value={scope}
              disabled={busy || !projectTrusted}
              options={[
                { value: 'global', label: '全局' },
                { value: 'project', label: '项目（需信任）' },
              ]}
              onValueChange={(next) => onScopeChange(next === 'project' ? 'project' : 'global')}
            />
          }
        />
        <SettingRow
          title={<span>来源</span>}
          description="例如 github:owner/repo@main/skills/my-skill，或已确认域名的 HTTPS tar.gz 直链。"
          align="start"
          control={<span />}
        >
          <TextField
            mono
            aria-label="远程技能来源"
            placeholder="github:owner/repo[@ref][/subpath]"
            value={source}
            disabled={busy}
            onChange={(event) => onSourceChange(event.target.value)}
          />
        </SettingRow>
        <SettingRow
          title={<span>技能名（可选）</span>}
          description="归档包含多个技能时用于精确选择；留空则要求归档内只有一个技能。"
          align="start"
        >
          <TextField
            mono
            aria-label="远程技能名称"
            placeholder="my-skill"
            value={skill}
            disabled={busy}
            onChange={(event) => onSkillChange(event.target.value)}
          />
        </SettingRow>
        <SettingRow
          title="覆盖同名技能"
          description="仅覆盖带远程溯源的自动更新场景；默认遇到同名跳过，不触碰手工技能。"
          control={
            <Switch
              size="sm"
              checked={force}
              disabled={busy}
              aria-label="覆盖同名技能"
              onCheckedChange={onForceChange}
            />
          }
        />
        {error ? (
          <SettingRow
            title={
              <span role="alert" className="kpbl-field-error">
                {error}
              </span>
            }
          />
        ) : null}
        {result ? (
          <SettingRow
            title={
              <output>
                {result.status === 'installed'
                  ? `已安装 ${result.skillName}（${result.fileCount} 个文件）`
                  : result.status === 'unchanged'
                    ? `${result.skillName} 已是最新（${result.fileCount} 个文件）`
                    : `${result.skillName} 已存在，未覆盖`}
              </output>
            }
            description={result.message}
          />
        ) : null}
        <SettingRow
          title={<span>开始安装</span>}
          description="安装成功后技能清单会自动刷新，新会话生效。"
          control={
            <Button
              variant="solid"
              size="sm"
              loading={busy}
              disabled={!source.trim() || (scope === 'project' && !projectTrusted)}
              onClick={onRun}
            >
              安装
            </Button>
          }
        />
      </div>
    </section>
  );
}
