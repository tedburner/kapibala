import type {
  ViewImageAttachment,
  ViewMessage,
  ViewQuestionResolution,
} from '@kiturone/kapibala-host/view-model';
import { create } from 'zustand';
import type { UnifiedThreadViewModel } from '../adapters/unified-thread.js';
import {
  type PromptHistoryState,
  isPromptHistoryBrowsing,
  rememberPromptEntry,
  seedPromptHistory,
  stepPromptHistory,
} from '../prompt-history.js';

/** 构造草稿与历史游标作用域键：已打开会话走 `sessionKey`，Launchpad 按空间隔离。 */
export function buildDraftScopeKey(
  sessionKey: string | null | undefined,
  workspaceId?: string | null,
): string {
  if (sessionKey) return sessionKey;
  return `launchpad:${workspaceId ?? 'default'}`;
}

/** 输入坞顶部 `@` 跨文件/跨会话引用快照胶囊结构（017 §6.4 & 027 §1.3/§2.3）。 */
export interface ReferenceChip {
  readonly id: string;
  readonly kind: 'file' | 'session' | 'symbol';
  readonly label: string;
  readonly target: string;
  readonly preview?: string;
  /** 跨项目引用来源的不透明项目键（仅 Host 侧解析，不向 wire 暴露裸绝对路径）。 */
  readonly sourceProjectKey?: string;
  /** 来源项目可读显示名（跨项目胶囊徽标展示）。 */
  readonly projectName?: string;
  /** 是否来自当前工作区之外的已信任项目（用于定位与只读边界守卫）。 */
  readonly isCrossProject?: boolean;
  /** 会话引用锚定的分支 ID。 */
  readonly branchId?: string;
  /** 会话引用冻结快照截止记录 ID（防后续新消息漂移）。 */
  readonly untilRecordId?: string;
  /** 文件行段引用起始行（1-indexed）。 */
  readonly startLine?: number;
  /** 文件行段引用结束行（1-indexed）。 */
  readonly endLine?: number;
}

/** 输入坞暂存的已入库图片胶囊（仅在渲染内存缓存可选即时缩略图 URL，发送只传 `attachment`）。 */
export interface StagedImageAttachment {
  readonly attachment: ViewImageAttachment;
  readonly previewUrl?: string;
}

/** 下一轮发送暂存的模型、外部代理、角色、权限档位与推理强度覆盖配置。 */
export interface StagedNextTurnSelection {
  readonly targetKind: 'native' | 'external';
  readonly profileId?: string;
  readonly harnessId?: string;
  readonly harnessName?: string;
  readonly externalModelId?: string;
  readonly role?: 'default' | 'planning' | 'execution' | 'fast';
  readonly permissionMode?: 'Approval' | 'Plan' | 'Auto' | 'FullAccess';
  readonly effort?: string;
}

/** 可注入的会话控制桥接接口：支持在无 Electron 环境单测单键审批与结构化提问回传。 */
export interface SessionStoreBridge {
  readonly replyApproval?: (params: {
    readonly sessionKey: string;
    readonly approvalId: string;
    readonly actionId: string;
    readonly source: 'native' | 'delegation' | 'external';
  }) => Promise<void>;
  readonly answerQuestion?: (params: {
    readonly sessionKey: string;
    readonly requestId: string;
    readonly resolution: ViewQuestionResolution;
  }) => Promise<void>;
}

/** 任务运行中排队的下一条追问载荷，运行正常结束后自动派发。 */
export interface QueuedFollowUp {
  readonly text: string;
  readonly references: readonly ReferenceChip[];
  readonly attachments?: readonly ViewImageAttachment[];
}

