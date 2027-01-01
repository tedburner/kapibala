import os from 'node:os';
import type { EventLogger } from '@kiturone/kapibala';
import { BotRuntime } from '@kiturone/kapibala-host/internal';
import type { WireRequest } from '@kiturone/kapibala-host/protocol';

/** 只处理本机认证连接，新增写入口默认要求双能力，旧版看板摘要原路处理。 */
export function isBotMethod(method: string) {
  return method.startsWith('bots/') || (method.startsWith('boards/') && method !== 'boards/list');
}

/** 进程内复用运行时，协商权限始终来自当前请求的连接，禁止跨连接复用。 */
export class LocalBotMethods {
  private runtime?: BotRuntime;
  call(
    request: WireRequest,
    capabilities: ReadonlySet<string>,
    logger: EventLogger,
    homeDirectory = os.homedir(),
  ) {
    const { method, params } = request;
    const changesBoard =
      method === 'bots/inbox/acceptToBoard' ||
      (method.startsWith('boards/') &&
        method !== 'boards/get' &&
        method !== 'boards/importPreview');
    if (!capabilities.has('bots') || (changesBoard && !capabilities.has('boards_write')))
      throw Error('CAPABILITY_REQUIRED');
    this.runtime ??= new BotRuntime({ homeDirectory, logger });
    return this.runtime.request(method, params, 'cli');
  }
}
