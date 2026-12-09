import type { ViewFileDiff } from '@kiturone/kapibala-host/view-model';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useMemo, useRef } from 'react';
import { useI18n } from '../../i18n.js';
import { EmptyState } from '../../ui/index.js';
import type { DiffViewMode } from './DiffTab.js';
import {
  type ParsedDiffRow,
  type SplitDiffPair,
  buildSplitDiffRows,
  parseUnifiedDiffPatch,
} from './diff-parser.js';

type FlatDiffRow =
  | { readonly kind: 'hunk_header'; readonly id: string; readonly header: string }
  | { readonly kind: 'unified_row'; readonly id: string; readonly row: ParsedDiffRow }
  | { readonly kind: 'split_row'; readonly id: string; readonly pair: SplitDiffPair };

/** `DiffPatchViewport` 入参契约：基于 `@tanstack/react-virtual` 虚拟化展示单文件 Unified/Split 补丁行。 */
export interface DiffPatchViewportProps {
  readonly file: ViewFileDiff;
  readonly viewMode: DiffViewMode;
}

/**
 * 虚拟化补丁代码视口：将多 hunk 补丁展平为定序虚拟行列表，避免大 Diff 文件渲染数千个 DOM 节点阻塞主线程。
 */
export function DiffPatchViewport({ file, viewMode }: DiffPatchViewportProps) {
  const { t } = useI18n();
  const parsedHunks = useMemo(
    () => (!file.binary ? parseUnifiedDiffPatch(file.patch) : []),
    [file.binary, file.patch],
  );
  const flatDiffRows = useMemo<readonly FlatDiffRow[]>(() => {
    const out: FlatDiffRow[] = [];
    for (const hunk of parsedHunks) {
      out.push({ kind: 'hunk_header', id: hunk.id, header: hunk.header });
      if (viewMode === 'unified') {
        for (const row of hunk.rows) {
          out.push({ kind: 'unified_row', id: row.id, row });
        }
      } else {
        for (const pair of buildSplitDiffRows(hunk)) {
          out.push({ kind: 'split_row', id: pair.id, pair });
        }
      }
    }
    return out;
  }, [parsedHunks, viewMode]);

  const diffViewportRef = useRef<HTMLDivElement | null>(null);
  const diffVirtualizer = useVirtualizer({
    count: flatDiffRows.length,
    getScrollElement: () => diffViewportRef.current,
    estimateSize: (index) => (flatDiffRows[index]?.kind === 'hunk_header' ? 28 : 22),
    overscan: 20,
    initialRect: { width: 760, height: 600 },
    getItemKey: (index) => flatDiffRows[index]?.id ?? index,
  });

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
                ) : item.kind === 'unified_row' ? (
                  <div data-kind={item.row.kind} className="kpbl-diff-row">
                    <span className="kpbl-diff-lineno">{item.row.oldLine ?? ''}</span>
                    <span className="kpbl-diff-lineno">{item.row.newLine ?? ''}</span>
                    <span className="kpbl-diff-sign">{item.row.sign}</span>
                    <code className="kpbl-diff-code">{item.row.content}</code>
                  </div>
                ) : (
                  <div className="kpbl-diff-split-row">
                    {([item.pair.left, item.pair.right] as const).map((cell, side) => (
                      <div
                        key={side === 0 ? 'l' : 'r'}
                        data-kind={cell?.kind}
                        data-empty={cell ? undefined : 'true'}
                        className="kpbl-diff-cell"
                      >
                        <span className="kpbl-diff-lineno">
                          {(side === 0 ? cell?.oldLine : cell?.newLine) ?? ''}
                        </span>
                        <span className="kpbl-diff-sign">{cell?.sign ?? ''}</span>
                        <code className="kpbl-diff-code">{cell?.content ?? ''}</code>
                      </div>
                    ))}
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
