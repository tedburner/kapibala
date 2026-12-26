/**
 * @fileoverview 协作审查侧挂检查点仓库定位与助手回复提取纯辅助函数。
 *
 * 设计取舍：
 * - 将侧挂裸仓路径计算统一收敛到单点，供 `CheckpointService`、桌面桥接层与 CLI 宿主共用，
 *   根除不同调用方各自拼装路径导致 `turn_delta` / `commit` 找不到基线或误污染项目目录的问题；
 * - 路径规范化统一走 `toNativePhysicalPath`（底层使用 `fs.realpathSync.native`），与检查点分桶哈希算法完全同源。
 */

import os from 'node:os';
import path from 'node:path';
import { computeProjectKey, toNativePhysicalPath } from '@kiturone/kapibala';
import type { ViewMessage } from '../../view-model/index.js';
import { computeExecutionRootHash } from '../checkpoint/git-exec.js';

/** 侧挂检查点仓库解析输入。 */
export interface ResolveCollaborationSideGitDirInput {
  readonly projectRoot: string;
  readonly executionRoot?: string;
  readonly homeDir?: string;
}

/** 侧挂检查点仓库解析结果。 */
export interface ResolvedCollaborationSideGitDir {
  readonly canonicalProjectRoot: string;
  readonly canonicalExecutionRoot: string;
  readonly projectKey: string;
  readonly executionRootHash: string;
  readonly sideGitDir: string;
}

/**
 * 解析协作审查与 `CheckpointService` 共用的用户级侧挂裸仓目录（`~/.kapibala/checkpoints/<projectKey>/<hash>/git`）。
 *
 * 前置约束：`projectRoot` 与 `executionRoot` 应为已存在或可解析的本地路径；若未传 `executionRoot` 则默认等同 `projectRoot`。
 * 失败边界：不触发任何磁盘写入或 Git 进程，纯路径与哈希计算。
 */
export function resolveCollaborationSideGitDir(
  input: ResolveCollaborationSideGitDirInput,
): ResolvedCollaborationSideGitDir {
  const canonicalProjectRoot = toNativePhysicalPath(path.resolve(input.projectRoot));
  const canonicalExecutionRoot = toNativePhysicalPath(
    path.resolve(input.executionRoot ?? input.projectRoot),
  );
  const projectKey = computeProjectKey(canonicalProjectRoot);
  const executionRootHash = computeExecutionRootHash(canonicalExecutionRoot);
  const homeDir = input.homeDir ?? os.homedir();
  const sideGitDir = path.join(
    homeDir,
    '.kapibala',
    'checkpoints',
    projectKey,
    executionRootHash,
    'git',
  );
  return {
    canonicalProjectRoot,
    canonicalExecutionRoot,
    projectKey,
    executionRootHash,
    sideGitDir,
  };
}

/**
 * 从标准化消息视图列表中提取最近一条助手消息的纯文本正文（用于 `reply_advisory` 方案评审）。
 *
 * 设计取舍：仅拼接 `kind === 'text'` 文本块，跳过工具调用与推理块，避免将工具原始输出误当作方案正文；
 * 若会话尚无非空助手回复，返回 `undefined` 由调用方显式阻断空评审。
 */
export function extractLastAssistantReplyText(
  messages: readonly ViewMessage[],
): string | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || msg.role !== 'assistant') continue;
    const parts: string[] = [];
    for (const block of msg.blocks) {
      if (block.kind === 'text') parts.push(block.text);
    }
    const text = parts.join('\n').trim();
    if (text.length > 0) return text;
  }
  return undefined;
}
