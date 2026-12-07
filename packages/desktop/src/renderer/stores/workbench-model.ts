/** 右侧工作台默认分栏比例与拖拽边界（与 017 §2.2 拓扑一致）。 */
export const WORKBENCH_DEFAULT_RATIO = 0.45;
const WORKBENCH_LEFT_MIN_PX = 420;
const WORKBENCH_RIGHT_MIN_PX = 360;
const WORKBENCH_RIGHT_MAX_RATIO = 0.6;
/** 文档工作区按会话保留的文档上限，超出后优先淘汰最早打开且非当前激活的文档。 */
export const WORKBENCH_DOCUMENT_LIMIT = 8;

/** 将任意拖拽比例收敛到当前容器宽度下的合法区间；非法输入回退默认值。 */
export function clampWorkbenchRatio(ratio: number, containerWidth = 1280): number {
  if (!Number.isFinite(ratio)) return WORKBENCH_DEFAULT_RATIO;
  const safeWidth = Math.max(containerWidth, WORKBENCH_LEFT_MIN_PX + WORKBENCH_RIGHT_MIN_PX);
  const minRatio = WORKBENCH_RIGHT_MIN_PX / safeWidth;
  const maxRatio = Math.min(
    WORKBENCH_RIGHT_MAX_RATIO,
    (safeWidth - WORKBENCH_LEFT_MIN_PX) / safeWidth,
  );
  return Math.min(Math.max(ratio, minRatio), Math.max(minRatio, maxRatio));
}

/**
 * 工作台打开入参类型：`preview` 仅为兼容既有调用方的别名，
 * 统一折叠进 `files` 文档工作区；真实标签栈只驻留 `WorkbenchPanelKind`。
 */
export type WorkbenchTabKind = 'diff' | 'preview' | 'files' | 'terminal' | 'inspector' | 'context';

/** 可真实驻留工作台标签栈的面板类型（文档预览由 `files` 内部文档标签承载）。 */
export type WorkbenchPanelKind = Exclude<WorkbenchTabKind, 'preview'>;

/** 常驻「上下文」钉子标签的固定标识：不进入 `tabs` 栈，始终渲染且不可关闭。 */
export const CONTEXT_TAB_ID = 'context';

/**
 * `⌘1..5` / `Ctrl+1..5` 快捷键映射的固定槽位顺序：与起始页 / `+` 菜单目录顺序一致，
 * 保证「文件 → 变更 → 终端 → 上下文 → 诊断」在菜单里显示为连续的 1..5；
 * 上下文虽在标签条视觉上钉在首位，快捷键仍按目录第 4 槽。
 */
export const WORKBENCH_TAB_ORDER: readonly WorkbenchPanelKind[] = [
  'files',
  'diff',
  'terminal',
  'context',
  'inspector',
];

/** 各工作台面板的默认中文无障碍名称（对齐 017 §7 与 019 §3.4 E2E 契约）。 */
export const WORKBENCH_TAB_LABELS: Readonly<Record<WorkbenchTabKind, string>> = {
  diff: '变更',
  preview: '预览',
  files: '文件',
  terminal: '终端',
  inspector: '详情与证据',
  context: '上下文',
};

/** 单个右侧工作台标签页描述：同一 `kind` 只保留一个标签，重复打开时原地更新载荷。 */
export interface WorkbenchTab {
  readonly id: string;
  readonly kind: WorkbenchPanelKind;
  readonly title: string;
  readonly targetKey?: string;
  readonly payload?: Readonly<Record<string, unknown>>;
}

/** `openWorkbenchTab` 入参：`id` 与 `title` 可省略并由 `kind + targetKey` 确定性推导。 */
export interface OpenWorkbenchTabInput {
  readonly id?: string;
  readonly kind: WorkbenchTabKind;
  readonly title?: string;
  readonly targetKey?: string;
  readonly payload?: Readonly<Record<string, unknown>>;
}

/** 文档工作区内的文档类型：工作区文件、本机服务地址与内联 HTML/图片产物。 */
export type WorkbenchDocumentKind = 'file' | 'url' | 'inline';

/** `files` 标签内部保留的单个文档标签（统一承载源码检视与富预览）。 */
export interface WorkbenchDocument {
  readonly id: string;
  readonly kind: WorkbenchDocumentKind;
  readonly title: string;
  readonly path?: string;
  readonly payload?: Readonly<Record<string, unknown>>;
  readonly openedAt: number;
}

/** `openWorkbenchDocument` 入参：`id` 缺省时按路径或内联序号推导。 */
export interface OpenWorkbenchDocumentInput {
  readonly id?: string;
  readonly kind?: WorkbenchDocumentKind;
  readonly title?: string;
  readonly path?: string;
  readonly payload?: Readonly<Record<string, unknown>>;
}

