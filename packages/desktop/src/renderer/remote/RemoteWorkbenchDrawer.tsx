import { useCallback, useEffect, useState } from 'react';
import type { Output } from '../../shared/contracts.js';
import { Button, Icon, IconButton, SearchField } from '../ui/index.js';
import type { RemoteWindowBridge } from './bridge.js';

type CheckpointSummary = Output<'checkpoint.list'>['items'][number];
type CheckpointFileDiff = Output<'checkpoint.diff'>['files'][number];
type CheckpointDiff = Output<'checkpoint.diff'>;

export interface RemoteWorkbenchDrawerProps {
  readonly bridge: RemoteWindowBridge | undefined;
  readonly workspaceId: string | undefined;
  readonly conversationId?: string;
  readonly externalSessionId?: string;
  readonly onClose: () => void;
}

const STATUS_LABEL: Record<CheckpointFileDiff['status'], string> = {
  added: '新增',
  modified: '修改',
  deleted: '删除',
  renamed: '重命名',
};

/**
 * 远程右侧工程工作台抽屉：提供主机工作区只读文件浏览与会话检查点 Diff 检视。
 * 前置约束：全部读取均经主进程白名单转发到主机沙箱并脱敏，不触碰访问端本地文件系统。
 * 设计取舍：检查点以 `ordinal` 为稳定标识（宿主列表项不含 `id`），Diff 直接渲染宿主返回的逐文件
 * `files[].patch`；返回值类型取自宿主契约 `Output`，与协议 schema 的字段一致性由契约测试保证。
 */
