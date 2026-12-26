/**
 * @fileoverview 左栏 GTD 收件箱实时投影 Hook（严守渲染层零浏览器持久化存储门禁）。
 *
 * 设计取舍：
 * - 直接从现有 `hierarchies` 与 `inboxItems` 投影全部工作区会话，无需向 `AppShell.tsx` 膨胀胶水代码；
 * - 渲染层仅维护内存态水位线（外部宿主持久化由 `GtdLedgerService` 统一承接，严禁访问浏览器 WebStorage）。
 */

import type { GtdLedgerEntry } from '@kiturone/kapibala-client';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  InboxItem,
  WorkspaceHierarchyNode,
  WorkspaceHierarchyView,
} from '../../stores/index.js';
import type { GtdSidebarItem } from './GtdSidebarView.js';

/** 从工作区会话树与活跃收件箱构建 GTD 投影数据源及节点回查表（接入宿主 `gtd-ledger.json` 持久化）。 */
export function useLiveGtdSidebar(params: {
  readonly hierarchies: Readonly<Record<string, WorkspaceHierarchyView>>;
  readonly inboxItems: readonly InboxItem[];
}) {
  const [ledger, setLedger] = useState<Record<string, GtdLedgerEntry>>({});

  useEffect(() => {
    const api = typeof window !== 'undefined' ? window.kapibala?.gtd : undefined;
    if (!api) return;
    let alive = true;
    void api
      .getState()
      .then((snap) => {
        if (alive && snap?.sessions) {
          setLedger({ ...snap.sessions });
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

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
      setLedger((prev) => {
        const cur = prev[sessionId] ?? {};
        const settledAt = patch.settledAt === null ? undefined : (patch.settledAt ?? cur.settledAt);
        const viewedAt = patch.viewedAt === null ? undefined : (patch.viewedAt ?? cur.viewedAt);
        const snoozeUntil =
          patch.snoozeUntil === null ? undefined : (patch.snoozeUntil ?? cur.snoozeUntil);
        const next = { ...prev };
        if (settledAt || viewedAt || snoozeUntil) {
          next[sessionId] = {
            ...(settledAt ? { settledAt } : {}),
            ...(viewedAt ? { viewedAt } : {}),
            ...(snoozeUntil ? { snoozeUntil } : {}),
          };
        } else {
          delete next[sessionId];
        }
        return next;
      });
      const api = typeof window !== 'undefined' ? window.kapibala?.gtd : undefined;
      if (api) {
        void api.patch({ sessionId, ...patch }).catch(() => {});
      }
    },
    [],
  );

  return { items, nodeBySessionKey, ledger, patchLedger };
}
