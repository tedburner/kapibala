import { createHash } from 'node:crypto';
import type { EventLogger } from '@kiturone/kapibala';
import { type GhExecFn, execGhCli, probeGhStatus, sanitizeGhStderr } from './gh-exec.js';

/** GitHub Issue 摘要条目。 */
export interface GitHubIssueSummary {
  readonly number: number;
  readonly title: string;
  readonly state: string;
  readonly author?: string;
  readonly labels: readonly string[];
  readonly updatedAt?: string;
  readonly url?: string;
}

/** GitHub Pull Request 摘要条目。 */
export interface GitHubPrSummary {
  readonly number: number;
  readonly title: string;
  readonly state: string;
  readonly author?: string;
  readonly headRefName?: string;
  readonly baseRefName?: string;
  readonly isDraft?: boolean;
  readonly updatedAt?: string;
  readonly url?: string;
}

/** 受控 GitHub 写操作请求；必须显式携带 `confirmedByUser: true` 才允许执行。 */
export type GitHubConfirmedWriteRequest =
  | {
      readonly action: 'comment_issue';
      readonly number: number;
      readonly body: string;
      readonly confirmedByUser: boolean;
    }
  | {
      readonly action: 'create_pr';
      readonly title: string;
      readonly body: string;
      readonly base?: string;
      readonly draft?: boolean;
      readonly confirmedByUser: boolean;
    }
  | {
      readonly action: 'review_pr';
      readonly number: number;
      readonly event: 'comment' | 'approve' | 'request-changes';
      readonly body: string;
      readonly confirmedByUser: boolean;
    };

/** 单文件 GitHub Diff 字节截断上限（16 KiB）与整份 PR Diff 总上限（64 KiB）。 */
const MAX_PR_FILE_DIFF_BYTES = 16 * 1024;
const MAX_PR_TOTAL_DIFF_BYTES = 64 * 1024;

function assertPositiveItemNumber(num: number, label: string): number {
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw new Error(`${label} 必须为正整数。`);
  }
  return num;
}

function truncateUtf8ByBytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= maxBytes) return { text, truncated: false };
  // 避免在多字节 UTF-8 字符中间截断导致尾部出现替换字符 U+FFFD
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end--;
  }
  if (end > 0) {
    const lead = buf[end - 1]!;
    const expectedLen =
      (lead & 0x80) === 0 ? 1 : (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : 4;
    if (end - 1 + expectedLen > maxBytes) {
      end--;
    }
  }
  return { text: buf.subarray(0, end).toString('utf8'), truncated: true };
}

/** 按 `diff --git` 文件边界逐文件截断至 ≤ 16 KiB，并控制整体 ≤ 64 KiB，防止单个大文件吞掉整个 PR。 */
function boundPrDiffByFile(raw: string): { diff: string; truncated: boolean } {
  const sections = raw.split(/(?=^diff --git )/m);
  if (sections.length <= 1) {
    const res = truncateUtf8ByBytes(raw, MAX_PR_FILE_DIFF_BYTES);
    return res.truncated
      ? { diff: `${res.text}\n\n... [Diff 已截断至 16 KiB]`, truncated: true }
      : { diff: raw, truncated: false };
  }
  const out: string[] = [];
  let totalBytes = 0;
  let anyTruncated = false;
  for (const section of sections) {
    if (!section) continue;
    const bounded = truncateUtf8ByBytes(section, MAX_PR_FILE_DIFF_BYTES);
    let piece = bounded.text;
    if (bounded.truncated) {
      anyTruncated = true;
      piece = `${piece}\n... [单文件 Diff 已截断至 16 KiB]\n`;
    }
    const pieceBytes = Buffer.byteLength(piece, 'utf8');
    if (totalBytes + pieceBytes > MAX_PR_TOTAL_DIFF_BYTES) {
      anyTruncated = true;
      out.push('\n... [其余文件 Diff 已截断至总上限 64 KiB]');
      break;
    }
    out.push(piece);
    totalBytes += pieceBytes;
  }
  return { diff: out.join(''), truncated: anyTruncated };
}

function repoDigest(cwd: string): string {
  return createHash('sha256').update(cwd).digest('hex').slice(0, 12);
}

/**
 * 基于本机 `gh` CLI 的 GitHub Issue/PR 工作台服务。
 *
 * 安全红线：
 * - 全部命令走 `shell: false` 固定参数数组，零命令拼接；
 * - 读操作（列表/详情/Diff）直接返回有界结构化视图；
 * - 全部写操作必须经人工确认（`confirmedByUser === true`），未确认一律拒绝并记录 `github.write_rejected` 审计事件。
 */
export class GitHubWorkbenchService {
  private readonly execFn: GhExecFn;
  private readonly logger?: EventLogger;

  constructor(options: { readonly execFn?: GhExecFn; readonly logger?: EventLogger } = {}) {
    this.execFn = options.execFn ?? execGhCli;
    this.logger = options.logger;
  }

  /** 探测当前工作区 `gh` CLI 可用性与登录状态。 */
  probe(cwd: string) {
    return probeGhStatus(cwd, this.execFn);
  }

