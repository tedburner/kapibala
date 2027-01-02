import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { type AgentMetadata, AgentRegistry } from '@kiturone/kapibala';
import {
  detectProjectRoot,
  getCliAgentRoots,
  isProjectTrusted,
  loadSettings,
} from '@kiturone/kapibala-host/internal';
import type { JsonValue } from '@kiturone/kapibala-host/protocol';
import type { RpcPeer } from '@kiturone/kapibala-host/transport';
import type { RegisteredSession } from '../registry.js';
import type { LocalHostServer } from '../server.js';
import type { SnapshotPager } from '../snapshots.js';

export const ROUTE_UNHANDLED = Symbol('ROUTE_UNHANDLED');

/** 相对工作区会隐式依赖宿主 cwd，直接按参数错误拒绝，避免身份漂移。 */
export function requireAbsolute(value: string): void {
  if (!path.isAbsolute(value)) throw new Error('INVALID_PARAMS');
}

/** 将客户端传入的任意子目录或工作区路径统一解析为物理 Git 主仓根路径（Windows 8.3 短名经 native realpath 归一）。 */
export function resolveCanonicalProjectRoot(rawRoot: string | undefined): string | undefined {
  if (!rawRoot) return undefined;
  try {
    return detectProjectRoot(fs.realpathSync.native(rawRoot));
  } catch {
    return detectProjectRoot(rawRoot);
  }
}

/** 来源身份摘要；协议与日志只暴露摘要，绝不透传绝对路径。 */
export function agentSourceDigest(sourceRef: string): string {
  return createHash('sha256').update(sourceRef).digest('hex');
}

