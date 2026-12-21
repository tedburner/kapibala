import { useCallback, useEffect, useRef, useState } from 'react';
import {
  SkillImportPanel,
  type SkillImportResultView,
  type SkillImportScanView,
  resourceImportKey,
} from './ResourceImportPanels.js';
import { withSettingsWatchdog } from './settings-helpers.js';

/** 两个设置入口共用技能导入流程。仅导入成功后刷新调用方的目录，关闭时将焦点交回原按钮。 */
export function useSkillImport(
  workspaceId: string | undefined,
  projectTrusted: boolean,
  loadResources: () => void,
) {
  const skillImportTriggerRef = useRef<HTMLButtonElement>(null);
  const [skillImportOpen, setSkillImportOpen] = useState(false);
  const [skillImportScope, setSkillImportScope] = useState<'global' | 'project'>('global');
  const [skillImportBusy, setSkillImportBusy] = useState(false);
  const [skillImportError, setSkillImportError] = useState('');
  const [skillImportScan, setSkillImportScan] = useState<SkillImportScanView>();
  const [skillImportSelected, setSkillImportSelected] = useState<ReadonlySet<string>>(new Set());
  const [skillImportResult, setSkillImportResult] = useState<SkillImportResultView>();

  useEffect(() => {
    if (!projectTrusted) setSkillImportScope('global');
  }, [projectTrusted]);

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
        loadResources();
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
      projectTrusted={projectTrusted}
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

  function toggleImport() {
    if (skillImportOpen) return closeSkillImport();
    setSkillImportOpen(true);
    setSkillImportScope('global');
    scanSkillImport('global');
  }
  return {
    skillImportPanel,
    skillImportBusy,
    skillImportTriggerRef,
    skillImportOpen,
    setSkillImportOpen,
    toggleImport,
  };
}
