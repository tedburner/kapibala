import { useState } from 'react';
import type { Output } from '../../../shared/contracts.js';
import { useI18n } from '../../i18n.js';
import { Badge, Button } from '../../ui/index.js';

type Candidate = Output<'collab.scanExternalHistory'>['candidates'][number];

/** 外部 CLI（Claude Code / Codex）历史发现与一次性导入区块 Props。 */
export interface ExternalHistoryImportSectionProps {
  readonly workspaceId?: string;
  readonly hostDown?: boolean;
  readonly onImported?: () => void;
  readonly report?: (message: string) => void;
}

/**
 * 归档与历史设置页附加区块：按需只读扫描本机 Claude Code / Codex JSONL 历史，
 * 预览后一次性导入为当前工作区的全新 Kapibala 原生会话副本，绝不修改源文件。
 */
export function ExternalHistoryImportSection({
  workspaceId,
  hostDown = false,
  onImported,
  report,
}: ExternalHistoryImportSectionProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [scanned, setScanned] = useState(false);
  const [busy, setBusy] = useState(false);

  const handleScan = async () => {
    setBusy(true);
    try {
      const res = await window.kapibala.v0115.scanExternalHistory({ source: 'all' });
      setCandidates(res.candidates);
      setScanned(true);
      if (res.diagnostics.length > 0) {
        report?.(res.diagnostics[0]!);
      }
    } catch (err) {
      report?.(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleImport = async (item: Candidate) => {
    if (!workspaceId) {
      report?.(isEn ? 'Please select a workspace first.' : '请先选择一个工作区后再导入历史。');
      return;
    }
    setBusy(true);
    try {
      const res = await window.kapibala.v0115.importExternalHistory({
        workspaceId,
        source: item.source,
        externalId: item.externalId,
      });
      report?.(
        isEn
          ? `Imported ${res.importedMessages} messages into session ${res.conversationId}.`
          : `已导入 ${res.importedMessages} 条消息至新会话 ${res.conversationId}（源文件未修改）。`,
      );
      onImported?.();
    } catch (err) {
      report?.(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="kpbl-settings-section" data-testid="external-history-import-section">
      <div className="kpbl-settings-section-head">
        <h3>
          {isEn ? 'Import Claude Code / Codex History' : '导入本机 Claude Code / Codex 历史会话'}
        </h3>
        <Button
          size="sm"
          variant="outline"
          disabled={hostDown || busy}
          onClick={() => void handleScan()}
        >
          {busy
            ? isEn
              ? 'Scanning…'
              : '扫描中…'
            : isEn
              ? 'Scan Local CLI History'
              : '只读扫描本机历史'}
        </Button>
      </div>
      <p className="kpbl-settings-hint">
        {isEn
          ? 'Read-only scan of ~/.claude/projects and ~/.codex/sessions. Imports a one-time copy into Kapibala without modifying source files.'
          : '仅按需只读扫描 ~/.claude/projects 与 ~/.codex/sessions，一次性导入为 Kapibala 原生会话副本，不修改源文件、不双向同步。'}
      </p>
      {scanned && candidates.length === 0 ? (
        <p className="kpbl-settings-hint">
          {isEn ? 'No importable sessions found.' : '未在本机发现可导入的外部 CLI 历史会话。'}
        </p>
      ) : null}
      {candidates.slice(0, 20).map((item) => (
        <div key={`${item.source}:${item.externalId}`} className="kpbl-pool-row">
          <span>
            <Badge tone="neutral">{item.source}</Badge> {item.title} ({item.messageCount})
          </span>
          <Button
            size="sm"
            variant="ghost"
            disabled={hostDown || busy || !workspaceId}
            onClick={() => void handleImport(item)}
          >
            {isEn ? 'Import' : '导入'}
          </Button>
        </div>
      ))}
    </section>
  );
}
