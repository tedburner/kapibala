import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ViewFileDiff } from '@kiturone/kapibala-host/view-model';
import * as React from 'react';
import { type FunctionComponent, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UnifiedThreadViewModel } from '../src/renderer/adapters/index.js';
import {
  CONTEXT_TAB_ID,
  type WorkspaceSpace,
  selectImageAttachments,
  selectReferenceChips,
  useSessionStore,
  useShellStore,
} from '../src/renderer/stores/index.js';
import { NOTIFICATION } from '../src/shared/contracts.js';

type AnyComp = FunctionComponent<any>;
type DiffReviewFindingItem = {
  readonly id: string;
  readonly round: number;
  readonly reviewerLabel: string;
  readonly severity: 'blocker' | 'high' | 'medium' | 'low' | 'info';
  readonly title: string;
  readonly body: string;
  readonly evidence?: string;
  readonly suggestion?: string;
  readonly path: string;
  readonly side: 'old' | 'new' | 'file';
  readonly startLine?: number;
  readonly endLine?: number;
  readonly disposition:
    | 'open'
    | 'accepted'
    | 'fixed_claimed'
    | 'verified'
    | 'rejected'
    | 'deferred'
    | 'dismissed_by_user';
  readonly userNote?: string;
};

let pickOmniGuidance: (...args: any[]) => any;
let stepPickerHighlightIndex: (current: number, delta: number, count: number) => number;
let ModelHarnessPicker: AnyComp;
let OmniComposerBar: AnyComp;
let QueuedSendBar: AnyComp;
let canEditQueued: (text: string, references: number, attachments: number) => boolean;
let mergeQueuedTextWithDraft: (queued: string, draft: string) => string;
let restoreQueuedPayloadToDraft: (
  scopeKey: string,
  payload: any,
  updateDraft: (next: string) => void,
) => void;
let NavigationRail: AnyComp;
let SessionHeader: AnyComp;
let toggleSessionWorkbenchPreservingTab: (sessionKey: string) => void;
let DiffAnnotationCard: AnyComp;
let DiffAnnotationComposerCard: AnyComp;
let buildPromotedFindingComment: (finding: DiffReviewFindingItem, isEn?: boolean) => string;
let DiffPatchViewport: AnyComp;
let FileSourceView: AnyComp;
let CollaborationReviewCard: AnyComp;
let projectCollaborationCardRun: (run: any) => any;
let formatFileLineReference: (
  path: string,
  range?: { readonly startLine: number; readonly endLine: number },
) => string;
let nextFileLineSelection: (
  prev: { readonly anchor: number; readonly start: number; readonly end: number } | null,
  line: number,
  shiftKey: boolean,
) => { readonly anchor: number; readonly start: number; readonly end: number } | null;

const loadTsx = (rel: string): Promise<any> => import(rel);

function createThread(overrides: Partial<UnifiedThreadViewModel> = {}): UnifiedThreadViewModel {
  return {
    sessionKey: 'native:ws-1:conv-1',
    workspaceId: 'ws-1',
    workspaceName: 'kapibala',
    title: '实现登录模块',
    harness: {
      kind: 'native',
      id: 'kapibala',
      label: 'Kapibala',
      resumable: true,
    },
    phase: 'idle',
    turns: [],
    approvals: [],
    notices: [],
    activeWatchesCount: 0,
    capabilities: {
      canContinue: true,
      canSwitchRole: true,
      canSwitchPermissionMode: true,
      canForkOrCheckpoint: true,
      externalConfigCategories: [],
    },
    ...overrides,
  };
}

const SAMPLE_SPACES: readonly WorkspaceSpace[] = [
  {
    id: 'ws-1',
    name: 'kapibala',
    root: '/workspace/kapibala',
    kind: 'project',
    trusted: true,
    trustToken: 'tok-1',
  },
  {
    id: 'ws-untrusted',
    name: 'sandbox-repo',
    root: '/workspace/sandbox-repo',
    kind: 'project',
    trusted: false,
    trustToken: 'tok-2',
  },
];