/** 单个会话（按 `sessionKey` 索引）独立记忆的右侧工作台分栏、标签栈与文档工作区状态。 */
export interface SessionWorkbenchState {
  readonly open: boolean;
  readonly widthRatio: number;
  readonly tabs: readonly WorkbenchTab[];
  readonly activeTabId: string;
  readonly documents: readonly WorkbenchDocument[];
  readonly activeDocumentId: string;
}

/** 默认会话工作台初始空闲快照（冻结复用以稳定 React 19 选择器引用）。 */
export const DEFAULT_SESSION_WORKBENCH_STATE: SessionWorkbenchState = Object.freeze({
  open: false,
  widthRatio: WORKBENCH_DEFAULT_RATIO,
  tabs: Object.freeze([]),
  activeTabId: '',
  documents: Object.freeze([]),
  activeDocumentId: '',
});

/** 由打开入参构造规范标签快照。 */
export function buildCanonicalTab(
  input: OpenWorkbenchTabInput & { readonly kind: WorkbenchPanelKind },
): WorkbenchTab {
  const targetSuffix = input.targetKey ? `:${input.targetKey}` : '';
  return {
    id: input.id ?? `${input.kind}${targetSuffix}`,
    kind: input.kind,
    title: input.title ?? WORKBENCH_TAB_LABELS[input.kind],
    targetKey: input.targetKey,
    payload: input.payload,
  };
}

/** 从文件路径提取文档标题；无分隔符时原样返回。 */
export function basename(filePath: string): string {
  return filePath.slice(filePath.lastIndexOf('/') + 1) || filePath;
}

let inlineDocumentSequence = 0;

/** 由通用文档入参构造文档快照；内联文档缺省使用递增序号保证唯一标识。 */
export function buildDocument(input: OpenWorkbenchDocumentInput): WorkbenchDocument {
  const kind =
    input.kind ??
    (input.path && /^https?:\/\//i.test(input.path) ? 'url' : input.path ? 'file' : 'inline');
  const id = input.id ?? input.path ?? `inline:${++inlineDocumentSequence}`;
  const title =
    input.title ??
    (input.path
      ? kind === 'url'
        ? input.path
        : basename(input.path)
      : WORKBENCH_TAB_LABELS.preview);
  return { id, kind, title, path: input.path, payload: input.payload, openedAt: Date.now() };
}

/**
 * 将 `preview` 兼容入参折叠为文档：文件路径、本机服务地址与内联 HTML/图片产物
 * 一律进入 `files` 文档工作区，杜绝再出现独立预览标签。
 */
export function derivePreviewDocument(input: OpenWorkbenchTabInput): WorkbenchDocument | null {
  const payload = input.payload ?? {};
  const filePath =
    typeof payload.filePath === 'string' && payload.filePath ? payload.filePath : undefined;
  if (filePath) {
    return buildDocument({ kind: 'file', path: filePath, payload });
  }
  const url = typeof payload.url === 'string' && payload.url ? payload.url : undefined;
  if (url) {
    return buildDocument({ kind: 'url', path: url, payload });
  }
  const html = typeof payload.html === 'string' ? payload.html : undefined;
  if (html !== undefined || payload.artifact !== undefined) {
    const callId = typeof payload.callId === 'string' ? payload.callId : undefined;
    return buildDocument({
      kind: 'inline',
      id: input.targetKey ?? (callId ? `call:${callId}` : undefined),
      title: typeof payload.label === 'string' && payload.label ? payload.label : undefined,
      payload,
    });
  }
  return null;
}

/** 合并打开文档：确保 `files` 标签存在并激活，超过上限时淘汰最早的非活跃文档。 */
export function applyOpenDocument(
  current: SessionWorkbenchState,
  document: WorkbenchDocument,
): SessionWorkbenchState {
  const existing = current.documents.find((item) => item.id === document.id);
  let documents: readonly WorkbenchDocument[];
  if (existing) {
    documents = current.documents.map((item) =>
      item.id === document.id ? { ...document, openedAt: item.openedAt } : item,
    );
  } else {
    documents = [...current.documents, document];
    if (documents.length > WORKBENCH_DOCUMENT_LIMIT) {
      const evictable = documents.find(
        (item) => item.id !== document.id && item.id !== current.activeDocumentId,
      );
      if (evictable) documents = documents.filter((item) => item.id !== evictable.id);
    }
  }
  const filesTab =
    current.tabs.find((tab) => tab.kind === 'files') ?? buildCanonicalTab({ kind: 'files' });
  const tabs = current.tabs.some((tab) => tab.kind === 'files')
    ? current.tabs
    : [...current.tabs, filesTab];
  return {
    ...current,
    open: true,
    tabs,
    activeTabId: filesTab.id,
    documents,
    activeDocumentId: document.id,
  };
}
