import { createHash } from 'node:crypto';
import type { CronSchedule } from './types.js';

interface ParsedCronFields {
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly daysOfMonth: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly daysOfWeek: ReadonlySet<number>;
  /** 日字段是否显式受限（首字符不是星号），用于标准 cron 的「日与周任一匹配」语义。 */
  readonly daysOfMonthRestricted: boolean;
  /** 周字段是否显式受限（首字符不是星号）。 */
  readonly daysOfWeekRestricted: boolean;
}

function parseField(raw: string, min: number, max: number): Set<number> {
  const out = new Set<number>();
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) throw new Error(`Invalid cron field: ${raw}`);
    const [rangePart, stepPart] = trimmed.split('/');
    const step = stepPart !== undefined ? Number(stepPart) : 1;
    if (!Number.isInteger(step) || step < 1) throw new Error(`Invalid cron step: ${trimmed}`);
    let start = min;
    let end = max;
    if (rangePart !== '*') {
      if (rangePart!.includes('-')) {
        const [a, b] = rangePart!.split('-').map(Number);
        if (!Number.isInteger(a) || !Number.isInteger(b) || a! < min || b! > max || a! > b!) {
          throw new Error(`Invalid cron range: ${trimmed}`);
        }
        start = a!;
        end = b!;
      } else {
        const val = Number(rangePart);
        if (!Number.isInteger(val) || val < min || val > max) {
          throw new Error(`Invalid cron value: ${trimmed}`);
        }
        start = val;
        end = stepPart !== undefined ? max : val;
      }
    }
    for (let v = start; v <= end; v += step) {
      out.add(v);
    }
  }
  return out;
}

/** 零依赖解析标准 5 段 Cron 表达式（分 时 日 月 周）。 */
export function parseCronExpression(expression: string): ParsedCronFields {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(`Cron expression must have 5 fields, got: ${expression}`);
  }
  const dow = parseField(parts[4]!, 0, 7);
  if (dow.has(7)) {
    dow.delete(7);
    dow.add(0);
  }
  // Vixie cron 以首字符是否为星号判定「未受限」；星号加步长的写法同样视为未受限。
  const isRestricted = (raw: string): boolean => !raw.trim().startsWith('*');
  return {
    minutes: parseField(parts[0]!, 0, 59),
    hours: parseField(parts[1]!, 0, 23),
    daysOfMonth: parseField(parts[2]!, 1, 31),
    months: parseField(parts[3]!, 1, 12),
    daysOfWeek: dow,
    daysOfMonthRestricted: isRestricted(parts[2]!),
    daysOfWeekRestricted: isRestricted(parts[4]!),
  };
}

/** 计算 0–30s 的确定性抖动（按 taskId 哈希，防同秒并发风暴）。 */
export function computeDeterministicJitterMs(taskId: string): number {
  const digest = createHash('sha256').update(taskId).digest();
  return (digest[0]! % 31) * 1000;
}

function getLocalParts(
  timestampMs: number,
  timeZone?: string,
): { minute: number; hour: number; day: number; month: number; weekday: number } {
  const d = new Date(timestampMs);
  if (!timeZone) {
    return {
      minute: d.getMinutes(),
      hour: d.getHours(),
      day: d.getDate(),
      month: d.getMonth() + 1,
      weekday: d.getDay(),
    };
  }
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    minute: 'numeric',
    hour: 'numeric',
    hourCycle: 'h23',
    day: 'numeric',
    month: 'numeric',
    weekday: 'short',
  });
  const map: Record<string, string> = {};
  for (const part of fmt.formatToParts(d)) {
    if (part.type !== 'literal') map[part.type] = part.value;
  }
  const wdMap: Record<string, number> = {
    Sun: 0,
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
  };
  return {
    minute: Number(map.minute ?? 0),
    hour: Number(map.hour ?? 0) % 24,
    day: Number(map.day ?? 1),
    month: Number(map.month ?? 1),
    weekday: wdMap[map.weekday ?? 'Sun'] ?? 0,
  };
}

/**
 * 计算大于 `afterMs` 的下一个未来触发时间戳（ms）。
 *
 * 不变量：
 * - 严格返回 `> afterMs` 的未来时刻，休眠错过直接跳到下一个未来点，绝不堆积补跑；
 * - DST 跳变日不存在的本地时刻自动跳过，重复时刻仅命中首次。
 */
export function computeNextRunAt(
  schedule: CronSchedule,
  afterMs: number,
  options: { readonly taskId?: string; readonly timezone?: string } = {},
): number | undefined {
  if (schedule.kind === 'manual') return undefined;
  if (schedule.kind === 'once') {
    return schedule.runAt > afterMs ? schedule.runAt : undefined;
  }
  const jitter = options.taskId ? computeDeterministicJitterMs(options.taskId) : 0;
  const startMinute = Math.floor(afterMs / 60_000) * 60_000 + 60_000;
  const maxSteps = 366 * 24 * 60;
  const parsed = schedule.kind === 'cron' ? parseCronExpression(schedule.expression) : undefined;
  let lastMatchedWallKey: string | undefined;

  for (let i = 0; i < maxSteps; i++) {
    const ts = startMinute + i * 60_000;
    const p = getLocalParts(ts, options.timezone);
    const wallKey = `${p.month}-${p.day}-${p.hour}-${p.minute}`;
    // DST 秋季回拨产生重复本地时刻时仅触发一次。
    if (wallKey === lastMatchedWallKey) continue;

    let hit = false;
    if (schedule.kind === 'hourly') {
      hit = p.minute === schedule.minuteOffset;
    } else if (schedule.kind === 'daily') {
      hit = p.hour === schedule.hour && p.minute === schedule.minute;
    } else if (schedule.kind === 'weekly') {
      hit =
        schedule.weekdays.includes(p.weekday) &&
        p.hour === schedule.hour &&
        p.minute === schedule.minute;
    } else if (parsed) {
      // 标准 cron：日与周同时受限时任一匹配即触发，否则两者都需匹配（未受限字段恒真）。
      const dayHit =
        parsed.daysOfMonthRestricted && parsed.daysOfWeekRestricted
          ? parsed.daysOfMonth.has(p.day) || parsed.daysOfWeek.has(p.weekday)
          : parsed.daysOfMonth.has(p.day) && parsed.daysOfWeek.has(p.weekday);
      hit =
        parsed.minutes.has(p.minute) &&
        parsed.hours.has(p.hour) &&
        parsed.months.has(p.month) &&
        dayHit;
    }
    if (hit) {
      lastMatchedWallKey = wallKey;
      const withJitter = ts + jitter;
      if (withJitter > afterMs) return withJitter;
    }
  }
  return undefined;
}
