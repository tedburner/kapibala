import type { ViewFileDiff } from '@kiturone/kapibala-host/view-model';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '../../i18n.js';
import { type DiffLineAnnotation, useDiffAnnotationStore } from '../../stores/index.js';
import { EmptyState } from '../../ui/index.js';
import {
  DiffAnnotationCard,
  DiffAnnotationComposerCard,
  type DiffDraftAnchor,
  DiffReviewFindingCard,
  type DiffReviewFindingDisposition,
  type DiffReviewFindingItem,
  type DiffReviewFindingSeverity,
  DiffUnmatchedFindingsSummary,
  buildPromotedFindingComment,
} from './DiffInlineCards.js';
import type { DiffViewMode } from './DiffTab.js';
import {
  type ParsedDiffRow,
  type SplitDiffPair,
  buildSplitDiffRows,
  parseUnifiedDiffPatch,
} from './diff-parser.js';

export type { DiffReviewFindingDisposition, DiffReviewFindingItem, DiffReviewFindingSeverity };

type FlatDiffRow =
  | { readonly kind: 'hunk_header'; readonly id: string; readonly header: string }
  | { readonly kind: 'unified_row'; readonly id: string; readonly row: ParsedDiffRow }
  | { readonly kind: 'split_row'; readonly id: string; readonly pair: SplitDiffPair }
  | { readonly kind: 'annotation_composer'; readonly id: string; readonly anchor: DiffDraftAnchor }
  | {
      readonly kind: 'annotation_card';
      readonly id: string;
      readonly annotation: DiffLineAnnotation;
    }
  | {
      readonly kind: 'review_finding_card';
      readonly id: string;
      readonly finding: DiffReviewFindingItem;
    };

/**
 * `DiffPatchViewport` 入参契约：
 * 基于 `@tanstack/react-virtual` 虚拟化展示单文件 Unified/Split 补丁行、人工批注与 AI 审查问题卡。
 */
export interface DiffPatchViewportProps {
  readonly file: ViewFileDiff;
  readonly viewMode: DiffViewMode;
  readonly sessionKey?: string;
  /** 关联到当前文件的 AI 审查问题列表（按 `finding.path === file.path` 过滤）。 */
  readonly reviewFindings?: readonly DiffReviewFindingItem[];
  /** 用户对 AI 审查问题执行采纳回传或驳回时的回调。 */
  readonly onDispositionFinding?: (
    findingId: string,
    disposition: DiffReviewFindingDisposition,
  ) => void;
  /** 用户将 AI 审查问题一键转为可编辑批注时的回调；缺省且有 `sessionKey` 时直接写入本地批注 Store。 */
  readonly onPromoteFindingToAnnotation?: (finding: DiffReviewFindingItem) => void;
  /** 外部联动跳转目标代码行，驱动虚拟列表滚动居中并高亮对应行。 */
  readonly focusLine?: { readonly side?: 'old' | 'new'; readonly line: number } | null;
}

const EMPTY_ANNOTATIONS: readonly DiffLineAnnotation[] = Object.freeze([]);
const EMPTY_FINDINGS: readonly DiffReviewFindingItem[] = Object.freeze([]);

function matchesFocusLine(
  item: FlatDiffRow,
  focusLine: { readonly side?: 'old' | 'new'; readonly line: number } | null | undefined,
): boolean {
  if (!focusLine) return false;
  if (item.kind === 'unified_row') {
    if (focusLine.side === 'old') return item.row.oldLine === focusLine.line;
    if (focusLine.side === 'new') return item.row.newLine === focusLine.line;
    return item.row.newLine === focusLine.line || item.row.oldLine === focusLine.line;
  }
  if (item.kind === 'split_row') {
    if (focusLine.side === 'old') return item.pair.left?.oldLine === focusLine.line;
    if (focusLine.side === 'new') return item.pair.right?.newLine === focusLine.line;
    return (
      item.pair.right?.newLine === focusLine.line || item.pair.left?.oldLine === focusLine.line
    );
  }
  return false;
}

/**
 * 虚拟化补丁代码视口：将多 hunk 补丁、行级人工批注与行内 AI 审查问题卡展平为定序虚拟行列表；
 * 未命中可见 hunk 的文件级审查问题归集到视口顶部紧凑摘要区，避免丢失审阅线索。
 */
