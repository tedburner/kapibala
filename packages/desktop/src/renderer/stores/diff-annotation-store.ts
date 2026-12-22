import { create } from 'zustand';

/** 单条 Diff 行级审阅批注（按会话隔离，刷新前持久驻留内存，支持多文件汇总回传 Agent）。 */
export interface DiffLineAnnotation {
  readonly id: string;
  readonly sessionKey: string;
  readonly filePath: string;
  readonly side: 'old' | 'new';
  readonly startLine: number;
  readonly endLine: number;
  readonly codeSnippet: string;
  readonly comment: string;
  readonly createdAt: number;
}

/** 创建行级批注时的入参结构（自动分配 ID、时间戳并按 2 KiB / 4 KiB 裁剪）。 */
export interface AddDiffAnnotationInput {
  readonly sessionKey: string;
  readonly filePath: string;
  readonly side: 'old' | 'new';
  readonly startLine: number;
  readonly endLine: number;
  readonly codeSnippet: string;
  readonly comment: string;
}

/** Diff 行级批注 Store 契约。 */
export interface DiffAnnotationStoreState {
  readonly bySession: Readonly<Record<string, readonly DiffLineAnnotation[]>>;
  addAnnotation: (input: AddDiffAnnotationInput) => DiffLineAnnotation;
  updateAnnotation: (sessionKey: string, id: string, comment: string) => void;
  removeAnnotation: (sessionKey: string, id: string) => void;
  clearSessionAnnotations: (sessionKey: string) => void;
}

const MAX_SNIPPET_CHARS = 1600;
const MAX_COMMENT_CHARS = 3200;
const DEFAULT_MAX_INJECT_BYTES = 24 * 1024;
let seqCounter = 0;

function nextAnnotationId(): string {
  seqCounter += 1;
  return `ann-${Date.now().toString(36)}-${seqCounter}`;
}

/**
 * 按文件路径与行号排序，将多条行级批注序列化为结构化审阅反馈块供注入输入框；
 * 严格遵循 `maxBytes`（默认 24 KiB）预算，超限时裁剪尾部条目并返回 `truncated: true`。
 */
export function formatAnnotationsForComposer(
  annotations: readonly DiffLineAnnotation[],
  maxBytes = DEFAULT_MAX_INJECT_BYTES,
): { readonly text: string; readonly truncated: boolean; readonly includedIds: readonly string[] } {
  const includedIds: string[] = [];
  if (annotations.length === 0) return { text: '', truncated: false, includedIds };
  const sorted = [...annotations].sort(
    (a, b) =>
      a.filePath.localeCompare(b.filePath) ||
      a.startLine - b.startLine ||
      a.createdAt - b.createdAt,
  );
  const encoder = new TextEncoder();
  const header = '以下是我在变更审阅中标注的修改意见，请逐条处理：\n\n';
  let result = header;
  let usedBytes = encoder.encode(header).byteLength;
  let truncated = false;

  for (let i = 0; i < sorted.length; i += 1) {
    const item = sorted[i]!;
    const range =
      item.startLine === item.endLine
        ? `L${item.startLine}`
        : `L${item.startLine}-L${item.endLine}`;
    const sideLabel = item.side === 'old' ? '旧行' : '新行';
    const snippet = item.codeSnippet.trim() ? `\n\`\`\`\n${item.codeSnippet.trim()}\n\`\`\`` : '';
    const block = `${i + 1}. \`${item.filePath}\` (${sideLabel} ${range})${snippet}\n   意见：${item.comment.trim()}\n\n`;
    const blockBytes = encoder.encode(block).byteLength;
    if (usedBytes + blockBytes > maxBytes) {
      truncated = true;
      break;
    }
    includedIds.push(item.id);
    result += block;
    usedBytes += blockBytes;
  }

  return { text: includedIds.length ? result.trim() : '', truncated, includedIds };
}

/** 渲染层单例 Diff 行级批注 Store。 */
export const useDiffAnnotationStore = create<DiffAnnotationStoreState>((set) => ({
  bySession: {},
  addAnnotation: (input) => {
    const entry: DiffLineAnnotation = {
      id: nextAnnotationId(),
      sessionKey: input.sessionKey,
      filePath: input.filePath,
      side: input.side,
      startLine: Math.min(input.startLine, input.endLine),
      endLine: Math.max(input.startLine, input.endLine),
      codeSnippet: input.codeSnippet.slice(0, MAX_SNIPPET_CHARS),
      comment: input.comment.trim().slice(0, MAX_COMMENT_CHARS),
      createdAt: Date.now(),
    };
    set((state) => ({
      bySession: {
        ...state.bySession,
        [input.sessionKey]: [...(state.bySession[input.sessionKey] ?? []), entry],
      },
    }));
    return entry;
  },
  updateAnnotation: (sessionKey, id, comment) =>
    set((state) => {
      const list = state.bySession[sessionKey];
      if (!list) return state;
      const trimmed = comment.trim().slice(0, MAX_COMMENT_CHARS);
      if (!trimmed) return state;
      return {
        bySession: {
          ...state.bySession,
          [sessionKey]: list.map((item) => (item.id === id ? { ...item, comment: trimmed } : item)),
        },
      };
    }),
  removeAnnotation: (sessionKey, id) =>
    set((state) => {
      const list = state.bySession[sessionKey];
      if (!list) return state;
      const next = list.filter((item) => item.id !== id);
      return {
        bySession: {
          ...state.bySession,
          [sessionKey]: next,
        },
      };
    }),
  clearSessionAnnotations: (sessionKey) =>
    set((state) => {
      if (!(sessionKey in state.bySession)) return state;
      const next = { ...state.bySession };
      delete next[sessionKey];
      return { bySession: next };
    }),
}));
