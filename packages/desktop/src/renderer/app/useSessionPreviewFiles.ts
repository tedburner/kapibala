import type { ViewMessage } from '@kiturone/kapibala-host/view-model';
import { useEffect, useMemo, useRef } from 'react';
import { type PreviewFile, collectPreviewFiles } from '../preview-files.js';
import { selectSessionWorkbench, useShellStore } from '../stores/index.js';

/** 历史载入只建立索引；新产物仅在预览尚未被选择时自动打开，保留已打开的其它工作台。 */
export function useSessionPreviewFiles(
  sessionKey: string | null,
  historyKey: string,
  messages: readonly ViewMessage[],
  root?: string,
): readonly PreviewFile[] {
  const files = useMemo(() => collectPreviewFiles(messages, root), [messages, root]);
  const baseline = useRef<{ key: string; paths: Set<string> } | undefined>(undefined);
  useEffect(() => {
    if (!sessionKey || !historyKey) {
      baseline.current = undefined;
      return;
    }
    if (baseline.current?.key !== historyKey) {
      baseline.current = { key: historyKey, paths: new Set(files.map((file) => file.path)) };
      return;
    }
    const paths = baseline.current.paths;
    const fresh = files.find((file) => !paths.has(file.path));
    for (const file of files) paths.add(file.path);
    if (!fresh) return;
    const shell = useShellStore.getState();
    const workbench = selectSessionWorkbench(shell, sessionKey);
    const preview = workbench.tabs.find((tab) => tab.kind === 'preview');
    if (
      shell.activeSurface === 'workspace' &&
      !preview?.payload &&
      (!workbench.open || workbench.activeTabId === preview?.id)
    ) {
      shell.openWorkbenchTab(sessionKey, { kind: 'preview', payload: { filePath: fresh.path } });
    }
  }, [files, historyKey, sessionKey]);
  return files;
}
