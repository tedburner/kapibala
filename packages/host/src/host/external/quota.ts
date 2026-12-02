import type { ViewQuotaResult } from '../../view-model/quota.js';
import { antigravityQuotaAdapter } from './antigravity-quota.js';
import type { ExternalHarnessDefinition } from './types.js';

/** 外部额度适配器绑定配置支持条件及只读查询，所有结果须先归一化并去掉凭证或原始报告。 */
export interface ExternalQuotaAdapter {
  supports(definition: ExternalHarnessDefinition): boolean;
  query(input: {
    readonly definition: ExternalHarnessDefinition;
    readonly homeDir: string;
    readonly cwd: string;
    readonly hostEnv?: Readonly<Record<string, string | undefined>>;
    readonly signal: AbortSignal;
  }): Promise<ViewQuotaResult>;
}

const ADAPTERS: readonly ExternalQuotaAdapter[] = [antigravityQuotaAdapter];

/** 仅根据宿主已解析的代理定义选取适配器，以防将一套账户的额度挂到另一配置上。 */
export function findExternalQuotaAdapter(definition: ExternalHarnessDefinition) {
  return ADAPTERS.find((adapter) => adapter.supports(definition));
}
