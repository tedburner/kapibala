import type { BotTransaction } from './store.js';
import type { BotProfile } from './types.js';

/** 只允许宿主生成的标识进入存储，禁止通过读接口探测其他文件。 */
export function loadBot(tx: BotTransaction, id: string): BotProfile {
  if (!/^bot_[a-f0-9-]{36}$/.test(id)) throw Error('BOT_NOT_FOUND');
  const data = tx.read(`${id}/profile.json`);
  if (!data) throw Error('BOT_NOT_FOUND');
  const profile = JSON.parse(data);
  if (
    profile.schemaVersion !== 1 ||
    profile.botId !== id ||
    !['active', 'paused', 'archived'].includes(profile.status) ||
    !Number.isSafeInteger(profile.profileRevision) ||
    !Array.isArray(profile.allowedProjectKeys) ||
    !['Plan', 'Auto', 'Approval'].includes(profile.maxMode)
  )
    throw Error('BOT_PROFILE_INVALID');
  return profile;
}
