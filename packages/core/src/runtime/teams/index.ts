import { globTool, grepTool, readFileTool } from '../../capabilities/tools/builtin/fs.js';
import type { Tool } from '../../capabilities/tools/index.js';

/** 团队成员保留标识：禁止用作 memberKey 或 handle，避免与系统控制语义冲突。 */
export const TEAM_RESERVED_KEYS = Object.freeze([
  'all',
  'user',
  'owner',
  'lead',
  'coordinator',
  'monitor',
  'system',
] as const);

const MEMBER_KEY_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const RESERVED_SET = new Set<string>(TEAM_RESERVED_KEYS);

/** 群聊护栏默认与硬上限配置。 */
export const TEAM_CHAT_LIMITS = Object.freeze({
  defaultMaxHandoffDepth: 3,
  maxHandoffDepth: 5,
  defaultHardLoopCap: 12,
  maxHardLoopCap: 20,
  defaultMaxTriageResponders: 2,
  maxTriageResponders: 3,
  maxExplicitMentions: 3,
  maxAllMembers: 6,
  maxAutoWakesPerMemberPerRoot: 2,
  triageTimeoutMs: 8_000,
  maxContextBytes: 64 * 1024,
  maxTriageSummaryBytes: 12 * 1024,
  maxSnapshotBytes: 32 * 1024,
} as const);

/** 校验团队成员稳定键（小写字母开头，最长 32 字符，排除保留字）。 */
export function isValidTeamMemberKey(value: string): boolean {
  return typeof value === 'string' && MEMBER_KEY_RE.test(value) && !RESERVED_SET.has(value);
}

/** 校验团队成员 @ 别名（规则同 memberKey，团队内大小写不敏感唯一）。 */
export function isValidTeamHandle(value: string): boolean {
  if (typeof value !== 'string') return false;
  const normalized = value.toLowerCase();
  return MEMBER_KEY_RE.test(normalized) && !RESERVED_SET.has(normalized);
}

/** 轻量成员描述符（纯规则输入，不依赖 Host 存储）。 */
export interface TeamRuleMember {
  readonly memberKey: string;
  readonly handle: string;
  readonly kind: 'bot' | 'agent';
  readonly active: boolean;
}

/** 校验团队成员列表：memberKey 唯一、不与墓碑冲突、handle 唯一、Lead 为活跃固定 Bot。 */
export function validateTeamRoster(options: {
  readonly leadMemberKey: string;
  readonly members: readonly TeamRuleMember[];
  readonly retiredMemberKeys?: readonly string[];
}): { readonly ok: true } | { readonly ok: false; readonly code: string } {
  const { leadMemberKey, members, retiredMemberKeys = [] } = options;
  if (members.length === 0) return { ok: false, code: 'TEAM_EMPTY_ROSTER' };
  const retired = new Set(retiredMemberKeys);
  const keys = new Set<string>();
  const handles = new Set<string>();
  const addressed = new Map<string, string>();
  let leadFound = false;

  for (const m of members) {
    if (!isValidTeamMemberKey(m.memberKey)) return { ok: false, code: 'TEAM_INVALID_MEMBER_KEY' };
    if (retired.has(m.memberKey)) return { ok: false, code: 'TEAM_RETIRED_MEMBER_KEY' };
    if (keys.has(m.memberKey)) return { ok: false, code: 'TEAM_DUPLICATE_MEMBER_KEY' };
    keys.add(m.memberKey);

    if (!isValidTeamHandle(m.handle)) return { ok: false, code: 'TEAM_INVALID_HANDLE' };
    const lower = m.handle.toLowerCase();
    if (handles.has(lower)) return { ok: false, code: 'TEAM_DUPLICATE_HANDLE' };
    handles.add(lower);

    // 禁止不同成员的 memberKey 与 handle 交叉占用同一寻址标识
    const keyOwner = addressed.get(m.memberKey);
    if (keyOwner && keyOwner !== m.memberKey) return { ok: false, code: 'TEAM_DUPLICATE_HANDLE' };
    addressed.set(m.memberKey, m.memberKey);
    const handleOwner = addressed.get(lower);
    if (handleOwner && handleOwner !== m.memberKey) {
      return { ok: false, code: 'TEAM_DUPLICATE_HANDLE' };
    }
    addressed.set(lower, m.memberKey);

    if (m.memberKey === leadMemberKey) {
      if (m.kind !== 'bot' || !m.active) return { ok: false, code: 'TEAM_INVALID_LEAD' };
      leadFound = true;
    }
  }
  if (!leadFound) return { ok: false, code: 'TEAM_LEAD_MISSING' };
  return { ok: true };
}

