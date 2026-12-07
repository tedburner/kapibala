import fs from 'node:fs';
import path from 'node:path';
import { AbortError, ToolError } from '../../../errors/index.js';
import type {
  ToolDiffFacts,
  ToolExecutionFacts,
  ToolFileChangeFacts,
} from '../../../types/index.js';
import { PathSandbox } from '../../security/sandbox.js';
import type { ToolContext, ToolExecutionResult } from '../index.js';
import { MAX_DIFF_BYTES, countLineDiff, countTextLines } from './file-diff.js';
import { notifyFilesMutated } from './mutation.js';

/**
 * 原子文件事务支持的单步操作类型：
 * - `add`：新建或覆写目标文件；
 * - `delete`：删除已存在的目标文件（不存在时整批中止报错）；
 * - `update`：在当前内存叠加态上执行纯函数内容变换（支持可选 `moveToPath` 原子重命名/移动）。
 */
export type AtomicFileOperation =
  | {
      readonly kind: 'add';
      readonly path: string;
      readonly content: string;
    }
  | {
      readonly kind: 'delete';
      readonly path: string;
    }
  | {
      readonly kind: 'update';
      readonly path: string;
      readonly moveToPath?: string;
      /**
       * 基于 LF 归一化（已剥离 UTF-8 BOM）的当前内存文本生成新文本。
       * 未命中或存在歧义时必须抛出 `ToolError` 以中止整批落盘。
       */
      readonly transform: (currentContent: string) => string;
    };

/**
 * 共享原子文件修改事务的成功返回载荷。
 */
export interface AtomicEditOutput {
  readonly content: string;
  readonly facts: ToolExecutionFacts;
}

/**
 * 将 `AtomicEditOutput` 转换为标准 `ToolExecutionResult`，供 `apply_patch` 与 `multi_edit` 共用。
 */
export function toAtomicEditExecutionResult(raw: AtomicEditOutput): ToolExecutionResult {
  return {
    content: raw.content,
    execution: {
      version: 1,
      dispatchOutcome: 'succeeded',
      facts: raw.facts,
    },
  };
}

interface OverlayEntry {
  /** 逻辑展示路径（相对于输入或工作区，用于返回摘要与 `ToolFileChangeFacts`）。 */
  displayPath: string;
  /** 初始物理磁盘绝对路径（若事务开始前磁盘上存在该文件）。 */
  originSafePath?: string;
  /** 初始逻辑展示路径（发生重命名时保留用于 `previousPath`）。 */
  originDisplayPath?: string;
  /** 事务开始前磁盘是否存在该文件。 */
  originExisted: boolean;
  /** 事务开始前磁盘原始文本（剥离 BOM 且归一化为 LF，供计算精确行数 Diff）。 */
  originNormalizedBody: string;
  /** 事务开始前原始字节长度。 */
  originByteLength: number;
  /** 当前内存叠加态的目标落盘绝对路径。 */
  targetSafePath: string;
  /** 当前内存叠加态文件是否存在（删除后置 `false`）。 */
  exists: boolean;
  /** 当前内存叠加态文本（无 BOM、LF 换行）。 */
  body: string;
  /** 是否保留文件头部的 UTF-8 BOM（`\uFEFF`）。 */
  hasBom: boolean;
  /** 落盘时还原的行尾风格（保留原文件 `\r\n` 或 `\n`，新建文件默认 `\n`）。 */
  eol: '\n' | '\r\n';
  /** 最近一次变更语义标记。 */
  lastOp: 'add' | 'update' | 'delete' | 'move';
  /** 是否已被跨路径移动接管为新路径（若后续同路径被 `add` 或另一 `move` 复活，或目标随后被删除则清零）。 */
  movedIntoOther?: boolean;
  /** 本条目经跨路径移动承接的源条目链表，用于目标随后被删除时还原源条目的删除汇总。 */
  movedSourceEntries?: OverlayEntry[];
  /** 原文件 POSIX 权限位（仅保留低 9 位 `0o777`）；跨路径移动落盘时沿用以防丢失可执行位。 */
  fileMode?: number;
}

