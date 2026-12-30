import type { PermissionRule, SessionHeader, Tool } from '@kiturone/kapibala';
import type { BotBudget } from './budget.js';

/** 仅由宿主领取租约后装配，不接受客户端提供的身份或工具。 */
export interface BotSessionBinding {
  meta: NonNullable<SessionHeader['botMeta']>;
  omitProject: boolean;
  instructions: string;
  mode: 'Approval' | 'Auto';
  rules: PermissionRule[];
  guard: BotBudget['guard'];
  authorize(): void;
  tools(sessionId: string): Tool[];
}
