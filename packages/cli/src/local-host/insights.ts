import os from 'node:os';
import path from 'node:path';
import {
  BUILTIN_PROFILES,
  type HostObservabilityHub,
  InsightsService,
  loadSettings,
} from '@kiturone/kapibala-host/internal';

/**
 * 构造 CLI local-host 的洞察服务，并把内置/用户档位计价注入进去。
 *
 * 前置约束：只读取 `homeDir` 下的设置与会话目录；调用方负责传入共享 observability，
 * 保证 `host.insights` 事件与其余宿主事件同一日志域。
 */
export function createHostInsightsService(input: {
  readonly homeDir?: string;
  readonly observability: HostObservabilityHub;
}): InsightsService {
  const home = input.homeDir ?? os.homedir();
  const { settings } = loadSettings({ homeDir: home });
  const pricing = new Map(
    [...BUILTIN_PROFILES, ...settings.profiles]
      .filter((profile) => profile.pricing)
      .map((profile) => [profile.id, profile.pricing!]),
  );
  return new InsightsService({
    homeDirectory: home,
    sessionsDirectory: path.join(home, '.kapibala', 'sessions'),
    resolvePricing: (modelId) => pricing.get(modelId),
    eventLogger: input.observability.forDomain('host.insights'),
  });
}
