import { htmlToMarkdown, htmlToPlainText } from './html-markdown.js';

const SECRET_OUTPUT_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+(?:\\?_|[A-Za-z0-9.~+/=-]){8,}/gi,
  /\b(?:sk|rk|pk|ghp|gho|ghu|ghs|ghr|github\\?_pat|xox[baprs])-(?:\\?_|[A-Za-z0-9-]){10,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)\\?_[A-Za-z0-9]{20,}/g,
  /\bgithub\\?_pat\\?_(?:\\?_|[A-Za-z0-9]){16,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\b((?:api(?:\\?_|[-])?key|access(?:\\?_|[-])?token|client(?:\\?_|[-])?secret|password|secret)["']?\s*[:=]\s*["']?)[^\s"'&<>]{8,}/gi,
];

/**
 * 对抓取转换后的网页文本执行常见凭证与密钥模式脱敏，避免公网示例或误暴露页面中的真实 Token 进入模型上下文。
 */
export function redactFetchedContent(text: string): string {
  let result = text;
  for (const pattern of SECRET_OUTPUT_PATTERNS) {
    result = result.replace(pattern, (match, prefix?: string) =>
      typeof prefix === 'string' && match.startsWith(prefix) ? `${prefix}[REDACTED]` : '[REDACTED]',
    );
  }
  return result;
}

/** `web_fetch` HTML 提取模式：`auto` 优先走 `webxtract` 正文提取并在退化时回退；`full` 直接走全页状态机。 */
export type WebExtractMode = 'auto' | 'full';

/** HTML 提取目标格式（不含原始 `html` 直通）。 */
export type WebExtractFormat = 'markdown' | 'text';

/** 提取引擎回退原因，便于测试断言与诊断。 */
export type WebExtractFallbackReason = 'full_mode' | 'empty_content' | 'extractor_error';

/**
 * 可注入的底层 `webxtract` 函数签名（与 `webxtract.extract` 兼容，供单测确定性注入故障/空返回）。
 */
export type WebxtractExtractFn = (
  html: string,
  options: {
    readonly formats: readonly ('markdown' | 'text')[];
    readonly frontmatter?: boolean;
    readonly url?: string | null;
  },
) => Promise<{
  readonly isArticle?: boolean;
  readonly title?: string | null;
  readonly bodyText?: string | null;
  readonly markdown?: string | null;
}>;

/** `extractWebContent` 入参选项。 */
export interface ExtractWebContentOptions {
  /** 输出格式：`markdown` 或 `text`。 */
  readonly format: WebExtractFormat;
  /** 页面的最终请求 URL，用于补全相对链接并在 Markdown frontmatter 中记录来源。 */
  readonly url?: string;
  /** 提取模式，默认 `auto`。 */
  readonly mode?: WebExtractMode;
  /** 是否为 Markdown 输出附加 YAML frontmatter（默认 `markdown` 开启、`text` 关闭）。 */
  readonly frontmatter?: boolean;
  /** 可选覆盖底层提取函数（仅用于测试注入异常或边界返回）。 */
  readonly extractorImpl?: WebxtractExtractFn;
}

/** HTML 正文提取结果。 */
export interface ExtractedWebContent {
  /** 最终可供模型消费的文本或 Markdown 内容。 */
  readonly content: string;
  /** 实际生效的转换引擎。 */
  readonly engine: 'webxtract' | 'fallback';
  /** 仅当 `engine === 'fallback'` 时存在，标识触发回退的原因。 */
  readonly fallbackReason?: WebExtractFallbackReason;
  /** 提取到的页面标题（若存在）。 */
  readonly title?: string | null;
  /** 模型对页面是否为文章类内容的判定（仅 `webxtract` 路径存在）。 */
  readonly isArticle?: boolean;
}

let cachedWebxtractExtract: Promise<WebxtractExtractFn> | null = null;

/**
 * 懒加载纯 ESM 依赖 `webxtract`：
 * - 通过动态 `import('webxtract')` 同时兼容 `@kiturone/kapibala` 的 ESM 与 CJS 产物（规避低版本 Node 20 `require(esm)` 限制）；
 * - 加载失败时清空缓存以便后续重试，不将瞬时故障永久固化。
 */
async function loadWebxtractExtract(): Promise<WebxtractExtractFn> {
  if (!cachedWebxtractExtract) {
    cachedWebxtractExtract = import('webxtract')
      .then((mod) => mod.extract as WebxtractExtractFn)
      .catch((err) => {
        cachedWebxtractExtract = null;
        throw err;
      });
  }
  return cachedWebxtractExtract;
}

/**
 * 剥离 Markdown 顶部 YAML frontmatter，仅用于判定提取结果是否包含实质正文。
 * 若输入仅有 frontmatter 而无正文，返回空串以触发状态机回退。
 */
function stripLeadingFrontmatter(markdown: string): string {
  const trimmed = markdown.trimStart();
  if (!trimmed.startsWith('---\n') && !trimmed.startsWith('---\r\n')) {
    return trimmed;
  }
  const closingIdx = trimmed.indexOf('\n---', 3);
  if (closingIdx < 0) return trimmed;
  const afterMarker = trimmed.indexOf('\n', closingIdx + 4);
  if (afterMarker < 0) return '';
  return trimmed.slice(afterMarker + 1).trim();
}

/**
 * 使用确定性单遍状态机执行全页 HTML → Markdown/Text 转换。
 */
function runFallbackConverter(html: string, format: WebExtractFormat): string {
  return format === 'markdown' ? htmlToMarkdown(html) : htmlToPlainText(html);
}

/**
 * 将原始 HTML 转换为适合模型阅读的 Markdown 或纯文本。
 *
 * 策略与边界：
 * - `mode === 'full'`：直接走零依赖单遍状态机，保留完整页面结构（适用于目录页、索引页或需要全量文本的场景）；
 * - `mode === 'auto'`（默认）：优先使用 `webxtract` 离线 GBDT 提取器去噪（剥除导航、侧栏、隐藏节点并解析相对链接与元数据）；
 * - 任何提取异常、空正文（含“仅返回 YAML frontmatter 但无实质正文”）或极短退化结果（正文有效字符 < 20 且状态机可提取明显更长内容）时，自动无感回退到状态机，确保不丢失可读信息。
 */
export async function extractWebContent(
  html: string,
  options: ExtractWebContentOptions,
): Promise<ExtractedWebContent> {
  const mode: WebExtractMode = options.mode ?? 'auto';
  if (!html || !html.trim()) {
    return { content: '', engine: 'fallback', fallbackReason: 'empty_content' };
  }

  if (mode === 'full') {
    return {
      content: runFallbackConverter(html, options.format),
      engine: 'fallback',
      fallbackReason: 'full_mode',
    };
  }

  const useFrontmatter = options.frontmatter ?? options.format === 'markdown';
  try {
    const extractFn = options.extractorImpl ?? (await loadWebxtractExtract());
    const formats: readonly ('markdown' | 'text')[] =
      options.format === 'markdown' ? ['markdown'] : ['text'];
    const extracted = await extractFn(html, {
      formats,
      frontmatter: options.format === 'markdown' ? useFrontmatter : false,
      url: options.url ?? null,
    });

    const rawContent =
      options.format === 'markdown' ? (extracted.markdown ?? '') : (extracted.bodyText ?? '');
    const normalizedContent = rawContent.trim();
    const substantiveBody =
      options.format === 'markdown'
        ? stripLeadingFrontmatter(normalizedContent)
        : normalizedContent;

    if (!substantiveBody) {
      return {
        content: runFallbackConverter(html, options.format),
        engine: 'fallback',
        fallbackReason: 'empty_content',
        title: extracted.title,
        isArticle: extracted.isArticle,
      };
    }

    // 防止在极简/非文章碎片页面上 `webxtract` 过度裁剪导致丢内容：
    // 若提取正文极短（< 20 字符），与状态机结果比对，若状态机内容显著更丰富则回退。
    if (substantiveBody.length < 20) {
      const fallbackContent = runFallbackConverter(html, options.format);
      if (fallbackContent.length >= substantiveBody.length * 3 && fallbackContent.length >= 40) {
        return {
          content: fallbackContent,
          engine: 'fallback',
          fallbackReason: 'empty_content',
          title: extracted.title,
          isArticle: extracted.isArticle,
        };
      }
    }

    return {
      content: normalizedContent,
      engine: 'webxtract',
      title: extracted.title,
      isArticle: extracted.isArticle,
    };
  } catch {
    return {
      content: runFallbackConverter(html, options.format),
      engine: 'fallback',
      fallbackReason: 'extractor_error',
    };
  }
}
