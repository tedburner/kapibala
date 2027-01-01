import fs from 'node:fs';
import path from 'node:path';
import type { SessionHeader } from './session-store.js';

/** Bot 会话桶独立于旧版可发现的目录，逐级验证物理路径，拒绝链接或伪造 ID。 */
export function sessionRoot(home: string, botId?: string) {
  if (botId === undefined) return path.join(home, '.kapibala', 'sessions');
  if (!/^bot_[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(botId))
    throw Error('BOT_SESSION_MISMATCH');
  let root = fs.realpathSync.native(home);
  for (const part of ['.kapibala', 'bots', botId, 'sessions']) {
    root = path.join(root, part);
    if (!fs.existsSync(root)) fs.mkdirSync(root, { mode: 0o700 });
    if (fs.lstatSync(root).isSymbolicLink() || fs.realpathSync.native(root) !== root)
      throw Error('BOT_SESSION_MISMATCH');
  }
  return root;
}

/** 缓存不能赋予身份，打开时以正文为准。缺少身份的私有会话不得退回普通权限。 */
export function matchesBot(id: string | undefined, meta: SessionHeader['botMeta']) {
  if (id === undefined) return meta === undefined;
  return (
    !!meta &&
    meta.botId === id &&
    ['home', 'task', 'patrol', 'readonly_qa'].includes(meta.role) &&
    Number.isSafeInteger(meta.profileRevision) &&
    meta.profileRevision > 0 &&
    Number.isSafeInteger(meta.memoryEpoch) &&
    meta.memoryEpoch >= 0
  );
}
