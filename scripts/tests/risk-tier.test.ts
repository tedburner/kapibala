import { describe, expect, it } from 'vitest';
import { evaluateRiskTiers, selfCheckRiskTiers } from '../risk-tier.js';

describe('risk-tier', () => {
  it('verifies every configured pattern matches at least one tracked file', () => {
    expect(selfCheckRiskTiers()).toEqual([]);
  });

  it('returns no extra tiers for docs-only or ordinary changes', () => {
    expect(evaluateRiskTiers(['README.md', 'docs/testing.md'])).toEqual([]);
  });

  it('maps protocol, desktop, and release paths to their required gates', () => {
    const matches = evaluateRiskTiers([
      'packages/protocol/src/index.ts',
      'packages/desktop/src/main/index.ts',
      'scripts/release.ts',
    ]);
    expect(matches.map((m) => m.id)).toEqual(['release', 'protocol-compat', 'desktop']);
  });

  it('allows a single file to match multiple risk tiers', () => {
    const matches = evaluateRiskTiers(['.github/workflows/release.yml']);
    expect(matches.map((m) => m.id)).toEqual(['release', 'ci']);
  });
});
