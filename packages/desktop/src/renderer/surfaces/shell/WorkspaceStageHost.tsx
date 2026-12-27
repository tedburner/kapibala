import { subscribeExternal } from '../../app/external-subscription.js';
/**
 * @fileoverview 主工作区双栏分屏宿主包装器（连接 `SplitPaneContainer`、`useSplitPaneState` 与会话实时摘要）。
 *
 * 设计取舍：独立封装双栏分屏与副栏会话预览渲染，避免 `AppShell.tsx` 超过 450 行硬上限。
 */

import { type ReactNode, useEffect, useState } from 'react';
import type { Output } from '../../../shared/contracts.js';
import { applyExternalDelta } from '../../../shared/external-delta.js';
import { splitRows } from '../../../shared/split-rows.js';
import type { WorkspaceHierarchyNode, WorkspaceHierarchyView } from '../../stores/index.js';
import { SplitPaneContainer } from './SplitPaneContainer.js';
import { useSplitPaneState } from './useSplitPaneState.js';

/** `WorkspaceStageHost` 入参。 */
export interface WorkspaceStageHostProps {
  readonly activeSessionKey: string | null;
  readonly isWorkspace: boolean;
  readonly primary: ReactNode;
  readonly sessions?: readonly WorkspaceHierarchyNode[];
  readonly onSelectTreeSession?: (node: WorkspaceHierarchyNode) => void;
}

/**
 * 在工作区视图下启用双栏分屏容器（支持 `Cmd/Ctrl+\` 切换、侧栏菜单打开与侧栏拖拽会话到右缘分屏）。
 */
export function WorkspaceStageHost({
  activeSessionKey,
  isWorkspace,
  primary,
  sessions,
  onSelectTreeSession,
}: WorkspaceStageHostProps) {
  const split = useSplitPaneState(activeSessionKey);
  const [rightActive, setRightActive] = useState(false);
  const [pending, setPending] = useState<{ from: string; to: string } | null>(null);
  const matchedNode = sessions?.find((n) => n.sessionKey === split.secondarySessionKey);
  const { openSplitWith } = split;
  useEffect(() => {
    if (!split.splitOpen) {
      setRightActive(false);
      setPending(null);
      return;
    }
    if (pending && pending.to === activeSessionKey) {
      openSplitWith(pending.from);
      setRightActive(!rightActive);
      setPending(null);
    }
  }, [activeSessionKey, pending, openSplitWith, rightActive, split.splitOpen]);
  if (!isWorkspace) return <>{primary}</>;
  const focusOther = () => {
    if (
      !matchedNode ||
      !activeSessionKey ||
      !onSelectTreeSession ||
      matchedNode.sessionKey === activeSessionKey
    )
      return;
    setPending({ from: activeSessionKey, to: matchedNode.sessionKey });
    onSelectTreeSession(matchedNode);
  };
  const secondaryNode =
    split.splitOpen && split.secondarySessionKey ? (
      <div
        className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4 text-[var(--text-secondary)]"
        data-testid="split-pane-secondary"
      >
        <div className="border-b border-[var(--border-subtle)] pb-2 pr-8">
          <div className="truncate text-sm font-medium text-[var(--text-primary)]">
            {matchedNode?.title || split.secondarySessionKey}
          </div>
          <div className="mt-0.5 text-xs text-[var(--text-tertiary)]">
            按 ⌘\ / Ctrl+\ 或点击右上角关闭分屏
          </div>
        </div>
        {matchedNode ? (
          <SplitPreview
            key={[matchedNode.sessionKey, matchedNode.liveStatus].join('#')}
            node={matchedNode}
          />
        ) : (
          <p>未找到对照会话</p>
        )}
      </div>
    ) : undefined;

  return (
    <SplitPaneContainer
      primary={rightActive && split.splitOpen ? secondaryNode : primary}
      secondary={rightActive ? primary : secondaryNode}
      splitOpen={split.splitOpen}
      ratio={split.ratio}
      focusedPane={rightActive ? 'secondary' : 'primary'}
      onFocusPane={(pane) => {
        if ((pane === 'secondary') !== rightActive) focusOther();
      }}
      onRatioChange={split.updateRatio}
      onDropSessionToSplit={split.openSplitWith}
      onCloseSplit={split.closeSplit}
    />
  );
}

