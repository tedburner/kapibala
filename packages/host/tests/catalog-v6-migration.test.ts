import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BUILTIN_CATALOG_VERSION,
  BUILTIN_PROFILES,
  type UserSettings,
  detectProviderFamily,
  getGlobalSettingsPath,
  migrateBuiltinCatalog,
  migrateGlobalSettingsCatalog,
  readRawGlobalSettings,
} from '../src/host/settings.js';

const tempDirs: string[] = [];

function createTempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-cat-v6-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('M2.2 Built-in Model Catalog v6 (supportsVision & ModelPricing)', () => {
  it('sets BUILTIN_CATALOG_VERSION to 6 and populates supportsVision + valid pricing on all 20 built-in profiles', () => {
    expect(BUILTIN_CATALOG_VERSION).toBe(6);
    expect(BUILTIN_PROFILES).toHaveLength(20);

    for (const profile of BUILTIN_PROFILES) {
      expect(typeof profile.supportsVision).toBe('boolean');
      expect(profile.pricing).toBeDefined();
      const pricing = profile.pricing!;
      expect(['CNY', 'USD']).toContain(pricing.currency);
      expect(pricing.inputPerMillion).toBeGreaterThanOrEqual(0);
      expect(pricing.outputPerMillion).toBeGreaterThanOrEqual(0);

      const family = detectProviderFamily(profile);
      if (family === 'deepseek') {
        expect(profile.supportsVision).toBe(false);
        expect(pricing.currency).toBe('CNY');
        expect(pricing.cacheReadPerMillion).toBeDefined();
        expect(pricing.cacheReadPerMillion!).toBeLessThan(pricing.inputPerMillion);
      } else if (family === 'anthropic') {
        expect(profile.supportsVision).toBe(true);
        expect(pricing.currency).toBe('USD');
        expect(pricing.cacheReadPerMillion).toBeCloseTo(pricing.inputPerMillion * 0.1, 6);
        expect(pricing.cacheWritePerMillion).toBeCloseTo(pricing.inputPerMillion * 1.25, 6);
      } else if (family === 'openai' || family === 'google') {
        expect(profile.supportsVision).toBe(true);
        expect(pricing.currency).toBe('USD');
      } else if (family === 'ollama') {
        expect(pricing).toEqual({
          currency: 'USD',
          inputPerMillion: 0,
          outputPerMillion: 0,
        });
      }
    }

    // Text-only coder/flash models vs vision-capable models
    expect(BUILTIN_PROFILES.find((p) => p.id === 'kimi-k2.7-code')?.supportsVision).toBe(false);
    expect(BUILTIN_PROFILES.find((p) => p.id === 'kimi-k3')?.supportsVision).toBe(true);
  });

  it('migrates v5 saved profiles to v6 with supportsVision & pricing while preserving apiKey and never materializing unconfigured built-ins', () => {
    const homeDir = createTempHome();
    const globalPath = getGlobalSettingsPath(homeDir);
    fs.mkdirSync(path.dirname(globalPath), { recursive: true });

    const v5Raw: UserSettings = {
      defaultModel: 'deepseek-flash',
      builtinCatalogVersion: 5,
      profiles: [
        {
          id: 'deepseek-flash',
          name: 'DeepSeek Flash (V4.1-Flash)',
          provider: 'openai-compatible',
          baseURL: 'https://api.deepseek.com/v1',
          apiKeyEnv: 'DEEPSEEK_API_KEY',
          apiKey: 'test-only-user-ds-credential',
          modelName: 'deepseek-flash',
          contextWindow: 1000000,
          supportsThinking: true,
        },
        {
          id: 'claude-sonnet-5',
          name: 'Claude Sonnet 5',
          provider: 'anthropic',
          baseURL: 'https://api.anthropic.com/v1',
          apiKeyEnv: 'ANTHROPIC_API_KEY',
          apiKey: 'test-only-user-ant-credential',
          modelName: 'claude-sonnet-5',
          contextWindow: 1000000,
          supportsThinking: true,
          maxOutputTokens: 16384,
        },
        {
          id: 'my-custom-gateway',
          name: 'Custom Internal Gateway',
          provider: 'openai-compatible',
          baseURL: 'https://llm.internal.example/v1',
          apiKeyEnv: 'CUSTOM_KEY',
          apiKey: 'sk-custom-123',
          modelName: 'internal-qwen',
        },
      ],
    };
    fs.writeFileSync(globalPath, JSON.stringify(v5Raw, null, 2), 'utf-8');

    const preview = migrateBuiltinCatalog(v5Raw);
    expect(preview.changed).toBe(true);
    expect(preview.settings.builtinCatalogVersion).toBe(6);
    expect(preview.settings.profiles).toHaveLength(3);

    const changes = migrateGlobalSettingsCatalog({ homeDir });
    expect(changes.length).toBeGreaterThan(0);

    const diskAfter = readRawGlobalSettings({ homeDir });
    expect(diskAfter?.builtinCatalogVersion).toBe(6);
    // Must NEVER materialize the other 18 unconfigured built-ins!
    expect(diskAfter?.profiles).toHaveLength(3);

    const ds = diskAfter?.profiles.find((p) => p.id === 'deepseek-flash');
    expect(ds?.apiKey).toBe('test-only-user-ds-credential');
    expect(ds?.supportsVision).toBe(false);
    expect(ds?.pricing?.currency).toBe('CNY');

    const claude = diskAfter?.profiles.find((p) => p.id === 'claude-sonnet-5');
    expect(claude?.apiKey).toBe('test-only-user-ant-credential');
    expect(claude?.supportsVision).toBe(true);
    expect(claude?.pricing?.currency).toBe('USD');
    expect(claude?.pricing?.cacheReadPerMillion).toBeDefined();
    expect(claude?.pricing?.cacheWritePerMillion).toBeDefined();

    const custom = diskAfter?.profiles.find((p) => p.id === 'my-custom-gateway');
    expect(custom?.apiKey).toBe('sk-custom-123');
    expect(custom?.pricing).toBeUndefined();

    // Second migration run is idempotent (changed = false)
    expect(migrateBuiltinCatalog(diskAfter!).changed).toBe(false);
  });
});
