import fs from 'node:fs';
import path from 'node:path';
import type { SwarmRecord } from './service.js';

/** 只记录调度元数据和消息水位。正文留在受控快照，日志不能成为第二条命令或审批来源。 */
function event(run: SwarmRecord) {
  const { state, journal } = run;
  return Buffer.from(
    `${JSON.stringify({
      seq: journal!.seq,
      id: run.id,
      revision: run.revision,
      time: run.updatedAt,
      status: state.status,
      posts: state.posts.length,
      tasks: state.tasks.map((t) => [t.phase, t.generation, t.retries]),
      tokens: run.tokens,
      reserved: run.budget?.tokens,
      check: run.check?.status,
      application: run.application?.status,
      syncPending: !!run.syncPending,
    })}\n`,
  );
}

/** 当前快照是提交点。持有分支锁时只补写最后事件的缺失后缀，拒绝未知尾部、缺失前缀和链接，绝不重放模型或工具。 */
export function flushEvent(snapshot: string, run?: SwarmRecord) {
  const log = path.join(path.dirname(snapshot), 'events.jsonl');
  const stat = fs.lstatSync(log, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('SWARM_JOURNAL_LINK');
  if (!run?.journal) {
    if (stat?.size) throw new Error('SWARM_JOURNAL_ORPHAN');
    return { seq: 1, offset: 0 };
  }
  const { seq, offset } = run.journal;
  const bytes = event(run);
  const partial = (stat?.size ?? 0) - offset;
  if (
    !Number.isSafeInteger(seq) ||
    seq < 1 ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    partial < 0 ||
    partial > bytes.length
  )
    throw new Error('SWARM_JOURNAL_LENGTH');
  const fd = fs.openSync(log, stat ? 'r+' : 'wx+', 0o600);
  try {
    const actual = fs.fstatSync(fd);
    if (
      !actual.isFile() ||
      actual.nlink !== 1 ||
      actual.size !== offset + partial ||
      (stat && (actual.ino !== stat.ino || actual.dev !== stat.dev))
    )
      throw new Error('SWARM_JOURNAL_CHANGED');
    const prefix = Buffer.alloc(partial);
    if (
      partial &&
      (fs.readSync(fd, prefix, 0, partial, offset) !== partial ||
        !bytes.subarray(0, partial).equals(prefix))
    )
      throw new Error('SWARM_JOURNAL_MISMATCH');
    if (partial < bytes.length) {
      if (
        fs.writeSync(fd, bytes, partial, bytes.length - partial, offset + partial) !==
        bytes.length - partial
      )
        throw new Error('SWARM_JOURNAL_SHORT_WRITE');
      fs.fsyncSync(fd);
    }
  } finally {
    fs.closeSync(fd);
  }
  return { seq: seq + 1, offset: offset + bytes.length };
}