  /** 列出当前仓库的 GitHub Issues（默认最多 30 条，排除 PR）。 */
  async listIssues(
    cwd: string,
    options: { readonly state?: 'open' | 'closed' | 'all'; readonly limit?: number } = {},
  ): Promise<GitHubIssueSummary[]> {
    const limit = Math.max(1, Math.min(100, options.limit ?? 30));
    const state = options.state ?? 'open';
    const res = await this.execFn(
      [
        'issue',
        'list',
        '--state',
        state,
        '--limit',
        String(limit),
        '--json',
        'number,title,state,author,labels,updatedAt,url',
      ],
      { cwd },
    );
    if (res.exitCode !== 0) {
      throw new Error(`查询 GitHub Issues 失败：${sanitizeGhStderr(res.stderr) || '未知错误'}`);
    }
    const raw = JSON.parse(res.stdout || '[]') as Array<Record<string, unknown>>;
    return raw.map((item) => ({
      number: Number(item.number),
      title: String(item.title ?? ''),
      state: String(item.state ?? 'OPEN'),
      author: (item.author as { login?: string } | undefined)?.login,
      labels: Array.isArray(item.labels)
        ? (item.labels as Array<{ name?: string }>).map((l) => String(l.name ?? '')).filter(Boolean)
        : [],
      updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : undefined,
      url: typeof item.url === 'string' ? item.url : undefined,
    }));
  }

  /** 列出当前仓库的 GitHub Pull Requests（默认最多 30 条）。 */
  async listPullRequests(
    cwd: string,
    options: {
      readonly state?: 'open' | 'closed' | 'merged' | 'all';
      readonly limit?: number;
    } = {},
  ): Promise<GitHubPrSummary[]> {
    const limit = Math.max(1, Math.min(100, options.limit ?? 30));
    const state = options.state ?? 'open';
    const res = await this.execFn(
      [
        'pr',
        'list',
        '--state',
        state,
        '--limit',
        String(limit),
        '--json',
        'number,title,state,author,headRefName,baseRefName,isDraft,updatedAt,url',
      ],
      { cwd },
    );
    if (res.exitCode !== 0) {
      throw new Error(`查询 GitHub PR 失败：${sanitizeGhStderr(res.stderr) || '未知错误'}`);
    }
    const raw = JSON.parse(res.stdout || '[]') as Array<Record<string, unknown>>;
    return raw.map((item) => ({
      number: Number(item.number),
      title: String(item.title ?? ''),
      state: String(item.state ?? 'OPEN'),
      author: (item.author as { login?: string } | undefined)?.login,
      headRefName: typeof item.headRefName === 'string' ? item.headRefName : undefined,
      baseRefName: typeof item.baseRefName === 'string' ? item.baseRefName : undefined,
      isDraft: Boolean(item.isDraft),
      updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : undefined,
      url: typeof item.url === 'string' ? item.url : undefined,
    }));
  }

  /** 读取单个 PR 的有界 Diff（单文件 ≤ 16 KiB，大 PR 超 maxBuffer 时优雅截断不报错）。 */
  async getPullRequestDiff(
    cwd: string,
    prNumber: number,
  ): Promise<{ diff: string; truncated: boolean }> {
    const validNum = assertPositiveItemNumber(prNumber, 'PR 编号');
    const res = await this.execFn(['pr', 'diff', '--', String(validNum)], { cwd });
    if (res.exitCode !== 0 && !res.maxBufferExceeded) {
      throw new Error(
        `读取 PR #${validNum} Diff 失败：${sanitizeGhStderr(res.stderr) || '未知错误'}`,
      );
    }
    const bounded = boundPrDiffByFile(res.stdout);
    if (res.maxBufferExceeded) {
      return {
        diff: bounded.truncated
          ? bounded.diff
          : `${bounded.diff}\n\n... [Diff 输出超出 2 MiB 已截断]`,
        truncated: true,
      };
    }
    return bounded;
  }

  /**
   * 执行人工已确认的 GitHub 写操作（评论 / 创建 PR / 提交 Review）。
   *
   * 安全红线：`confirmedByUser !== true` 时立即拒绝并记录 `github.write_rejected` 审计事件，绝不静默提交。
   */
  async submitConfirmedWrite(
    cwd: string,
    request: GitHubConfirmedWriteRequest,
    sessionId = 'github-workbench',
  ): Promise<{ ok: true; output: string }> {
    const itemNumber = request.action === 'create_pr' ? 0 : request.number;
    if (request.confirmedByUser !== true) {
      if (this.logger) {
        await this.logger.recordAudit({
          level: 'warn',
          event: 'github.write_rejected',
          domain: 'host.github',
          sessionId,
          fields: {
            repoDigest: repoDigest(cwd),
            ghAction: request.action,
            itemNumber,
            confirmed: false,
          },
        });
      }
      throw new Error('GitHub 写操作必须经人工确认草稿后方可执行，已拒绝自动提交。');
    }

    let args: string[];
    if (request.action === 'comment_issue') {
      const validNum = assertPositiveItemNumber(request.number, 'Issue 编号');
      args = ['issue', 'comment', '--body', request.body, '--', String(validNum)];
    } else if (request.action === 'create_pr') {
      const title = request.title.trim();
      if (!title) {
        throw new Error('创建 PR 时标题不能为空。');
      }
      args = ['pr', 'create', '--title', title, '--body', request.body];
      if (request.base?.trim()) args.push('--base', request.base.trim());
      if (request.draft) args.push('--draft');
    } else {
      const validNum = assertPositiveItemNumber(request.number, 'PR 编号');
      const flag =
        request.event === 'approve'
          ? '--approve'
          : request.event === 'request-changes'
            ? '--request-changes'
            : '--comment';
      args = ['pr', 'review', flag, '--body', request.body, '--', String(validNum)];
    }

    const res = await this.execFn(args, { cwd });
    if (res.exitCode !== 0) {
      throw new Error(
        `执行 GitHub ${request.action} 失败：${sanitizeGhStderr(res.stderr) || '未知错误'}`,
      );
    }

    if (this.logger) {
      await this.logger.recordAudit({
        level: 'info',
        event: 'github.write_confirmed',
        domain: 'host.github',
        sessionId,
        fields: {
          repoDigest: repoDigest(cwd),
          ghAction: request.action,
          itemNumber,
          confirmed: true,
        },
      });
    }

    return { ok: true, output: res.stdout.trim() };
  }
}