function resolveSandbox(ctx: ToolContext): PathSandbox {
  if (ctx.sandbox) return ctx.sandbox;
  return new PathSandbox({ workspaceRoot: ctx.workspaceRoot ?? ctx.rootDir });
}

/**
 * 判断两个已通过沙箱校验的绝对路径在当前宿主文件系统上是否指向同一个底层文件身份（如 Windows/macOS 仅大小写不同的重命名 `foo.ts -> Foo.ts`）。
 *
 * 边界与为什么：
 * - 在大小写不敏感文件系统上，若先写入 `Foo.ts` 再 `unlinkSync('foo.ts')`，会把刚刚写入的文件自身删除；
 * - POSIX / macOS APFS 通过 `statSync` 的 `(dev, ino)` 精确识别同 inode，Windows 额外结合路径小写等价与 `realpathSync.native` 双重确认。
 */
export function isSamePhysicalFileIdentity(pathA: string, pathB: string): boolean {
  if (pathA === pathB) return true;
  if (process.platform === 'win32' && pathA.toLowerCase() === pathB.toLowerCase()) {
    return true;
  }
  try {
    if (!fs.existsSync(pathA) || !fs.existsSync(pathB)) return false;
    const statA = fs.statSync(pathA);
    const statB = fs.statSync(pathB);
    if (statA.dev === statB.dev && statA.ino === statB.ino && statA.ino > 0) {
      return true;
    }
    const realA = fs.realpathSync.native(pathA);
    const realB = fs.realpathSync.native(pathB);
    return realA === realB;
  } catch {
    return false;
  }
}

function normalizeTextEncoding(raw: string): {
  hasBom: boolean;
  eol: '\n' | '\r\n';
  body: string;
} {
  const hasBom = raw.startsWith('\uFEFF');
  const withoutBom = hasBom ? raw.slice(1) : raw;
  const eol: '\n' | '\r\n' = withoutBom.includes('\r\n') ? '\r\n' : '\n';
  const body = eol === '\r\n' ? withoutBom.replace(/\r\n/g, '\n') : withoutBom;
  return { hasBom, eol, body };
}

function serializeOverlayContent(entry: Pick<OverlayEntry, 'hasBom' | 'eol' | 'body'>): string {
  const withEol = entry.eol === '\r\n' ? entry.body.replace(/\n/g, '\r\n') : entry.body;
  return entry.hasBom ? `\uFEFF${withEol}` : withEol;
}

