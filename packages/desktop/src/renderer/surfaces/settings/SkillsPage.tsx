import { useCallback, useEffect, useRef, useState } from 'react';
import type { Output } from '../../../shared/contracts.js';
import { useI18n } from '../../i18n.js';
import { Button, EmptyState, ModalDialog } from '../../ui/index.js';
import { SkillsSection } from './McpServerSection.js';
import {
  SkillImportPanel,
  type SkillImportResultView,
  type SkillImportScanView,
  resourceImportKey,
} from './ResourceImportPanels.js';
import { SkillRemotePanel } from './SkillRemotePanel.js';
import { type McpCatalog, type SkillsCatalog, withSettingsWatchdog } from './settings-helpers.js';

/** `SkillsPage` 入参契约：独立承载技能开关、4 层技能来源视图、诊断与跨工具导入面板。 */
export interface SkillsPageProps {
  readonly active?: boolean;
  readonly workspaceId?: string;
  readonly hostDown?: boolean;
  readonly report?: (message: string) => void;
  readonly initialMcp?: McpCatalog;
  readonly initialSkills?: SkillsCatalog;
}

/** 壳内设置中心「技能」独立设置页。 */
export function SkillsPage({
  active = true,
  workspaceId,
  hostDown = false,
  report,
  initialMcp,
  initialSkills,
}: SkillsPageProps) {
  const { t } = useI18n();
  const [resMcp, setResMcp] = useState<McpCatalog | undefined>(initialMcp);
  const [resSkills, setResSkills] = useState<SkillsCatalog | undefined>(initialSkills);
  const [resBusy, setResBusy] = useState(false);
  const [resError, setResError] = useState('');

  const skillImportTriggerRef = useRef<HTMLButtonElement>(null);
  const [skillImportOpen, setSkillImportOpen] = useState(false);
  const [skillImportScope, setSkillImportScope] = useState<'global' | 'project'>('global');
  const [skillImportBusy, setSkillImportBusy] = useState(false);
  const [skillImportError, setSkillImportError] = useState('');
  const [skillImportScan, setSkillImportScan] = useState<SkillImportScanView>();
  const [skillImportSelected, setSkillImportSelected] = useState<ReadonlySet<string>>(new Set());
  const [skillImportResult, setSkillImportResult] = useState<SkillImportResultView>();

  const [remoteOpen, setRemoteOpen] = useState(false);
  const [remoteScope, setRemoteScope] = useState<'global' | 'project'>('global');
  const [remoteSource, setRemoteSource] = useState('');
  const [remoteSkill, setRemoteSkill] = useState('');
  const [remoteForce, setRemoteForce] = useState(false);
  const [remoteBusy, setRemoteBusy] = useState(false);
  const [remoteError, setRemoteError] = useState('');
  const [notice, setNotice] = useState('');
  const [remoteResult, setRemoteResult] = useState<Output<'resources.installRemoteSkill'>>();
  const [pendingUninstall, setPendingUninstall] = useState<{
    name: string;
    scope: 'global' | 'project';
  } | null>(null);
  const cancelUninstallRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (resMcp && !resMcp.projectTrusted) {
      setRemoteScope('global');
      setSkillImportScope('global');
    }
  }, [resMcp]);

  const loadSkills = useCallback(() => {
    if (!workspaceId || hostDown || typeof window === 'undefined' || !window.kapibala) return;
    void window.kapibala.resources
      .readSkills(workspaceId)
      .then(setResSkills)
      .catch((err: unknown) => report?.(err instanceof Error ? err.message : '读取技能失败。'));
    void window.kapibala.resources
      .readMcp(workspaceId)
      .then(setResMcp)
      .catch(() => {});
  }, [hostDown, report, workspaceId]);

  useEffect(() => {
    if (active) loadSkills();
  }, [active, loadSkills]);

  function runAction(action: (wsId: string) => Promise<unknown>): void {
    if (!workspaceId || resBusy || hostDown) return;
    setResBusy(true);
    setResError('');
    void action(workspaceId)
      .then(() => loadSkills())
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : '技能操作失败。';
        setResError(msg);
        report?.(msg);
      })
      .finally(() => setResBusy(false));
  }

  const scanSkillImport = useCallback(
    (scope: 'global' | 'project') => {
      if (!workspaceId || typeof window === 'undefined' || !window.kapibala) return;
      setSkillImportScan(undefined);
      setSkillImportResult(undefined);
      setSkillImportError('');
      setSkillImportBusy(true);
      void withSettingsWatchdog(
        window.kapibala.resources.inspectSkills(workspaceId, scope),
        '技能来源扫描超时',
        30_000,
      )
        .then((scan) => {
          setSkillImportScan(scan);
          setSkillImportSelected(new Set(scan.candidates.map(resourceImportKey)));
        })
        .catch((err: unknown) =>
          setSkillImportError(err instanceof Error ? err.message : '扫描技能失败。'),
        )
        .finally(() => setSkillImportBusy(false));
    },
    [workspaceId],
  );

  function executeSkillImport(singleKey?: string): void {
    if (!workspaceId || !skillImportScan || skillImportBusy) return;
    if (typeof window === 'undefined' || !window.kapibala) return;
    const picked = skillImportScan.candidates
      .filter((item) =>
        singleKey
          ? resourceImportKey(item) === singleKey
          : skillImportSelected.has(resourceImportKey(item)),
      )
      .map((item) => ({
        harness: item.harness,
        name: item.name,
        expectedSourceRef: item.sourceRef,
      }));
    if (picked.length === 0) {
      setSkillImportError('请至少选择一个候选技能。');
      return;
    }
    setSkillImportBusy(true);
    setSkillImportError('');
    void withSettingsWatchdog(
      window.kapibala.resources.importSkills({
        workspaceId,
        scope: skillImportScope,
        items: picked,
      }),
      '技能导入超时',
      30_000,
    )
      .then((result) => {
        setSkillImportResult(result);
        loadSkills();
      })
      .catch((err: unknown) =>
        setSkillImportError(err instanceof Error ? err.message : '导入技能失败。'),
      )
      .finally(() => setSkillImportBusy(false));
  }

  function closeSkillImport(): void {
    setSkillImportOpen(false);
    skillImportTriggerRef.current?.focus();
  }

  const runRemoteInstall = useCallback(() => {
    if (!workspaceId || remoteBusy || hostDown) return;
    if (typeof window === 'undefined' || !window.kapibala) return;
    setRemoteBusy(true);
    setRemoteError('');
    setRemoteResult(undefined);
    void withSettingsWatchdog(
      window.kapibala.resources.installRemoteSkill({
        workspaceId,
        source: remoteSource.trim(),
        scope: remoteScope,
        ...(remoteSkill.trim() ? { skill: remoteSkill.trim() } : {}),
        ...(remoteForce ? { force: true } : {}),
      }),
      '技能远程安装超时',
      60_000,
    )
      .then((result) => {
        setRemoteResult(result);
        loadSkills();
      })
      .catch((err: unknown) =>
        setRemoteError(err instanceof Error ? err.message : '远程安装失败。'),
      )
      .finally(() => setRemoteBusy(false));
  }, [
    hostDown,
    loadSkills,
    remoteBusy,
    remoteForce,
    remoteScope,
    remoteSkill,
    remoteSource,
    workspaceId,
  ]);

  const updateRemoteSkill = useCallback(
    (name: string, scope: 'global' | 'project') => {
      if (!workspaceId || remoteBusy || hostDown) return;
      if (typeof window === 'undefined' || !window.kapibala) return;
      setRemoteBusy(true);
      void withSettingsWatchdog(
        window.kapibala.resources.updateRemoteSkill({ workspaceId, name, scope }),
        '远程技能更新超时',
        60_000,
      )
        .then((result) => {
          const summary =
            result.failures.length > 0
              ? `更新 ${result.updated} 个，失败 ${result.failures.length} 个：${result.failures.join('；')}`
              : `更新 ${result.updated} 个，未变化 ${result.unchanged} 个，跳过 ${result.skipped} 个`;
          if (result.failures.length > 0) {
            setResError(summary);
          } else {
            setResError('');
            setNotice(summary);
          }
          loadSkills();
        })
        .catch((err: unknown) =>
          report?.(err instanceof Error ? err.message : '远程技能更新失败。'),
        )
        .finally(() => setRemoteBusy(false));
    },
    [hostDown, loadSkills, remoteBusy, report, workspaceId],
  );

  const requestUninstallRemoteSkill = useCallback(
    (name: string, scope: 'global' | 'project') => {
      if (!workspaceId || remoteBusy || hostDown) return;
      setPendingUninstall({ name, scope });
    },
    [hostDown, remoteBusy, workspaceId],
  );

  const confirmUninstallRemoteSkill = useCallback(() => {
    if (!pendingUninstall || !workspaceId || remoteBusy || hostDown) return;
    if (typeof window === 'undefined' || !window.kapibala) return;
    const { name, scope } = pendingUninstall;
    setPendingUninstall(null);
    setRemoteBusy(true);
    void withSettingsWatchdog(
      window.kapibala.resources.uninstallRemoteSkill({ workspaceId, name, scope }),
      '远程技能卸载超时',
      30_000,
    )
      .then((result) => {
        setResError('');
        setNotice(result.removed ? `已卸载 ${name}` : `未找到技能 ${name}`);
        loadSkills();
      })
      .catch((err: unknown) => report?.(err instanceof Error ? err.message : '远程技能卸载失败。'))
      .finally(() => setRemoteBusy(false));
  }, [hostDown, loadSkills, pendingUninstall, remoteBusy, report, workspaceId]);

  const skillImportPanel = skillImportOpen ? (
    <SkillImportPanel
      projectTrusted={Boolean(resMcp?.projectTrusted)}
      scope={skillImportScope}
      busy={skillImportBusy}
      error={skillImportError || undefined}
      scan={skillImportScan}
      selectedKeys={skillImportSelected}
      result={skillImportResult}
      onClose={closeSkillImport}
      onScopeChange={(next) => {
        setSkillImportScope(next);
        scanSkillImport(next);
      }}
      onToggleKey={(key) =>
        setSkillImportSelected((curr) => {
          const next = new Set(curr);
          if (next.has(key)) next.delete(key);
          else next.add(key);
          return next;
        })
      }
      onSelectAll={() => {
        if (skillImportScan) {
          setSkillImportSelected(new Set(skillImportScan.candidates.map(resourceImportKey)));
        }
      }}
      onClearSelection={() => setSkillImportSelected(new Set())}
      onRunImport={executeSkillImport}
    />
  ) : null;

  const remotePanel = remoteOpen ? (
    <SkillRemotePanel
      projectTrusted={Boolean(resMcp?.projectTrusted)}
      scope={remoteScope}
      source={remoteSource}
      skill={remoteSkill}
      force={remoteForce}
      busy={remoteBusy}
      error={remoteError || undefined}
      result={remoteResult}
      onClose={() => setRemoteOpen(false)}
      onScopeChange={setRemoteScope}
      onSourceChange={setRemoteSource}
      onSkillChange={setRemoteSkill}
      onForceChange={setRemoteForce}
      onRun={runRemoteInstall}
    />
  ) : null;

  return (
    <div className="kpbl-settings-stack">
      {!workspaceId ? (
        <EmptyState
          icon="sparkle"
          title="暂无可用工作区上下文"
          description="请先打开默认空间或受信项目工作区以读取技能清单。"
        />
      ) : (
        <>
          {resError ? (
            <div role="alert" className="kpbl-settings-banner" data-tone="danger">
              <span>{resError}</span>
            </div>
          ) : null}
          {notice ? (
            <output className="kpbl-settings-banner" data-tone="success">
              <span>{notice}</span>
            </output>
          ) : null}

          <SkillsSection
            workspaceId={workspaceId}
            resSkills={resSkills}
            busy={resBusy}
            hostDown={hostDown}
            importOpen={skillImportOpen}
            importPanel={remoteOpen ? remotePanel : skillImportPanel}
            importBusy={skillImportBusy}
            importTriggerRef={skillImportTriggerRef}
            remoteInstallOpen={remoteOpen}
            remoteBusy={remoteBusy}
            onToggleImport={() => {
              if (skillImportOpen) {
                closeSkillImport();
                return;
              }
              setRemoteOpen(false);
              setSkillImportOpen(true);
              setSkillImportScope('global');
              scanSkillImport('global');
            }}
            onToggleRemoteInstall={() => {
              setSkillImportOpen(false);
              setRemoteOpen((prev) => !prev);
            }}
            onUpdateRemoteSkill={updateRemoteSkill}
            onUninstallRemoteSkill={requestUninstallRemoteSkill}
            onToggleMaster={(checked) =>
              runAction((wsId) =>
                window.kapibala.resources.setSkillsEnabled({ workspaceId: wsId, enabled: checked }),
              )
            }
            onToggleSkill={(name, checked) =>
              runAction((wsId) =>
                window.kapibala.resources.setSkillDisabled({
                  workspaceId: wsId,
                  name,
                  disabled: !checked,
                }),
              )
            }
          />
        </>
      )}

      <ModalDialog
        open={Boolean(pendingUninstall)}
        onOpenChange={(open) => {
          if (!open) setPendingUninstall(null);
        }}
        title={t('skillRemote.uninstallTitle')}
        description={
          pendingUninstall
            ? t('skillRemote.uninstallDesc', { name: pendingUninstall.name })
            : undefined
        }
        initialFocusRef={cancelUninstallRef}
        footer={
          <>
            <Button
              ref={cancelUninstallRef}
              variant="outline"
              size="sm"
              onClick={() => setPendingUninstall(null)}
            >
              {t('memory.cancel')}
            </Button>
            <Button
              variant="danger"
              size="sm"
              loading={remoteBusy}
              onClick={confirmUninstallRemoteSkill}
            >
              {t('skillRemote.uninstallConfirm')}
            </Button>
          </>
        }
      />
    </div>
  );
}
