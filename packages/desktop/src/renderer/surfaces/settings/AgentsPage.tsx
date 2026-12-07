import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Badge,
  Button,
  EmptyState,
  ModalDialog,
  SettingRow,
  SettingSection,
} from '../../ui/index.js';
import {
  type AgentImportResultView,
  type AgentImportScanView,
  type AgentInspectView,
  type AgentView,
  type AgentsCatalog,
  withSettingsWatchdog,
} from './settings-helpers.js';

/** `AgentsPage` 入参契约：管理 `.kapibala/agents` 与 `.agents/agents` 声明式自定义子代理。 */
export interface AgentsPageProps {
  readonly active?: boolean;
  readonly workspaceId?: string;
  readonly hostDown?: boolean;
  readonly report?: (message: string) => void;
  readonly initialAgents?: AgentsCatalog;
}

const IMPORT_KEY = (agent: { harness: string; name: string }) => `${agent.harness}/${agent.name}`;

function originLabel(agent: AgentView): string {
  if (agent.origin === 'plugin') return `插件 · ${agent.scope === 'project' ? '项目' : '全局'}`;
  if (agent.origin === 'agents')
    return `开放 .agents · ${agent.scope === 'project' ? '项目' : '全局'}`;
  return `Kapibala · ${agent.scope === 'project' ? '项目' : '全局'}`;
}