export function RemoteWorkbenchDrawer({
  bridge,
  workspaceId,
  conversationId,
  externalSessionId,
  onClose,
}: RemoteWorkbenchDrawerProps) {
  const [tab, setTab] = useState<'files' | 'diff'>('files');
  const [query, setQuery] = useState('');
  const [files, setFiles] = useState<string[]>([]);
  const [selectedPath, setSelectedPath] = useState<string>();
  const [fileContent, setFileContent] = useState<string>('');
  const [fileTruncated, setFileTruncated] = useState(false);
  const [checkpoints, setCheckpoints] = useState<readonly CheckpointSummary[]>([]);
  const [selectedOrdinal, setSelectedOrdinal] = useState<number>();
  const [diff, setDiff] = useState<CheckpointDiff>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();

  const loadFiles = useCallback(async () => {
    if (!bridge || !workspaceId) return;
    setLoading(true);
    setError(undefined);
    try {
      const res = (await bridge.call('workspace.listFiles', {
        workspaceId,
        ...(query.trim() ? { query: query.trim() } : {}),
      })) as { files?: string[] };
      setFiles(Array.isArray(res?.files) ? res.files : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'UNAVAILABLE');
    } finally {
      setLoading(false);
    }
  }, [bridge, query, workspaceId]);

  const openFile = useCallback(
    async (filePath: string) => {
      if (!bridge || !workspaceId) return;
      setSelectedPath(filePath);
      setLoading(true);
      setError(undefined);
      try {
        const res = (await bridge.call('workspace.readFile', {
          workspaceId,
          path: filePath,
        })) as { content?: string; truncated?: boolean };
        setFileContent(res?.content ?? '');
        setFileTruncated(Boolean(res?.truncated));
      } catch (err) {
        setError(err instanceof Error ? err.message : 'UNAVAILABLE');
      } finally {
        setLoading(false);
      }
    },
    [bridge, workspaceId],
  );

  const loadCheckpoints = useCallback(async () => {
    if (!bridge || !workspaceId || (!conversationId && !externalSessionId)) return;
    setLoading(true);
    setError(undefined);
    try {
      const res = (await bridge.call('checkpoint.list', {
        workspaceId,
        ...(conversationId ? { conversationId } : {}),
        ...(externalSessionId ? { externalSessionId } : {}),
      })) as { items?: readonly CheckpointSummary[] };
      const items = Array.isArray(res?.items) ? res.items : [];
      setCheckpoints(items);
      // 默认选中首项；已选中的序号在新列表里不存在时回退到首项，避免选中态指向已消失的检查点。
      setSelectedOrdinal((prev) =>
        items.some((cp) => cp.ordinal === prev) ? prev : items[0]?.ordinal,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'UNAVAILABLE');
    } finally {
      setLoading(false);
    }
  }, [bridge, conversationId, externalSessionId, workspaceId]);

  const loadDiff = useCallback(
    async (ordinal: number) => {
      if (!bridge || !workspaceId) return;
      setSelectedOrdinal(ordinal);
      setLoading(true);
      setError(undefined);
      try {
        const res = (await bridge.call('checkpoint.diff', {
          workspaceId,
          ...(conversationId ? { conversationId } : {}),
          ...(externalSessionId ? { externalSessionId } : {}),
          ordinal,
        })) as CheckpointDiff;
        setDiff(res);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'UNAVAILABLE');
      } finally {
        setLoading(false);
      }
    },
    [bridge, conversationId, externalSessionId, workspaceId],
  );

  useEffect(() => {
    if (tab === 'files') void loadFiles();
    else void loadCheckpoints();
  }, [loadCheckpoints, loadFiles, tab]);

  useEffect(() => {
    if (tab === 'diff' && selectedOrdinal !== undefined) void loadDiff(selectedOrdinal);
  }, [loadDiff, selectedOrdinal, tab]);

  const selected = checkpoints.find((cp) => cp.ordinal === selectedOrdinal);

  return (
    <aside className="kpbl-remote-workbench" aria-label="远程工作台">
      <header className="kpbl-remote-workbench-head">
        <div className="kpbl-remote-header-actions">
          <Button
            size="xs"
            variant={tab === 'files' ? 'solid' : 'ghost'}
            onClick={() => setTab('files')}
          >
            文件
          </Button>
          <Button
            size="xs"
            variant={tab === 'diff' ? 'solid' : 'ghost'}
            onClick={() => setTab('diff')}
          >
            变更
          </Button>
        </div>
        <IconButton size="xs" icon="x" aria-label="关闭工作台" onClick={onClose} />
      </header>

      {error ? <p className="kpbl-remote-empty-hint">{error}</p> : null}

      {tab === 'files' ? (
        <div className="kpbl-remote-workbench-body">
          <SearchField value={query} placeholder="搜索远程工作区文件…" onValueChange={setQuery} />
          {selectedPath ? (
            <div className="kpbl-remote-workbench-preview">
              <div className="kpbl-remote-workbench-bar">
                <Button size="xs" variant="ghost" onClick={() => setSelectedPath(undefined)}>
                  返回列表
                </Button>
                <code className="kpbl-mono-inline truncate">{selectedPath}</code>
              </div>
              <pre className="kpbl-remote-code-pre">
                {fileContent || (loading ? '加载中…' : '')}
              </pre>
              {fileTruncated ? <p className="kpbl-remote-empty-hint">内容已截断</p> : null}
            </div>
          ) : (
            <ul className="kpbl-remote-file-list">
              {files.map((filePath) => (
                <li key={filePath}>
                  <button
                    type="button"
                    className="kpbl-tree-row"
                    onClick={() => void openFile(filePath)}
                  >
                    <Icon name="file-text" size={14} />
                    <span className="truncate">{filePath}</span>
                  </button>
                </li>
              ))}
              {!loading && files.length === 0 ? (
                <li className="kpbl-remote-empty-hint">暂无文件</li>
              ) : null}
            </ul>
          )}
        </div>
      ) : !conversationId && !externalSessionId ? (
        <p className="kpbl-remote-empty-hint">打开一个会话后即可查看检查点变更</p>
      ) : (
        <div className="kpbl-remote-workbench-body kpbl-remote-workbench-body--scroll">
          {checkpoints.length === 0 ? (
            <p className="kpbl-remote-empty-hint">{loading ? '加载中…' : '暂无检查点变更'}</p>
          ) : (
            <>
              <div className="kpbl-remote-header-actions">
                {checkpoints.slice(0, 8).map((cp) => (
                  <Button
                    key={cp.ordinal}
                    size="xs"
                    variant={selectedOrdinal === cp.ordinal ? 'solid' : 'ghost'}
                    onClick={() => void loadDiff(cp.ordinal)}
                  >
                    {cp.label ?? `#${cp.ordinal}`}
                  </Button>
                ))}
              </div>
              {selected ? (
                <p className="kpbl-remote-empty-hint">
                  检查点 #{selected.ordinal} · {selected.changedFilesCount} 个文件 · +
                  {selected.additions} / -{selected.deletions}
                </p>
              ) : null}
              {diff && !diff.available ? <p className="kpbl-remote-empty-hint">无差异</p> : null}
              {diff?.files.map((file) => (
                <div key={`${file.status}:${file.path}`} className="kpbl-remote-workbench-file">
                  <div className="kpbl-remote-workbench-bar">
                    <span className="truncate">
                      {STATUS_LABEL[file.status]} {file.path}
                      {file.status === 'renamed' && file.originalPath
                        ? ` ← ${file.originalPath}`
                        : ''}
                    </span>
                    <span className="kpbl-remote-diff-stat">
                      +{file.additions} / -{file.deletions}
                    </span>
                  </div>
                  {file.binary ? (
                    <p className="kpbl-remote-empty-hint">二进制文件，无文本差异</p>
                  ) : (
                    <pre className="kpbl-remote-code-pre">{file.patch || '无差异'}</pre>
                  )}
                  {file.truncated ? <p className="kpbl-remote-empty-hint">内容已截断</p> : null}
                </div>
              ))}
              {diff?.truncated ? (
                <p className="kpbl-remote-empty-hint">变更文件过多，仅显示前若干个</p>
              ) : null}
            </>
          )}
        </div>
      )}
    </aside>
  );
}