/** 独立订阅副栏，不切换主会话。未打开的本地会话从只读历史恢复，离开即释放。 */
function SplitPreview({ node }: { node: WorkspaceHierarchyNode }) {
  const [rows, setRows] = useState<string[]>(['正在读取…']);
  const { workspaceId, id, kind } = node;
  useEffect(() => {
    const api = window.kapibala;
    const subscriptionId = crypto.randomUUID();
    let alive = true;
    let revision = 0;
    let lastExternalSnapshot: Output<'external.snapshot'> | undefined;
    const refresh = async () => {
      const rev = ++revision;
      try {
        let next: string[];
        if (kind === 'external') {
          const snapshot = await subscribeExternal(api, {
            workspaceId,
            sessionId: id,
            subscriptionId,
          });
          if (!alive || rev !== revision) return;
          lastExternalSnapshot = snapshot;
          next = splitRows(snapshot.messages);
        } else {
          const params = { workspaceId, conversationId: id };
          const live = await api.split?.read({ ...params, subscriptionId });
          if (!alive || rev !== revision) return;
          next =
            live?.rows ??
            (await api.session.readArchived(params)).items.map((item) =>
              [
                item.role === 'user' ? '你' : '助手',
                item.text,
                ...item.toolSummaries.map((tool) =>
                  [tool.name, tool.summary, tool.isError ? '失败' : ''].filter(Boolean).join(' · '),
                ),
              ].join('\n'),
            );
        }
        if (alive && rev === revision) setRows(next);
      } catch {
        if (alive && rev === revision) setRows(['无法读取对照会话']);
      }
    };
    const off = api.onEvent((event) => {
      if (event.type === 'split.changed' && event.subscriptionId === subscriptionId) void refresh();
      if (event.type === 'external.delta' && event.subscriptionId === subscriptionId) {
        if (lastExternalSnapshot && event.sequence < lastExternalSnapshot.sequence) return;
        if (lastExternalSnapshot && event.baseSequence === lastExternalSnapshot.sequence) {
          lastExternalSnapshot = applyExternalDelta(lastExternalSnapshot, event);
          revision++;
          setRows(splitRows(lastExternalSnapshot.messages));
        } else {
          void refresh();
        }
      }
      if (event.type === 'external.snapshotInvalidated' && event.subscriptionId === subscriptionId)
        void refresh();
    });
    void refresh();
    return () => {
      alive = false;
      off();
      if (kind === 'external') void api.external.unsubscribe(subscriptionId).catch(() => {});
      else void api.split?.release(subscriptionId).catch(() => {});
    };
  }, [workspaceId, id, kind]);
  return (
    <>
      {rows.length
        ? rows.map((row, index) => (
            <pre
              key={[index, row.slice(0, 12)].join('-')}
              className="whitespace-pre-wrap break-words border-b border-[var(--border-subtle)] pb-3 text-xs"
            >
              {row}
            </pre>
          ))
        : '暂无消息'}
    </>
  );
}

/** 分屏选择覆盖临时会话与任意层级的委派子会话。 */
export function flattenSplitSessions(
  view: WorkspaceHierarchyView | undefined,
): WorkspaceHierarchyNode[] {
  const flatten = (nodes: readonly WorkspaceHierarchyNode[]): WorkspaceHierarchyNode[] => {
    return nodes.flatMap((node) => [node, ...flatten(node.children ?? [])]);
  };
  return view ? flatten([...view.rootNodes, ...view.temporaryNodes]) : [];
}
