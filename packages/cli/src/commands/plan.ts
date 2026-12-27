import { resolveCommandOutput } from '../command-output.js';
import type { CommandDefinition } from './catalog.js';
import type { CommandHandler } from './dispatcher.js';
/** 修改只读轴独立于规则编辑，未知参数必须在执行前拒绝。 */
export const PLAN_COMMAND_DEFINITION: CommandDefinition = {
  name: 'plan',
  interactionLevel: 'none',
  group: 'permissions',
  usage: '/plan [on|off]',
  description: '切换本会话的只读规划模式',
  mutates: () => true,
  validate: (args) =>
    args.length > 1 || (args.length === 1 && !['on', 'off'].includes(args[0]!))
      ? '只允许 on 或 off'
      : undefined,
};
/** 退出后由会话恢复进入前的档位，写入失败不向用户宣告成功。 */
export const planCommand: CommandHandler = async (args, ctx) => {
  const active = ctx.session.getPermissionMode() === 'plan' || ctx.session.getMode() === 'Plan';
  const enable = args[0] ? args[0] === 'on' : !active;
  await ctx.session.setPermissionMode(enable ? 'plan' : 'default');
  resolveCommandOutput(ctx).log(enable ? '已开启只读规划模式' : '已退出只读规划模式');
};
