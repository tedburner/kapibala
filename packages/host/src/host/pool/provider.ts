import {
  type CanonicalMessage,
  type EventLogger,
  ModelError,
  type ModelEvent,
  type ModelProvider,
  type ModelRequest,
  assembleCanonicalToolResults,
} from '@kiturone/kapibala';
import { classifyPoolFailure, selectPoolAccount } from './selector.js';
import { loadCredentialPools, mutateCredentialPools } from './store.js';

/** `AccountPoolProvider` 构造选项。 */
export interface AccountPoolProviderOptions {
  readonly providerGroup: string;
  readonly modelId: string;
  readonly homeDir?: string;
  readonly logger?: EventLogger;
  readonly sessionId?: string;
  /** 根据选中的账号 apiKey 构造底层 `ModelProvider`。 */
  readonly createInnerProvider: (apiKey: string) => ModelProvider;
  /**
   * 仅当存在独立（非池内）凭据时才传入的回退底层 Provider。
   * 严禁将池内账号密钥固化为 `fallbackProvider`，否则删除最后一个槽位后仍可能继续使用已撤销密钥。
   */
  readonly fallbackProvider?: ModelProvider;
  /** 无独立 `fallbackProvider` 时声明 Provider 协议名。 */
  readonly providerName?: string;
  /** 无独立 `fallbackProvider` 时声明绑定元信息。 */
  readonly binding?: ModelProvider['binding'];
  /** 无独立 `fallbackProvider` 时声明凭据就绪标记。 */
  readonly credentialsReady?: boolean;
}

/**
 * 同 Provider 多账号/多订阅额度池与自动故障转移 Provider 装饰器。
 *
 * 约束与安全边界：
 * - 若对应分组未配置多账号池（或仅有 0 个启用槽位）：存在独立 `fallbackProvider` 时透传，否则 fail-closed 抛出缺密钥错误；
 * - 仅在尚未向消费端产出任何流式事件前触发切槽重试，防止半截流式输出拼接损坏；
 * - 切槽、冷却与标死全部经文件锁合并写盘并写入 `host.pool` 审计事件（严禁记录 API Key）。
 */
export class AccountPoolProvider implements ModelProvider {
  readonly name: string;
  readonly binding?: ModelProvider['binding'];
  readonly credentialsReady?: boolean;

  constructor(private readonly options: AccountPoolProviderOptions) {
    this.name = options.fallbackProvider?.name ?? options.providerName ?? options.providerGroup;
    this.binding = options.fallbackProvider?.binding ?? options.binding;
    this.credentialsReady =
      options.fallbackProvider?.credentialsReady ?? options.credentialsReady ?? true;
  }

  assembleToolResults(
    results: Parameters<ModelProvider['assembleToolResults']>[0],
  ): CanonicalMessage[] {
    if (this.options.fallbackProvider) {
      return this.options.fallbackProvider.assembleToolResults(results);
    }
    return assembleCanonicalToolResults(results);
  }

