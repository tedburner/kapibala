import { createHash } from 'node:crypto';
import { AgentRegistry } from '@kiturone/kapibala';
import { getCliAgentRoots } from '../agents.js';
import { loadSettings } from '../settings.js';

/** 所有白名单项目必须指向同一个受信任声明，不能因同名覆盖把另一项目的职责注入会话。 */
export async function resolveBotAgent(
  homeDir: string,
  root: (key: string) => string | undefined,
  name: string,
  keys: readonly string[],
) {
  const load = async (key?: string) => {
    const projectRoot = key ? root(key) : homeDir;
    if (!projectRoot) throw Error('BOT_PROJECT_DENIED');
    const { settings } = loadSettings({ cwd: projectRoot, homeDir, includeProject: false });
    const roots = getCliAgentRoots(settings, { homeDir, projectRoot, cwd: projectRoot }).filter(
      (r) => r.trusted && (!!key || r.scope === 'global'),
    );
    const registry = new AgentRegistry(roots);
    await registry.refresh();
    const agent = await registry.load(name).catch(() => {
      throw Error('BOT_AGENT_UNAVAILABLE');
    });
    const digest = createHash('sha256')
      .update(JSON.stringify([agent.scope, agent.filePath, agent.contentDigest]))
      .digest('hex');
    return { agent, digest };
  };
  const selected = await load(keys[0]);
  for (const key of keys.slice(1)) {
    if ((await load(key)).digest !== selected.digest) throw Error('BOT_AGENT_AMBIGUOUS');
  }
  return selected;
}
