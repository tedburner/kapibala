import { expect, it } from 'vitest';
import { getQuotaForModel } from '../src/renderer/surfaces/composer/quota-selection.js';
import type { DesktopQuotaGroup } from '../src/shared/contracts.js';

const groups: readonly DesktopQuotaGroup[] = [
  {
    id: 'gemini',
    label: 'Gemini',
    scope: 'model-group',
    modelPrefixes: ['gemini'],
    windows: [{ id: 'week', period: 'weekly', state: 'available', remainingPercent: 100 }],
  },
  {
    id: 'claude-gpt',
    label: 'Claude and GPT',
    scope: 'model-group',
    modelPrefixes: ['claude', 'gpt'],
    windows: [
      { id: 'week', period: 'weekly', state: 'available', remainingPercent: 0 },
      { id: 'short', period: 'five-hour', state: 'available', remainingPercent: 100 },
    ],
  },
  {
    id: 'shared',
    label: 'Shared',
    scope: 'account',
    windows: [
      { id: 'week', period: 'weekly', state: 'available', remainingPercent: 80 },
      { id: 'short', period: 'five-hour', state: 'disabled' },
    ],
  },
];

it('取所选模型及其共享账户的最小余额，保留已用尽的零值', () => {
  const selected = getQuotaForModel(groups, ['openai/gpt-6']);
  expect(selected.remainingPercent).toBe(0);
  expect(selected.groups.map((group) => group.id)).toEqual(['claude-gpt', 'shared', 'gemini']);
  expect(getQuotaForModel(groups, ['Gemini 4 Neon']).remainingPercent).toBe(80);
});

it('模型尚未确定且没有共享账户额度时不借用其他模型组的余量', () => {
  expect(getQuotaForModel(groups.slice(0, 2), []).remainingPercent).toBeUndefined();
});
