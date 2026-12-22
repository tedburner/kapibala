import type { ViewFileDiff } from '@kiturone/kapibala-host/view-model';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useMemo, useRef, useState } from 'react';
import { useI18n } from '../../i18n.js';
import { type DiffLineAnnotation, useDiffAnnotationStore } from '../../stores/index.js';
import { Button, EmptyState, IconButton } from '../../ui/index.js';
import type { DiffViewMode } from './DiffTab.js';
import {
  type ParsedDiffRow,
  type SplitDiffPair,
  buildSplitDiffRows,
  parseUnifiedDiffPatch,
} from './diff-parser.js';

interface DraftAnchor {
  readonly filePath: string;
  readonly viewMode: DiffViewMode;
  readonly rowId: string;
  readonly side: 'old' | 'new';
  readonly lineNumber: number;
  readonly firstLine?: number;
  readonly codeSnippet: string;
}

type FlatDiffRow =
  | { readonly kind: 'hunk_header'; readonly id: string; readonly header: string }
  | { readonly kind: 'unified_row'; readonly id: string; readonly row: ParsedDiffRow }
  | { readonly kind: 'split_row'; readonly id: string; readonly pair: SplitDiffPair }
  | { readonly kind: 'annotation_composer'; readonly id: string; readonly anchor: DraftAnchor }
  | {
      readonly kind: 'annotation_card';
      readonly id: string;
      readonly annotation: DiffLineAnnotation;
    };

/** `DiffPatchViewport` 入参契约：基于 `@tanstack/react-virtual` 虚拟化展示单文件 Unified/Split 补丁行与内联批注。 */
export interface DiffPatchViewportProps {
  readonly file: ViewFileDiff;
  readonly viewMode: DiffViewMode;
  readonly sessionKey?: string;
}

const EMPTY_ANNOTATIONS: readonly DiffLineAnnotation[] = Object.freeze([]);

/**
 * 虚拟化补丁代码视口：将多 hunk 补丁与行级批注统一展平为定序虚拟行列表，避免大 Diff 文件渲染阻塞主线程。
 */
