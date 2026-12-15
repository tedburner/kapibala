import { useCallback, useEffect, useState } from 'react';
import { Button, Icon, IconButton, SearchField } from '../ui/index.js';
import type { RemoteWindowBridge } from './bridge.js';

interface CheckpointSummary {
  readonly id: string;
  readonly label?: string;
  readonly createdAt?: number;
  readonly filesChanged?: number;
}

export interface RemoteWorkbenchDrawerProps {
  readonly bridge: RemoteWindowBridge | undefined;
  readonly workspaceId: string | undefined;
  readonly conversationId?: string;
  readonly externalSessionId?: string;
  readonly onClose: () => void;
}

/**
 * 远程右侧工程工作台抽屉：提供主机工作区只读文件浏览与会话检查点 Diff 检视。
 * 前置约束：全部读取均经主进程白名单转发到主机沙箱并脱敏，不触碰访问端本地文件系统。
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
  const [checkpoints, setCheckpoints] = useState<CheckpointSummary[]>([]);
  const [selectedCheckpoint, setSelectedCheckpoint] = useState<string>();
  const [diffPatch, setDiffPatch] = useState<string>('');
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
    if (!bridge || !workspaceId) return;
    setLoading(true);
    setError(undefined);
    try {
      const res = (await bridge.call('checkpoint.list', {
        workspaceId,
        ...(conversationId ? { conversationId } : {}),
        ...(externalSessionId ? { externalSessionId } : {}),
      })) as { items?: CheckpointSummary[] };
      const items = Array.isArray(res?.items) ? res.items : [];
      setCheckpoints(items);
      if (items[0] && !selectedCheckpoint) {
        setSelectedCheckpoint(items[0].id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'UNAVAILABLE');
    } finally {
      setLoading(false);
    }
  }, [bridge, conversationId, externalSessionId, selectedCheckpoint, workspaceId]);

  const loadDiff = useCallback(
    async (checkpointId: string) => {
      if (!bridge || !workspaceId) return;
      setSelectedCheckpoint(checkpointId);
      setLoading(true);
      setError(undefined);
      try {
        const res = (await bridge.call('checkpoint.diff', {
          workspaceId,
          ...(conversationId ? { conversationId } : {}),
          ...(externalSessionId ? { externalSessionId } : {}),
          checkpointId,
        })) as { patch?: string };
        setDiffPatch(res?.patch ?? '');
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
    if (tab === 'diff' && selectedCheckpoint) void loadDiff(selectedCheckpoint);
  }, [loadDiff, selectedCheckpoint, tab]);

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
      ) : (
        <div className="kpbl-remote-workbench-body">
          {checkpoints.length === 0 ? (
            <p className="kpbl-remote-empty-hint">{loading ? '加载中…' : '暂无检查点变更'}</p>
          ) : (
            <>
              <div className="kpbl-remote-header-actions">
                {checkpoints.slice(0, 8).map((cp) => (
                  <Button
                    key={cp.id}
                    size="xs"
                    variant={selectedCheckpoint === cp.id ? 'solid' : 'ghost'}
                    onClick={() => void loadDiff(cp.id)}
                  >
                    {cp.label ?? cp.id.slice(0, 8)}
                  </Button>
                ))}
              </div>
              <pre className="kpbl-remote-code-pre">
                {diffPatch || (loading ? '加载中…' : '无差异')}
              </pre>
            </>
          )}
        </div>
      )}
    </aside>
  );
}