/**
 * 从群聊 Markdown 正文中提取非代码块、非行内代码、非引用块内的 `@token`。
 * 保留出现顺序并去重（大小写归一化为小写）。
 */
export function extractChatMentions(body: string): readonly string[] {
  const lines = body.split(/\r?\n/u);
  const tokens: string[] = [];
  const seen = new Set<string>();
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;

  for (const line of lines) {
    const trimmed = line.trimStart();
    // 跳过 Markdown 引用块行
    if (!fenceChar && trimmed.startsWith('>')) continue;

    // 围栏代码块状态切换
    const fenceMatch = /^(`{3,}|~{3,})/u.exec(trimmed);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const ch = marker[0] as '`' | '~';
      if (!fenceChar) {
        fenceChar = ch;
        fenceLen = marker.length;
      } else if (fenceChar === ch && marker.length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    if (fenceChar) continue;

    // 剥离任意长度成对反引号行内代码后再扫描 @token，使用与成员字符集一致的结束边界
    const stripped = line.replace(/(`+)[\s\S]*?\1/gu, ' ');
    const mentionRe =
      /(?:^|[\s([{\u3000，。；：！？])@([a-zA-Z][a-zA-Z0-9_-]{0,31})(?![a-zA-Z0-9_-])/gu;
    for (const match of stripped.matchAll(mentionRe)) {
      const token = match[1]!.toLowerCase();
      if (!seen.has(token)) {
        seen.add(token);
        tokens.push(token);
      }
    }
  }
  return tokens;
}

/** 显式 @ 解析结果。 */
export type ResolvedMentionResult =
  | {
      readonly ok: true;
      readonly isAll: boolean;
      readonly memberKeys: readonly string[];
    }
  | {
      readonly ok: false;
      readonly code:
        | 'TEAM_MENTION_UNKNOWN'
        | 'TEAM_MENTION_INACTIVE'
        | 'TEAM_MENTION_TOO_MANY'
        | 'TEAM_MENTION_ALL_FORBIDDEN'
        | 'TEAM_MENTION_ALL_TOO_MANY';
      readonly invalidTokens?: readonly string[];
    };

/**
 * 统一解析并校验显式提及（合并结构化提及与正文提及）。
 * 规则：无效或失活提及明确报错，禁止静默回退给 Lead；`@all` 仅允许用户使用且活跃 Bot <= 6。
 */
export function resolveExplicitMentions(options: {
  readonly senderKind: 'human' | 'bot';
  readonly senderMemberKey?: string;
  readonly body: string;
  readonly structuredMemberKeys?: readonly string[];
  readonly members: readonly TeamRuleMember[];
}): ResolvedMentionResult {
  const { senderKind, senderMemberKey, body, structuredMemberKeys = [], members } = options;
  const bodyTokens = extractChatMentions(body);
  const byKey = new Map(members.map((m) => [m.memberKey, m]));
  const byHandle = new Map(members.map((m) => [m.handle.toLowerCase(), m]));

  // 检查是否包含 @all
  const hasAll = bodyTokens.includes('all');
  if (hasAll) {
    if (senderKind === 'bot') {
      // Bot 回复中的 @all 一律忽略，不报错也不展开
    } else {
      const activeBots = members.filter((m) => m.kind === 'bot' && m.active);
      if (activeBots.length > TEAM_CHAT_LIMITS.maxAllMembers) {
        return { ok: false, code: 'TEAM_MENTION_ALL_TOO_MANY' };
      }
      if (activeBots.length === 0) {
        return { ok: false, code: 'TEAM_MENTION_INACTIVE' };
      }
      return { ok: true, isAll: true, memberKeys: activeBots.map((m) => m.memberKey) };
    }
  }

  const orderedKeys: string[] = [];
  const seen = new Set<string>();
  const unknown: string[] = [];
  const inactive: string[] = [];

  const addMember = (member: TeamRuleMember | undefined, raw: string) => {
    if (!member) {
      unknown.push(raw);
      return;
    }
    if (senderKind === 'bot' && member.memberKey === senderMemberKey) return;
    if (!member.active) {
      inactive.push(raw);
      return;
    }
    if (!seen.has(member.memberKey)) {
      seen.add(member.memberKey);
      orderedKeys.push(member.memberKey);
    }
  };

  for (const key of structuredMemberKeys) {
    if (key === 'all') continue;
    addMember(byKey.get(key) ?? byHandle.get(key.toLowerCase()), key);
  }
  for (const token of bodyTokens) {
    if (token === 'all') continue;
    addMember(byHandle.get(token) ?? byKey.get(token), token);
  }

  if (senderKind === 'human') {
    if (unknown.length > 0) {
      return { ok: false, code: 'TEAM_MENTION_UNKNOWN', invalidTokens: unknown };
    }
    if (inactive.length > 0) {
      return { ok: false, code: 'TEAM_MENTION_INACTIVE', invalidTokens: inactive };
    }
    if (orderedKeys.length > TEAM_CHAT_LIMITS.maxExplicitMentions) {
      return { ok: false, code: 'TEAM_MENTION_TOO_MANY' };
    }
  }
  return { ok: true, isAll: false, memberKeys: orderedKeys };
}

/** 单条回合轻量视图，用于并发名额预留、接力去重与连续水位计算。 */
export interface TeamTurnLedgerItem {
  readonly turnId: string;
  readonly rootRequestId: string;
  readonly rootSequence: number;
  readonly sourceMessageId: string;
  readonly memberKey: string;
  readonly status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';
}

/** 计算指定根请求已占用的硬上限名额（已完成 + 在途/排队；仅已取消且未落盘不计入）。 */
export function countReservedLoopSlots(
  turns: readonly TeamTurnLedgerItem[],
  rootRequestId: string,
): number {
  let count = 0;
  for (const t of turns) {
    if (t.rootRequestId !== rootRequestId) continue;
    if (t.status !== 'cancelled') count++;
  }
  return count;
}

/**
 * 规划 Bot 回复完成后的 `@` 接力唤醒集合（确定性纯函数）。
 * 强制校验：Stop 水位、maxHandoffDepth、hardLoopCap 名额预留、单成员同根防乒乓上限。
 */
export function planHandoffMentions(options: {
  readonly rootRequestId: string;
  readonly rootSequence: number;
  readonly stoppedThroughSequence: number;
  readonly sourceMessageId: string;
  readonly senderMemberKey: string;
  readonly currentDepth: number;
  readonly maxHandoffDepth: number;
  readonly hardLoopCap: number;
  readonly body: string;
  readonly members: readonly TeamRuleMember[];
  readonly existingTurns: readonly TeamTurnLedgerItem[];
}): {
  readonly targets: readonly string[];
  readonly stopReason?: 'STOPPED' | 'DEPTH_LIMIT' | 'LOOP_CAP' | 'NO_TARGETS';
} {
  const {
    rootRequestId,
    rootSequence,
    stoppedThroughSequence,
    sourceMessageId,
    senderMemberKey,
    currentDepth,
    maxHandoffDepth,
    hardLoopCap,
    body,
    members,
    existingTurns,
  } = options;

  if (stoppedThroughSequence >= rootSequence) {
    return { targets: [], stopReason: 'STOPPED' };
  }
  const effectiveDepthCap = Math.min(maxHandoffDepth, TEAM_CHAT_LIMITS.maxHandoffDepth);
  if (currentDepth + 1 > effectiveDepthCap) {
    return { targets: [], stopReason: 'DEPTH_LIMIT' };
  }
  const effectiveLoopCap = Math.min(hardLoopCap, TEAM_CHAT_LIMITS.maxHardLoopCap);
  const usedSlots = countReservedLoopSlots(existingTurns, rootRequestId);
  if (usedSlots >= effectiveLoopCap) {
    return { targets: [], stopReason: 'LOOP_CAP' };
  }

  const resolved = resolveExplicitMentions({
    senderKind: 'bot',
    senderMemberKey,
    body,
    members,
  });
  if (!resolved.ok || resolved.memberKeys.length === 0) {
    return { targets: [], stopReason: 'NO_TARGETS' };
  }

  const remaining = effectiveLoopCap - usedSlots;
  const targets: string[] = [];
  for (const key of resolved.memberKeys) {
    if (targets.length >= remaining) break;
    // 同来源消息下不重复唤醒
    const dupSource = existingTurns.some(
      (t) =>
        t.rootRequestId === rootRequestId &&
        t.sourceMessageId === sourceMessageId &&
        t.memberKey === key,
    );
    if (dupSource) continue;
    // 同成员在同一根请求下最多自动唤醒 2 次（防 A<->B 乒乓）
    const memberCount = existingTurns.filter(
      (t) => t.rootRequestId === rootRequestId && t.memberKey === key && t.status !== 'cancelled',
    ).length;
    if (memberCount >= TEAM_CHAT_LIMITS.maxAutoWakesPerMemberPerRoot) continue;
    targets.push(key);
  }
  return targets.length > 0 ? { targets } : { targets: [], stopReason: 'NO_TARGETS' };
}

/**
 * 计算成员在房间内的连续已结清消息水位（`memberContiguousSeenSeq`）。
 * 若存在更早的 `queued` / `running` / `interrupted` 空洞，水位停留在空洞之前，防止跳过未完成请求。
 */
export function computeContiguousSeenSeq(
  turns: readonly TeamTurnLedgerItem[],
  memberKey: string,
  currentWatermark: number,
): number {
  const grouped = new Map<number, TeamTurnLedgerItem[]>();
  for (const t of turns) {
    if (t.memberKey !== memberKey) continue;
    const list = grouped.get(t.rootSequence);
    if (list) list.push(t);
    else grouped.set(t.rootSequence, [t]);
  }
  const seqs = [...grouped.keys()].sort((a, b) => a - b);
  let watermark =
    Number.isSafeInteger(currentWatermark) && currentWatermark >= 0 ? currentWatermark : 0;
  for (const seq of seqs) {
    if (seq <= watermark) continue;
    const allTerminal = grouped
      .get(seq)!
      .every((t) => t.status === 'succeeded' || t.status === 'failed' || t.status === 'cancelled');
    if (allTerminal) watermark = seq;
    else break;
  }
  return watermark;
}

/**
 * 群聊专用只读围栏：严格按受信任工具对象引用身份放行。
 * 默认内置仅允许 `readFileTool` / `globTool` / `grepTool`，宿主可显式传入受控包装后的
 * 只读 `lsp_query(status)` / 只读 Git 查询 / `team_propose_memory` / `team_suggest_handoff` 实例。
 */
export class TeamChatReadOnlyGuard {
  private readonly allowed: Set<unknown>;

  constructor(extraTrustedTools: readonly Tool[] = []) {
    this.allowed = new Set<unknown>([readFileTool, globTool, grepTool, ...extraTrustedTools]);
  }

  /** 工具可见性与最终执行共用同一对象身份判定，未登记实现一律拒绝。 */
  allows(tool: Tool): boolean {
    return this.allowed.has(tool);
  }
}
