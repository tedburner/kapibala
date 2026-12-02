import type { ViewQuotaGroup, ViewQuotaResult, ViewQuotaWindow } from '../../view-model/quota.js';
import { sanitizeUntrustedOutput } from '../ui/text-safety.js';
import { buildExternalLaunchEnv } from './env.js';
import { ExternalProcessSupervisor, resolveExternalCommand } from './process.js';
import type { ExternalQuotaAdapter } from './quota.js';
import { ExternalHarnessError } from './types.js';

const MAX_REPORT_BYTES = 64 * 1024;
const GROUPS = [
  { id: 'gemini', label: 'Gemini Models', modelPrefixes: ['gemini'] },
  { id: 'claude-gpt', label: 'Claude and GPT models', modelPrefixes: ['claude', 'gpt'] },
] as const;
const WINDOWS = [
  { id: 'five-hour', label: 'Five Hour Limit Remaining' },
  { id: 'weekly', label: 'Weekly Limit Remaining' },
] as const;

/**
 * 解析官方 `agy -p /usage` 的 TSV。只采纳已知额度组和窗口，忽略横幅、未来字段及无法验证的数值。
 * `disabled` 是产品显式状态，必须和已用尽的 0% 区分。
 */
export function parseAntigravityQuota(output: string): ViewQuotaGroup[] {
  const groups = new Map<string, Map<string, ViewQuotaWindow>>();
  for (const line of sanitizeUntrustedOutput(output).split('\n')) {
    const [groupLabel, windowLabel, value, reset] = line.split('\t').map((field) => field.trim());
    const group = GROUPS.find((item) => item.label.toLowerCase() === groupLabel?.toLowerCase());
    const window = WINDOWS.find((item) => item.label === windowLabel);
    if (!group || !window || value === undefined) continue;

    const disabled = value === 'disabled';
    const percent = /^([0-9]+(?:\.[0-9]+)?)%$/.exec(value);
    const remainingPercent = percent ? Number(percent[1]) : undefined;
    if (!disabled && (remainingPercent === undefined || remainingPercent > 100)) continue;
    const resetMs = reset && /^\d{4}-\d{2}-\d{2}T/.test(reset) ? Date.parse(reset) : Number.NaN;
    const entry: ViewQuotaWindow = {
      id: window.id,
      period: window.id,
      state: disabled ? 'disabled' : 'available',
      ...(remainingPercent !== undefined ? { remainingPercent } : {}),
      ...(!disabled && Number.isFinite(resetMs) && resetMs >= 0 ? { resetsAt: resetMs } : {}),
    };
    const entries = groups.get(group.id) ?? new Map<string, ViewQuotaWindow>();
    entries.set(window.id, entry);
    groups.set(group.id, entries);
  }

  return GROUPS.flatMap(({ id, label, modelPrefixes }) => {
    const entries = groups.get(id);
    if (!entries) return [];
    return [
      {
        id,
        label,
        scope: 'model-group' as const,
        modelPrefixes,
        windows: WINDOWS.flatMap((window) => {
          const entry = entries.get(window.id);
          return entry ? [entry] : [];
        }),
      },
    ];
  });
}

/**
 * 用官方 CLI 的当前登录态查询 Antigravity。自定义参数或环境可能指向其他配置，只有能确认默认登录范围时才提供额度。
 */
export const antigravityQuotaAdapter: ExternalQuotaAdapter = {
  supports: (definition) =>
    definition.builtin === true &&
    definition.id === 'antigravity' &&
    definition.transport === 'acp' &&
    definition.args.length === 1 &&
    definition.args[0] === 'acp' &&
    !definition.envFrom?.length &&
    Object.keys(definition.env ?? {}).length === 0,

  async query({ definition, homeDir, cwd, hostEnv, signal }): Promise<ViewQuotaResult> {
    try {
      const resolved = resolveExternalCommand({
        command: definition.command,
        // 会话级设置强制保留 /usage 的 CLI 命令语义，避免用户配置把它当成模型提示。
        args: ['--settings={"disableSlashCommands":false}', '--print-timeout=12s', '-p', '/usage'],
        homeDir,
        hostEnv,
      });
      const { env } = buildExternalLaunchEnv({ hostEnv, extraPathDirs: resolved.extraPathDirs });
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
      if (deadline.aborted) return { status: 'failed' };
      const child = ExternalProcessSupervisor.spawn({
        executable: resolved.executable,
        args: resolved.args,
        cwd,
        env,
      });
      const output: Buffer[] = [];
      let bytes = 0;
      const close = () => {
        void child.close(0);
      };
      deadline.addEventListener('abort', close, { once: true });
      child.stdout.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes <= MAX_REPORT_BYTES) output.push(chunk);
        else close();
      });
      child.stdin.end();
      try {
        const result = await child.waitForClose();
        if (deadline.aborted || bytes > MAX_REPORT_BYTES) return { status: 'failed' };
        const report = Buffer.concat(output).toString('utf8');
        if (result.code === 0) {
          const groups = parseAntigravityQuota(report);
          if (groups.length) {
            return {
              status: 'ok',
              snapshot: { observedAt: Date.now(), refreshable: true, groups },
            };
          }
        }
        if (
          /authentication required|not (?:signed|logged) in|please sign in|login required/i.test(
            `${report}\n${result.stderrTail}`,
          )
        )
          return { status: 'login_required' };
        return { status: result.code === 0 ? 'unavailable' : 'failed' };
      } finally {
        deadline.removeEventListener('abort', close);
        await child.close();
      }
    } catch (error) {
      return {
        status:
          error instanceof ExternalHarnessError && error.code === 'EXTERNAL_COMMAND_NOT_FOUND'
            ? 'unavailable'
            : 'failed',
      };
    }
  },
};
