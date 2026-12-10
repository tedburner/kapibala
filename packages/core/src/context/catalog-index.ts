import fs from 'node:fs';
import path from 'node:path';

/** 单个会话文件在进程内的轻量元数据缓存项，按主文件与 sidecar 物理版本戳联合判定新鲜度。 */
interface CachedCatalogItem<TMeta> {
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly sidecarExists: boolean;
  readonly sidecarSize: number;
  readonly sidecarMtimeMs: number;
  readonly meta: TMeta;
}

async function statSidecar(fullPath: string): Promise<{
  exists: boolean;
  size: number;
  mtimeMs: number;
}> {
  if (!fullPath.endsWith('.jsonl')) {
    return { exists: false, size: -1, mtimeMs: -1 };
  }
  const id = path.basename(fullPath, '.jsonl').split('_').at(-1);
  if (!id) {
    return { exists: false, size: -1, mtimeMs: -1 };
  }
  const sidecarPath = path.join(path.dirname(fullPath), `${id}.meta.json`);
  try {
    const stat = await fs.promises.stat(sidecarPath);
    return { exists: true, size: stat.size, mtimeMs: stat.mtimeMs };
  } catch {
    return { exists: false, size: -1, mtimeMs: -1 };
  }
}

/**
 * 进程内会话目录增量索引缓存。
 *
 * 前置约束与失效边界：
 * - 仅缓存单文件解析结果，按 `stat(ino, size, mtimeMs)` 验证新鲜度；
 * - 并发分片执行异步 `fs.promises.stat` 以避免同步遍历数百会话阻塞主事件循环；
 * - 每次全量扫描后自动裁剪已从磁盘消失的路径，防止内存泄漏。
 */
export class CatalogIndex<TMeta> {
  private readonly entries = new Map<string, CachedCatalogItem<TMeta>>();

  /**
   * 批量并发解析会话文件元数据，命中文件版本戳时直接复用缓存。
   */
  async resolveBatch(
    files: readonly string[],
    resolve: (fullPath: string) => TMeta | null | undefined,
    onError: (fullPath: string) => void,
    concurrency = 32,
  ): Promise<Map<string, TMeta>> {
    const result = new Map<string, TMeta>();
    const activePaths = new Set(files);
    const workerCount = Math.max(1, Math.min(concurrency, files.length));
    let cursor = 0;

    const worker = async (): Promise<void> => {
      while (cursor < files.length) {
        const index = cursor++;
        const fullPath = files[index]!;
        try {
          const [stat, sidecar] = await Promise.all([
            fs.promises.stat(fullPath),
            statSidecar(fullPath),
          ]);
          const cached = this.entries.get(fullPath);
          if (
            cached &&
            cached.ino === stat.ino &&
            cached.size === stat.size &&
            cached.mtimeMs === stat.mtimeMs &&
            cached.sidecarExists === sidecar.exists &&
            cached.sidecarSize === sidecar.size &&
            cached.sidecarMtimeMs === sidecar.mtimeMs
          ) {
            result.set(fullPath, cached.meta);
            continue;
          }
          const meta = resolve(fullPath);
          if (!meta) {
            this.entries.delete(fullPath);
            continue;
          }
          const postSidecar = sidecar.exists ? sidecar : await statSidecar(fullPath);
          this.entries.set(fullPath, {
            ino: stat.ino,
            size: stat.size,
            mtimeMs: stat.mtimeMs,
            sidecarExists: postSidecar.exists,
            sidecarSize: postSidecar.size,
            sidecarMtimeMs: postSidecar.mtimeMs,
            meta,
          });
          result.set(fullPath, meta);
        } catch {
          this.entries.delete(fullPath);
          onError(fullPath);
        }
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    // 仅在全量扫描时可能包含全部路径；按缺失路径做惰性清理避免缓存膨胀。
    if (this.entries.size > files.length + 128) {
      for (const key of this.entries.keys()) {
        if (!activePaths.has(key) && !fs.existsSync(key)) {
          this.entries.delete(key);
        }
      }
    }
    return result;
  }

  /** 主动失效单个会话文件的缓存（如写入控制记录或归档后调用）。 */
  invalidate(fullPath: string): void {
    this.entries.delete(fullPath);
  }
}
