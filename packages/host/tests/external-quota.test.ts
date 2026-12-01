import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { parseAntigravityQuota } from '../src/host/external/antigravity-quota.js';
import { ExternalSessionService } from '../src/host/external/service.js';

const fixture = fileURLToPath(new URL('./fixtures/fake-agy-quota.mjs', import.meta.url));
const directories: string[] = [];
const services: ExternalSessionService[] = [];

afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.dispose()));
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

it('保留模型组、重置时间和真实的零额度，区分未启用的窗口', () => {
  const groups = parseAntigravityQuota(
    [
      'Gemini Models\tWeekly Limit Remaining\t89%\t2026-12-08T06:50:37Z',
      'Gemini Models\tFive Hour Limit Remaining\t97%\t2026-12-01T11:50:37Z',
      'Claude and GPT models\tWeekly Limit Remaining\t0%\t2026-12-03T12:37:56Z',
      'Claude and GPT models\tFive Hour Limit Remaining\tdisabled\t',
    ].join('\r\n'),
  );
  expect(groups).toMatchObject([
    {
      id: 'gemini',
      scope: 'model-group',
      windows: [
        { id: 'five-hour', remainingPercent: 97 },
        { id: 'weekly', remainingPercent: 89, resetsAt: Date.parse('2026-12-08T06:50:37Z') },
      ],
    },
    {
      id: 'claude-gpt',
      windows: [
        { id: 'five-hour', state: 'disabled' },
        { id: 'weekly', state: 'available', remainingPercent: 0 },
      ],
    },
  ]);
});

it('丢弃越界数字、未知组和无法确认的额度正文', () => {
  expect(
    parseAntigravityQuota(
      [
        'Gemini Models\tWeekly Limit Remaining\t101%\t',
        'Unexpected report\tWeekly Limit Remaining\t99%\t',
        'Claude and GPT models\tWeekly Limit Remaining\t-5%\t',
        'You have 100% left.',
      ].join('\n'),
    ),
  ).toEqual([]);
});

it('通过宿主调用已配置的 Antigravity CLI 并仅返回解析后的快照', async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-quota-test-'));
  directories.push(homeDir);
  const service = new ExternalSessionService({ homeDir });
  services.push(service);
  service.saveBuiltinOverride('antigravity', { command: fixture, enabled: true });

  expect(service.listHarnesses().harnesses.find((item) => item.id === 'antigravity')).toMatchObject(
    { quotaSupported: true },
  );
  const [first, concurrent] = await Promise.all([
    service.queryQuota('antigravity'),
    service.queryQuota('antigravity'),
  ]);
  expect(first).toEqual(concurrent);
  expect(first).toMatchObject({
    status: 'ok',
    snapshot: {
      refreshable: true,
      groups: [{ id: 'gemini', windows: [{ id: 'five-hour', remainingPercent: 47 }] }],
    },
  });
  expect(JSON.stringify(first)).not.toContain('ignored banner');

  service.saveBuiltinOverride('antigravity', {
    command: fixture,
    args: ['acp', '--custom-profile'],
    enabled: true,
  });
  await expect(service.queryQuota('antigravity')).resolves.toEqual({ status: 'unsupported' });
});
