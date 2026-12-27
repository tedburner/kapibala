import type { SessionMode } from '@kiturone/kapibala';
import { resolveCommandOutput } from '../command-output.js';
import type { CommandHandler } from './dispatcher.js';

const MODES: Record<string, SessionMode> = {
  approval: 'Approval',
  plan: 'Plan',
  auto: 'Auto',
  'full-access': 'FullAccess',
};

/**
 * 查看或切换权限模式。FullAccess 属高危：必须在交互终端显式确认后才切换，
 * 未提供 confirm 回调（非交互宿主）时直接拒绝，不静默放行。
 */
export const modeCommand: CommandHandler = async (args, ctx) => {
  const requested = args[0]?.toLowerCase();
  if (!requested) {
    resolveCommandOutput(ctx).log(
      `当前权限模式: ${ctx.session.getPermissionMode?.() === 'plan' ? 'Plan' : ctx.session.getMode()}`,
    );
    resolveCommandOutput(ctx).log('可选: approval | plan | auto | full-access');
    return;
  }
  const mode = MODES[requested];
  if (!mode) throw new Error(`未知权限模式: ${requested}`);
  if (mode === 'FullAccess') {
    if (!ctx.confirm) throw new Error('FullAccess 需要交互终端显式确认');
    const confirmed =
      (await ctx.confirm?.('FullAccess 将默认批准已注册且已声明能力的工具调用。')) ?? false;
    if (!confirmed) {
      resolveCommandOutput(ctx).log('已取消切换 FullAccess。');
      return;
    }
  }
  if (mode === 'Plan') await ctx.session.setPermissionMode('plan');
  else {
    ctx.session.switchMode(mode);
    if (ctx.session.getPermissionMode?.() === 'plan')
      await ctx.session.setPermissionMode('default');
  }
  resolveCommandOutput(ctx).log(`当前权限模式: ${mode}`);
};
