import { useCallback, useEffect, useRef, useState } from 'react';
import { EmptyState } from '../../ui/index.js';
import { SkillsSection } from './McpServerSection.js';
import {
  SkillImportPanel,
  type SkillImportResultView,
  type SkillImportScanView,
  resourceImportKey,
} from './ResourceImportPanels.js';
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

  return (
    <div className="kpbl-settings-stack">
      {!workspaceId ? (
        <EmptyState
          icon="sparkle"
          title="暂无可用工作区上下文"
          description="请先打开默认空间或受信项目工作区以读取技能清单。"
        />
      ) : null}

      {resError ? (
        <div role="alert" className="kpbl-settings-banner" data-tone="danger">
          <span>{resError}</span>
        </div>
      ) : null}

      <SkillsSection
        workspaceId={workspaceId}
        resSkills={resSkills}
        busy={resBusy}
        hostDown={hostDown}
        importPanel={skillImportPanel}
        importBusy={skillImportBusy}
        importTriggerRef={skillImportTriggerRef}
        onToggleImport={() => {
          if (skillImportOpen) {
            closeSkillImport();
            return;
          }
          setSkillImportOpen(true);
          setSkillImportScope('global');
          scanSkillImport('global');
        }}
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
    </div>
  );
}