  async *create(req: ModelRequest): AsyncIterable<ModelEvent> {
    const poolsFile = loadCredentialPools(this.options.homeDir);
    const pool = poolsFile.pools[this.options.providerGroup];
    if (!pool || pool.accounts.filter((a) => a.enabled).length === 0) {
      if (this.options.fallbackProvider) {
        yield* this.options.fallbackProvider.create(req);
        return;
      }
      throw new ModelError(
        `厂商分组 '${this.options.providerGroup}' 已无可用额度池账号且未配置独立密钥，请重新添加账号或配置厂商密钥。`,
        {
          code: 'MODEL_CREDENTIALS_MISSING',
          stage: 'request',
          retryable: false,
        },
      );
    }

    const triedIds = new Set<string>();
    let lastError: unknown;

    while (true) {
      let pickedAccount: import('./store.js').PoolAccountEntry | undefined;
      let poolMissing = false;

      // 在单一文件锁事务内原子完成选槽、递增计数与推进游标，杜绝多并发 TOCTOU 撞槽。
      mutateCredentialPools((file) => {
        const current = file.pools[this.options.providerGroup];
        if (!current) {
          poolMissing = true;
          return file;
        }
        const picked = selectPoolAccount(current, this.options.modelId, triedIds);
        if (!picked) return file;
        pickedAccount = picked.account;
        return {
          schemaVersion: 1,
          pools: {
            ...file.pools,
            [this.options.providerGroup]: {
              ...current,
              cursor: picked.nextCursor,
              accounts: current.accounts.map((entry) =>
                entry.id === picked.account.id
                  ? { ...entry, requestCount: entry.requestCount + 1 }
                  : entry,
              ),
            },
          },
        };
      }, this.options.homeDir);

      if (poolMissing) {
        if (this.options.fallbackProvider) {
          yield* this.options.fallbackProvider.create(req);
          return;
        }
        throw new ModelError(
          `厂商分组 '${this.options.providerGroup}' 额度池已被移除且未配置独立密钥，请重新添加账号或配置厂商密钥。`,
          {
            code: 'MODEL_CREDENTIALS_MISSING',
            stage: 'request',
            retryable: false,
          },
        );
      }

      if (!pickedAccount) {
        const message =
          lastError instanceof Error
            ? `厂商分组 '${this.options.providerGroup}' 全部可用账号槽位已耗尽或冷却：${lastError.message}`
            : `厂商分组 '${this.options.providerGroup}' 当前没有可用的健康账号槽位，请检查 /balance 或重置状态。`;
        throw new ModelError(message, {
          code: 'MODEL_POOL_EXHAUSTED',
          stage: 'request',
          retryable: false,
        });
      }

      const account = pickedAccount;
      triedIds.add(account.id);

      if (triedIds.size > 1 && this.options.logger) {
        await this.options.logger.recordAudit({
          level: 'warn',
          event: 'pool.account_switched',
          domain: 'host.pool',
          sessionId: this.options.sessionId ?? 'unknown',
          fields: {
            providerGroup: this.options.providerGroup,
            accountId: account.id,
            switchReason: 'failover',
          },
        });
      }

      let emittedAny = false;
      try {
        const inner = this.options.createInnerProvider(account.apiKey);
        for await (const event of inner.create(req)) {
          emittedAny = true;
          yield event;
        }
        // 冷却或耗尽期满恢复成功后，将槽位状态复位为 active，避免永久停留在旧异常态。
        if (account.status !== 'active' || account.cooldownUntil !== undefined) {
          mutateCredentialPools((file) => {
            const current = file.pools[this.options.providerGroup];
            if (!current) return file;
            return {
              schemaVersion: 1,
              pools: {
                ...file.pools,
                [this.options.providerGroup]: {
                  ...current,
                  accounts: current.accounts.map((entry) => {
                    if (entry.id !== account.id) return entry;
                    // 若并发请求已将该槽位标死或推进了更新的状态时间戳，禁止旧快照将其复活为 active
                    if (entry.status === 'dead' || entry.lastStatusAt !== account.lastStatusAt) {
                      return entry;
                    }
                    return {
                      ...entry,
                      status: 'active' as const,
                      cooldownUntil: undefined,
                      lastErrorCode: undefined,
                      lastStatusAt: Date.now(),
                    };
                  }),
                },
              },
            };
          }, this.options.homeDir);
        }
        return;
      } catch (error) {
        lastError = error;
        const classified = classifyPoolFailure(error);
        const now = Date.now();

        if (classified.nextStatus !== 'active') {
          mutateCredentialPools((file) => {
            const current = file.pools[this.options.providerGroup];
            if (!current) return file;
            return {
              schemaVersion: 1,
              pools: {
                ...file.pools,
                [this.options.providerGroup]: {
                  ...current,
                  accounts: current.accounts.map((entry) => {
                    if (entry.id !== account.id) return entry;
                    const until = classified.cooldownMs ? now + classified.cooldownMs : undefined;
                    return {
                      ...entry,
                      status: classified.modelScoped ? entry.status : classified.nextStatus,
                      cooldownUntil:
                        !classified.modelScoped && until !== undefined
                          ? until
                          : entry.cooldownUntil,
                      modelCooldowns:
                        classified.modelScoped && until !== undefined
                          ? { ...(entry.modelCooldowns ?? {}), [this.options.modelId]: until }
                          : entry.modelCooldowns,
                      lastStatusAt: now,
                      lastErrorCode: classified.reason,
                    };
                  }),
                },
              },
            };
          }, this.options.homeDir);

          if (this.options.logger) {
            const fields = {
              providerGroup: this.options.providerGroup,
              accountId: account.id,
              accountStatus: classified.nextStatus,
              cooldownMs: classified.cooldownMs ?? 0,
              switchReason: classified.reason,
            };
            if (classified.nextStatus === 'dead') {
              await this.options.logger.recordAudit({
                level: 'warn',
                event: 'pool.account_marked_dead',
                domain: 'host.pool',
                sessionId: this.options.sessionId ?? 'unknown',
                fields,
              });
            } else {
              await this.options.logger.recordAudit({
                level: 'warn',
                event: 'pool.account_cooled_down',
                domain: 'host.pool',
                sessionId: this.options.sessionId ?? 'unknown',
                fields,
              });
            }
          }
        }

        if (emittedAny || !classified.failoverEligible) {
          throw error;
        }
      }
    }
  }
}
