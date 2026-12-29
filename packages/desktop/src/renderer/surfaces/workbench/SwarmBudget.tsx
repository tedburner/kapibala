import { useState } from 'react';
import type { SwarmAction, SwarmView } from '../../../shared/swarm-contracts.js';
import { Button, TextField } from '../../ui/index.js';

/** 预算只在计划确认前修改。额度按执行阶段统计，包含正在调用的最坏预留。 */
export function SwarmBudget({
  run,
  en,
  busy,
  send,
}: { run: SwarmView; en: boolean; busy: boolean; send: (a: SwarmAction) => void }) {
  const l = (zh: string, english: string) => (en ? english : zh);
  const b = run.budget;
  const [editing, setEditing] = useState(false);
  const [tokens, setTokens] = useState(String(b?.maxTokens ?? ''));
  const [amount, setAmount] = useState(b?.maxMicros ? String(b.maxMicros / 1e6) : '');
  const [currency, setCurrency] = useState<'CNY' | 'USD'>(b?.currency ?? 'CNY');

  const validTokens = /^\d+$/.test(tokens) && Number(tokens) > 0;
  const validAmount = !amount || (/^\d+(\.\d{1,6})?$/.test(amount) && Number(amount) > 0);

  if (!b && run.status !== 'preview') return null;

  return (
    <div className="kpbl-swarm-budget-box">
      {b && (
        <div className="kpbl-swarm-budget-summary">
          <span>{l('执行预算（含预留）', 'Execution budget including reservations')}</span>
          <span className="kpbl-swarm-budget-values">
            <span>
              {b.tokens} / {b.maxTokens} tokens
            </span>
            {b.maxMicros !== undefined && (
              <span>
                {b.currency} {b.micros / 1e6} / {b.maxMicros / 1e6}
              </span>
            )}
          </span>
        </div>
      )}

      {run.status === 'preview' && (
        <>
          <div className="kpbl-swarm-row">
            <Button
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={() => setEditing(!editing)}
            >
              {editing ? l('收起预算', 'Close budget') : l('设置执行预算', 'Execution budget')}
            </Button>
          </div>
          {editing && (
            <>
              <span className="kpbl-swarm-hint">
                {l(
                  '每次调用按上下文窗口和输出上限预留，规划费用另计。',
                  'Reserves context and output limits per request. Planning is separate.',
                )}
              </span>
              <div className="kpbl-swarm-budget-grid">
                <TextField
                  label={l('Token 上限', 'Token limit')}
                  mono
                  inputMode="numeric"
                  placeholder="200000"
                  error={
                    tokens && !validTokens
                      ? l('请输入正整数', 'Enter a positive integer')
                      : undefined
                  }
                  value={tokens}
                  onValueChange={setTokens}
                  disabled={busy}
                />
                <TextField
                  label={l('金额上限（可选）', 'Spend limit (optional)')}
                  mono
                  inputMode="decimal"
                  placeholder="10"
                  error={
                    amount && !validAmount
                      ? l('请输入正数（最多 6 位小数）', 'Enter a positive number')
                      : undefined
                  }
                  value={amount}
                  onValueChange={setAmount}
                  disabled={busy}
                />
              </div>
              <div className="kpbl-swarm-row">
                <div className="kpbl-swarm-subtabs">
                  {(['CNY', 'USD'] as const).map((c) => (
                    <Button
                      key={c}
                      size="xs"
                      variant={currency === c ? 'solid' : 'ghost'}
                      onClick={() => setCurrency(c)}
                    >
                      {c}
                    </Button>
                  ))}
                </div>
                <Button
                  size="xs"
                  variant="solid"
                  disabled={busy || !validTokens || !validAmount}
                  onClick={() =>
                    send({
                      kind: 'budget',
                      id: run.id,
                      tokens: Number(tokens),
                      ...(amount ? { amount: Number(amount), currency } : {}),
                    })
                  }
                >
                  {l('更新预算并重新预览', 'Update and preview')}
                </Button>
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}
