import fs from 'node:fs';
import {
  type ImageBlock,
  MAX_IMAGES_PER_MESSAGE,
  PathSandbox,
  isImageFilePath,
} from '@kiturone/kapibala';
import { BlobStore } from '@kiturone/kapibala-host/internal';

/**
 * 匹配行内 `@<路径>.(png|jpg|jpeg|gif|webp)` 与带引号 `@"<含空格路径>.png"` 图片引用；
 * 排除邮箱前缀（要求位于行首或空白后），并兼容中英文尾随标点。
 */
const AT_IMAGE_TOKEN =
  /(?:^|(?<=\s))@(?:(?:"([^"\r\n]+\.(?:png|jpe?g|gif|webp))")|([^\s"'`<>|，。？！）、：；）】》」』\]}]+?\.(?:png|jpe?g|gif|webp)))(?=$|\s|[),.;:!?，。？！）、：；）】》」』\]}])/gi;

/** CLI `@<image>` 解析与入库结果。 */
export interface ExtractedCliImageAttachments {
  readonly attachments: readonly ImageBlock[];
  readonly indicators: readonly string[];
  readonly warnings: readonly string[];
}

/**
 * 扫描 CLI 用户输入中的 `@<相对或沙箱路径>.(png|jpg|jpeg|gif|webp)` 引用并经沙箱与魔数校验入库。
 *
 * 边界与约束：
 * - 越出工作区沙箱或不存在的路径静默跳过，不破坏普通文本；
 * - 单条消息最多挂载 `5` 张图，超出时发出非阻断告警；
 * - 当前模型不支持视觉时仍允许发送（Provider 自动降级为文本占位），但打印明确终端提示。
 */
export async function extractCliImageAttachments(options: {
  readonly input: string;
  readonly workspaceRoot: string;
  readonly homeDir?: string;
  readonly blobStore?: BlobStore;
  readonly supportsVision?: boolean;
}): Promise<ExtractedCliImageAttachments> {
  const matches = [...options.input.matchAll(AT_IMAGE_TOKEN)];
  if (matches.length === 0) {
    return { attachments: [], indicators: [], warnings: [] };
  }
  const sandbox = new PathSandbox({ workspaceRoot: options.workspaceRoot });
  const store = options.blobStore ?? new BlobStore({ homeDir: options.homeDir });
  const seenPaths = new Set<string>();
  const attachments: ImageBlock[] = [];
  const indicators: string[] = [];
  const warnings: string[] = [];

  for (const match of matches) {
    const rawRel = (match[1] ?? match[2])?.trim();
    if (!rawRel || !isImageFilePath(rawRel)) continue;
    let safePath: string;
    try {
      safePath = sandbox.resolveSafePath(rawRel, { mode: 'read' });
    } catch {
      continue;
    }
    const dedupKey = process.platform === 'win32' ? safePath.toLowerCase() : safePath;
    if (seenPaths.has(dedupKey)) continue;
    if (!fs.existsSync(safePath)) continue;
    seenPaths.add(dedupKey);

    if (attachments.length >= MAX_IMAGES_PER_MESSAGE) {
      warnings.push(`单条消息最多附加 ${MAX_IMAGES_PER_MESSAGE} 张图片，已忽略 @${rawRel}。`);
      continue;
    }
    try {
      const staged = await store.stageFile(safePath, { sourcePath: rawRel });
      attachments.push(staged);
      const dims =
        staged.width !== undefined && staged.height !== undefined
          ? ` ${staged.width}×${staged.height}`
          : '';
      indicators.push(`[图片: ${staged.name ?? rawRel}${dims}]`);
    } catch (err) {
      warnings.push(
        `已忽略非法或超限图片 @${rawRel}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (attachments.length > 0 && options.supportsVision === false) {
    warnings.push(
      '提示：当前模型不支持视觉输入，图片将以纯文本占位降级发送（可用 /model 切换到支持视觉的模型）。',
    );
  }

  return { attachments, indicators, warnings };
}