/** 壳内设置中心「自定义代理」独立设置页：目录、详情与跨生态导入。 */
export function AgentsPage({
  active = true,
  workspaceId,
  hostDown = false,
  report,
  initialAgents,
}: AgentsPageProps) {
  const [catalog, setCatalog] = useState<AgentsCatalog | undefined>(initialAgents);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [inspect, setInspect] = useState<AgentInspectView>();
  const [inspectOpen, setInspectOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [importScope, setImportScope] = useState<'global' | 'project'>('global');
  const [importScan, setImportScan] = useState<AgentImportScanView>();
  const [importSelected, setImportSelected] = useState<ReadonlySet<string>>(new Set());
  const [importBusy, setImportBusy] = useState(false);
  const [importError, setImportError] = useState('');
  const [importResult, setImportResult] = useState<AgentImportResultView>();

  const available = Boolean(workspaceId) && !hostDown;

  const loadAgents = useCallback(() => {
    if (!workspaceId || hostDown || typeof window === 'undefined' || !window.kapibala) return;
    void window.kapibala.resources
      .readAgents(workspaceId)
      .then((value) => {
        setCatalog(value);
        setError('');
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : '读取自定义代理失败。';
        setError(message);
        report?.(message);
      });
  }, [hostDown, report, workspaceId]);

  useEffect(() => {
    if (active) loadAgents();
  }, [active, loadAgents]);

  const diagnostics = useMemo(() => {
    if (!catalog) return [];
    return [
      ...catalog.diagnostics,
      ...catalog.agents.flatMap((agent) =>
        agent.diagnostics.map((item) => ({ ...item, message: `${agent.name}: ${item.message}` })),
      ),
    ];
  }, [catalog]);

  function openInspect(name: string): void {
    if (!workspaceId || hostDown || typeof window === 'undefined' || !window.kapibala) return;
    setBusy(true);
    void withSettingsWatchdog(
      window.kapibala.resources.inspectAgent({ workspaceId, name }),
      '读取代理详情超时',
    )
      .then((value) => {
        setInspect(value);
        setInspectOpen(true);
      })
      .catch((err: unknown) => report?.(err instanceof Error ? err.message : '读取代理详情失败。'))
      .finally(() => setBusy(false));
  }

  function scanImports(scope: 'global' | 'project'): void {
    if (!workspaceId || hostDown || typeof window === 'undefined' || !window.kapibala) return;
    setImportScope(scope);
    setImportScan(undefined);
    setImportResult(undefined);
    setImportError('');
    setImportBusy(true);
    void withSettingsWatchdog(
      window.kapibala.resources.scanAgentImports({ workspaceId, scope }),
      '扫描外部代理超时',
      30_000,
    )
      .then((scan) => {
        setImportScan(scan);
        setImportSelected(new Set(scan.candidates.map(IMPORT_KEY)));
      })
      .catch((err: unknown) =>
        setImportError(err instanceof Error ? err.message : '扫描外部代理失败。'),
      )
      .finally(() => setImportBusy(false));
  }

  function executeImport(): void {
    if (
      !workspaceId ||
      !importScan ||
      importBusy ||
      typeof window === 'undefined' ||
      !window.kapibala
    )
      return;
    const items = importScan.candidates
      .filter((candidate) => importSelected.has(IMPORT_KEY(candidate)))
      .map((candidate) => ({
        harness: candidate.harness,
        name: candidate.name,
        sourceDigest: candidate.sourceDigest,
      }));
    if (!items.length) {
      setImportError('请至少选择一个候选代理。');
      return;
    }
    setImportBusy(true);
    setImportError('');
    void withSettingsWatchdog(
      window.kapibala.resources.importAgents({
        workspaceId,
        scope: importScope,
        items,
      }),
      '代理导入超时',
      30_000,
    )
      .then((result) => {
        setImportResult(result);
        loadAgents();
      })
      .catch((err: unknown) =>
        setImportError(err instanceof Error ? err.message : '导入代理失败。'),
      )
      .finally(() => setImportBusy(false));
  }

  function toggleCandidate(key: string): void {
    setImportSelected((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  return (
    <div className="kpbl-settings-stack">
      <SettingSection
        title="自定义代理（Custom Agents）"
        description="按 4 层优先级扫描 `.kapibala/agents`、`.agents/agents`、全局代理目录与已激活插件包；项目代理需项目信任后才可用。"
        actions={
          <Button
            variant="outline"
            size="sm"
            disabled={!available}
            onClick={() => {
              setImportOpen(true);
              scanImports(importScope);
            }}
          >
            导入外部代理
          </Button>
        }
      >
        {!available ? (
          <EmptyState
            icon="cpu"
            title={workspaceId ? '宿主未连接' : '暂无可用工作区上下文'}
            description="连接宿主后即可查看与导入声明式自定义代理。"
          />
        ) : !catalog ? (
          <EmptyState icon="cpu" title="正在读取代理目录…" />
        ) : catalog.agents.length === 0 ? (
          <EmptyState
            icon="cpu"
            title="尚未发现自定义代理"
            description="在 `.kapibala/agents/<name>.md` 或 `.agents/agents/<name>.md` 放置带 Frontmatter 的 Markdown，或从 Claude Code / Codex / OpenCode 一次性导入。"
          />
        ) : (
          catalog.agents.map((agent) => (
            <SettingRow
              key={`${agent.scope}:${agent.origin}:${agent.name}`}
              align="start"
              title={
                <span className="flex flex-wrap items-center gap-1">
                  {agent.name}
                  <Badge tone="neutral">{agent.mode}</Badge>
                  <Badge tone="neutral">{agent.role}</Badge>
                  <Badge tone={agent.available ? 'success' : 'warning'}>
                    {agent.available ? originLabel(agent) : '不可用'}
                  </Badge>
                </span>
              }
              description={
                <>
                  {agent.description}
                  {agent.unavailableReason ? (
                    <span className="block">原因：{agent.unavailableReason}</span>
                  ) : null}
                </>
              }
              control={
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={() => openInspect(agent.name)}
                >
                  详情
                </Button>
              }
            />
          ))
        )}
        {diagnostics.length ? (
          <SettingRow
            align="start"
            title="发现诊断"
            description={diagnostics.map((item) => `${item.code}: ${item.message}`).join('；')}
          />
        ) : null}
        {error ? <SettingRow align="start" title="读取失败" description={error} /> : null}
      </SettingSection>

      <ModalDialog
        open={inspectOpen}
        onOpenChange={setInspectOpen}
        title={inspect ? `代理详情 · ${inspect.agent.name}` : '代理详情'}
        description={inspect ? originLabel(inspect.agent) : undefined}
        width="lg"
      >
        {inspect ? (
          <div className="kpbl-settings-stack">
            <SettingRow title="描述" description={inspect.agent.description} />
            <SettingRow
              title="声明"
              description={[
                `模式 ${inspect.agent.mode}`,
                `角色 ${inspect.agent.role}`,
                inspect.agent.model ? `模型 ${inspect.agent.model}` : '',
                inspect.agent.effort ? `推理力度 ${inspect.agent.effort}` : '',
                inspect.agent.tools?.length ? `工具 ${inspect.agent.tools.join(', ')}` : '',
                inspect.agent.skills?.length ? `预加载技能 ${inspect.agent.skills.join(', ')}` : '',
              ]
                .filter(Boolean)
                .join(' · ')}
            />
            {inspect.instructionsPreview ? (
              <SettingRow
                align="start"
                title="正文预览"
                description={
                  <pre className="whitespace-pre-wrap break-words">
                    {inspect.instructionsPreview}
                  </pre>
                }
              />
            ) : null}
          </div>
        ) : null}
      </ModalDialog>

      <ModalDialog
        open={importOpen}
        onOpenChange={(open) => {
          setImportOpen(open);
          if (!open) setImportResult(undefined);
        }}
        title="导入外部代理"
        description="从 Claude Code / Codex / OpenCode 一次性拷贝进自有 `.kapibala/agents`；可执行字段会被剥离。"
        width="lg"
        footer={
          <>
            <Button variant="ghost" onClick={() => setImportOpen(false)}>
              关闭
            </Button>
            <Button
              variant="solid"
              disabled={importBusy || !importScan?.candidates.length}
              onClick={executeImport}
            >
              {importBusy ? '处理中…' : '导入所选'}
            </Button>
          </>
        }
      >
        <div className="kpbl-settings-stack">
          <div className="flex items-center gap-2">
            <Button
              variant={importScope === 'global' ? 'solid' : 'outline'}
              size="sm"
              disabled={importBusy}
              onClick={() => scanImports('global')}
            >
              导入到全局
            </Button>
            <Button
              variant={importScope === 'project' ? 'solid' : 'outline'}
              size="sm"
              disabled={importBusy || (catalog ? !catalog.projectTrusted : false)}
              onClick={() => scanImports('project')}
            >
              导入到项目
            </Button>
          </div>
          {importError ? <p className="kpbl-field-hint">{importError}</p> : null}
          {importResult ? (
            <p className="kpbl-field-hint">
              导入 {importResult.imported} 个，未变 {importResult.unchanged} 个，冲突{' '}
              {importResult.skippedConflict} 个，失败 {importResult.failed} 个。
            </p>
          ) : null}
          {importScan?.partial ? (
            <p className="kpbl-field-hint">来源候选超过扫描上限，仅展示前 256 个。</p>
          ) : null}
          {importBusy && !importScan ? (
            <EmptyState icon="cpu" title="正在扫描外部代理…" />
          ) : importScan && importScan.candidates.length === 0 ? (
            <EmptyState icon="cpu" title="未发现可导入的外部代理" />
          ) : (
            importScan?.candidates.map((candidate) => {
              const key = IMPORT_KEY(candidate);
              return (
                <SettingRow
                  key={key}
                  align="start"
                  title={
                    <span className="flex flex-wrap items-center gap-1">
                      <input
                        type="checkbox"
                        aria-label={`选择 ${candidate.name}`}
                        checked={importSelected.has(key)}
                        onChange={() => toggleCandidate(key)}
                      />
                      {candidate.name}
                      <Badge tone="neutral">{candidate.harness}</Badge>
                      <Badge tone={candidate.conflict === 'none' ? 'success' : 'warning'}>
                        {candidate.conflict === 'none' ? '可导入' : '已存在'}
                      </Badge>
                      {candidate.unpublished ? <Badge tone="warning">不可发布</Badge> : null}
                    </span>
                  }
                  description={
                    <>
                      {candidate.description}
                      {candidate.strippedFields.length ? (
                        <span className="block">已剥离：{candidate.strippedFields.join(', ')}</span>
                      ) : null}
                      {candidate.unpublished ? (
                        <span className="block">原因：{candidate.unpublished}</span>
                      ) : null}
                    </>
                  }
                />
              );
            })
          )}
        </div>
      </ModalDialog>
    </div>
  );
}
