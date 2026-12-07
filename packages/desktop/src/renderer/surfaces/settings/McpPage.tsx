import { useCallback, useEffect, useState } from 'react';
import type { Inspection } from '../../../shared/observations.js';
import { EmptyState } from '../../ui/index.js';
import { type McpFormDraft, McpServerModal } from './McpServerModal.js';
import { McpServerSection } from './McpServerSection.js';
import {
  McpImportPanel,
  type McpImportResultView,
  type McpImportScanView,
  resourceImportKey,
} from './ResourceImportPanels.js';
import { type McpCatalog, withSettingsWatchdog } from './settings-helpers.js';

/** `McpPage` 入参契约：独立承载 MCP 服务器 4 层管理、启动批准与跨工具导入面板。 */
export interface McpPageProps {
  readonly active?: boolean;
  readonly workspaceId?: string;
  readonly inspection?: Inspection;
  readonly hostDown?: boolean;
  readonly report?: (message: string) => void;
  readonly initialMcp?: McpCatalog;
}

/** 壳内设置中心「MCP 服务」独立设置页。 */
export function McpPage({
  active = true,
  workspaceId,
  inspection,
  hostDown = false,
  report,
  initialMcp,
}: McpPageProps) {
  const [resMcp, setResMcp] = useState<McpCatalog | undefined>(initialMcp);
  const [mcpDraft, setMcpDraft] = useState<McpFormDraft>();
  const [resBusy, setResBusy] = useState(false);
  const [resError, setResError] = useState('');

  const [mcpImportOpen, setMcpImportOpen] = useState(false);
  const [mcpImportScope, setMcpImportScope] = useState<'global' | 'project'>('global');
  const [mcpImportOverwrite, setMcpImportOverwrite] = useState(false);
  const [mcpImportBusy, setMcpImportBusy] = useState(false);
  const [mcpImportError, setMcpImportError] = useState('');
  const [mcpImportScan, setMcpImportScan] = useState<McpImportScanView>();
  const [mcpImportSelected, setMcpImportSelected] = useState<ReadonlySet<string>>(new Set());
  const [mcpImportResult, setMcpImportResult] = useState<McpImportResultView>();

  const loadMcp = useCallback(() => {
    if (!workspaceId || hostDown || typeof window === 'undefined' || !window.kapibala) return;
    void window.kapibala.resources
      .readMcp(workspaceId)
      .then(setResMcp)
      .catch((err: unknown) => report?.(err instanceof Error ? err.message : '读取 MCP 失败。'));
  }, [hostDown, report, workspaceId]);

  useEffect(() => {
    if (active) loadMcp();
  }, [active, loadMcp]);

  function runAction(action: (wsId: string) => Promise<unknown>): void {
    if (!workspaceId || resBusy || hostDown) return;
    setResBusy(true);
    setResError('');
    void action(workspaceId)
      .then(() => loadMcp())
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : 'MCP 操作失败。';
        setResError(msg);
        report?.(msg);
      })
      .finally(() => setResBusy(false));
  }

  const scanMcpImport = useCallback(
    (scope: 'global' | 'project') => {
      if (!workspaceId || typeof window === 'undefined' || !window.kapibala) return;
      setMcpImportScan(undefined);
      setMcpImportResult(undefined);
      setMcpImportError('');
      setMcpImportBusy(true);
      void withSettingsWatchdog(
        window.kapibala.resources.inspectMcpImport({ workspaceId, scope }),
        'MCP 来源扫描超时',
        30_000,
      )
        .then((scan) => {
          setMcpImportScan(scan);
          setMcpImportSelected(new Set(scan.candidates.map(resourceImportKey)));
        })
        .catch((err: unknown) =>
          setMcpImportError(err instanceof Error ? err.message : '扫描 MCP 失败。'),
        )
        .finally(() => setMcpImportBusy(false));
    },
    [workspaceId],
  );

  function executeMcpImport(singleKey?: string): void {
    if (!workspaceId || !mcpImportScan || mcpImportBusy) return;
    if (typeof window === 'undefined' || !window.kapibala) return;
    const picked = mcpImportScan.candidates
      .filter((item) =>
        singleKey
          ? resourceImportKey(item) === singleKey
          : mcpImportSelected.has(resourceImportKey(item)),
      )
      .map((item) => ({
        harness: item.harness,
        name: item.name,
        expectedSourceRef: item.sourceRef,
      }));
    if (picked.length === 0) {
      setMcpImportError('请至少选择一个候选服务器。');
      return;
    }
    setMcpImportBusy(true);
    setMcpImportError('');
    void withSettingsWatchdog(
      window.kapibala.resources.importMcp({
        workspaceId,
        scope: mcpImportScope,
        items: picked,
        ...(mcpImportOverwrite ? { overwrite: true } : {}),
      }),
      'MCP 导入超时',
      30_000,
    )
      .then((result) => {
        setMcpImportResult(result);
        loadMcp();
      })
      .catch((err: unknown) =>
        setMcpImportError(err instanceof Error ? err.message : '导入 MCP 失败。'),
      )
      .finally(() => setMcpImportBusy(false));
  }

  return (
    <div className="kpbl-settings-stack">
      {!workspaceId ? (
        <EmptyState
          icon="plugs-connected"
          title="暂无可用工作区上下文"
          description="请先打开默认空间或受信项目工作区以读取 MCP 清单。"
        />
      ) : (
        <>
          {resError && !mcpDraft ? (
            <div role="alert" className="kpbl-settings-banner" data-tone="danger">
              <span>{resError}</span>
            </div>
          ) : null}

          <McpServerSection
            workspaceId={workspaceId}
            resMcp={resMcp}
            inspection={inspection}
            busy={resBusy}
            hostDown={hostDown}
            onOpenImport={() => {
              setMcpImportOpen(true);
              setMcpImportScope('global');
              setMcpImportOverwrite(false);
              scanMcpImport('global');
            }}
            onOpenCreate={() =>
              setMcpDraft({
                scope: 'global',
                name: '',
                type: 'stdio',
                command: '',
                args: '',
                url: '',
              })
            }
            onOpenEdit={setMcpDraft}
            onApprove={(name) =>
              runAction((wsId) =>
                window.kapibala.resources.approveMcpServer({ workspaceId: wsId, name }),
              )
            }
            onRevoke={(name) =>
              runAction((wsId) =>
                window.kapibala.resources.revokeMcpServer({ workspaceId: wsId, name }),
              )
            }
            onToggle={(scope, name, enabled) =>
              runAction((wsId) =>
                window.kapibala.resources.toggleMcpServer({
                  workspaceId: wsId,
                  scope,
                  name,
                  enabled,
                }),
              )
            }
            onDelete={(scope, name) =>
              runAction((wsId) =>
                window.kapibala.resources.deleteMcpServer({ workspaceId: wsId, scope, name }),
              )
            }
          />
        </>
      )}

      {mcpImportOpen ? (
        <McpImportPanel
          projectTrusted={Boolean(resMcp?.projectTrusted)}
          scope={mcpImportScope}
          overwrite={mcpImportOverwrite}
          busy={mcpImportBusy}
          error={mcpImportError || undefined}
          scan={mcpImportScan}
          selectedKeys={mcpImportSelected}
          result={mcpImportResult}
          onClose={() => setMcpImportOpen(false)}
          onScopeChange={(next) => {
            setMcpImportScope(next);
            scanMcpImport(next);
          }}
          onOverwriteChange={setMcpImportOverwrite}
          onToggleKey={(key) =>
            setMcpImportSelected((curr) => {
              const next = new Set(curr);
              if (next.has(key)) next.delete(key);
              else next.add(key);
              return next;
            })
          }
          onSelectAll={() => {
            if (mcpImportScan) {
              setMcpImportSelected(new Set(mcpImportScan.candidates.map(resourceImportKey)));
            }
          }}
          onClearSelection={() => setMcpImportSelected(new Set())}
          onRunImport={executeMcpImport}
        />
      ) : null}

      <McpServerModal
        draft={mcpDraft}
        projectTrusted={Boolean(resMcp?.projectTrusted)}
        busy={resBusy}
        error={resError || undefined}
        onChangeDraft={setMcpDraft}
        onClearError={() => setResError('')}
        onSubmit={(submitted) => {
          const payload = {
            name: submitted.name.trim(),
            type: submitted.type,
            ...(submitted.keepTransport
              ? {}
              : submitted.type === 'stdio'
                ? { command: submitted.command.trim() }
                : { url: submitted.url.trim() }),
            ...(submitted.type === 'stdio' && !submitted.keepTransport && submitted.args.trim()
              ? { args: submitted.args.trim().split(/\s+/) }
              : {}),
          };
          runAction((wsId) =>
            window.kapibala.resources
              .saveMcpServer({
                workspaceId: wsId,
                scope: submitted.scope,
                editName: submitted.editName,
                ...(submitted.keepTransport ? { keepTransport: true } : {}),
                draft: payload,
              })
              .then((snapshot) => {
                setResMcp(snapshot);
                setMcpDraft(undefined);
              }),
          );
        }}
      />
    </div>
  );
}
