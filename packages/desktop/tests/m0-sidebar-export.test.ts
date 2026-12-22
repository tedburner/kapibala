import { describe, expect, it } from 'vitest';
import type { UnifiedThreadViewModel } from '../src/renderer/adapters/index.js';
import {
  buildExportFileName,
  exportThreadToHtml,
  exportThreadToMarkdown,
} from '../src/renderer/adapters/session-export.js';
import {
  reorderManualWorkspaceIds,
  sortWorkspaceSpaces,
} from '../src/renderer/surfaces/shell/workspace-sort.js';

describe('M0 · 侧栏项目排序与会话导出', () => {
  const spaces = [
    {
      id: 'ws-default',
      kind: 'default' as const,
      name: '默认空间',
      root: '/tmp/default',
      trusted: true,
      trustToken: 't0',
    },
    {
      id: 'ws-b',
      createdAt: 100,
      kind: 'project' as const,
      name: 'Beta',
      root: '/tmp/beta',
      trusted: true,
      trustToken: 't1',
    },
    {
      id: 'ws-a',
      createdAt: 200,
      kind: 'project' as const,
      name: 'Alpha',
      root: '/tmp/alpha',
      trusted: true,
      trustToken: 't2',
    },
    {
      id: 'ws-c',
      createdAt: 300,
      kind: 'project' as const,
      name: 'Gamma',
      root: '/tmp/gamma',
      trusted: true,
      trustToken: 't3',
    },
  ];

  it('默认空间始终置顶，其余项目支持标题、最近活动、创建时间与手动拖拽排序', () => {
    const byTitle = sortWorkspaceSpaces(spaces, { mode: 'title', manualOrder: [] });
    expect(byTitle.map((s) => s.id)).toEqual(['ws-default', 'ws-a', 'ws-b', 'ws-c']);

    const byRecent = sortWorkspaceSpaces(
      spaces,
      { mode: 'recent', manualOrder: [] },
      {
        'ws-a': {
          items: [{ conversationId: '1', title: 'a', lastActivityAt: 100, messageCount: 1 }],
          page: 1,
          pages: 1,
          total: 1,
        },
        'ws-c': {
          items: [{ conversationId: '2', title: 'c', lastActivityAt: 500, messageCount: 1 }],
          page: 1,
          pages: 1,
          total: 1,
        },
      },
    );
    expect(byRecent.map((s) => s.id)).toEqual(['ws-default', 'ws-c', 'ws-a', 'ws-b']);

    const byCreated = sortWorkspaceSpaces(spaces, { mode: 'created', manualOrder: [] });
    expect(byCreated.map((s) => s.id)).toEqual(['ws-default', 'ws-c', 'ws-a', 'ws-b']);

    expect(
      sortWorkspaceSpaces(
        spaces.map((sp) => ({ ...sp, createdAt: undefined })),
        { mode: 'created', manualOrder: [] },
      ).map((s) => s.id),
    ).toEqual(spaces.map((s) => s.id));
    const reordered = reorderManualWorkspaceIds(['ws-b', 'ws-a', 'ws-c'], 'ws-c', 'ws-b');
    expect(reordered).toEqual(['ws-c', 'ws-b', 'ws-a']);
    const byManual = sortWorkspaceSpaces(spaces, { mode: 'manual', manualOrder: reordered });
    expect(byManual.map((s) => s.id)).toEqual(['ws-default', 'ws-c', 'ws-b', 'ws-a']);
  });

  it('导出 Markdown 与 HTML 时剥离内部 XML 包络并全量转义脚本标签', () => {
    const thread: UnifiedThreadViewModel = {
      sessionKey: 'native:ws-a:conv-1',
      workspaceId: 'ws-a',
      workspaceName: 'Alpha',
      title: '测试/导出:<对话>',
      phase: 'idle',
      harness: { kind: 'native', id: 'native', label: 'Kapibala', resumable: true },
      turns: [
        {
          id: 't1',
          turnOrdinal: 0,
          userMessage: {
            id: 'u1',
            text: '<session-reference session="s1" title="ref">hidden</session-reference>请检查 <script>alert(1)</script>',
            skillNames: [],
            state: 'completed',
            persisted: true,
            isSystemEvent: false,
          },
          processSteps: [
            {
              kind: 'thinking',
              id: 'think',
              state: 'completed',
              expanded: false,
              text: '检查 API_KEY=sample-sensitive-value',
            },
          ],
          proseBlocks: [
            {
              id: 'p1',
              text: '已修复 `<b>ok</b>`',
              state: 'completed',
              previewableCodeBlocks: [],
            },
          ],
          streamItems: [],
          state: 'completed',
          canRegenerate: true,
          canRestoreCheckpoint: false,
        },
      ],
      approvals: [],
      activeWatchesCount: 0,
      notices: [],
      capabilities: {
        canContinue: true,
        canSwitchRole: true,
        canSwitchPermissionMode: true,
        canForkOrCheckpoint: true,
        externalConfigCategories: [],
      },
    };

    expect(buildExportFileName(thread.title, 'md')).toBe('测试-导出-对话-.md');
    const md = exportThreadToMarkdown(thread);
    expect(md).not.toContain('session-reference');
    expect(md).toContain('请检查 <script>alert(1)</script>');
    expect(md).toContain('已修复 `<b>ok</b>`');

    const html = exportThreadToHtml(thread);
    for (const output of [html, md]) {
      expect(output).toContain('思考摘要');
      expect(output).toContain('[REDACTED]');
      expect(output).not.toContain('sample-sensitive-value');
    }
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });
});
