import { resolveApiKeyDetailed, v0115HostApi } from '@kiturone/kapibala-host/internal';
import { resolveCommandOutput } from '../command-output.js';
import type { CommandHandler } from './dispatcher.js';

const { queryProviderBalance } = v0115HostApi;

/**
 * `/balance [--refresh]`：查询当前活跃模型所属厂商的剩余账户余额（支持 DeepSeek / Moonshot / OpenRouter）。
 */
export const balanceCommand: CommandHandler = async (args, ctx) => {
  const out = resolveCommandOutput(ctx);
  const forceRefresh = args.includes('--refresh');
  const activeModelId = ctx.session.getStats().activeModel || ctx.settings.defaultModel;
  const profile =
    ctx.settings.profiles.find((p) => p.id === activeModelId) ??
    ctx.settings.profiles.find((p) => p.id === ctx.settings.defaultModel);

  if (!profile) {
    out.error('当前未找到活跃模型配置，无法查询余额。');
    return;
  }

  const keyInfo = resolveApiKeyDetailed(profile, ctx.settings);
  const result = await queryProviderBalance(profile, keyInfo?.key, { forceRefresh });

  if (!result.supported) {
    out.log(result.message ?? `厂商 ${result.providerFamily} 暂不支持自动余额查询。`);
    return;
  }
  if (result.message) {
    out.error(result.message);
    return;
  }
  const currency = result.currency ?? 'USD';
  const available = result.availableBalance?.toFixed(4) ?? '0.0000';
  out.log(
    `[余额 · ${result.providerFamily}] 可用余额: ${currency} ${available}${result.cached ? '（缓存）' : ''}`,
  );
};
