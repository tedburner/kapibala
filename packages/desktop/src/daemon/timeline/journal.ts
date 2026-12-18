import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import type { TimelineItem } from '@kiturone/kapibala-protocol/remote';

/** 首行是完整检查点，后续每行只含新增记录及提交后的保留区间。换代和淘汰必须写新检查点。 */
interface Image {
  sessionId: string;
  epoch: number;
  headSeq: number;
  baseSeq: number;
  evicted?: boolean;
  items: TimelineItem[];
}

/** 单写入者持有文件。换行是批次提交标志，重启只回放连续、完整的批次。 */
export class TimelineJournal {
  private readonly tails = new Map<string, { size: number; bytes: number; count: number }>();

  /** 不在内存发布前异步排队。最多追加 128 批或 512 KiB 后用原子替换回收旧日志。 */
  write(target: string, image: Image, delta?: readonly TimelineItem[]): void {
    const { sessionId, epoch, headSeq, baseSeq, evicted } = image;
    const tail = this.tails.get(target);
    if (tail && delta?.length && tail.count < 128 && delta.length <= image.items.length) {
      const batch = Buffer.from(`${JSON.stringify({ epoch, headSeq, baseSeq, items: delta })}\n`);
      if (tail.bytes + batch.length <= 512 * 1024) {
        const fd = fs.openSync(target, 'r+');
        try {
          if (fs.fstatSync(fd).size !== tail.size) throw new Error('TIMELINE_FILE_CHANGED');
          try {
            if (fs.writeSync(fd, batch, 0, batch.length, tail.size) !== batch.length)
              throw new Error('TIMELINE_PARTIAL_WRITE');
          } catch (error) {
            fs.ftruncateSync(fd, tail.size);
            throw error;
          }
          tail.size += batch.length;
          tail.bytes += batch.length;
          tail.count++;
        } finally {
          fs.closeSync(fd);
        }
        return;
      }
    }
    const tmp = `${target}.${randomBytes(8).toString('hex')}.tmp`;
    const checkpoint = Buffer.from(
      `${JSON.stringify({
        version: 2,
        sessionId,
        epoch,
        headSeq,
        baseSeq,
        evicted,
        items: image.items,
      })}\n`,
    );
    try {
      fs.writeFileSync(tmp, checkpoint, { mode: 0o600, flag: 'wx' });
      fs.renameSync(tmp, target);
    } catch (error) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        /* 保留原始存储故障 */
      }
      throw error;
    }
    this.tails.set(target, { size: checkpoint.length, bytes: 0, count: 0 });
  }

  /** 兼容旧版单行 JSON。发现残尾时按字节截断，不能让半个多字节字符改变下一次追加位置。 */
  read(target: string): Image {
    const raw = fs.readFileSync(target);
    const end = raw.lastIndexOf(10);
    const lines = raw
      .subarray(0, end < 0 ? raw.length : end)
      .toString('utf8')
      .split('\n');
    const first = lines[0]!;
    const image = JSON.parse(first) as Image & { version: number };
    if (
      (image.version !== 1 && image.version !== 2) ||
      typeof image.sessionId !== 'string' ||
      !Number.isSafeInteger(image.epoch) ||
      !Number.isSafeInteger(image.headSeq) ||
      !Array.isArray(image.items)
    )
      throw new Error('INVALID_CHECKPOINT');
    image.baseSeq ??= 0;
    if (image.version === 1) return image;
    if (end < 0 || image.items.length !== image.headSeq - image.baseSeq)
      throw new Error('INVALID_CHECKPOINT');
    for (const line of lines.slice(1)) {
      const batch = JSON.parse(line) as Image;
      if (
        batch.epoch !== image.epoch ||
        !Array.isArray(batch.items) ||
        !Number.isSafeInteger(batch.baseSeq) ||
        batch.baseSeq < image.baseSeq ||
        batch.baseSeq > image.headSeq ||
        batch.headSeq !== image.headSeq + batch.items.length ||
        batch.items.some(
          (row, i) =>
            row.seq !== image.headSeq + i + 1 ||
            row.epoch !== image.epoch ||
            row.sessionId !== image.sessionId,
        )
      )
        throw new Error('INVALID_TIMELINE_BATCH');
      image.items.splice(0, batch.baseSeq - image.baseSeq);
      image.items.push(...batch.items);
      image.baseSeq = batch.baseSeq;
      image.headSeq = batch.headSeq;
    }
    const size = end + 1;
    if (size !== raw.length) fs.truncateSync(target, size);
    this.tails.set(target, {
      size,
      bytes: end - Buffer.byteLength(first),
      count: lines.length - 1,
    });
    return image;
  }
}