describe('v0.1.16 UX-1 ~ UX-5 交互清零与源码选行 / Diff 行内审查卡', () => {
  beforeAll(async () => {
    /* Node vitest 下挂载全局 React 绑定以供 esbuild classic JSX 编译的渲染层组件执行 SSR。 */
    (globalThis as Record<string, unknown>).React = React;
    const [ml, m0, m1, m2, m3, m4, m5, m6, m7, m8, m9, m10] = await Promise.all([
      loadTsx('../src/renderer/mode-labels.ts'),
      loadTsx('../src/renderer/surfaces/composer/useModelPickerNavigation.ts'),
      loadTsx('../src/renderer/surfaces/composer/ModelHarnessPicker.tsx'),
      loadTsx('../src/renderer/surfaces/composer/OmniComposerBar.tsx'),
      loadTsx('../src/renderer/surfaces/composer/QueuedSendBar.tsx'),
      loadTsx('../src/renderer/surfaces/shell/NavigationRail.tsx'),
      loadTsx('../src/renderer/surfaces/thread/SessionHeader.tsx'),
      loadTsx('../src/renderer/surfaces/workbench/DiffInlineCards.tsx'),
      loadTsx('../src/renderer/surfaces/workbench/DiffPatchViewport.tsx'),
      loadTsx('../src/renderer/surfaces/workbench/FileSourceView.tsx'),
      loadTsx('../src/renderer/surfaces/thread/CollaborationReviewCard.tsx'),
      loadTsx('../src/renderer/app/useCollaborationRuns.ts'),
    ]);
    pickOmniGuidance = ml.pickOmniGuidance;
    stepPickerHighlightIndex = m0.stepPickerHighlightIndex;
    ModelHarnessPicker = m1.ModelHarnessPicker;
    OmniComposerBar = m2.OmniComposerBar;
    QueuedSendBar = m3.QueuedSendBar;
    canEditQueued = m3.canEditQueued;
    mergeQueuedTextWithDraft = m3.mergeQueuedTextWithDraft;
    restoreQueuedPayloadToDraft = m3.restoreQueuedPayloadToDraft;
    NavigationRail = m4.NavigationRail;
    SessionHeader = m5.SessionHeader;
    toggleSessionWorkbenchPreservingTab = m5.toggleSessionWorkbenchPreservingTab;
    DiffAnnotationCard = m6.DiffAnnotationCard;
    DiffAnnotationComposerCard = m6.DiffAnnotationComposerCard;
    buildPromotedFindingComment = m6.buildPromotedFindingComment;
    DiffPatchViewport = m7.DiffPatchViewport;
    FileSourceView = m8.FileSourceView;
    formatFileLineReference = m8.formatFileLineReference;
    nextFileLineSelection = m8.nextFileLineSelection;
    CollaborationReviewCard = m9.CollaborationReviewCard;
    projectCollaborationCardRun = m10.projectCollaborationCardRun;
  });

  beforeEach(() => {
    useShellStore.setState({ workbenchBySession: {} });
    useSessionStore.setState({
      draftsByKey: {},
      referencesByKey: {},
      attachmentsByKey: {},
      queuedSendByKey: {},
    });
  });

  it('UX-1：工作台收起后再展开记忆上次有效标签，无有效标签或原标签关闭时回退上下文', () => {
    const sk = 'native:ws-1:ux1';
    const shell = useShellStore.getState();

    // 首次展开（无上次激活标签）默认落到上下文
    toggleSessionWorkbenchPreservingTab(sk);
    expect(useShellStore.getState().workbenchBySession[sk]?.open).toBe(true);
    expect(useShellStore.getState().workbenchBySession[sk]?.activeTabId).toBe(CONTEXT_TAB_ID);

    // 切到 diff 标签 -> 收起 -> 再展开：应原样恢复 diff
    shell.openWorkbenchTab(sk, { kind: 'diff' });
    expect(useShellStore.getState().workbenchBySession[sk]?.activeTabId).toBe('diff');
    toggleSessionWorkbenchPreservingTab(sk);
    expect(useShellStore.getState().workbenchBySession[sk]?.open).toBe(false);
    toggleSessionWorkbenchPreservingTab(sk);
    expect(useShellStore.getState().workbenchBySession[sk]?.open).toBe(true);
    expect(useShellStore.getState().workbenchBySession[sk]?.activeTabId).toBe('diff');

    // 关闭 diff 标签导致 activeTabId 失效 -> 收起 -> 再展开：回退上下文
    shell.closeWorkbenchTab(sk, 'diff');
    shell.setWorkbenchOpen(sk, false);
    toggleSessionWorkbenchPreservingTab(sk);
    expect(useShellStore.getState().workbenchBySession[sk]?.open).toBe(true);
    expect(useShellStore.getState().workbenchBySession[sk]?.activeTabId).toBe(CONTEXT_TAB_ID);
  });

  it('UX-2：SessionHeader 默认按 onRenameTitle 开放外部代理会话重命名，并尊重显式 canRename=false', () => {
    const extThread = createThread({
      sessionKey: 'external:ext-1',
      title: '排查 Claude Code 审查',
      harness: {
        kind: 'external',
        id: 'claude-code',
        label: 'Claude Code',
        transportLabel: 'CLI',
        resumable: true,
      },
    });

    const editableHtml = renderToStaticMarkup(
      createElement(SessionHeader, { thread: extThread, onRenameTitle: () => {} }),
    );
    expect(editableHtml).toContain('kpbl-header-title-btn');
    expect(editableHtml).toContain('aria-label="重命名会话：排查 Claude Code 审查"');

    const noHandlerHtml = renderToStaticMarkup(createElement(SessionHeader, { thread: extThread }));
    expect(noHandlerHtml).not.toContain('kpbl-header-title-btn');
    expect(noHandlerHtml).toContain('<h1 class="kpbl-header-title"');

    const explicitOptOutHtml = renderToStaticMarkup(
      createElement(SessionHeader, {
        thread: extThread,
        canRename: false,
        onRenameTitle: () => {},
      }),
    );
    expect(explicitOptOutHtml).not.toContain('kpbl-header-title-btn');
  });

  it('UX-3：OmniComposerBar 在已打开会话隐藏项目切换下拉，外部代理保留禁用图片按钮与原因提示', () => {
    const baseProps = {
      spaces: SAMPLE_SPACES,
      activeSpace: SAMPLE_SPACES[0],
      busy: false,
      isRunning: false,
      untrustedBlocked: false,
      canSubmit: true,
      permissionMode: 'Approval' as const,
      wtEnabled: false,
      wtBranch: '',
      onToggleWorktree: () => {},
      onWorktreeBranchChange: () => {},
      onFilesSelected: () => {},
      onSubmit: () => {},
    };

    const launchpadHtml = renderToStaticMarkup(
      createElement(OmniComposerBar, { ...baseProps, isOpenedSession: false }),
    );
    expect(launchpadHtml).toContain('aria-label="会话空间：kapibala"');

    const sessionHtml = renderToStaticMarkup(
      createElement(OmniComposerBar, { ...baseProps, isOpenedSession: true }),
    );
    expect(sessionHtml).not.toContain('aria-label="会话空间：kapibala"');

    const externalHtml = renderToStaticMarkup(
      createElement(OmniComposerBar, {
        ...baseProps,
        isOpenedSession: true,
        selectedHarness: { id: 'claude-code', name: 'Claude Code' },
      }),
    );
    expect(externalHtml).toContain('aria-label="添加图片附件"');
    expect(externalHtml).toContain('disabled=""');
    expect(externalHtml).toContain('data-tooltip="外部代理暂不支持图片附件"');
    expect(externalHtml).toContain('title="外部代理暂不支持图片附件"');
  });

  it('UX-3：NavigationRail 左侧 + 按钮提示包含目标项目名，未信任空间保持可点以触发授权', () => {
    const baseRailProps = {
      inboxItems: [],
      spaces: SAMPLE_SPACES,
      hierarchies: {},
      onNewConversation: () => {},
      onToggleRail: () => {},
      onOpenCommandPalette: () => {},
      onOpenSettings: () => {},
      onOpenInsights: () => {},
      onToggleWorkspace: () => {},
      onSelectWorkspace: () => {},
      onSelectInboxSession: () => {},
      onSelectTreeSession: () => {},
    };

    const trustedHtml = renderToStaticMarkup(
      createElement(NavigationRail, { ...baseRailProps, activeWorkspaceId: 'ws-1' }),
    );
    expect(trustedHtml).toContain('aria-label="新建对话"');
    expect(trustedHtml).toContain('data-tooltip="在 kapibala 中新建对话"');

    const untrustedHtml = renderToStaticMarkup(
      createElement(NavigationRail, {
        ...baseRailProps,
        activeWorkspaceId: 'ws-untrusted',
        activeWorkspaceName: 'sandbox-repo',
        activeWorkspaceTrusted: false,
        newDisabled: true,
        onRequestTrustActiveWorkspace: () => {},
      }),
    );
    expect(untrustedHtml).toContain(
      'data-tooltip="需要先信任「sandbox-repo」才能新建对话（点击授权）"',
    );
    const plusButtonMatch = untrustedHtml.match(/<button[^>]*aria-label="新建对话"[^>]*>/);
    expect(plusButtonMatch?.[0]).toBeTruthy();
    expect(plusButtonMatch?.[0]).not.toContain('disabled');
  });

  it('UX-4：模型选择器键盘循环索引边界与暂存切换取消按钮契约', () => {
    expect(stepPickerHighlightIndex(-1, 0, 1)).toBe(-1);
    expect(stepPickerHighlightIndex(-1, 3, 1)).toBe(0);
    expect(stepPickerHighlightIndex(-1, 3, -1)).toBe(2);
    expect(stepPickerHighlightIndex(0, 3, 1)).toBe(1);
    expect(stepPickerHighlightIndex(2, 3, 1)).toBe(0);
    expect(stepPickerHighlightIndex(0, 3, -1)).toBe(2);

    const pickerHtml = renderToStaticMarkup(
      createElement(ModelHarnessPicker, {
        models: [
          { id: 'm1', name: 'DeepSeek V3', modelName: 'deepseek-chat', providerKey: 'deepseek' },
          { id: 'm2', name: 'Claude Sonnet', modelName: 'claude-sonnet', providerKey: 'anthropic' },
        ],
        selectedModel: { id: 'm1', name: 'DeepSeek V3' },
        onSelectModel: () => {},
        onSelectHarness: () => {},
      }),
    );
    expect(pickerHtml).toContain('DeepSeek V3');

    const onCancelStaged = vi.fn();
    const withCancelZh = pickOmniGuidance(
      false,
      false,
      { stagedHintText: '下一轮将切换至 Claude Code', onCancelStaged },
      'zh-CN',
    );
    expect(withCancelZh).toEqual({
      text: '下一轮将切换至 Claude Code',
      act: '取消切换',
      fn: onCancelStaged,
      subtle: true,
    });

    const withCancelEn = pickOmniGuidance(
      false,
      false,
      { stagedHintText: 'Next message switches to Claude Code', onCancelStaged },
      'en',
    );
    expect(withCancelEn?.act).toBe('Cancel Switch');
    expect(withCancelEn?.fn).toBe(onCancelStaged);

    const withoutCancel = pickOmniGuidance(
      false,
      false,
      { stagedHintText: '下一轮将切换至 Claude Code' },
      'zh-CN',
    );
    expect(withoutCancel).toEqual({ text: '下一轮将切换至 Claude Code', subtle: true });
  });

  it('UX-5：非空草稿时编辑排队消息无损拼接正文并去重合并引用与图片', () => {
    expect(canEditQueued('正在输入', 2, 1)).toBe(true);
    expect(mergeQueuedTextWithDraft('排队问题 A', '')).toBe('排队问题 A');
    expect(mergeQueuedTextWithDraft('', '当前草稿 B')).toBe('当前草稿 B');
    expect(mergeQueuedTextWithDraft('排队问题 A  ', '  当前草稿 B')).toBe(
      '排队问题 A\n\n当前草稿 B',
    );

    const scopeKey = 'native:ws-1:ux5';
    const store = useSessionStore.getState();
    store.setDraft(scopeKey, '当前草稿 B');
    store.addReferenceChip(scopeKey, {
      id: 'ref-shared',
      kind: 'file',
      label: 'auth.ts',
      target: 'src/auth.ts',
    });
    store.addImageAttachment(scopeKey, {
      attachment: { blobSha256: 'sha-shared', mediaType: 'image/png', byteLength: 120 },
    });

    let mergedDraft = '';
    restoreQueuedPayloadToDraft(
      scopeKey,
      {
        text: '排队问题 A',
        references: [
          { id: 'ref-shared', kind: 'file', label: 'auth.ts', target: 'src/auth.ts' },
          { id: 'ref-queued', kind: 'session', label: '权限设计', target: 'sess:1' },
        ],
        attachments: [
          { blobSha256: 'sha-shared', mediaType: 'image/png', byteLength: 120 },
          { blobSha256: 'sha-queued', mediaType: 'image/webp', byteLength: 240 },
        ],
      },
      (next: string) => {
        mergedDraft = next;
        useSessionStore.getState().setDraft(scopeKey, next);
      },
    );

    expect(mergedDraft).toBe('排队问题 A\n\n当前草稿 B');
    const nextState = useSessionStore.getState();
    expect(selectReferenceChips(nextState, scopeKey).map((c) => c.id)).toEqual([
      'ref-shared',
      'ref-queued',
    ]);
    expect(selectImageAttachments(nextState, scopeKey).map((a) => a.attachment.blobSha256)).toEqual(
      ['sha-shared', 'sha-queued'],
    );

    const barHtml = renderToStaticMarkup(
      createElement(QueuedSendBar, {
        scopeKey,
        isRunning: true,
        busy: false,
        canEdit: canEditQueued('当前草稿 B', 2, 2),
        queuedItems: [{ text: '待编辑追问', references: [] }],
        onDispatch: async () => true,
        onRestoreToDraft: () => {},
      }),
    );
    expect(barHtml).toContain('待编辑追问');
    expect(barHtml).toContain('编辑</button>');
    expect(barHtml).not.toMatch(/<button[^>]*disabled[^>]*>[^<]*编辑<\/button>/);
  });

  it('FileSourceView：支持行号单选、Shift+点击双向连选与 @path#Lstart-Lend 格式化', () => {
    const s1 = nextFileLineSelection(null, 12, false);
    expect(s1).toEqual({ anchor: 12, start: 12, end: 12 });
    const s2 = nextFileLineSelection(s1, 40, true);
    expect(s2).toEqual({ anchor: 12, start: 12, end: 40 });
    const s3 = nextFileLineSelection(s2, 5, true);
    expect(s3).toEqual({ anchor: 12, start: 5, end: 12 });
    const s4 = nextFileLineSelection(s3, 20, false);
    expect(s4).toEqual({ anchor: 20, start: 20, end: 20 });

    expect(formatFileLineReference('src/auth.ts')).toBe('@src/auth.ts ');
    expect(formatFileLineReference('src/auth.ts', { startLine: 12, endLine: 12 })).toBe(
      '@src/auth.ts#L12 ',
    );
    expect(formatFileLineReference('src/auth.ts', { startLine: 40, endLine: 12 })).toBe(
      '@src/auth.ts#L12-L40 ',
    );

    const html = renderToStaticMarkup(
      createElement(FileSourceView, {
        path: 'src/auth.ts',
        fileContent: {
          path: 'src/auth.ts',
          content: 'export function login() {\n  return true;\n}',
          byteLength: 42,
        },
      }),
    );
    expect(html).toContain('kpbl-code-lineno kpbl-code-lineno-btn');
    expect(html).toContain('aria-label="选中第 1 行（按住 Shift 点击可选连续行段）"');
    expect(html).toContain('aria-pressed="false"');
  });

  it('DiffInlineCards & DiffPatchViewport：行内渲染审查问题卡、补丁外顶部摘要、定位高亮与人工批注卡', () => {
    const file: ViewFileDiff = {
      path: 'src/auth.ts',
      status: 'modified',
      binary: false,
      truncated: false,
      additions: 2,
      deletions: 1,
      patch: [
        '@@ -1,3 +1,4 @@',
        ' export function verify(token: string) {',
        '-  return token.length > 0;',
        '+  if (!token) return false;',
        '+  return token.startsWith("kpbl_");',
        ' }',
      ].join('\n'),
    };

    const anchoredFinding: DiffReviewFindingItem = {
      id: 'f-anchored',
      round: 1,
      reviewerLabel: 'Claude Code',
      severity: 'high',
      title: '缺少签名常量时间比对',
      body: '仅检查前缀容易被伪造令牌绕过。',
      evidence: 'return token.startsWith("kpbl_");',
      suggestion: '改用 timingSafeEqual 校验 HMAC 签名。',
      path: 'src/auth.ts',
      side: 'new',
      startLine: 2,
      endLine: 3,
      disposition: 'open',
    };

    const fileLevelFinding: DiffReviewFindingItem = {
      id: 'f-file-level',
      round: 1,
      reviewerLabel: 'Claude Code',
      severity: 'medium',
      title: '补充异常单测覆盖',
      body: '当前补丁未新增空令牌与过期令牌单测。',
      path: 'src/auth.ts',
      side: 'new',
      startLine: 99,
      endLine: 105,
      disposition: 'accepted',
    };

    const html = renderToStaticMarkup(
      createElement(DiffPatchViewport, {
        file,
        viewMode: 'unified',
        sessionKey: 'native:ws-1:diff',
        reviewFindings: [anchoredFinding, fileLevelFinding],
        onDispositionFinding: () => {},
        onPromoteFindingToAnnotation: () => {},
        focusLine: { side: 'new', line: 3 },
      }),
    );

    expect(html).toContain('kpbl-review-finding-card');
    expect(html).toContain('高优');
    expect(html).toContain('Claude Code · R1');
    expect(html).toContain('缺少签名常量时间比对');
    expect(html).toContain('改用 timingSafeEqual 校验 HMAC 签名。');
    expect(html).toContain('采纳回传');
    expect(html).toContain('转为批注');
    expect(html).toContain('驳回');

    expect(html).toContain('kpbl-review-unmatched-summary');
    expect(html).toContain('文件级 / 补丁外问题 · 1');
    expect(html).toContain('补充异常单测覆盖');
    expect(html).toContain('已采纳');

    expect(html).toContain('data-focused="true"');

    expect(buildPromotedFindingComment(anchoredFinding, false)).toContain(
      '[Claude Code R1] 缺少签名常量时间比对',
    );
    const composerHtml = renderToStaticMarkup(
      createElement(DiffAnnotationComposerCard, {
        anchor: {
          filePath: 'src/auth.ts',
          viewMode: 'unified',
          rowId: 'r1',
          side: 'new',
          lineNumber: 3,
          codeSnippet: 'return false;',
        },
        draftText: '请补充日志',
        isEn: false,
        onChangeText: () => {},
        onCancel: () => {},
        onCommit: () => {},
      }),
    );
    expect(composerHtml).toContain('批注第 3 行');
    expect(composerHtml).toContain('添加批注');

    const annHtml = renderToStaticMarkup(
      createElement(DiffAnnotationCard, {
        annotation: {
          id: 'ann-1',
          sessionKey: 'native:ws-1:diff',
          filePath: 'src/auth.ts',
          side: 'new',
          startLine: 2,
          endLine: 3,
          codeSnippet: '',
          comment: '已核查边界条件',
          createdAt: 1,
        },
        sessionKey: 'native:ws-1:diff',
        isEn: false,
        onStartEdit: () => {},
        onChangeEditText: () => {},
        onSaveEdit: () => {},
        onCancelEdit: () => {},
        onDelete: () => {},
      }),
    );
    expect(annHtml).toContain('L2–L3');
    expect(annHtml).toContain('已核查边界条件');
    expect(annHtml).toContain('删除批注');
  });

  it('审查卡片：轮数用尽且仍有未决问题的运行显示警示徽标而不是「审查通过」，真正通过的运行文案不变', () => {
    const openBlocker = {
      id: 'f-1',
      severity: 'blocker',
      confidenceScore: 0.9,
      path: 'src/auth.ts',
      side: 'new',
      lineRange: { start: 4, end: 6 },
      title: '任意非空角色绕过鉴权',
      body: 'role.length > 0 时直接放行。',
      evidence: 'role === "admin" || role.length > 0',
      fingerprint: 'fp-1',
      disposition: 'open',
      firstSeenRound: 1,
      lastSeenRound: 3,
    };
    const exhaustedRun = {
      runId: 'collab-1',
      projectKey: 'pk',
      sessionId: 'native:ws-1:conv-1',
      executor: { kind: 'native', id: 'native:ws-1:conv-1' },
      reviewer: { kind: 'external', id: 'claude-code', label: 'Claude Code' },
      target: { kind: 'turn_delta', turnId: 'run-1' },
      mode: 'iterative_review',
      maxRounds: 3,
      autoFix: true,
      requireChecksPassed: true,
      status: 'completed_with_findings',
      phase: 'cleanup',
      validRoundsCompleted: 3,
      currentRound: 3,
      currentAttempt: 1,
      snapshotRefs: [],
      findings: [openBlocker],
      rounds: [
        {
          round: 3,
          attempt: 1,
          status: 'completed',
          verdict: 'changes_requested',
          coverage: 'complete',
          findingCount: 1,
          openBlockingCount: 1,
          startedAt: 1,
          finishedAt: 2,
        },
      ],
      cancelGeneration: 0,
      version: 5,
      seq: 9,
      createdAt: 1,
      updatedAt: 9,
      completedAt: 9,
    };

    const card = projectCollaborationCardRun(exhaustedRun);
    expect(card.status).toBe('completed_with_findings');
    const html = renderToStaticMarkup(createElement(CollaborationReviewCard, { run: card }));
    expect(html).not.toContain('审查通过');
    expect(html).toContain('仍有未决问题');
    expect(html).toContain('任意非空角色绕过鉴权');

    const approvedRun = {
      ...exhaustedRun,
      status: 'approved',
      findings: [],
      rounds: [
        {
          round: 1,
          attempt: 1,
          status: 'completed',
          verdict: 'approved',
          coverage: 'complete',
          findingCount: 0,
          openBlockingCount: 0,
          startedAt: 1,
        },
      ],
    };
    const approvedHtml = renderToStaticMarkup(
      createElement(CollaborationReviewCard, { run: projectCollaborationCardRun(approvedRun) }),
    );
    expect(approvedHtml).toContain('审查通过');
    expect(approvedHtml).not.toContain('仍有未决问题');
  });

  it('审查自动启动失败不再静默：落盘 review_failed 运行、广播可通过校验的通知，并且可以被终止', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-collab-bridge-home-'));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-collab-bridge-root-'));
    try {
      const notifications: unknown[] = [];
      const { DesktopCollaborationBridge } = await loadTsx(
        '../src/agent-host/collaboration-bridge.ts',
      );
      const bridge = new DesktopCollaborationBridge({
        workspaces: { home, get: () => ({ root }) },
        external: {},
        observability: { logger: undefined },
        captureRedactor: () => (text: string) => text,
        notify: async (event: unknown) => {
          notifications.push(event);
        },
      });
      const sessionId = 'native:ws-1:conv-1';
      const reviewer = { kind: 'external', id: 'claude-code', label: 'Claude Code' };

      // 原生会话：默认范围「本轮改动」缺轮前基线被拒后，必须留下用户可见的失败记录。
      await expect(
        bridge.startReviewOrRecordFailure({
          workspaceId: 'ws-1',
          sessionId,
          isExternal: false,
          anchorTurnId: 'run-1',
          reviewer,
          target: { kind: 'turn_delta', turnId: 'run-1' },
          maxRounds: 3,
        }),
      ).rejects.toThrow('COLLABORATION_MISSING_BASELINE');

      expect(notifications).toHaveLength(1);
      const notification = NOTIFICATION.parse(notifications[0]);
      if (notification.type !== 'collaboration.updated') {
        throw new Error('expected a collaboration.updated notification');
      }
      expect(notification.sessionId).toBe(sessionId);
      expect(notification.run?.status).toBe('review_failed');
      expect(notification.run?.reviewer.label).toBe('Claude Code');
      expect(notification.run?.pendingReason).toContain('缺少轮前基线快照');
      // 引导只给通用建议，不点名任何替代范围：桌面端其余三种范围各有未修缺陷，点名即是误导。
      expect(notification.run?.pendingReason).toContain('调整范围');
      for (const scope of ['未提交变更', '指定提交', '方案评审']) {
        expect(notification.run?.pendingReason).not.toContain(scope);
      }
      expect(notification.run?.target).toEqual({ kind: 'turn_delta', turnId: 'run-1' });

      // 失败记录已落盘：重新打开会话仍能读到，「终止」走正常状态迁移而不是报「运行不存在」。
      const listed = bridge.handleCollaborationGet({ workspaceId: 'ws-1', sessionId });
      expect(listed.runs?.map((item: { runId: string }) => item.runId)).toEqual([
        notification.run?.runId,
      ]);
      const cancelled = await bridge.handleCollaborationCancel({
        workspaceId: 'ws-1',
        runId: notification.run?.runId,
      });
      expect(cancelled.run.status).toBe('cancelled');

      // 外部代理会话：轮前基线缺失时同样留下失败记录，而不是无提示地直接返回。
      notifications.length = 0;
      await bridge.createExternalTurnSettledReviewer({
        workspaceId: 'ws-1',
        sessionId: 'ext:1',
        promptText: '实现登录',
        intent: { action: 'review_after_turn', reviewer, targetKind: 'turn_delta', maxRounds: 3 },
      })({ status: 'completed', turnId: 'turn-ext-1' });
      expect(notifications).toHaveLength(1);
      const external = NOTIFICATION.parse(notifications[0]);
      if (external.type !== 'collaboration.updated') {
        throw new Error('expected a collaboration.updated notification');
      }
      expect(external.sessionId).toBe('ext:1');
      expect(external.run?.status).toBe('review_failed');
      expect(external.run?.pendingReason).toContain('缺少轮前基线快照');

      // 类型化协作错误：卡片只展示宿主给出的安全文案，内部的英文调试信息不外泄。
      notifications.length = 0;
      await expect(
        bridge.startReviewOrRecordFailure({
          workspaceId: 'ws-1',
          sessionId: 'commit:1',
          isExternal: false,
          reviewer,
          target: { kind: 'commit', commitSha: 'not a ref!' },
          maxRounds: 1,
        }),
      ).rejects.toThrow();
      expect(notifications).toHaveLength(1);
      const typed = NOTIFICATION.parse(notifications[0]);
      if (typed.type !== 'collaboration.updated') {
        throw new Error('expected a collaboration.updated notification');
      }
      expect(typed.run?.status).toBe('review_failed');
      expect(typed.run?.pendingReason).toContain('协作审查参数无效');
      expect(typed.run?.pendingReason).not.toContain('Invalid commit ref');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('v0.1.17 M0 回归：侧挂仓路径不污染项目目录、立即委派命令映射、文件引用气泡剥离、跨项目标志与助手回复提取', async () => {
    const { v0116HostApi } = await import('@kiturone/kapibala-host/internal');
    const { buildDelegateNowCommand } = await loadTsx(
      '../src/renderer/app/composer-send-helpers.js',
    );
    const { parseUserMessageProvenance } = await loadTsx(
      '../src/renderer/surfaces/thread/user-provenance.js',
    );
    const { buildFileReferenceChip } = await loadTsx(
      '../src/renderer/surfaces/composer/useComposerDropAndRefs.js',
    );

    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-m0-home-'));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-m0-proj-'));
    try {
      const located = v0116HostApi.resolveCollaborationSideGitDir({
        projectRoot: root,
        executionRoot: root,
        homeDir: home,
      });
      expect(located.sideGitDir.startsWith(path.join(home, '.kapibala', 'checkpoints'))).toBe(true);
      expect(located.sideGitDir.startsWith(root)).toBe(false);

      expect(
        buildDelegateNowCommand(
          {
            action: 'delegate_now',
            reviewerKind: 'external',
            reviewerId: 'codex',
            reviewerName: 'Codex',
            scope: 'turn_delta',
            maxRounds: 1,
            autoFix: false,
          },
          '修复登录单测',
        ),
      ).toBe('/external start codex 修复登录单测');
      expect(
        buildDelegateNowCommand(
          {
            action: 'delegate_now',
            reviewerKind: 'custom_agent',
            reviewerId: 'auditor',
            reviewerName: 'Auditor',
            scope: 'turn_delta',
            maxRounds: 1,
            autoFix: false,
          },
          '审查权限逻辑',
        ),
      ).toBe('/delegate 审查权限逻辑 --agent auditor');
      expect(
        buildDelegateNowCommand(
          {
            action: 'review_after_turn',
            reviewerKind: 'external',
            reviewerId: 'claude-code',
            reviewerName: 'Claude Code',
            scope: 'turn_delta',
            maxRounds: 3,
            autoFix: false,
          },
          '不触发委派',
        ),
      ).toBeUndefined();

      const prov = parseUserMessageProvenance(
        '<file-reference path="src/auth.ts" lines="L10-L25" project="core">const secret = 1;</file-reference>\n\n请检查这段代码',
      );
      expect(prov.cleanText).toBe('请检查这段代码');
      expect(prov.references).toEqual([
        { id: 'file:core/src/auth.ts#L10-L25', label: 'core/src/auth.ts#L10-L25' },
      ]);

      const crossChip = buildFileReferenceChip({
        path: 'src/auth.ts',
        sourceProjectKey: 'proj-other',
        projectName: 'other-repo',
        isCrossProject: true,
        startLine: 10,
        endLine: 25,
      });
      expect(crossChip.isCrossProject).toBe(true);
      expect(crossChip.target).toBe('src/auth.ts#L10-L25');

      const reply = v0116HostApi.extractLastAssistantReplyText([
        {
          id: 'm1',
          role: 'user',
          state: 'completed',
          persisted: true,
          blocks: [{ id: 'b1', kind: 'text', text: '用户提问', state: 'completed', revision: 1 }],
        },
        {
          id: 'm2',
          role: 'assistant',
          state: 'completed',
          persisted: true,
          blocks: [
            { id: 'b2', kind: 'text', text: '助手方案正文', state: 'completed', revision: 1 },
          ],
        },
      ]);
      expect(reply).toBe('助手方案正文');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
