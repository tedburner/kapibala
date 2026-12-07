import { describe, expect, it } from 'vitest';
import {
  checkBuiltinCatalogIntegrity,
  checkCliCompatBarrelOnly,
  checkCmdAscii,
  checkHostInternalNoStarExport,
  checkRepoInvariants,
  checkSourceAstInvariants,
} from '../check-repo-invariants.js';

describe('check-repo-invariants', () => {
  it('passes on the current repository', () => {
    expect(checkRepoInvariants()).toEqual([]);
  });

  it('catches non-native fs.realpathSync calls', () => {
    const bad = `import fs from 'node:fs';\nexport const p = fs.realpathSync('/tmp');\n`;
    const ok = `import fs from 'node:fs';\nexport const p = fs.realpathSync.native('/tmp');\n`;
    expect(checkSourceAstInvariants('test.ts', bad, { checkRealpathNative: true })).toHaveLength(1);
    expect(checkSourceAstInvariants('test.ts', ok, { checkRealpathNative: true })).toEqual([]);
  });

  it('catches raw ...process.env spreads in toolchain scripts', () => {
    const bad = `spawn('pnpm', [], { env: { ...process.env, FOO: '1' } });\n`;
    const ok = `spawn('pnpm', [], { env: toolchainEnv({ FOO: '1' }) });\n`;
    expect(
      checkSourceAstInvariants('scripts/build.mjs', bad, { checkToolchainEnvSpread: true }),
    ).toHaveLength(1);
    expect(
      checkSourceAstInvariants('scripts/build.mjs', ok, { checkToolchainEnvSpread: true }),
    ).toEqual([]);
  });

  it('catches loadSettings() passed into saveGlobalSettings()', () => {
    const badDirect = 'saveGlobalSettings(loadSettings());\n';
    const badVar = 'const s = loadSettings();\nsaveGlobalSettings(s);\n';
    const ok = 'const s = loadGlobalSettingsForWrite();\nsaveGlobalSettings(s);\n';
    expect(
      checkSourceAstInvariants('a.ts', badDirect, { checkLoadSettingsWrite: true }),
    ).toHaveLength(1);
    expect(checkSourceAstInvariants('a.ts', badVar, { checkLoadSettingsWrite: true })).toHaveLength(
      1,
    );
    expect(checkSourceAstInvariants('a.ts', ok, { checkLoadSettingsWrite: true })).toEqual([]);
  });

  it('catches export * in host internal facade', () => {
    const bad = `export * from './settings.js';\n`;
    const ok = `export { loadSettings } from './settings.js';\n`;
    expect(checkHostInternalNoStarExport('internal.ts', bad)).toHaveLength(1);
    expect(checkHostInternalNoStarExport('internal.ts', ok)).toEqual([]);
  });

  it('catches business logic inside CLI compat forwarding barrels', () => {
    const bad = `export * from '@kiturone/kapibala-host/host';\nexport const extra = 1;\n`;
    const ok = `export * from '@kiturone/kapibala-host/host';\n`;
    expect(checkCliCompatBarrelOnly('packages/cli/src/host/index.ts', bad)).toHaveLength(1);
    expect(checkCliCompatBarrelOnly('packages/cli/src/host/index.ts', ok)).toEqual([]);
  });

  it('catches non-ASCII bytes in .cmd scripts', () => {
    expect(checkCmdAscii('scripts/dev.cmd', Buffer.from('@echo off\r\necho ok\r\n'))).toEqual([]);
    expect(checkCmdAscii('scripts/dev.cmd', Buffer.from('@echo off\r\nREM 中文\r\n'))).toHaveLength(
      1,
    );
  });

  it('verifies built-in catalog and provider metadata consistency', () => {
    expect(checkBuiltinCatalogIntegrity()).toEqual([]);
  });
});
