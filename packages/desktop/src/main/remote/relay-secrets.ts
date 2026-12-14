import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { isRelayUrl } from '@kiturone/kapibala-protocol/remote';
import { z } from 'zod';
import { PrivateRemoteFile } from './private-file.js';

const credential = z
  .object({
    id: z.uuid(),
    origin: z.string().refine(isRelayUrl),
    token: z.string().trim().min(1).max(512),
  })
  .strict();
type Credential = z.infer<typeof credential>;
const stored = z.discriminatedUnion('version', [
  z.object({ version: z.literal(1), hostToken: z.string().optional() }),
  z.object({ version: z.literal(2), entries: z.array(credential).max(2) }).strict(),
]);

/**
 * 密钥只写入隔离的私有文件，授权文件中的随机引用是唯一提交点。
 * 新旧记录短暂共存，进程在任意一次替换后退出，重启都只会选中已提交且同源的密钥。
 * 旧版没有来源绑定，不能推断密钥归属，需本机重新输入。
 */
export class RemoteRelaySecretStore {
  private readonly file: PrivateRemoteFile;
  private entries: Credential[] = [];

  constructor(homeDirectory: string) {
    this.file = new PrivateRemoteFile(
      join(homeDirectory, '.kapibala', 'remote', 'relay-secrets.json'),
    );
    const raw = this.file.read();
    if (raw === undefined) return;
    try {
      const data = stored.parse(JSON.parse(raw));
      if (data.version === 2) this.entries = data.entries;
    } catch {
      throw new Error('REMOTE_STORAGE_UNAVAILABLE');
    }
  }

  /** 只有同时匹配授权引用和规范化地址时才允许主进程取用密钥。 */
  token(id: string | undefined, origin: string | undefined): string | undefined {
    return this.entries.find((entry) => entry.id === id && entry.origin === origin)?.token;
  }

  /** 先暂存新密钥，再由调用方原子替换授权文件。提交失败时旧引用仍可用。 */
  replace(
    currentId: string | undefined,
    origin: string | undefined,
    token: string,
    commit: (id?: string) => void,
  ): void {
    const previous = this.entries.filter((entry) => entry.id === currentId);
    const next: Credential[] = [];
    if (token) {
      const parsed = credential.safeParse({ id: randomUUID(), origin, token });
      if (!parsed.success) throw new Error('INVALID_REQUEST');
      next.push(parsed.data);
      this.write([...previous, ...next]);
    }
    let committed = false;
    try {
      commit(next[0]?.id);
      committed = true;
    } finally {
      // 清理失败时未选中的记录仍不可用，下次修改会一并覆盖；不把已提交的设置报告为失败。
      try {
        this.write(committed ? next : previous);
      } catch {
        // 授权文件的引用决定生效版本。
      }
    }
  }

  private write(entries: Credential[]): void {
    this.file.replace({ version: 2, entries });
    this.entries = entries;
  }
}