function normalizeDisplayPath(rawPath: string, workspaceRoot: string, safePath: string): string {
  if (!path.isAbsolute(rawPath)) {
    return rawPath.replace(/\\/g, '/').replace(/^\.\//, '');
  }
  const rel = path.relative(workspaceRoot, safePath).replace(/\\/g, '/');
  return rel && !rel.startsWith('..') ? rel : rawPath.replace(/\\/g, '/');
}

/**
 * 执行三阶段原子文件修改事务（`apply_patch` 与 `multi_edit` 共用底座）：
 * 1. **全目标路径沙箱与禁区预检**：预先对所有涉及的增/删/改/移目标调用 `PathSandbox.resolveSafePath`（写模式），触碰 `.git`、`.kapibala/**`、`.env*` 或越界立即拒绝；
 * 2. **全内存叠加派生（Overlay Prepare）**：同一事务内针对同一文件的多次编辑或补丁块在前序内存态上顺序叠加，任一 hunk 未命中或存在多处歧义时整批零字节写入直接抛 `ToolError`；自动保留原文件 UTF-8 BOM 与 CRLF/LF 行尾风格；
 * 3. **安全提交与大小写移名保护（Commit）**：对同物理文件仅改大小写的 `Move to`（如 `foo.ts -> Foo.ts`）采用原位写后同目录两步 `fs.renameSync` 切换目录项大小写，彻底杜绝大小写不敏感文件系统误删目标文件；汇总产出总 `diff` 与逐文件 `files` 证据事实。
 */
export function executeAtomicEditTransaction(
  operations: readonly AtomicFileOperation[],
  ctx: ToolContext,
): AtomicEditOutput {
  if (ctx.signal?.aborted) throw new AbortError();
  if (operations.length === 0) {
    throw new ToolError('Atomic edit transaction requires at least one operation');
  }

  const sandbox = resolveSandbox(ctx);
  const workspaceRoot = sandbox.workspaceRoot;

  // ── 阶段 2（前置执行）：全目标路径安全沙箱与受保护路径预检（零磁盘写入） ──
  const resolvedOps = operations.map((op) => {
    const safePath = sandbox.resolveSafePath(op.path);
    const displayPath = normalizeDisplayPath(op.path, workspaceRoot, safePath);
    if (op.kind === 'update' && op.moveToPath !== undefined) {
      const moveToSafePath = sandbox.resolveSafePath(op.moveToPath);
      const moveToDisplayPath = normalizeDisplayPath(op.moveToPath, workspaceRoot, moveToSafePath);
      return { ...op, safePath, displayPath, moveToSafePath, moveToDisplayPath };
    }
    return { ...op, safePath, displayPath };
  });

  // ── 阶段 1：全内存读取与顺序叠加预演（任何失败立即抛错，磁盘保持 100% 未改动） ──
  const entries: OverlayEntry[] = [];

  const findLiveEntry = (safePath: string): OverlayEntry | undefined =>
    entries.find(
      (item) =>
        item.exists &&
        (item.targetSafePath === safePath ||
          isSamePhysicalFileIdentity(item.targetSafePath, safePath)),
    );

  const findAnyEntryByTarget = (safePath: string): OverlayEntry | undefined =>
    entries.find(
      (item) =>
        item.targetSafePath === safePath ||
        isSamePhysicalFileIdentity(item.targetSafePath, safePath),
    );

  const loadFromDisk = (safePath: string, displayPath: string): OverlayEntry => {
    const existingEntry = findAnyEntryByTarget(safePath);
    if (existingEntry) return existingEntry;

    if (!fs.existsSync(safePath)) {
      const missing: OverlayEntry = {
        displayPath,
        originExisted: false,
        originNormalizedBody: '',
        originByteLength: 0,
        targetSafePath: safePath,
        exists: false,
        body: '',
        hasBom: false,
        eol: '\n',
        lastOp: 'add',
      };
      entries.push(missing);
      return missing;
    }

    const stat = fs.statSync(safePath);
    if (stat.isDirectory()) {
      throw new ToolError(`Target path is a directory, not a file: ${displayPath}`);
    }
    const raw = fs.readFileSync(safePath, 'utf-8');
    const decoded = normalizeTextEncoding(raw);
    const loaded: OverlayEntry = {
      displayPath,
      originSafePath: safePath,
      originDisplayPath: displayPath,
      originExisted: true,
      originNormalizedBody: decoded.body,
      originByteLength: stat.size,
      targetSafePath: safePath,
      exists: true,
      body: decoded.body,
      hasBom: decoded.hasBom,
      eol: decoded.eol,
      lastOp: 'update',
      fileMode: stat.mode & 0o777,
    };
    entries.push(loaded);
    return loaded;
  };

  for (const op of resolvedOps) {
    if (ctx.signal?.aborted) throw new AbortError();

    if (op.kind === 'add') {
      const entry = loadFromDisk(op.safePath, op.displayPath);
      const normalizedAdd = normalizeTextEncoding(op.content);
      if (entry.movedIntoOther) {
        // 原文件已由前序 move 迁移至目标路径，此处同路径 add 视为全新文件而非覆写旧内容
        entry.originExisted = false;
        entry.originNormalizedBody = '';
        entry.originByteLength = 0;
      }
      entry.movedIntoOther = false;
      entry.displayPath = op.displayPath;
      entry.targetSafePath = op.safePath;
      entry.exists = true;
      entry.body = normalizedAdd.body;
      entry.hasBom = normalizedAdd.hasBom;
      entry.eol = normalizedAdd.eol;
      entry.lastOp = 'add';
      continue;
    }

    if (op.kind === 'delete') {
      const entry = findLiveEntry(op.safePath) ?? loadFromDisk(op.safePath, op.displayPath);
      if (!entry.exists) {
        throw new ToolError(`File not found: ${op.displayPath}`);
      }
      entry.exists = false;
      entry.body = '';
      entry.lastOp = 'delete';
      if (entry.movedSourceEntries && entry.movedSourceEntries.length > 0) {
        // 同一事务内先跨路径移动再删除目标时，原源条目不再由任何存活目标承接，须恢复其删除事实汇总。
        for (const sourceEntry of entry.movedSourceEntries) {
          sourceEntry.movedIntoOther = false;
        }
        entry.movedSourceEntries = undefined;
      }
      continue;
    }

    // op.kind === 'update'
    const entry = findLiveEntry(op.safePath) ?? loadFromDisk(op.safePath, op.displayPath);
    if (!entry.exists) {
      throw new ToolError(`File not found: ${op.displayPath}`);
    }
    const nextBody = op.transform(entry.body);
    entry.body = nextBody;

    const moveOp = op as typeof op & {
      moveToSafePath?: string;
      moveToDisplayPath?: string;
    };
    if (moveOp.moveToSafePath && moveOp.moveToDisplayPath) {
      if (isSamePhysicalFileIdentity(entry.targetSafePath, moveOp.moveToSafePath)) {
        // 同一物理文件（含仅大小写变动的重命名，如 foo.ts -> Foo.ts）原地更新目标路径
        entry.targetSafePath = moveOp.moveToSafePath;
        entry.displayPath = moveOp.moveToDisplayPath;
        if (entry.originDisplayPath && entry.originDisplayPath !== moveOp.moveToDisplayPath) {
          entry.lastOp = 'move';
        } else {
          entry.lastOp = 'update';
        }
      } else {
        // 跨路径移动：原条目转为删除态，目标路径承接当前内容、编码风格与文件权限位
        const movedBody = entry.body;
        const movedBom = entry.hasBom;
        const movedEol = entry.eol;
        const movedMode = entry.fileMode;
        const prevDisplay = entry.originDisplayPath ?? entry.displayPath;
        const prevOriginBody = entry.originNormalizedBody;
        const prevOriginBytes = entry.originByteLength;
        const prevOriginExisted = entry.originExisted;
        const inheritedSources = [
          ...(entry.movedSourceEntries ?? []),
          ...(entry.originExisted ? [entry] : []),
        ];

        entry.exists = false;
        entry.body = '';
        entry.lastOp = 'delete';
        entry.movedSourceEntries = undefined;
        // 标记已被移动接管，后续汇总时不把源路径重复统计为独立删除行
        entry.movedIntoOther = true;

        const destEntry = loadFromDisk(moveOp.moveToSafePath, moveOp.moveToDisplayPath);
        destEntry.movedIntoOther = false;
        destEntry.movedSourceEntries =
          inheritedSources.length > 0 ? inheritedSources : destEntry.movedSourceEntries;
        destEntry.displayPath = moveOp.moveToDisplayPath;
        destEntry.targetSafePath = moveOp.moveToSafePath;
        destEntry.originDisplayPath = prevDisplay;
        destEntry.originNormalizedBody = prevOriginExisted
          ? prevOriginBody
          : destEntry.originNormalizedBody;
        destEntry.originByteLength = prevOriginExisted
          ? prevOriginBytes
          : destEntry.originByteLength;
        destEntry.exists = true;
        destEntry.body = movedBody;
        destEntry.hasBom = movedBom;
        destEntry.eol = movedEol;
        if (movedMode !== undefined) {
          destEntry.fileMode = movedMode;
        }
        destEntry.lastOp = 'move';
      }
    } else if (entry.lastOp !== 'add' && entry.lastOp !== 'move') {
      entry.lastOp = 'update';
    }
  }

  // ── 阶段 3：确定性落盘、大小写重命名两步安全切换与失败尽力回滚 ──
  const rollbackSnapshots = new Map<
    string,
    { existed: boolean; rawBytes?: Buffer; fileMode?: number }
  >();
  const captureRollbackSnapshot = (filePath: string) => {
    if (rollbackSnapshots.has(filePath)) return;
    if (fs.existsSync(filePath)) {
      const stat = fs.statSync(filePath);
      rollbackSnapshots.set(filePath, {
        existed: true,
        rawBytes: fs.readFileSync(filePath),
        fileMode: stat.mode & 0o777,
      });
    } else {
      rollbackSnapshots.set(filePath, { existed: false });
    }
  };
  for (const entry of entries) {
    if (entry.exists) {
      captureRollbackSnapshot(entry.targetSafePath);
      if (entry.originSafePath) captureRollbackSnapshot(entry.originSafePath);
    } else if (entry.originExisted && entry.originSafePath) {
      captureRollbackSnapshot(entry.originSafePath);
    }
  }

  const completedCaseRenames: Array<{ originPath: string; targetPath: string }> = [];
  let pendingTempRename: { tempPath: string; originPath: string } | undefined;

  const liveTargets = new Set<string>();
  try {
    for (const entry of entries) {
      if (!entry.exists) continue;
      const serialized = serializeOverlayContent(entry);

      if (
        entry.originExisted &&
        entry.originSafePath &&
        entry.originSafePath !== entry.targetSafePath &&
        isSamePhysicalFileIdentity(entry.originSafePath, entry.targetSafePath)
      ) {
        // 大小写重命名安全路径：先写原文件，再经同目录临时文件两步 rename 刷新目录项大小写，绝不 unlink！
        fs.writeFileSync(entry.originSafePath, serialized, 'utf-8');
        const parentDir = path.dirname(entry.targetSafePath);
        const tempSibling = path.join(
          parentDir,
          `.kpbl-rename-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.tmp`,
        );
        pendingTempRename = { tempPath: tempSibling, originPath: entry.originSafePath };
        fs.renameSync(entry.originSafePath, tempSibling);
        fs.renameSync(tempSibling, entry.targetSafePath);
        pendingTempRename = undefined;
        completedCaseRenames.push({
          originPath: entry.originSafePath,
          targetPath: entry.targetSafePath,
        });
        liveTargets.add(entry.targetSafePath);
        continue;
      }

      const dir = path.dirname(entry.targetSafePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(entry.targetSafePath, serialized, 'utf-8');
      if (process.platform !== 'win32' && entry.fileMode !== undefined) {
        fs.chmodSync(entry.targetSafePath, entry.fileMode);
      }
      liveTargets.add(entry.targetSafePath);
    }

    // 清理删除文件与跨路径移走的旧源路径（跳过已被新目标覆写或大小写原地移名的同身份文件）
    for (const entry of entries) {
      if (entry.exists || !entry.originExisted || !entry.originSafePath) continue;
      const occupiedByLive = [...liveTargets].some((livePath) =>
        isSamePhysicalFileIdentity(livePath, entry.originSafePath!),
      );
      if (!occupiedByLive && fs.existsSync(entry.originSafePath)) {
        fs.unlinkSync(entry.originSafePath);
      }
    }
  } catch (commitError) {
    // 尽力恢复已修改/删除/临时改名的文件，绝不吞没原始落盘异常
    if (pendingTempRename) {
      try {
        if (fs.existsSync(pendingTempRename.tempPath)) {
          fs.renameSync(pendingTempRename.tempPath, pendingTempRename.originPath);
        }
      } catch {
        try {
          if (fs.existsSync(pendingTempRename.tempPath)) {
            fs.unlinkSync(pendingTempRename.tempPath);
          }
        } catch {
          /* ignore */
        }
      }
    }
    for (const renamed of completedCaseRenames.reverse()) {
      try {
        if (fs.existsSync(renamed.targetPath)) {
          const revertTemp = path.join(
            path.dirname(renamed.originPath),
            `.kpbl-revert-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.tmp`,
          );
          fs.renameSync(renamed.targetPath, revertTemp);
          fs.renameSync(revertTemp, renamed.originPath);
        }
      } catch {
        /* ignore */
      }
    }
    const restoredOriginPaths = new Set<string>();
    for (const [filePath, snap] of [...rollbackSnapshots.entries()].reverse()) {
      try {
        if (snap.existed && snap.rawBytes !== undefined) {
          const dir = path.dirname(filePath);
          if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(filePath, snap.rawBytes);
          if (process.platform !== 'win32' && snap.fileMode !== undefined) {
            fs.chmodSync(filePath, snap.fileMode);
          }
          restoredOriginPaths.add(filePath);
        }
      } catch {
        /* ignore */
      }
    }
    for (const [filePath, snap] of [...rollbackSnapshots.entries()].reverse()) {
      if (snap.existed) continue;
      try {
        const collidesWithRestored = [...restoredOriginPaths].some((restored) =>
          isSamePhysicalFileIdentity(restored, filePath),
        );
        if (!collidesWithRestored && fs.existsSync(filePath)) {
          fs.unlinkSync(filePath);
        }
      } catch {
        /* ignore */
      }
    }
    throw commitError;
  }

  // 提交成功后按实际落盘内容通知写后诊断；读取失败或回调异常都不影响编辑结果。
  if (ctx.onFilesMutated) {
    for (const entry of entries) {
      if (!entry.exists) continue;
      try {
        notifyFilesMutated(
          ctx,
          entry.targetSafePath,
          fs.readFileSync(entry.targetSafePath, 'utf-8'),
        );
      } catch {
        /* 文件已被并发删除时跳过通知。 */
      }
    }
  }

  // ── 汇总生成统一 ToolExecutionFacts 与可读摘要 ──
  const fileFacts: ToolFileChangeFacts[] = [];
  let totalAdditions = 0;
  let totalDeletions = 0;
  let anyTruncated = false;
  const summaryLines: string[] = [];

  for (const entry of entries) {
    if (entry.movedIntoOther) continue;
    if (!entry.exists && !entry.originExisted) continue;

    let fileDiff: ToolDiffFacts;
    if (!entry.exists) {
      // 删除已存在文件
      if (entry.originByteLength > MAX_DIFF_BYTES) {
        fileDiff = { truncated: true };
      } else {
        fileDiff = { additions: 0, deletions: countTextLines(entry.originNormalizedBody) };
      }
      summaryLines.push(`D ${entry.displayPath}`);
      fileFacts.push({
        path: entry.displayPath,
        operation: 'delete',
        diff: fileDiff,
      });
    } else if (!entry.originExisted && entry.lastOp === 'add') {
      if (Buffer.byteLength(entry.body, 'utf-8') > MAX_DIFF_BYTES) {
        fileDiff = { truncated: true };
      } else {
        fileDiff = { additions: countTextLines(entry.body), deletions: 0 };
      }
      summaryLines.push(`A ${entry.displayPath}`);
      fileFacts.push({
        path: entry.displayPath,
        operation: 'add',
        diff: fileDiff,
      });
    } else {
      fileDiff = countLineDiff(entry.originNormalizedBody, entry.body);
      const isMove =
        entry.lastOp === 'move' &&
        entry.originDisplayPath !== undefined &&
        entry.originDisplayPath !== entry.displayPath;
      summaryLines.push(
        isMove ? `R ${entry.originDisplayPath} -> ${entry.displayPath}` : `M ${entry.displayPath}`,
      );
      fileFacts.push({
        path: entry.displayPath,
        operation: isMove ? 'move' : 'update',
        ...(isMove && entry.originDisplayPath ? { previousPath: entry.originDisplayPath } : {}),
        diff: fileDiff,
      });
    }

    if ('truncated' in fileDiff) {
      anyTruncated = true;
    } else {
      totalAdditions += fileDiff.additions;
      totalDeletions += fileDiff.deletions;
    }
  }

  const aggregateDiff: ToolDiffFacts = anyTruncated
    ? { truncated: true }
    : { additions: totalAdditions, deletions: totalDeletions };

  return {
    content:
      summaryLines.length > 0
        ? `Success. Updated the following files:\n${summaryLines.join('\n')}`
        : 'No file changes were necessary.',
    facts: {
      version: 1,
      diff: aggregateDiff,
      files: fileFacts,
    },
  };
}