export function DiffPatchViewport({ file, viewMode, sessionKey }: DiffPatchViewportProps) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  const allAnnotations = useDiffAnnotationStore((s) =>
    sessionKey ? (s.bySession[sessionKey] ?? EMPTY_ANNOTATIONS) : EMPTY_ANNOTATIONS,
  );
  const addAnnotation = useDiffAnnotationStore((s) => s.addAnnotation);
  const removeAnnotation = useDiffAnnotationStore((s) => s.removeAnnotation);

  const [draftAnchor, setDraftAnchor] = useState<DraftAnchor | null>(null);
  const [draftText, setDraftText] = useState('');
  const [editing, setEditing] = useState<{ id: string; text: string }>();
  const updateAnnotation = useDiffAnnotationStore((s) => s.updateAnnotation);
  const activeDraftAnchor =
    draftAnchor && draftAnchor.filePath === file.path && draftAnchor.viewMode === viewMode
      ? draftAnchor
      : null;

  const fileAnnotations = useMemo(
    () => allAnnotations.filter((item) => item.filePath === file.path),
    [allAnnotations, file.path],
  );

  const parsedHunks = useMemo(
    () => (!file.binary ? parseUnifiedDiffPatch(file.patch) : []),
    [file.binary, file.patch],
  );
  const flatDiffRows = useMemo<readonly FlatDiffRow[]>(() => {
    const out: FlatDiffRow[] = [];
    const matchedIds = new Set<string>();
    const appendAnnotationsForLine = (side: 'old' | 'new', line: number | null | undefined) => {
      if (line === undefined || line === null) return;
      for (const ann of fileAnnotations) {
        if (ann.side === side && ann.endLine === line && !matchedIds.has(ann.id)) {
          matchedIds.add(ann.id);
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
          if (row.kind === 'context') appendAnnotationsForLine('old', row.oldLine);
          appendAnnotationsForLine(side, line);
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
          appendAnnotationsForLine('old', pair.left?.oldLine);
          appendAnnotationsForLine('new', pair.right?.newLine);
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
    return out;
  }, [activeDraftAnchor, fileAnnotations, parsedHunks, viewMode]);

  const diffViewportRef = useRef<HTMLDivElement | null>(null);
  const diffVirtualizer = useVirtualizer({
    count: flatDiffRows.length,
    getScrollElement: () => diffViewportRef.current,
    estimateSize: (index) => {
      const kind = flatDiffRows[index]?.kind;
      if (kind === 'annotation_composer') return 108;
      if (kind === 'annotation_card') return 64;
      return kind === 'hunk_header' ? 28 : 22;
    },
    overscan: 20,
    initialRect: { width: 760, height: 600 },
    getItemKey: (index) => flatDiffRows[index]?.id ?? index,
  });

  /** Shift 只在同一文件同一侧延伸选择，保留已输入内容并按源码顺序提取可见片段。 */
  const openComposer = (extend: boolean, anchor: Omit<DraftAnchor, 'filePath' | 'viewMode'>) => {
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

  return (
    <div ref={diffViewportRef} className="kpbl-diff-viewport">
      {file.truncated ? (
        <div data-tone="warning" className="kpbl-wb-banner">
          <span>{t('diff.patchTruncated')}</span>
        </div>
      ) : null}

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
                  <div className="mx-2 my-1 rounded border border-[var(--kpbl-border-default)] bg-[var(--kpbl-bg-elevated)] p-2">
                    <div className="mb-1 text-xs text-[var(--kpbl-ink-subtle)]">
                      {item.anchor.firstLine !== undefined ? `L${item.anchor.firstLine} – ` : null}
                      {isEn
                        ? `Comment on L${item.anchor.lineNumber}`
                        : `批注第 ${item.anchor.lineNumber} 行`}
                    </div>
                    <textarea
                      rows={2}
                      aria-label={isEn ? 'Line annotation' : '行级批注内容'}
                      placeholder={
                        isEn ? 'Write review feedback for the agent...' : '写下给 Agent 的修改意见…'
                      }
                      className="w-full rounded border border-[var(--kpbl-border-subtle)] bg-[var(--kpbl-bg-surface)] p-1.5 text-xs outline-none"
                      value={draftText}
                      onChange={(e) => setDraftText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') {
                          setDraftAnchor(null);
                          setDraftText('');
                        } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                          e.preventDefault();
                          commitDraft();
                        }
                      }}
                    />
                    <div className="mt-1.5 flex justify-end gap-1.5">
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => {
                          setDraftAnchor(null);
                          setDraftText('');
                        }}
                      >
                        {isEn ? 'Cancel' : '取消'}
                      </Button>
                      <Button
                        size="xs"
                        variant="solid"
                        disabled={!draftText.trim()}
                        onClick={commitDraft}
                      >
                        {isEn ? 'Add Note' : '添加批注'}
                      </Button>
                    </div>
                  </div>
                ) : item.kind === 'annotation_card' ? (
                  <div className="mx-2 my-1 flex items-start justify-between gap-2 rounded border border-[var(--kpbl-border-subtle)] bg-[var(--kpbl-bg-subtle)] px-2.5 py-1.5 text-xs">
                    <div className="min-w-0 flex-1">
                      <div className="text-[11px] text-[var(--kpbl-ink-subtle)]">
                        {item.annotation.startLine === item.annotation.endLine
                          ? `L${item.annotation.startLine}`
                          : `L${item.annotation.startLine}–L${item.annotation.endLine}`}
                      </div>
                      <div className="whitespace-pre-wrap break-words text-[var(--kpbl-ink-strong)]">
                        {editing?.id === item.annotation.id && sessionKey ? (
                          <>
                            <textarea
                              aria-label={isEn ? 'Edit note' : '编辑批注'}
                              value={editing.text}
                              onChange={(e) =>
                                setEditing({ id: item.annotation.id, text: e.target.value })
                              }
                            />
                            <Button
                              size="xs"
                              disabled={!editing.text.trim()}
                              onClick={() => {
                                updateAnnotation(sessionKey, item.annotation.id, editing.text);
                                setEditing(undefined);
                              }}
                            >
                              {isEn ? 'Save' : '保存'}
                            </Button>
                            <Button size="xs" onClick={() => setEditing(undefined)}>
                              {isEn ? 'Cancel' : '取消'}
                            </Button>
                          </>
                        ) : (
                          <>
                            {item.annotation.comment}
                            <Button
                              variant="ghost"
                              size="xs"
                              onClick={() =>
                                setEditing({
                                  id: item.annotation.id,
                                  text: item.annotation.comment,
                                })
                              }
                            >
                              {isEn ? 'Edit' : '编辑'}
                            </Button>
                          </>
                        )}
                      </div>
                    </div>
                    {sessionKey ? (
                      <IconButton
                        size="xs"
                        icon="trash"
                        aria-label={isEn ? 'Delete annotation' : '删除批注'}
                        onClick={() => removeAnnotation(sessionKey, item.annotation.id)}
                      />
                    ) : null}
                  </div>
                ) : item.kind === 'unified_row' ? (
                  <div data-kind={item.row.kind} className="kpbl-diff-row group">
                    <span className="kpbl-diff-lineno">
                      {sessionKey && (item.row.newLine ?? item.row.oldLine) !== null ? (
                        <button
                          type="button"
                          className="mr-0.5 opacity-0 group-hover:opacity-100 focus:opacity-100"
                          title={isEn ? 'Add review note' : '添加行级批注'}
                          aria-label={
                            isEn
                              ? `Annotate line ${item.row.newLine ?? item.row.oldLine}`
                              : `批注第 ${item.row.newLine ?? item.row.oldLine} 行`
                          }
                          onClick={(event) =>
                            openComposer(event.shiftKey, {
                              rowId: item.row.id,
                              side: item.row.kind === 'del' ? 'old' : 'new',
                              lineNumber:
                                (item.row.kind === 'del' ? item.row.oldLine : item.row.newLine) ??
                                item.row.oldLine ??
                                1,
                              codeSnippet: item.row.content,
                            })
                          }
                        >
                          +
                        </button>
                      ) : null}
                      {item.row.oldLine ?? ''}
                    </span>
                    <span className="kpbl-diff-lineno">{item.row.newLine ?? ''}</span>
                    <span className="kpbl-diff-sign">{item.row.sign}</span>
                    <code className="kpbl-diff-code">{item.row.content}</code>
                  </div>
                ) : (
                  <div className="kpbl-diff-split-row">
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
                            {sessionKey && cell && lineNo !== undefined && lineNo !== null ? (
                              <button
                                type="button"
                                className="mr-0.5 opacity-0 group-hover:opacity-100 focus:opacity-100"
                                title={isEn ? 'Add review note' : '添加行级批注'}
                                aria-label={
                                  isEn ? `Annotate line ${lineNo}` : `批注第 ${lineNo} 行`
                                }
                                onClick={(event) =>
                                  openComposer(event.shiftKey, {
                                    rowId: item.pair.id,
                                    side: side === 0 ? 'old' : 'new',
                                    lineNumber: lineNo,
                                    codeSnippet: cell.content,
                                  })
                                }
                              >
                                +
                              </button>
                            ) : null}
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