/** `SessionStore` 状态与动作契约（017 §5.1）。 */
export interface SessionStoreState {
  /** 当前活跃会话键：`native:<ws>:<conv>` | `external:<id>` | `null`（Launchpad 启动台）。 */
  readonly activeSessionKey: string | null;
  readonly activeThread: UnifiedThreadViewModel | null;
  readonly draftsByKey: Readonly<Record<string, string>>;
  readonly referencesByKey: Readonly<Record<string, readonly ReferenceChip[]>>;
  readonly attachmentsByKey: Readonly<Record<string, readonly StagedImageAttachment[]>>;
  readonly queuedSendByKey: Readonly<Record<string, readonly QueuedFollowUp[]>>;
  readonly cancelledScopes: Readonly<Record<string, boolean>>;
  readonly promptHistoryByKey: Readonly<Record<string, PromptHistoryState>>;
  readonly stagedSelectionsByKey: Readonly<Record<string, StagedNextTurnSelection>>;
  readonly worktreeEnabled: boolean;
  readonly worktreeBranchDraft: string;
  readonly worktreeBaseRef: string;
  readonly replyingApprovalIds: Readonly<Record<string, boolean>>;
  readonly answeringQuestionIds: Readonly<Record<string, boolean>>;
  setBridge: (bridge: SessionStoreBridge) => void;
  openLaunchpad: () => void;
  setActiveSession: (sessionKey: string | null, thread?: UnifiedThreadViewModel | null) => void;
  setActiveThread: (thread: UnifiedThreadViewModel | null) => void;
  setDraft: (scopeKey: string, draft: string) => void;
  recallPromptHistory: (
    scopeKey: string,
    direction: -1 | 1,
  ) => { readonly consumed: boolean; readonly value?: string };
  seedSessionPromptHistory: (scopeKey: string, messages: readonly ViewMessage[]) => void;
  recordSubmittedPrompt: (scopeKey: string, text: string, preserveDraft?: boolean) => void;
  addReferenceChip: (scopeKey: string, chip: ReferenceChip) => void;
  removeReferenceChip: (scopeKey: string, chipId: string) => void;
  clearReferenceChips: (scopeKey: string) => void;
  addImageAttachment: (scopeKey: string, item: StagedImageAttachment) => void;
  removeImageAttachment: (scopeKey: string, blobSha256: string) => void;
  clearImageAttachments: (scopeKey: string) => void;
  setWorktreeEnabled: (enabled: boolean) => void;
  setWorktreeBranchDraft: (branch: string) => void;
  setWorktreeBaseRef: (baseRef: string) => void;
  stageNextTurnSelection: (scopeKey: string, selection: StagedNextTurnSelection) => void;
  clearStagedSelection: (scopeKey: string) => void;
  enqueueQueuedSend: (scopeKey: string, payload: QueuedFollowUp) => void;
  shiftQueuedSend: (scopeKey: string) => QueuedFollowUp | undefined;
  removeQueuedSendAt: (scopeKey: string, index: number) => QueuedFollowUp | undefined;
  clearQueuedSend: (scopeKey: string) => void;
  markScopeCancelled: (scopeKey: string) => void;
  consumeScopeCancelled: (scopeKey: string) => boolean;
  replyApproval: (approvalId: string, actionId: string) => Promise<boolean>;
  answerQuestion: (requestId: string, resolution: ViewQuestionResolution) => Promise<boolean>;
}

const EMPTY_CHIPS: readonly ReferenceChip[] = Object.freeze([]);
const EMPTY_IMAGES: readonly StagedImageAttachment[] = Object.freeze([]);

/** 读取指定作用域的引用胶囊列表（缺省返回冻结空数组）。 */
export function selectReferenceChips(
  state: Pick<SessionStoreState, 'referencesByKey'>,
  scopeKey: string,
): readonly ReferenceChip[] {
  return state.referencesByKey[scopeKey] ?? EMPTY_CHIPS;
}

/** 读取指定作用域的图片附件胶囊列表（缺省返回冻结空数组）。 */
export function selectImageAttachments(
  state: Pick<SessionStoreState, 'attachmentsByKey'>,
  scopeKey: string,
): readonly StagedImageAttachment[] {
  return state.attachmentsByKey[scopeKey] ?? EMPTY_IMAGES;
}

function cloneHistoryState(
  history: PromptHistoryState | undefined,
): PromptHistoryState | undefined {
  if (!history) return undefined;
  return {
    entries: [...history.entries],
    index: history.index,
    draft: history.draft,
    ...(history.seeded ? { seeded: true } : {}),
  };
}

