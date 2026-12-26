/**
 * @fileoverview 左栏 GTD 收件箱实时投影 Hook（严守渲染层零浏览器持久化存储门禁）。
 *
 * 设计取舍：
 * - 直接从现有 `hierarchies` 与 `inboxItems` 投影全部工作区会话，无需向 `AppShell.tsx` 膨胀胶水代码；
 * - 渲染层仅维护内存态水位线（外部宿主持久化由 `GtdLedgerService` 统一承接，严禁访问浏览器 WebStorage）。
 */

import type { GtdLedgerEntry } from '@kiturone/kapibala-client';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  InboxItem,
  WorkspaceHierarchyNode,
  WorkspaceHierarchyView,
} from '../../stores/index.js';
import type { GtdSidebarItem } from './GtdSidebarView.js';

/** 从工作区会话树与活跃收件箱构建 GTD 投影数据源及节点回查表（接入宿主 `gtd-ledger.json` 持久化）。 */
export function useLiveGtdSidebar(params: {
  readonly active: boolean;
  readonly hierarchies: Readonly<Record<string, WorkspaceHierarchyView>>;
  readonly inboxItems: readonly InboxItem[];
}) {
  const [ledger, setLedger] = useState<Record<string, GtdLedgerEntry>>({});

  const [error, setError] = useState('');
  const writes = useRef<Promise<unknown>>(Promise.resolve());
  useEffect(() => {
    // 恢复页只展示宿主故障。用户进入收件箱时再加载，重连后重新进入也可刷新。
    if (!params.active) return;
    const api = window.kapibala?.gtd;
    if (!api) return;
    let alive = true;
    writes.current = writes.current.then(async () => {
      try {
        const snap = await api.getState();
        if (alive) {
          setLedger({ ...snap.sessions });
          setError('');
        }
      } catch {
        if (alive) setError('读取收件箱状态失败');
      }
    });
    return () => {
      alive = false;
    };
  }, [params.active]);
  const { items, nodeBySessionKey } = useMemo(() => {
    const inboxByKey = new Map(params.inboxItems.map((i) => [i.sessionKey, i]));
    const collected: GtdSidebarItem[] = [];
    const nodeMap = new Map<string, WorkspaceHierarchyNode>();

    for (const view of Object.values(params.hierarchies)) {
      const visit = (nodes: readonly WorkspaceHierarchyNode[]) => {
        for (const node of nodes) {
          nodeMap.set(node.sessionKey, node);
          const inbox = inboxByKey.get(node.sessionKey);
          collected.push({
            sessionId: node.sessionKey,
            title: node.title || node.sessionKey,
            pinned: node.pinned,
            hasPendingApproval:
              inbox?.status === 'waiting_approval' || node.liveStatus === 'waiting_approval',
            running: inbox?.status === 'running' || node.liveStatus === 'running',
            lastActivityAt: node.lastActivityAt || Date.now(),
            ...(node.harnessLabel ? { harnessLabel: node.harnessLabel } : {}),
          });
          if (node.children && node.children.length > 0) visit(node.children);
        }
      };
      visit(view.temporaryNodes);
      visit(view.rootNodes);
    }
    return { items: collected, nodeBySessionKey: nodeMap };
  }, [params.hierarchies, params.inboxItems]);

  const patchLedger = useCallback(
    (
      sessionId: string,
      patch: {
        readonly settledAt?: number | null;
        readonly viewedAt?: number | null;
        readonly snoozeUntil?: number | null;
      },
    ) => {
      // 初始快照与写入串行，以宿主回执作为唯一已提交水位。失败时保留上次确认的状态。
      const result = writes.current.then(async () => {
        try {
          const api = window.kapibala?.gtd;
          if (!api) throw new Error('GTD_UNAVAILABLE');
          const { entry } = await api.patch({ sessionId, ...patch });
          setLedger((prev) => {
            const next = { ...prev };
            if (entry) next[sessionId] = entry;
            else delete next[sessionId];
            return next;
          });
          setError('');
          return true;
        } catch {
          setError('收件箱更改未保存，请重试');
          return false;
        }
      });
      writes.current = result;
      return result;
    },
    [],
  );

  return { items, nodeBySessionKey, ledger, error, patchLedger };
}