/** 抹除诊断中的物理路径，防止设置页或日志泄漏宿主目录。 */
export function scrubAgentText(
  value: string,
  replacements: ReadonlyArray<readonly [string, string]>,
): string {
  let text = value;
  for (const [from, to] of replacements) {
    if (from) text = text.split(from).join(to);
  }
  return text.replace(/(?:[A-Za-z]:)?[\\/][^\s:'"]+/g, '<path>');
}

/** 装配设置页所需的代理目录；项目根与信任实时读取，不冻结启动期快照。 */
export async function loadAgentDirectory(options: {
  homeDir: string;
  workspaceRoot?: string;
}) {
  const { settings } = loadSettings({ homeDir: options.homeDir });
  const projectRoot =
    resolveCanonicalProjectRoot(options.workspaceRoot) ?? detectProjectRoot(process.cwd());
  const projectTrusted = isProjectTrusted(settings, projectRoot);
  const registry = new AgentRegistry(
    getCliAgentRoots(settings, { homeDir: options.homeDir, projectRoot }),
  );
  await registry.refresh();
  return { settings, projectRoot, projectTrusted, registry };
}

/** 将代理元数据映射为 Wire 摘要；只保留来源类型，不暴露文件路径或正文。 */
export function toWireAgent(agent: AgentMetadata, projectRoot: string) {
  const replacements: Array<readonly [string, string]> = [[projectRoot, '<project>']];
  return {
    name: agent.name,
    description: agent.description,
    mode: agent.mode,
    role: agent.role,
    ...(agent.model ? { model: agent.model } : {}),
    ...(agent.effort ? { effort: agent.effort } : {}),
    ...(agent.tools ? { tools: [...agent.tools] } : {}),
    ...(agent.disallowedTools ? { disallowedTools: [...agent.disallowedTools] } : {}),
    ...(agent.skills ? { skills: [...agent.skills] } : {}),
    scope: agent.scope,
    origin: agent.provenance?.origin ?? 'kapibala',
    available: agent.available,
    ...(agent.unavailableReason
      ? { unavailableReason: scrubAgentText(agent.unavailableReason, replacements) }
      : {}),
    diagnostics: agent.available
      ? []
      : [
          {
            code: 'AGENT_UNAVAILABLE',
            level: 'warn' as const,
            message: scrubAgentText(agent.unavailableReason ?? '代理当前不可用', replacements),
          },
        ],
  };
}

/** 单连接并发分片上传 `media/stageBlob` 的最大在途条目数（防内存耗尽）。 */
export const MAX_PENDING_MEDIA_UPLOADS_PER_CLIENT = 8;
/** 守护进程全局在途分片上传字符总预算（64 MiB，防多连接协同耗尽内存）。 */
export const MAX_GLOBAL_STAGED_UPLOAD_CHARS = 64 * 1024 * 1024;
/** 单次分片上传会话最大保留时间（60s），超期自动清理。 */
export const MEDIA_UPLOAD_TTL_MS = 60_000;
/** 单次分片重组 Base64 字符硬上限（覆盖 10 MiB 栅格图 + data URL 头）。 */
export const MAX_MEDIA_UPLOAD_BASE64_CHARS = 14_000_000;
/** `media/readBlob` 未指定 `limit` 时的默认分片字符上限（512 KiB，严守 1 MiB 帧限）。 */
export const DEFAULT_READ_BLOB_CHUNK_CHARS = 512_000;
/** `media/readBlob` 未指定 `offset` 时允许单帧直返的 Data URL 最大字符长度。 */
export const SINGLE_FRAME_DATA_URL_MAX_CHARS = 700_000;
/** `media/readBlob` 编码结果短时 LRU 缓存条目上限与过期时间，避免分片读取反复整文件重读。 */
export const READ_BLOB_CACHE_MAX_ENTRIES = 4;
export const READ_BLOB_CACHE_TTL_MS = 30_000;
/** 守护进程允许同时挂起的 OAuth 环回回调监听上限，防端口与内存泄漏。 */
export const MAX_CONCURRENT_OAUTH_FLOWS = 4;

export interface PendingMediaUpload {
  readonly chunks: Array<string | undefined>;
  readonly totalChunks: number;
  receivedCount: number;
  totalChars: number;
  name?: string;
  sourcePath?: string;
  readonly createdAt: number;
}

/** 统一投影原生与外部会话的检查点摘要列表。 */
export function mapCheckpointItems(
  items: ReadonlyArray<{
    readonly ordinal: number;
    readonly createdAt: number;
    readonly startTree: string;
    readonly endTree: string;
    readonly additions: number;
    readonly deletions: number;
    readonly changedFilesCount: number;
    readonly label?: string | null;
  }>,
) {
  return {
    items: items.map((item) => ({
      ordinal: item.ordinal,
      createdAt: item.createdAt,
      startTree: item.startTree,
      endTree: item.endTree,
      additions: item.additions,
      deletions: item.deletions,
      changedFilesCount: item.changedFilesCount,
      label: item.label ?? null,
    })),
  };
}

/** 统一投影原生与外部会话的检查点差异明细。 */
export function mapCheckpointDiff(diff: {
  readonly available: boolean;
  readonly additions: number;
  readonly deletions: number;
  readonly truncated: boolean;
  readonly files: ReadonlyArray<{
    readonly path: string;
    readonly status: string;
    readonly originalPath?: string | null;
    readonly additions: number;
    readonly deletions: number;
    readonly binary: boolean;
    readonly patch: string;
    readonly truncated: boolean;
  }>;
}) {
  return {
    available: diff.available,
    additions: diff.additions,
    deletions: diff.deletions,
    truncated: diff.truncated,
    files: diff.files.map((f) => ({
      path: f.path,
      status: f.status,
      originalPath: f.originalPath ?? null,
      additions: f.additions,
      deletions: f.deletions,
      binary: f.binary,
      patch: f.patch,
      truncated: f.truncated,
    })),
  };
}

/** 统一投影原生与外部会话的检查点回滚结果。 */
export function mapCheckpointRestoreOutcome(
  outcome:
    | { readonly status: 'conflict'; readonly conflicts: readonly string[] }
    | {
        readonly status: string;
        readonly restoredFiles: readonly string[];
        readonly deletedFiles: readonly string[];
      },
) {
  if ('conflicts' in outcome) {
    return {
      status: 'conflict' as const,
      restoredFiles: [],
      deletedFiles: [],
      conflicts: [...outcome.conflicts],
    };
  }
  return {
    status: outcome.status,
    restoredFiles: [...outcome.restoredFiles],
    deletedFiles: [...outcome.deletedFiles],
    conflicts: [],
  };
}

/** 判定客户端是否声明了任一 v0.1.6 协议能力（用于对 v0.1.4/v0.1.5 客户端隐藏新增结构属性）。 */
export function hasV016Capability(caps: ReadonlySet<string>): boolean {
  return (
    caps.has('references') || caps.has('retry') || caps.has('worktree') || caps.has('checkpoint')
  );
}

/** 单次客户端连接在各领域路由模块间共享的只读/受控上下文。 */
export interface LocalHostConnectionContext {
  readonly server: LocalHostServer;
  readonly clientId: string;
  readonly negotiatedCapabilities: Set<string>;
  readonly subscriptions: Map<string, () => void>;
  readonly externalSubscriptions: Map<string, () => void>;
  readonly stagedUploads: Map<string, PendingMediaUpload>;
  readonly pager: SnapshotPager;
  readonly getPeer: () => RpcPeer;
  readonly requireSubscribedSession: (sessionId: string) => RegisteredSession;
  readonly requireControlledSession: (params: {
    sessionId: string;
    streamEpoch?: string;
    controlEpoch?: string;
  }) => RegisteredSession;
  readonly requireCapability: (capability: string) => void;
  readonly getExtWireOpts: () => {
    readonly includeWorktree: boolean;
    readonly includeDiffSummary: boolean;
  };
  readonly resolveConfigTarget: (
    params: {
      readonly sessionId?: string;
      readonly streamEpoch?: string;
      readonly controlEpoch?: string;
      readonly workspaceRoot?: string;
      readonly projectRoot?: string;
    },
    mode: 'read' | 'write',
    options?: { readonly requireProjectTrust?: boolean },
  ) => { readonly entry?: RegisteredSession; readonly targetRoot?: string };
  readonly resolveAgentContext: (
    params: {
      readonly sessionId?: string;
      readonly streamEpoch?: string;
      readonly controlEpoch?: string;
      readonly workspaceRoot?: string;
    },
    options?: { readonly write?: boolean; readonly projectScope?: boolean },
  ) => Promise<{
    readonly homeDir: string;
    readonly directory: Awaited<ReturnType<typeof loadAgentDirectory>>;
    readonly replacements: Array<readonly [string, string]>;
  }>;
}
