import { useEffect, useRef } from 'react';
import type { Output } from '../../../shared/contracts.js';
import { useI18n } from '../../i18n.js';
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
  const { t } = useI18n();
  const titleRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    titleRef.current?.focus({ preventScroll: true });
    titleRef.current?.scrollIntoView({ block: 'center' });
  }, []);

  return (
    <section aria-label={t('skillRemote.title')} className="kpbl-setting-section">
      <div className="kpbl-setting-box">
        <SettingRow
          title={
            <h4 ref={titleRef} tabIndex={-1}>
              {t('skillRemote.title')}
            </h4>
          }
          description={t('skillRemote.desc')}
          control={
            <Button variant="ghost" size="xs" disabled={busy} onClick={onClose}>
              {t('skillRemote.close')}
            </Button>
          }
        />
        <SettingRow
          title={t('skillRemote.scopeTitle')}
          description={t('skillRemote.scopeDesc')}
          control={
            <Select
              aria-label={t('skillRemote.scopeAria')}
              size="sm"
              value={scope}
              disabled={busy || !projectTrusted}
              options={[
                { value: 'global', label: t('skillRemote.scopeGlobal') },
                { value: 'project', label: t('skillRemote.scopeProject') },
              ]}
              onValueChange={(next) => onScopeChange(next === 'project' ? 'project' : 'global')}
            />
          }
        />
        <SettingRow
          title={<span>{t('skillRemote.sourceTitle')}</span>}
          description={t('skillRemote.sourceDesc')}
          align="start"
          control={<span />}
        >
          <TextField
            mono
            aria-label={t('skillRemote.sourceAria')}
            placeholder="github:owner/repo[@ref][/subpath]"
            value={source}
            disabled={busy}
            onChange={(event) => onSourceChange(event.target.value)}
          />
        </SettingRow>
        <SettingRow
          title={<span>{t('skillRemote.nameTitle')}</span>}
          description={t('skillRemote.nameDesc')}
          align="start"
        >
          <TextField
            mono
            aria-label={t('skillRemote.nameAria')}
            placeholder="my-skill"
            value={skill}
            disabled={busy}
            onChange={(event) => onSkillChange(event.target.value)}
          />
        </SettingRow>
        <SettingRow
          title={t('skillRemote.overwriteTitle')}
          description={t('skillRemote.overwriteDesc')}
          control={
            <Switch
              size="sm"
              checked={force}
              disabled={busy}
              aria-label={t('skillRemote.overwriteTitle')}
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
                  ? t('skillRemote.installed', {
                      name: result.skillName,
                      count: result.fileCount,
                    })
                  : result.status === 'unchanged'
                    ? t('skillRemote.unchanged', {
                        name: result.skillName,
                        count: result.fileCount,
                      })
                    : t('skillRemote.conflict', { name: result.skillName })}
              </output>
            }
            description={result.message}
          />
        ) : null}
        <SettingRow
          title={<span>{t('skillRemote.runTitle')}</span>}
          description={t('skillRemote.runDesc')}
          control={
            <Button
              variant="solid"
              size="sm"
              loading={busy}
              disabled={!source.trim() || (scope === 'project' && !projectTrusted)}
              onClick={onRun}
            >
              {t('skillRemote.installBtn')}
            </Button>
          }
        />
      </div>
    </section>
  );
}