export function DiffPatchViewport({
  file,
  viewMode,
  sessionKey,
  reviewFindings = EMPTY_FINDINGS,
  onDispositionFinding,
  onPromoteFindingToAnnotation,
  focusLine,
}: DiffPatchViewportProps) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  const allAnnotations = useDiffAnnotationStore((s) =>
    sessionKey ? (s.bySession[sessionKey] ?? EMPTY_ANNOTATIONS) : EMPTY_ANNOTATIONS,
  );
  const addAnnotation = useDiffAnnotationStore((s) => s.addAnnotation);
  const removeAnnotation = useDiffAnnotationStore((s) => s.removeAnnotation);
  const updateAnnotation = useDiffAnnotationStore((s) => s.updateAnnotation);

  const [draftAnchor, setDraftAnchor] = useState<DiffDraftAnchor | null>(null);
  const [draftText, setDraftText] = useState('');
  const [editing, setEditing] = useState<{ id: string; text: string }>();
  const activeDraftAnchor =
    draftAnchor && draftAnchor.filePath === file.path && draftAnchor.viewMode === viewMode
      ? draftAnchor
      : null;

  const fileAnnotations = useMemo(
    () => allAnnotations.filter((item) => item.filePath === file.path),
    [allAnnotations, file.path],
  );
  const fileFindings = useMemo(
    () => reviewFindings.filter((item) => item.path === file.path),
    [reviewFindings, file.path],
  );
  const parsedHunks = useMemo(
    () => (!file.binary ? parseUnifiedDiffPatch(file.patch) : []),
    [file.binary, file.patch],
  );

  const { flatDiffRows, unmatchedFindings } = useMemo(() => {
    const out: FlatDiffRow[] = [];
    const matchedAnnotationIds = new Set<string>();
    const matchedFindingIds = new Set<string>();

    const appendInlineCardsForLine = (side: 'old' | 'new', line: number | null | undefined) => {
      if (line === undefined || line === null) return;
      for (const finding of fileFindings) {
        const anchorLine = finding.endLine > 0 ? finding.endLine : finding.startLine;
        if (finding.side === side && anchorLine === line && !matchedFindingIds.has(finding.id)) {
          matchedFindingIds.add(finding.id);
          out.push({ kind: 'review_finding_card', id: `finding:${finding.id}`, finding });
        }
      }
      for (const ann of fileAnnotations) {
        if (ann.side === side && ann.endLine === line && !matchedAnnotationIds.has(ann.id)) {
          matchedAnnotationIds.add(ann.id);
          out.push({ kind: 'annotation_card', id: `ann:${ann.id}`, annotation: ann });
        }
      }
    };

    for (const hunk of parsedHunks) {
      out.push({ kind: 'hunk_header', id: hunk.id, header: hunk.header });
      if (viewMode === 'unified') {
        for (const row of hunk.rows) {
          out.push({ kind: 'unified_row', id: row.id, row });
          const side: 'old' | 'new' = row.kind === 'del' ? 'old' : 'new';
          const line = side === 'old' ? row.oldLine : row.newLine;
          if (row.kind === 'context') appendInlineCardsForLine('old', row.oldLine);
          appendInlineCardsForLine(side, line);
          if (activeDraftAnchor?.rowId === row.id) {
            out.push({
              kind: 'annotation_composer',
              id: `draft:${row.id}`,
              anchor: activeDraftAnchor,
            });
          }
        }
      } else {
        for (const pair of buildSplitDiffRows(hunk)) {
          out.push({ kind: 'split_row', id: pair.id, pair });
          appendInlineCardsForLine('old', pair.left?.oldLine);
          appendInlineCardsForLine('new', pair.right?.newLine);
          if (activeDraftAnchor?.rowId === pair.id) {
            out.push({
              kind: 'annotation_composer',
              id: `draft:${pair.id}`,
              anchor: activeDraftAnchor,
            });
          }
        }
      }
    }

    const unmatched = fileFindings.filter((item) => !matchedFindingIds.has(item.id));
    return { flatDiffRows: out as readonly FlatDiffRow[], unmatchedFindings: unmatched };
  }, [activeDraftAnchor, fileAnnotations, fileFindings, parsedHunks, viewMode]);

  const focusedRowIndex = useMemo(() => {
    if (!focusLine) return -1;
    return flatDiffRows.findIndex((item) => matchesFocusLine(item, focusLine));
  }, [flatDiffRows, focusLine]);

  const diffViewportRef = useRef<HTMLDivElement | null>(null);
  const diffVirtualizer = useVirtualizer({
    count: flatDiffRows.length,
    getScrollElement: () => diffViewportRef.current,
    estimateSize: (index) => {
      const kind = flatDiffRows[index]?.kind;
      if (kind === 'review_finding_card') return 132;
      if (kind === 'annotation_composer') return 108;
      if (kind === 'annotation_card') return 64;
      return kind === 'hunk_header' ? 28 : 22;
    },
    overscan: 20,
    initialRect: { width: 760, height: 600 },
    getItemKey: (index) => flatDiffRows[index]?.id ?? index,
  });

  useEffect(() => {
    if (focusedRowIndex < 0) return;
    diffVirtualizer.scrollToIndex(focusedRowIndex, { align: 'center' });
  }, [diffVirtualizer, focusedRowIndex]);

  /** Shift 只在同一文件同一侧延伸选择，保留已输入内容并按源码顺序提取可见片段。 */
  const openComposer = (
    extend: boolean,
    anchor: Omit<DiffDraftAnchor, 'filePath' | 'viewMode'>,
  ) => {
    if (extend && activeDraftAnchor?.side === anchor.side) {
      const firstLine = activeDraftAnchor.firstLine ?? activeDraftAnchor.lineNumber;
      const start = Math.min(firstLine, anchor.lineNumber);
      const end = Math.max(firstLine, anchor.lineNumber);
      const codeSnippet = parsedHunks
        .flatMap((h) => h.rows)
        .filter((row) => {
          const n = anchor.side === 'old' ? row.oldLine : row.newLine;
          return n !== null && n >= start && n <= end;
        })
        .map((row) => row.content)
        .join('\n');
      setDraftAnchor({ ...anchor, firstLine, codeSnippet, filePath: file.path, viewMode });
      return;
    }
    setDraftAnchor({ ...anchor, filePath: file.path, viewMode });
    setDraftText('');
  };

  const commitDraft = () => {
    if (!sessionKey || !activeDraftAnchor || !draftText.trim()) return;
    addAnnotation({
      sessionKey,
      filePath: activeDraftAnchor.filePath,
      side: activeDraftAnchor.side,
      startLine: activeDraftAnchor.firstLine ?? activeDraftAnchor.lineNumber,
      endLine: activeDraftAnchor.lineNumber,
      codeSnippet: activeDraftAnchor.codeSnippet,
      comment: draftText.trim(),
    });
    setDraftAnchor(null);
    setDraftText('');
  };

  const promoteFindingHandler =
    onPromoteFindingToAnnotation || sessionKey
      ? (finding: DiffReviewFindingItem) => {
          if (onPromoteFindingToAnnotation) {
            onPromoteFindingToAnnotation(finding);
            return;
          }
          if (!sessionKey) return;
          addAnnotation({
            sessionKey,
            filePath: finding.path,
            side: finding.side,
            startLine: Math.max(1, finding.startLine),
            endLine: Math.max(1, finding.endLine || finding.startLine),
            codeSnippet: finding.evidence ?? '',
            comment: buildPromotedFindingComment(finding, isEn),
          });
        }
      : undefined;

  const renderRowAnnotateBtn = (
    lineNo: number,
    anchor: Omit<DiffDraftAnchor, 'filePath' | 'viewMode'>,
  ) => (
    <button
      type="button"
      className="mr-0.5 opacity-0 group-hover:opacity-100 focus:opacity-100"
      title={isEn ? 'Add review note' : '添加行级批注'}
      aria-label={isEn ? `Annotate line ${lineNo}` : `批注第 ${lineNo} 行`}
      onClick={(event) => openComposer(event.shiftKey, anchor)}
    >
      +
    </button>
  );

  return (
    <div ref={diffViewportRef} className="kpbl-diff-viewport">
      {file.truncated ? (
        <div data-tone="warning" className="kpbl-wb-banner">
          <span>{t('diff.patchTruncated')}</span>
        </div>
      ) : null}

      <DiffUnmatchedFindingsSummary
        findings={unmatchedFindings}
        isEn={isEn}
        onDispositionFinding={onDispositionFinding}
        onPromoteFindingToAnnotation={promoteFindingHandler}
      />

      {file.binary ? (
        <div className="p-4">
          <EmptyState
            icon="file"
            title={t('diff.binaryTitle')}
            description={t('diff.binaryDesc')}
          />
        </div>
      ) : flatDiffRows.length === 0 ? (
        <div className="p-4">
          <EmptyState icon="info" title={t('diff.noTextDiff')} />
        </div>
      ) : (
        <div
          className="kpbl-diff-hunk"
          style={{
            position: 'relative',
            width: '100%',
            height: `${diffVirtualizer.getTotalSize()}px`,
          }}
        >
          {diffVirtualizer.getVirtualItems().map((virtualRow) => {
            const item = flatDiffRows[virtualRow.index];
            if (!item) return null;
            const isFocused = virtualRow.index === focusedRowIndex;
            return (
              <div
                key={virtualRow.key}
                data-index={virtualRow.index}
                ref={diffVirtualizer.measureElement}
                style={{
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  width: '100%',
                  transform: `translateY(${virtualRow.start}px)`,
                }}
              >
                {item.kind === 'hunk_header' ? (
                  <div className="kpbl-diff-hunk-header">{item.header}</div>
                ) : item.kind === 'annotation_composer' ? (
                  <DiffAnnotationComposerCard
                    anchor={item.anchor}
                    draftText={draftText}
                    isEn={isEn}
                    onChangeText={setDraftText}
                    onCancel={() => {
                      setDraftAnchor(null);
                      setDraftText('');
                    }}
                    onCommit={commitDraft}
                  />
                ) : item.kind === 'annotation_card' ? (
                  <DiffAnnotationCard
                    annotation={item.annotation}
                    sessionKey={sessionKey}
                    isEn={isEn}
                    editing={editing}
                    onStartEdit={(id, text) => setEditing({ id, text })}
                    onChangeEditText={(id, text) => setEditing({ id, text })}
                    onSaveEdit={(id, text) => {
                      if (sessionKey) updateAnnotation(sessionKey, id, text);
                      setEditing(undefined);
                    }}
                    onCancelEdit={() => setEditing(undefined)}
                    onDelete={(id) => {
                      if (sessionKey) removeAnnotation(sessionKey, id);
                    }}
                  />
                ) : item.kind === 'review_finding_card' ? (
                  <DiffReviewFindingCard
                    finding={item.finding}
                    isEn={isEn}
                    onDispositionFinding={onDispositionFinding}
                    onPromoteFindingToAnnotation={promoteFindingHandler}
                  />
                ) : item.kind === 'unified_row' ? (
                  <div
                    data-kind={item.row.kind}
                    data-focused={isFocused ? 'true' : undefined}
                    className="kpbl-diff-row group"
                  >
                    <span className="kpbl-diff-lineno">
                      {sessionKey && (item.row.newLine ?? item.row.oldLine) !== null
                        ? renderRowAnnotateBtn((item.row.newLine ?? item.row.oldLine)!, {
                            rowId: item.row.id,
                            side: item.row.kind === 'del' ? 'old' : 'new',
                            lineNumber:
                              (item.row.kind === 'del' ? item.row.oldLine : item.row.newLine) ??
                              item.row.oldLine ??
                              1,
                            codeSnippet: item.row.content,
                          })
                        : null}
                      {item.row.oldLine ?? ''}
                    </span>
                    <span className="kpbl-diff-lineno">{item.row.newLine ?? ''}</span>
                    <span className="kpbl-diff-sign">{item.row.sign}</span>
                    <code className="kpbl-diff-code">{item.row.content}</code>
                  </div>
                ) : (
                  <div
                    data-focused={isFocused ? 'true' : undefined}
                    className="kpbl-diff-split-row"
                  >
                    {([item.pair.left, item.pair.right] as const).map((cell, side) => {
                      const lineNo = side === 0 ? cell?.oldLine : cell?.newLine;
                      return (
                        <div
                          key={side === 0 ? 'l' : 'r'}
                          data-kind={cell?.kind}
                          data-empty={cell ? undefined : 'true'}
                          className="kpbl-diff-cell group"
                        >
                          <span className="kpbl-diff-lineno">
                            {sessionKey && cell && lineNo !== undefined && lineNo !== null
                              ? renderRowAnnotateBtn(lineNo, {
                                  rowId: item.pair.id,
                                  side: side === 0 ? 'old' : 'new',
                                  lineNumber: lineNo,
                                  codeSnippet: cell.content,
                                })
                              : null}
                            {lineNo ?? ''}
                          </span>
                          <span className="kpbl-diff-sign">{cell?.sign ?? ''}</span>
                          <code className="kpbl-diff-code">{cell?.content ?? ''}</code>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
