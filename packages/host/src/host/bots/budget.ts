import { randomUUID } from 'node:crypto';
import {
  type ModelProfile,
  type ModelProvider,
  type Usage,
  calculateUsageCost,
  resolveContextWindow,
} from '@kiturone/kapibala';
import { loadBot } from './identity.js';
import { type BotStore, type BotTransaction, botSegment } from './store.js';

interface Day {
  date: string;
  currency: 'CNY' | 'USD';
  spent: number;
  reserved: number;
  unpriced: number;
  requests: Record<
    string,
    { upper: number; offset: number; state: 'pending' | 'settled' | 'unpriced'; actual?: number }
  >;
}

function dateKey(now: Date) {
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()]
    .map((n) => String(n).padStart(2, '0'))
    .join('-');
}

/** 从模型窗口和最大输出计算最坏费用，不能安全表示时按缺失报价处理。 */
function quote(model: ModelProfile, output: number) {
  const context = resolveContextWindow(model.contextWindow);
  const price = model.pricing;
  if (!price || context.estimated || !Number.isSafeInteger(output) || output <= 0) return;
  const rates = [
    price.inputPerMillion,
    price.cacheWritePerMillion ?? price.inputPerMillion,
    price.cacheReadPerMillion ?? price.inputPerMillion,
  ];
  if (![...rates, price.outputPerMillion].every((n) => Number.isFinite(n) && n >= 0)) return;
  const upper = Math.ceil(context.tokens * Math.max(...rates) + output * price.outputPerMillion);
  if (Number.isSafeInteger(upper) && upper >= 0) return upper;
}

/** 按模型物理请求预留预算。只有确认的用量才退还差额，跨日请求始终回到原账期。 */
export class BotBudget {
  private readonly file: string;
  constructor(
    private readonly store: BotStore,
    private readonly botId: string,
    private readonly now: () => Date = () => new Date(),
    private readonly authorize?: (tx: BotTransaction) => void,
  ) {
    this.file = `${botSegment(botId)}/budget.json`;
  }

  private days(tx: BotTransaction): Day[] {
    const days: Day[] = JSON.parse(tx.read(this.file) ?? '[]');
    if (
      !Array.isArray(days) ||
      days.some(
        (day) =>
          ![day.spent, day.reserved, day.unpriced].every((n) => Number.isSafeInteger(n) && n >= 0),
      )
    )
      throw Error('BOT_BUDGET_CORRUPT');
    return days;
  }

  /** 对外只提供按日合计，未知用量保留在途预留。 */
  list() {
    return this.store.transact((tx) => this.days(tx).map(({ requests, ...summary }) => summary));
  }

  private reserve(model: ModelProfile, output: number) {
    return this.store.transact((tx) => {
      const profile = loadBot(tx, this.botId);
      if (profile.status !== 'active')
        throw Error(profile.status === 'paused' ? 'BOT_PAUSED' : 'BOT_ARCHIVED');
      this.authorize?.(tx);
      const limit = profile.dailyBudget;
      if (!limit) return;
      const now = this.now();
      const date = dateKey(now);
      const currency = limit.currency;
      const days = this.days(tx);
      const day = days.find((d) => d.date === date && d.currency === currency) ?? {
        date,
        currency,
        spent: 0,
        reserved: 0,
        unpriced: 0,
        requests: {} as Day['requests'],
      };
      if (!days.includes(day)) days.push(day);
      const upper = model.pricing?.currency === currency ? quote(model, output) : undefined;
      const id = randomUUID();
      const max = Math.floor(limit.amount * 1e6);
      if (!Number.isSafeInteger(max) || max < 1 || day.spent + day.reserved >= max)
        throw Error('BOT_BUDGET');
      if (upper === undefined) {
        if (limit.onUnknownPrice !== 'warn_only') throw Error('BOT_PRICE_UNKNOWN');
        day.unpriced++;
      } else {
        if (day.spent + day.reserved + upper > max) throw Error('BOT_BUDGET');
        day.reserved += upper;
      }
      day.requests[id] = {
        upper: upper ?? 0,
        state: upper === undefined ? 'unpriced' : 'pending',
        offset: now.getTimezoneOffset(),
      };
      tx.write(this.file, JSON.stringify(days));
      return upper === undefined ? undefined : { date, currency, id };
    });
  }

  private settle(
    ticket: { date: string; currency: string; id: string },
    model: ModelProfile,
    bill: Usage,
  ) {
    if (
      ![bill.promptTokens, bill.completionTokens, bill.totalTokens].every(
        (n) => Number.isSafeInteger(n) && n >= 0,
      ) ||
      bill.totalTokens === 0 ||
      bill.totalTokens !== bill.promptTokens + bill.completionTokens
    )
      return;
    const cost = calculateUsageCost(bill, model.pricing);
    if (!cost.available || cost.currency !== ticket.currency) return;
    const actual = Math.ceil(cost.cost * 1e6);
    if (!Number.isSafeInteger(actual) || actual < 0) return;
    this.store.transact((tx) => {
      this.authorize?.(tx);
      const days = this.days(tx);
      const day = days.find((d) => d.date === ticket.date && d.currency === ticket.currency);
      const record = day?.requests[ticket.id];
      if (!day || !record || record.state !== 'pending') return;
      day.reserved -= record.upper;
      day.spent += actual;
      record.state = 'settled';
      record.actual = actual;
      tx.write(this.file, JSON.stringify(days));
    });
  }

  /** 每次迭代都先占用额度，取消、传输失败或缺少 usage 时不假定请求免费。 */
  readonly guard = (model: ModelProfile, provider: ModelProvider): ModelProvider => {
    const ledger = this;
    return {
      name: provider.name,
      binding: provider.binding,
      credentialsReady: provider.credentialsReady,
      assembleToolResults: (results) => provider.assembleToolResults(results),
      async *create(request) {
        const output = request.maxTokens ?? model.maxOutputTokens ?? 4096;
        const ticket = ledger.reserve(model, output);
        for await (const event of provider.create({ ...request, maxTokens: output })) {
          if (ticket && event.type === 'message_stop' && event.usage)
            ledger.settle(ticket, model, event.usage);
          yield event;
        }
      },
    };
  };
}
