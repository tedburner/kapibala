import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HostObservabilityHub } from '@kiturone/kapibala-host/host';
import { afterEach, describe, expect, it } from 'vitest';
import { DesktopV0119Service } from '../src/agent-host/handlers/project-boards.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('v0.1.19 DesktopV0119Service 主链路接线回归', () => {
  it('按项目物理根复用 BoardScheduler、LspDiagnosticsStore 与 SqliteMemoryIndex', () => {
    const home = makeTempDir('kpbl-desk19-home-');
    const ws = makeTempDir('kpbl-desk19-ws-');
    const obs = new HostObservabilityHub({ homeDir: home, process: 'agent-host' });
    const svc = new DesktopV0119Service({ homeDirectory: home, observability: obs });

    const s1 = svc.getBoardScheduler(ws);
    const s2 = svc.getBoardScheduler(ws);
    expect(s1).toBe(s2);

    const diag = svc.getLspDiagnostics(ws);
    expect(diag.errorCount).toBe(0);

    const memStats = svc.getMemoryIndexStats(ws);
    expect(memStats.available).toBe(true);
    expect(memStats.sessionCount).toBe(0);

    svc.close();
  });
});