/** 创建隔离的 `SessionStore` 实例。 */
export function createSessionStore(initialBridge: SessionStoreBridge = {}) {
  let bridge = initialBridge;
  return create<SessionStoreState>((set, get) => ({
    activeSessionKey: null,
    activeThread: null,
    draftsByKey: {},
    referencesByKey: {},
    attachmentsByKey: {},
    queuedSendByKey: {},
    cancelledScopes: {},
    promptHistoryByKey: {},
    stagedSelectionsByKey: {},
    worktreeEnabled: false,
    worktreeBranchDraft: '',
    worktreeBaseRef: '',
    replyingApprovalIds: {},
    answeringQuestionIds: {},

    setBridge: (nextBridge) => {
      bridge = nextBridge;
    },

    openLaunchpad: () => set({ activeSessionKey: null, activeThread: null }),

    setActiveSession: (sessionKey, thread = null) =>
      set({
        activeSessionKey: sessionKey,
        activeThread: sessionKey ? thread : null,
      }),

    setActiveThread: (thread) =>
      set((state) => ({
        activeSessionKey: thread ? thread.sessionKey : state.activeSessionKey,
        activeThread: thread,
      })),

    setDraft: (scopeKey, draft) =>
      set((state) => {
        const existingHistory = state.promptHistoryByKey[scopeKey];
        if (!isPromptHistoryBrowsing(existingHistory)) {
          return {
            draftsByKey: { ...state.draftsByKey, [scopeKey]: draft },
          };
        }
        const resetHistory: PromptHistoryState = {
          entries: existingHistory!.entries,
          index: existingHistory!.entries.length,
          draft: undefined,
          ...(existingHistory!.seeded ? { seeded: true } : {}),
        };
        return {
          draftsByKey: { ...state.draftsByKey, [scopeKey]: draft },
          promptHistoryByKey: { ...state.promptHistoryByKey, [scopeKey]: resetHistory },
        };
      }),

    recallPromptHistory: (scopeKey, direction) => {
      const state = get();
      const cloned = cloneHistoryState(state.promptHistoryByKey[scopeKey]);
      const currentDraft = state.draftsByKey[scopeKey] ?? '';
      const result = stepPromptHistory(cloned, direction, currentDraft);
      if (!result.consumed || !cloned) return { consumed: false };
      const nextValue = result.value ?? '';
      set((prev) => ({
        draftsByKey: { ...prev.draftsByKey, [scopeKey]: nextValue },
        promptHistoryByKey: { ...prev.promptHistoryByKey, [scopeKey]: cloned },
      }));
      return { consumed: true, value: nextValue };
    },

    seedSessionPromptHistory: (scopeKey, messages) =>
      set((state) => {
        const current = state.promptHistoryByKey[scopeKey];
        const next = seedPromptHistory(current, messages);
        if (next === current) return state;
        return {
          promptHistoryByKey: { ...state.promptHistoryByKey, [scopeKey]: next },
        };
      }),

    recordSubmittedPrompt: (scopeKey, text, preserveDraft) =>
      set((state) => ({
        draftsByKey: preserveDraft ? state.draftsByKey : { ...state.draftsByKey, [scopeKey]: '' },
        promptHistoryByKey: {
          ...state.promptHistoryByKey,
          [scopeKey]: rememberPromptEntry(state.promptHistoryByKey[scopeKey], text),
        },
      })),

    addReferenceChip: (scopeKey, chip) =>
      set((state) => {
        const current = state.referencesByKey[scopeKey] ?? EMPTY_CHIPS;
        if (current.some((item) => item.id === chip.id || item.target === chip.target)) {
          return state;
        }
        return {
          referencesByKey: { ...state.referencesByKey, [scopeKey]: [...current, chip] },
        };
      }),

    removeReferenceChip: (scopeKey, chipId) =>
      set((state) => {
        const current = state.referencesByKey[scopeKey];
        if (!current) return state;
        return {
          referencesByKey: {
            ...state.referencesByKey,
            [scopeKey]: current.filter((item) => item.id !== chipId),
          },
        };
      }),

    clearReferenceChips: (scopeKey) =>
      set((state) => ({
        referencesByKey: { ...state.referencesByKey, [scopeKey]: EMPTY_CHIPS },
      })),

    addImageAttachment: (scopeKey, item) =>
      set((state) => {
        const current = state.attachmentsByKey[scopeKey] ?? EMPTY_IMAGES;
        if (current.length >= 5) return state;
        if (current.some((entry) => entry.attachment.blobSha256 === item.attachment.blobSha256)) {
          return state;
        }
        return {
          attachmentsByKey: { ...state.attachmentsByKey, [scopeKey]: [...current, item] },
        };
      }),

    removeImageAttachment: (scopeKey, blobSha256) =>
      set((state) => {
        const current = state.attachmentsByKey[scopeKey];
        if (!current) return state;
        return {
          attachmentsByKey: {
            ...state.attachmentsByKey,
            [scopeKey]: current.filter((entry) => entry.attachment.blobSha256 !== blobSha256),
          },
        };
      }),

    clearImageAttachments: (scopeKey) =>
      set((state) => ({
        attachmentsByKey: { ...state.attachmentsByKey, [scopeKey]: EMPTY_IMAGES },
      })),

    setWorktreeEnabled: (enabled) => set({ worktreeEnabled: enabled }),

    setWorktreeBranchDraft: (branch) => set({ worktreeBranchDraft: branch }),

    setWorktreeBaseRef: (baseRef) => set({ worktreeBaseRef: baseRef }),

    stageNextTurnSelection: (scopeKey, selection) =>
      set((state) => ({
        stagedSelectionsByKey: { ...state.stagedSelectionsByKey, [scopeKey]: selection },
      })),

    clearStagedSelection: (scopeKey) =>
      set((state) => {
        if (!(scopeKey in state.stagedSelectionsByKey)) return state;
        const next = { ...state.stagedSelectionsByKey };
        delete next[scopeKey];
        return { stagedSelectionsByKey: next };
      }),

    enqueueQueuedSend: (scopeKey, payload) =>
      set((state) => {
        const current = state.queuedSendByKey[scopeKey] ?? [];
        return {
          queuedSendByKey: { ...state.queuedSendByKey, [scopeKey]: [...current, payload] },
        };
      }),

    shiftQueuedSend: (scopeKey) => {
      const current = get().queuedSendByKey[scopeKey];
      if (!current || current.length === 0) return undefined;
      const [head, ...rest] = current;
      set((state) => {
        const next = { ...state.queuedSendByKey };
        if (rest.length === 0) delete next[scopeKey];
        else next[scopeKey] = rest;
        return { queuedSendByKey: next };
      });
      return head;
    },

    removeQueuedSendAt: (scopeKey, index) => {
      const current = get().queuedSendByKey[scopeKey];
      if (!current || index < 0 || index >= current.length) return undefined;
      const removed = current[index];
      const rest = current.filter((_, i) => i !== index);
      set((state) => {
        const next = { ...state.queuedSendByKey };
        if (rest.length === 0) delete next[scopeKey];
        else next[scopeKey] = rest;
        return { queuedSendByKey: next };
      });
      return removed;
    },

    clearQueuedSend: (scopeKey) =>
      set((state) => {
        if (!(scopeKey in state.queuedSendByKey)) return state;
        const next = { ...state.queuedSendByKey };
        delete next[scopeKey];
        return { queuedSendByKey: next };
      }),

    markScopeCancelled: (scopeKey) =>
      set((state) => ({
        cancelledScopes: { ...state.cancelledScopes, [scopeKey]: true },
      })),

    consumeScopeCancelled: (scopeKey) => {
      if (!get().cancelledScopes[scopeKey]) return false;
      set((state) => {
        const next = { ...state.cancelledScopes };
        delete next[scopeKey];
        return { cancelledScopes: next };
      });
      return true;
    },

    replyApproval: async (approvalId, actionId) => {
      const state = get();
      const thread = state.activeThread;
      if (!thread || state.replyingApprovalIds[approvalId]) return false;
      const approval = thread.approvals.find((item) => item.id === approvalId);
      if (!approval || !bridge.replyApproval) return false;
      set((prev) => ({
        replyingApprovalIds: { ...prev.replyingApprovalIds, [approvalId]: true },
      }));
      try {
        await bridge.replyApproval({
          sessionKey: thread.sessionKey,
          approvalId,
          actionId,
          source: approval.source,
        });
        return true;
      } finally {
        set((prev) => {
          const next = { ...prev.replyingApprovalIds };
          delete next[approvalId];
          return { replyingApprovalIds: next };
        });
      }
    },

    answerQuestion: async (requestId, resolution) => {
      const state = get();
      const thread = state.activeThread;
      if (!thread || state.answeringQuestionIds[requestId] || !bridge.answerQuestion) {
        return false;
      }
      if (thread.pendingQuestion && thread.pendingQuestion.requestId !== requestId) {
        return false;
      }
      set((prev) => ({
        answeringQuestionIds: { ...prev.answeringQuestionIds, [requestId]: true },
      }));
      try {
        await bridge.answerQuestion({
          sessionKey: thread.sessionKey,
          requestId,
          resolution,
        });
        return true;
      } finally {
        set((prev) => {
          const next = { ...prev.answeringQuestionIds };
          delete next[requestId];
          return { answeringQuestionIds: next };
        });
      }
    },
  }));
}

/** 渲染进程默认单例 `SessionStore` Hook。 */
export const useSessionStore = createSessionStore();
