import {
  type ModelProfile,
  type ModelProvider,
  type Usage,
  calculateUsageCost,
  resolveContextWindow,
} from '@kiturone/kapibala';

/** 金额始终按百万分之一币种单位向上取整，未知用量保留全部预留。 */
export function createBudget(maxTokens: number, currency?: 'CNY' | 'USD', amount?: number) {
  const maxMicros = amount === undefined ? undefined : Math.floor(amount * 1e6);
  if (
    !Number.isSafeInteger(maxTokens) ||
    maxTokens <= 0 ||
    (currency === undefined) !== (amount === undefined) ||
    (currency !== undefined && !['CNY', 'USD'].includes(currency)) ||
    (maxMicros !== undefined && (!Number.isSafeInteger(maxMicros) || maxMicros <= 0))
  )
    throw new Error('SWARM_INVALID_BUDGET');
  return {
    maxTokens,
    currency,
    maxMicros,
    tokens: 0,
    micros: 0,
    reservedTokens: 0 as number | undefined,
    reservedMicros: 0 as number | undefined,
    blocked: undefined as string | undefined,
  };
}

/** 持久化余额包含在途请求的最坏预留，进程中断不会将未知开销错误退回。 */
export type SwarmBudget = ReturnType<typeof createBudget>;

/** 按运行标识与信号包装预算预留与无中止结算回调。 */
export function runBudgetGuard(
  runId: string,
  owner: string,
  signal: AbortSignal,
  closed: () => boolean,
  change: (
    fn: (r: { id: string; owner?: string; budget?: SwarmBudget } | undefined) => unknown,
  ) => unknown,
) {
  return budgetGuard(
    (fn) =>
      change((r) => {
        if (!r?.budget || r.id !== runId || r.owner !== owner || signal.aborted || closed())
          throw new Error('SWARM_CANCELLED');
        fn(r.budget);
        return r;
      }),
    (fn) =>
      change((r) => {
        if (!r?.budget || r.id !== runId) return;
        fn(r.budget);
        return r;
      }),
  );
}

/** 覆盖所有角色绑定，调用前在同一运行锁中预留上下文窗口及输出。用户配置的模型上界必须真实有效。 */
export function budgetGuard(
  change: (fn: (ledger: SwarmBudget) => void) => void,
  settle: (fn: (ledger: SwarmBudget) => void) => void = change,
) {
  return (profile: ModelProfile, provider: ModelProvider): ModelProvider => ({
    name: provider.name,
    binding: provider.binding,
    credentialsReady: provider.credentialsReady,
    assembleToolResults: (results) => provider.assembleToolResults(results),
    async *create(req) {
      const window = resolveContextWindow(profile.contextWindow);
      const output = req.maxTokens ?? profile.maxOutputTokens ?? 4096;
      const tokens = window.tokens + output;
      const price = profile.pricing;
      let micros = 0;
      let failure: string | undefined;
      change((ledger) => {
        const deny = (reason: string, permanent = true) => {
          failure = reason;
          if (permanent) ledger.blocked = reason;
        };
        if (ledger.blocked) return deny(ledger.blocked);
        if (
          window.estimated ||
          !Number.isSafeInteger(tokens) ||
          !Number.isSafeInteger(output) ||
          output < 1
        )
          return deny('SWARM_CONTEXT_UNKNOWN');
        const settledTokens = Math.max(0, ledger.tokens - (ledger.reservedTokens ?? 0));
        const settledMicros = Math.max(0, ledger.micros - (ledger.reservedMicros ?? 0));
        if (ledger.maxMicros !== undefined) {
          if (!price || price.currency !== ledger.currency) return deny('SWARM_PRICE_UNKNOWN');
          const rates = [
            price.inputPerMillion,
            price.cacheReadPerMillion ?? price.inputPerMillion,
            price.cacheWritePerMillion ?? price.inputPerMillion,
          ];
          if (![...rates, price.outputPerMillion].every((v) => Number.isFinite(v) && v >= 0))
            return deny('SWARM_PRICE_UNKNOWN');
          micros = Math.ceil(window.tokens * Math.max(...rates) + output * price.outputPerMillion);
          if (!Number.isSafeInteger(micros) || ledger.micros + micros > ledger.maxMicros)
            return deny('SWARM_BUDGET', settledMicros + micros > ledger.maxMicros);
        }
        if (ledger.tokens + tokens > ledger.maxTokens)
          return deny('SWARM_BUDGET', settledTokens + tokens > ledger.maxTokens);
        ledger.tokens += tokens;
        ledger.micros += micros;
        ledger.reservedTokens = (ledger.reservedTokens ?? 0) + tokens;
        ledger.reservedMicros = (ledger.reservedMicros ?? 0) + micros;
      });
      if (failure) throw new Error(failure);
      let usage: Usage | undefined;
      try {
        for await (const event of provider.create({ ...req, maxTokens: output })) {
          if (event.type === 'message_stop') usage = event.usage;
          yield event;
        }
      } finally {
        const bill = usage;
        try {
          settle((ledger) => {
            ledger.reservedTokens = Math.max(0, (ledger.reservedTokens ?? 0) - tokens);
            ledger.reservedMicros = Math.max(0, (ledger.reservedMicros ?? 0) - micros);
            if (!bill) return;
            if (
              ![bill.totalTokens, bill.promptTokens, bill.completionTokens].every(
                (n) => Number.isSafeInteger(n) && n >= 0,
              ) ||
              bill.totalTokens !== bill.promptTokens + bill.completionTokens ||
              bill.totalTokens === 0
            )
              return;
            ledger.tokens += bill.totalTokens - tokens;
            if (ledger.maxMicros !== undefined) {
              const actual = calculateUsageCost(bill, price);
              if (
                actual.available &&
                actual.currency === ledger.currency &&
                Number.isFinite(actual.cost) &&
                actual.cost >= 0
              )
                ledger.micros += Math.ceil(actual.cost * 1e6) - micros;
            }
            if (
              ledger.tokens > ledger.maxTokens ||
              (ledger.maxMicros !== undefined && ledger.micros > ledger.maxMicros)
            )
              ledger.blocked = 'SWARM_BUDGET';
          });
        } catch {
          // 结算失败时保留保守预留，不覆盖原调用返回或异常。
        }
      }
    },
  });
}
