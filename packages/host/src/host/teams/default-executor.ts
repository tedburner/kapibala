import type { ModelProfile, ModelProvider } from '@kiturone/kapibala';
import { createModelBinding } from '../model-bindings.js';
import { loadSettings } from '../settings.js';
import type { TeamChatMemberExecutor, TeamTriageRouter } from './chat.js';
import type { ExternalBudgetLayer, JointBudgetCoordinator } from './joint-budget.js';

export interface TeamModelExecutorOptions {
  readonly provider: ModelProvider;
  readonly model: ModelProfile;
  readonly budget: JointBudgetCoordinator;
  readonly layers?: (memberKey: string) => readonly ExternalBudgetLayer[];
  readonly maxOutputTokens?: number;
}

/**
 * 正式群聊只读成员执行器工厂：
 * - 所有物理请求强制经 `JointBudgetCoordinator.wrapProvider` 统一预留与结算；
 * - 零写工具（`tools: []`）并注入只读讨论边界提示，写代码必须由人工通过 Swarm / Boards 显式发起。
 */
export function createTeamChatModelExecutor(
  options: TeamModelExecutorOptions,
): TeamChatMemberExecutor {
  const { provider, model, budget, layers, maxOutputTokens = 1024 } = options;
  return async ({ team, thread, member, contextMessages, signal }) => {
    const wrapped = budget.wrapProvider({
      teamId: team.teamId,
      model,
      provider,
      layers: layers?.(member.memberKey),
    });
    const system = [
      `你是固定团队「${team.name}」的成员 ${member.roleTitle || member.handle}（@${member.handle}）。`,
      `当前群聊主题：${thread.title}。`,
      '本群聊处于只读讨论边界：不得宣称已修改代码或文件；如需改动代码请明确建议交由 Swarm 或看板卡片执行。',
    ].join('\n');
    const history = contextMessages.map((m) => `[${m.senderName}] ${m.body}`).join('\n');
    const stream = wrapped.create({
      systemPrompt: system,
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: history || '请结合当前团队目标给出建议。' }],
        },
      ],
      tools: [],
      maxTokens: maxOutputTokens,
      signal,
    });
    const chunks: string[] = [];
    for await (const event of stream) {
      if (signal.aborted) throw Error('STOPPED_BY_USER');
      if (event.type === 'text_delta') chunks.push(event.text);
    }
    return { body: chunks.join('').trim() || '（无输出）' };
  };
}

/**
 * 正式 Mode B Triage 轻量路由器工厂：
 * - 强制走 `JointBudgetCoordinator.wrapProvider` 扣减 Team 预算；
 * - 仅返回合法活跃成员的 `memberKey` 数组，解析失败时由调用方安全降级至 Mode A Lead。
 */
export function createTeamTriageModelRouter(options: TeamModelExecutorOptions): TeamTriageRouter {
  const { provider, model, budget } = options;
  return async ({ team, recentSummary, userPrompt, activeMembers, signal }) => {
    const wrapped = budget.wrapProvider({ teamId: team.teamId, model, provider });
    const roster = activeMembers
      .map((m) => `- ${m.memberKey} (@${m.handle}): ${m.roleTitle || m.handle}`)
      .join('\n');
    const prompt = [
      `团队成员：\n${roster}`,
      recentSummary ? `最近群聊：\n${recentSummary}` : '',
      `最新用户消息：\n${userPrompt}`,
      '请返回 JSON 数组，仅包含最适合回复的 memberKey（最多 3 个），如 ["lead","qa"]。',
    ]
      .filter(Boolean)
      .join('\n\n');
    const stream = wrapped.create({
      systemPrompt: '你是团队群聊路由器，只输出严格 JSON 字符串数组。',
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      tools: [],
      maxTokens: 256,
      signal,
    });
    const chunks: string[] = [];
    for await (const event of stream) {
      if (signal.aborted) throw Error('TRIAGE_TIMEOUT');
      if (event.type === 'text_delta') chunks.push(event.text);
    }
    const raw = chunks.join('').trim();
    const match = raw.match(/\[[\s\S]*\]/);
    if (!match) return [];
    const parsed: unknown = JSON.parse(match[0]);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((k): k is string => typeof k === 'string')
      .map((memberKey) => ({ memberKey }));
  };
}

/**
 * 生产入口默认群聊执行器与 Triage 路由器工厂（供 DesktopHost 与 CLI 统一装配）：
 * 每次调用实时读取当前生效设置与默认模型绑定，经 JointBudgetCoordinator 扣费；未配置可用模型或凭据时明确抛出 TEAM_EXECUTOR_UNAVAILABLE。
 */
export function createDefaultTeamRuntimeExecutors(options: {
  readonly homeDirectory: string;
  readonly getBudget: () => JointBudgetCoordinator;
}): { readonly executeMember: TeamChatMemberExecutor; readonly routeTriage: TeamTriageRouter } {
  const resolveBinding = (preferredProfileId?: string) => {
    const loaded = loadSettings({
      cwd: process.cwd(),
      homeDir: options.homeDirectory,
      includeProject: false,
    });
    const profiles = loaded.settings.profiles.filter((p) => p.disabled !== true);
    const chosen =
      (preferredProfileId ? profiles.find((p) => p.id === preferredProfileId) : undefined) ??
      profiles.find((p) => p.id === loaded.settings.defaultModel) ??
      profiles[0];
    if (!chosen) throw Error('TEAM_EXECUTOR_UNAVAILABLE');
    try {
      return createModelBinding(chosen, loaded.settings, { homeDir: options.homeDirectory });
    } catch {
      throw Error('TEAM_EXECUTOR_UNAVAILABLE');
    }
  };
  return {
    executeMember: async (input) => {
      const preferred = input.member.kind === 'agent' ? input.member.modelProfileId : undefined;
      const binding = resolveBinding(preferred);
      return createTeamChatModelExecutor({
        provider: binding.provider,
        model: binding.profile,
        budget: options.getBudget(),
      })(input);
    },
    routeTriage: async (input) => {
      const binding = resolveBinding(input.team.triageModelProfileId);
      return createTeamTriageModelRouter({
        provider: binding.provider,
        model: binding.profile,
        budget: options.getBudget(),
      })(input);
    },
  };
}
