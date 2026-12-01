/**
 * 结构化交互澄清卡（`ask_question`）的浏览器安全展示契约（零 Node 依赖）。
 */

/** 单道澄清题的预设候选项（客户端在预设外自动提供「其他（自由输入）」入口）。 */
export interface ViewQuestionOption {
  readonly label: string;
  readonly description?: string;
}

/** 单道结构化澄清题展示模型。 */
export interface ViewQuestionItem {
  readonly id: string;
  readonly header?: string;
  readonly question: string;
  readonly multiSelect?: boolean;
  readonly options: readonly ViewQuestionOption[];
}

/** 单道题目的用户作答载荷。 */
export interface ViewQuestionAnswer {
  readonly selectedLabels: string[];
  readonly customText?: string;
}

/** 挂起中的交互澄清请求快照；由 `ComposerDock` 内的 `QuestionDeck` 渲染。 */
export interface ViewQuestionRequest {
  readonly requestId: string;
  readonly sessionId: string;
  readonly runId?: string;
  readonly toolCallId?: string;
  readonly questions: readonly ViewQuestionItem[];
}

/** 交互澄清闭合载荷；支持明确回答、主动跳过与非交互即时回退。 */
export interface ViewQuestionResolution {
  readonly status: 'answered' | 'skipped' | 'unavailable';
  readonly answers: Record<string, ViewQuestionAnswer>;
}
