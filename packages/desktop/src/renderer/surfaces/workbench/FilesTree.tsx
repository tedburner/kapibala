import { useEffect, useMemo, useState } from 'react';
import { useI18n } from '../../i18n.js';
import { EmptyState, Icon, MiddleTruncate, SearchField } from '../../ui/index.js';
import type { WorkspaceFileSearchHandler } from './file-types.js';

/**
 * 文件树入参：提供当前会话 `executionRoot`（含受管 Worktree 目录）下的
 * 模糊检索与只读文件选择；搜索结果可突破服务端 5,000 条上限。
 */
export interface FilesTreeProps {
  readonly files?: readonly string[];
  readonly filesTruncated?: boolean;
  readonly initialQuery?: string;
  readonly selectedPath?: string;
  readonly loadingFiles?: boolean;
  readonly error?: string;
  readonly onSearchFiles?: WorkspaceFileSearchHandler;
  readonly onSelectFile?: (path: string) => void;
}

/**
 * 文件工作区右侧文件树：搜索框 + 受控文件列表。
 * 点击文件只负责切换文档，源码/预览渲染由外层画布承担。
 */
export function FilesTree({
  files = [],
  filesTruncated = false,
  initialQuery = '',
  selectedPath,
  loadingFiles = false,
  error,
  onSearchFiles,
  onSelectFile,
}: FilesTreeProps) {
  const { t } = useI18n();
  const [query, setQuery] = useState(initialQuery);
  const [remoteResult, setRemoteResult] = useState<{
    query: string;
    files: readonly string[];
    truncated?: boolean;
  }>();

  useEffect(() => {
    if (!onSearchFiles || !query.trim()) return;
    let current = true;
    void Promise.resolve()
      .then(() => onSearchFiles(query))
      .then((outcome) => {
        if (!current) return;
        setRemoteResult(
          outcome && ('files' in outcome ? { query, ...outcome } : { query, files: outcome }),
        );
      })
      .catch(() => {
        if (current) setRemoteResult(undefined);
      });
    return () => {
      current = false;
    };
  }, [query, onSearchFiles]);

  const matchingRemote = remoteResult?.query === query ? remoteResult : undefined;
  const visibleFiles = useMemo(() => {
    if (matchingRemote) return matchingRemote.files;
    const trimmed = query.trim().toLowerCase();
    if (!trimmed) return files;
    return files.filter((item) => item.toLowerCase().includes(trimmed));
  }, [files, query, matchingRemote]);

  const isTruncatedList = matchingRemote ? (matchingRemote.truncated ?? false) : filesTruncated;

  return (
    <div className="kpbl-files-tree">
      <div className="kpbl-files-searchbar">
        <SearchField
          aria-label={t('files.searchAria')}
          placeholder={t('files.searchPlaceholder')}
          value={query}
          onValueChange={(value) => {
            setRemoteResult(undefined);
            setQuery(value);
          }}
        />
      </div>

      {isTruncatedList ? (
        <div className="kpbl-wb-banner">
          <span>{t('files.truncatedBanner')}</span>
        </div>
      ) : null}

      {error ? (
        <div role="alert" data-tone="danger" className="kpbl-wb-banner">
          <span>{error}</span>
        </div>
      ) : null}

      {loadingFiles ? (
        <div className="p-4">
          <EmptyState icon="spinner" title={t('files.loadingIndex')} />
        </div>
      ) : visibleFiles.length === 0 ? (
        <div className="p-4">
          <EmptyState
            icon="folder-open"
            title={query.trim() ? t('files.noMatchTitle') : t('files.emptyTitle')}
            description={t('files.emptyDesc')}
          />
        </div>
      ) : (
        <section aria-label={t('files.listAria')} className="kpbl-files-list">
          {visibleFiles.map((filePath) => {
            const selected = filePath === selectedPath;
            return (
              <button
                key={filePath}
                type="button"
                data-active={selected ? 'true' : undefined}
                aria-pressed={selected}
                className="kpbl-files-item"
                onClick={() => onSelectFile?.(filePath)}
              >
                <Icon name="file-code" size={14} />
                <MiddleTruncate text={filePath} mono maxChars={52} />
              </button>
            );
          })}
        </section>
      )}
    </div>
  );
}
