import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { withFileLockSync, writeTextFileAtomic } from '../resource/file-lock.js';
import { applyFiles } from './application.js';
import type { SwarmIsolation } from './isolation.js';
import { flushEvent } from './journal.js';
import type { SwarmRecord } from './service.js';

const idPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

/** 观察端与执行端使用同一个分支键，客户端不提供任何真实目录。 */
export function swarmRecordPath(options: {
  projectKey: string;
  sessionId: string;
  branchId: string;
  homeDirectory: string;
}) {
  const key = createHash('sha256')
    .update(JSON.stringify([options.projectKey, options.sessionId, options.branchId]))
    .digest('hex');
  return path.join(options.homeDirectory, '.kapibala', 'swarm', key, 'current.json');
}
/** 当前分支的历史只按宿主分配的运行 ID 寻址。读取失败不能当成首次初始化。 */
export class SwarmHistory {
  constructor(private readonly current: string) {}

  /** 只有执行宿主在启动时修复日志。只读远程观察不抢锁，也不在磁盘创建任何文件。 */
  recoverEvents() {
    if (
      fs.existsSync(this.current) ||
      fs.existsSync(path.join(path.dirname(this.current), 'events.jsonl'))
    )
      withFileLockSync(this.current, () => flushEvent(this.current, this.read()));
  }

  /** 所有当前运行变更均在同一锁内串行落盘。旧格式从第一个新事件开始，不为历史操作伪造记录。 */
  commit(run: SwarmRecord) {
    run.journal = flushEvent(this.current, this.read());
    writeTextFileAtomic(this.current, JSON.stringify(run));
    flushEvent(this.current, run);
  }
  /** 调用方必须持有当前运行锁，只允许写回同一标识的记录。 */
  save(run: SwarmRecord) {
    writeTextFileAtomic(this.file(run.id), JSON.stringify(run));
  }
  /** 不接受相对路径，也不允许访问其他分支的检查点。 */
  file(id: string) {
    if (!idPattern.test(id)) throw new Error('SWARM_INVALID_HISTORY_ID');
    return path.join(path.dirname(this.current), `${id}.json`);
  }
  /** 当前与归档记录使用相同的版本和身份校验。 */
  read(id?: string): SwarmRecord | undefined {
    const target = id === undefined ? this.current : this.file(id);
    if (!fs.existsSync(target)) return;
    const stat = fs.lstatSync(target);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('SWARM_INVALID_SNAPSHOT');
    const run = JSON.parse(fs.readFileSync(target, 'utf8')) as SwarmRecord;
    if (
      (run.version !== 1 && run.version !== 2) ||
      (run.version === 2 &&
        (!run.teamOrigin ||
          !/^team_[a-f0-9-]{36}$/.test(run.teamOrigin.teamId) ||
          !Number.isSafeInteger(run.teamOrigin.teamRevision) ||
          run.teamOrigin.teamRevision < 1)) ||
      !idPattern.test(run.id) ||
      (id !== undefined && run.id !== id) ||
      !Array.isArray(run.state?.posts) ||
      !Array.isArray(run.state?.tasks)
    )
      throw new Error('SWARM_INVALID_SNAPSHOT');
    return run;
  }
  /** 名称按最近变更排序，单次最多读取二十条完整记录，跳过当前快照的重复归档。 */
  list(offset = 0) {
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('SWARM_INVALID_OFFSET');
    const dir = path.dirname(this.current);
    if (!fs.existsSync(dir)) return [];
    const active = this.read()?.id;
    return fs
      .readdirSync(dir)
      .filter((n) => n.endsWith('.json'))
      .map((n) => n.slice(0, -5))
      .filter((id) => id !== active && idPattern.test(id))
      .map((id) => ({ id, time: fs.lstatSync(this.file(id)).mtimeMs }))
      .sort((a, b) => b.time - a.time || a.id.localeCompare(b.id))
      .slice(offset, offset + 20)
      .map(({ id }) => this.read(id)!);
  }
  /** 与当前运行共享排他锁。在锁内重读归档，提交撤销凭据时不得覆盖当前计划。 */
  change(id: string, action: (run: SwarmRecord | undefined) => void) {
    return withFileLockSync(this.current, () => {
      const current = this.read();
      if (
        current?.id === id ||
        (current?.startedAt !== undefined &&
          !['cancelled', 'ready_for_review'].includes(current.state.status))
      )
        throw new Error('SWARM_BUSY');
      action(this.read(id));
    });
  }
  /** 持有项目锁后再核对运行版本。历史撤销和当前应用共用同一检查点写入流程。 */
  async writeReview(
    id: string,
    digest: string,
    undo: boolean,
    env: {
      isolation?: SwarmIsolation;
      projectKey: string;
      closed: () => boolean;
      now: () => number;
      update: (fn: (current: SwarmRecord | undefined) => SwarmRecord) => void;
    },
  ) {
    const { isolation, projectKey, closed, now, update } = env;
    const active = this.read();
    const archived = undo && active?.id !== id;
    const run = archived ? this.read(id) : active;

    if (
      closed() ||
      !run?.isolation ||
      run.id !== id ||
      run.state.status !== 'ready_for_review' ||
      !isolation ||
      !/^[a-f0-9]{64}$/.test(digest)
    )
      throw new Error('SWARM_REVIEW_REQUIRED');
    if (
      undo
        ? run.application?.digest !== digest || run.application.status === 'reverted'
        : run.previewDigest !== digest || run.application
    )
      throw new Error('SWARM_PREVIEW_REQUIRED');
    if (!undo && run.check && (run.check.status !== 'passed' || run.check.digest !== digest))
      throw new Error('SWARM_CHECK_REQUIRED');
    const dir = path.dirname(this.current);
    const project = createHash('sha256').update(projectKey).digest('hex');

    await isolation.withWriteScope(run, digest, undo, (scope) => {
      withFileLockSync(path.join(path.dirname(dir), `${project}.apply`), () => {
        const persist = (current: SwarmRecord | undefined) => {
          if (closed() || !current || JSON.stringify(current) !== JSON.stringify(run))
            throw new Error('STALE_PLAN');
          applyFiles(scope, dir, digest, current.application, (receipt) => {
            current.application = receipt;
            current.previewDigest = undefined;
            current.updatedAt = now();
            if (archived) this.save(current);
            else this.commit(current);
          });
          return current;
        };
        if (archived) this.change(id, persist);
        else update(persist);
      });
    });
    return run;
  }
}
