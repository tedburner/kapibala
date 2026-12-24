import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { validateIncidents } from '../check-incidents.js';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

describe('check-incidents', () => {
  it('passes on docs/incidents.md in this repository', () => {
    const content = fs.readFileSync(path.join(repoRoot, 'docs/incidents.md'), 'utf8');
    expect(validateIncidents(content, { root: repoRoot, verifyCommits: false })).toEqual([]);
  });

  it('rejects unknown layer, missing catcher, and duplicate ids', () => {
    const bad = [
      '## Incidents',
      '',
      '| ID | Reported | Symptom | Introduced | Fixed | Layer | Caught by |',
      '|---|---|---|---|---|---|---|',
      '| I-01 | 2026-12-01 | boom | unknown | pending | nope | `scripts/not-real-file.ts` |',
      '| I-01 | 2026-12-01 | dup | unknown | pending | unit | `passes on the current repository` |',
    ].join('\n');

    const violations = validateIncidents(bad, { root: repoRoot, verifyCommits: false });
    expect(violations.map((v) => v.message)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('Layer 不在允许枚举中'),
        expect.stringContaining('Caught by 指向的文件不存在'),
        expect.stringContaining('事故 ID 重复'),
      ]),
    );
  });

  it('accepts an existing test title as catcher', () => {
    const ok = [
      '## Incidents',
      '',
      '| ID | Reported | Symptom | Introduced | Fixed | Layer | Caught by |',
      '|---|---|---|---|---|---|---|',
      '| I-99 | 2026-12-24 | guard check | unknown | pending | check | `passes on the current repository` |',
    ].join('\n');

    expect(validateIncidents(ok, { root: repoRoot, verifyCommits: false })).toEqual([]);
  });
});
