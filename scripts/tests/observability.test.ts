import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LOG_DOMAINS } from '../../packages/core/src/extensibility/logging/index.js';
import { HOST_SUBSYSTEM_LOG_MANIFEST } from '../../packages/host/src/host/observability.js';
import { BUILTIN_TOOL_DISPLAY } from '../../packages/host/src/host/ui/tool-presentation.js';
import { checkObservability } from '../check-observability.js';

const tempDirs: string[] = [];

function makeTempHostDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-obs-gate-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('M1.5 check-observability static architecture gate', () => {
  it('passes against the real repository manifest, host subsystems, and built-in tools', () => {
    expect(() => checkObservability()).not.toThrow();
  });

  it('rejects an unregistered host subsystem directory', () => {
    const fakeHostSrc = makeTempHostDir();
    fs.mkdirSync(path.join(fakeHostSrc, 'sandbox'), { recursive: true });
    fs.writeFileSync(path.join(fakeHostSrc, 'sandbox', 'service.ts'), 'export class Sandbox {}\n');

    expect(() =>
      checkObservability({
        hostSrcDir: fakeHostSrc,
        manifest: HOST_SUBSYSTEM_LOG_MANIFEST,
        builtinToolNames: Object.keys(BUILTIN_TOOL_DISPLAY),
        displayToolNames: Object.keys(BUILTIN_TOOL_DISPLAY),
        validDomains: LOG_DOMAINS,
      }),
    ).toThrow(/sandbox.*HOST_SUBSYSTEM_LOG_MANIFEST/i);
  });

  it('rejects a non-pure subsystem directory that only mentions EventLogger in comments or unused types', () => {
    const fakeHostSrc = makeTempHostDir();
    fs.mkdirSync(path.join(fakeHostSrc, 'permissions'), { recursive: true });
    fs.writeFileSync(
      path.join(fakeHostSrc, 'permissions', 'service.ts'),
      '// TODO: wire EventLogger\nexport interface Opts { eventLogger?: unknown; }\nexport class PermissionRuleService { evaluate() { return true; } }\n',
    );

    expect(() =>
      checkObservability({
        hostSrcDir: fakeHostSrc,
        manifest: {
          ...HOST_SUBSYSTEM_LOG_MANIFEST,
          permissions: {
            kind: 'subsystem',
            domain: 'host.permission',
            description: '权限规则文件引擎',
          },
        },
        builtinToolNames: Object.keys(BUILTIN_TOOL_DISPLAY),
        displayToolNames: Object.keys(BUILTIN_TOOL_DISPLAY),
        validDomains: LOG_DOMAINS,
      }),
    ).toThrow(/permissions.*EventLogger/i);
  });

  it('rejects an extra non-directory subsystem (e.g. mcp/terminal) without real logger calls', () => {
    const fakeHostSrc = makeTempHostDir();
    const fakeTerminal = path.join(fakeHostSrc, 'terminal-service.ts');
    fs.writeFileSync(fakeTerminal, 'export class TerminalService { start() {} }\n');

    expect(() =>
      checkObservability({
        hostSrcDir: fakeHostSrc,
        extraSubsystemPaths: { terminal: [fakeTerminal] },
        manifest: HOST_SUBSYSTEM_LOG_MANIFEST,
        builtinToolNames: Object.keys(BUILTIN_TOOL_DISPLAY),
        displayToolNames: Object.keys(BUILTIN_TOOL_DISPLAY),
        validDomains: LOG_DOMAINS,
      }),
    ).toThrow(/terminal.*EventLogger/i);
  });

  it('rejects a pure subsystem missing pureJustification or using child_process', () => {
    const fakeHostSrc = makeTempHostDir();
    const sneakyDir = path.join(fakeHostSrc, 'sneaky');
    fs.mkdirSync(sneakyDir, { recursive: true });
    fs.writeFileSync(
      path.join(sneakyDir, 'index.ts'),
      "import { spawn } from 'node:child_process';\nexport const run = spawn;\n",
    );

    expect(() =>
      checkObservability({
        hostSrcDir: fakeHostSrc,
        manifest: {
          ...HOST_SUBSYSTEM_LOG_MANIFEST,
          sneaky: {
            kind: 'subsystem',
            domain: 'core.process',
            pure: true,
            pureJustification: '声称纯展示但偷偷调用子进程',
            description: '伪装纯函数目录',
          },
        },
        builtinToolNames: Object.keys(BUILTIN_TOOL_DISPLAY),
        displayToolNames: Object.keys(BUILTIN_TOOL_DISPLAY),
        validDomains: LOG_DOMAINS,
      }),
    ).toThrow(/sneaky.*pure/i);
  });

  it('rejects an unregistered built-in tool or a tool missing auditEvents', () => {
    const fakeHostSrc = makeTempHostDir();

    expect(() =>
      checkObservability({
        hostSrcDir: fakeHostSrc,
        manifest: HOST_SUBSYSTEM_LOG_MANIFEST,
        builtinToolNames: [...Object.keys(BUILTIN_TOOL_DISPLAY), 'unregistered_future_tool'],
        displayToolNames: [...Object.keys(BUILTIN_TOOL_DISPLAY), 'unregistered_future_tool'],
        validDomains: LOG_DOMAINS,
      }),
    ).toThrow(/unregistered_future_tool.*HOST_SUBSYSTEM_LOG_MANIFEST/i);
  });
});
