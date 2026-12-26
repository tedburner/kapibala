/**
 * @fileoverview 流式 Markdown 增量封口切分与渲染组件（借鉴 Paseo `StreamingMarkdownSplitter`）。
 *
 * 设计取舍：
 * - 流式态下将已闭合块按 2,000 字符上限封口为稳定 `headParts`，仅末尾未闭合块作为 `tail` 参与增量重解析，
 *   避免长回复逐帧 O(N²) 重解析整篇文档；
 * - 首个分段在流式态与完成态保持一致 `key`，防止回合结束瞬间重挂载导致选区丢失或图片闪烁；
 * - 含引用链接定义（`[label]: url`）或原始 HTML 块时安全回退整篇渲染，保证语义不出错。
 */

import { memo, useMemo } from 'react';
import type { UnifiedWorkbenchTarget } from '../../adapters/index.js';
import { MessageMarkdown } from '../../message-markdown.js';

/** 单个已封口头部段落的字符上限。 */
export const MARKDOWN_HEAD_PART_MAX_CHARS = 2_000;

/** 切分后的流式 Markdown 结构。 */
export interface SplitStreamingMarkdownResult {
  readonly headParts: readonly string[];
  readonly tail: string;
}

const LINK_REF_DEF_RE = /^\[[^\]]+\]:\s+\S+/m;
const RAW_HTML_BLOCK_RE = /^<[a-zA-Z][^>]*>/m;

/**
 * 纯函数切分流式 Markdown：将已闭合的顶层段落/代码块按 2,000 字符封口进 `headParts`，
 * 仅把最后一个未闭合块或尾部文本留在 `tail`。
 */
export function splitStreamingMarkdown(
  source: string,
  streaming: boolean,
  maxHeadChars = MARKDOWN_HEAD_PART_MAX_CHARS,
): SplitStreamingMarkdownResult {
  if (!streaming || source.length < 512) {
    return { headParts: [], tail: source };
  }
  if (LINK_REF_DEF_RE.test(source) || RAW_HTML_BLOCK_RE.test(source)) {
    return { headParts: [], tail: source };
  }

  const lines = source.split('\n');
  let inFence = false;
  let fenceChar = '';
  let lastSafeSplitLine = -1;

  for (let i = 0; i < lines.length - 1; i += 1) {
    const line = lines[i] ?? '';
    const trimmed = line.trimStart();
    if (!inFence) {
      if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
        inFence = true;
        fenceChar = trimmed.slice(0, 3);
      } else if (trimmed === '' && i > 0) {
        lastSafeSplitLine = i;
      }
    } else if (trimmed.startsWith(fenceChar)) {
      inFence = false;
      fenceChar = '';
      lastSafeSplitLine = i;
    }
  }

  if (lastSafeSplitLine < 0) {
    return { headParts: [], tail: source };
  }

  const closedText = lines.slice(0, lastSafeSplitLine + 1).join('\n');
  const tail = lines.slice(lastSafeSplitLine + 1).join('\n');

  const headParts: string[] = [];
  let current = '';
  for (const para of closedText.split(/\n{2,}/)) {
    const candidate = current ? `${current}\n\n${para}` : para;
    if (current && candidate.length > maxHeadChars) {
      headParts.push(current);
      current = para;
    } else {
      current = candidate;
    }
  }
  if (current) headParts.push(current);

  return { headParts, tail };
}

/** `StreamingMarkdownBlocks` 入参。 */
export interface StreamingMarkdownBlocksProps {
  readonly text: string;
  readonly streaming: boolean;
  readonly root?: string;
  readonly variant?: 'body' | 'compact';
  readonly onOpenWorkbenchTarget?: (target: UnifiedWorkbenchTarget) => void;
  readonly report: (message: string) => void;
}

const SealedMarkdownPart = memo(function SealedMarkdownPart(props: {
  readonly text: string;
  readonly root?: string;
  readonly variant?: 'body' | 'compact';
  readonly onOpenWorkbenchTarget?: (target: UnifiedWorkbenchTarget) => void;
  readonly report: (message: string) => void;
}) {
  return (
    <MessageMarkdown
      text={props.text}
      root={props.root}
      streaming={false}
      variant={props.variant}
      onOpenWorkbenchTarget={props.onOpenWorkbenchTarget}
      report={props.report}
    />
  );
});

/**
 * 增量封口流式 Markdown 渲染器：已封口块经 `React.memo` 跳过重渲染，仅尾部增量块随流刷新。
 */
export const StreamingMarkdownBlocks = memo(function StreamingMarkdownBlocks({
  text,
  streaming,
  root,
  variant,
  onOpenWorkbenchTarget,
  report,
}: StreamingMarkdownBlocksProps) {
  const { headParts, tail } = useMemo(
    () => splitStreamingMarkdown(text, streaming),
    [text, streaming],
  );

  if (headParts.length === 0) {
    return (
      <MessageMarkdown
        key="md-part-0"
        text={tail}
        root={root}
        streaming={streaming}
        variant={variant}
        onOpenWorkbenchTarget={onOpenWorkbenchTarget}
        report={report}
      />
    );
  }

  return (
    <>
      {headParts.map((part) => (
        <SealedMarkdownPart
          key={`md-part-${part.length}-${part.slice(0, 24)}`}
          text={part}
          root={root}
          variant={variant}
          onOpenWorkbenchTarget={onOpenWorkbenchTarget}
          report={report}
        />
      ))}
      {tail.length > 0 ? (
        <MessageMarkdown
          key="md-tail"
          text={tail}
          root={root}
          streaming={streaming}
          variant={variant}
          onOpenWorkbenchTarget={onOpenWorkbenchTarget}
          report={report}
        />
      ) : null}
    </>
  );
});
