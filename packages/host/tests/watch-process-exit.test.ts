import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ChildProcessRegistry,
  type LogEvent,
  StructuredLogger,
  type WatchNotification,
  type WatchState,
} from '@kiturone/kapibala';
import { afterEach, describe, expect, it } from 'vitest';
import { WatchService, type WatchStateStore } from '../src/host/watch/service.js';

function createMemoryWatchStore(initial: WatchState[] = []): {
  store: WatchStateStore;
  history: WatchState[];
} {
  const latest = new Map<string, WatchState>();
  const history: WatchState[] = [];
  for (const state of initial) {
    latest.set(state.watchId, state);
    history.push(state);
  }
  return {
    history,
    store: {
      async readWatchStates() {
        return [...latest.values()].map((s) => structuredClone(s));
      },
      async appendWatchState(state) {
        const copy = structuredClone(state);
        latest.set(copy.watchId, copy);
        history.push(copy);
      },
      getActiveBranchId() {
        return 'main';
      },
    },
  };
}

describe('Host M6.2 WatchService process_exit', () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix = 'kpbl-m6-watch-'): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects raw numeric OS PIDs and unknown handles', async () => {
    const root = makeTempDir();
    const { store } = createMemoryWatchStore();
    const registry = new ChildProcessRegistry({ logDir: root });
    const service = new WatchService({
      workspaceRoot: root,
      store,
      processRegistry: registry,
      deliver: async () => true,
      resume: async () => {},
      isIdle: () => true,
    });

    try {
      await expect(
        service.register({
          kind: 'process_exit',
          target: '12345',
          deadlineAt: Date.now() + 60_000,
        }),
      ).rejects.toMatchObject({ code: 'WATCH_TARGET_INVALID' });

      await expect(
        service.register({
          kind: 'process_exit',
          target: 'proc_deadbeef',
          deadlineAt: Date.now() + 60_000,
        }),
      ).rejects.toMatchObject({ code: 'WATCH_TARGET_NOT_FOUND' });

      expect(service.list()).toHaveLength(0);
    } finally {
      service.dispose();
      await registry.destroyAll();
    }
  });

  it('arms on running proc_<8hex> handle, wakes event-driven on exit with exitCode + log tail, and fires immediately if already exited', async () => {
    const root = makeTempDir();
    const { store } = createMemoryWatchStore();
    const registry = new ChildProcessRegistry({ logDir: root });
    const delivered: WatchNotification[] = [];
    let resumedCount = 0;

    const service = new WatchService({
      workspaceRoot: root,
      store,
      processRegistry: registry,
      deliver: async (notification) => {
        delivered.push(notification);
        return true;
      },
      resume: async () => {
        resumedCount++;
      },
      isIdle: () => true,
    });

    try {
      await service.start();

      // 1. Running process exits after ~150ms -> event-driven wakeup
      const running = registry.spawn({
        command: 'node exit-soon',
        cwd: root,
        executable: process.execPath,
        args: ['-e', 'console.log("build-ok-line"); setTimeout(() => process.exit(3), 150);'],
        env: { PATH: process.env.PATH },
      });

      const armed = await service.register({
        kind: 'process_exit',
        target: running.handleId,
        deadlineAt: Date.now() + 60_000,
      });
      expect(armed.kind).toBe('process_exit');
      expect(armed.state).toBe('armed');

      // Wait for event-driven exit & flush
      await new Promise<void>((resolve, reject) => {
        const start = Date.now();
        const check = () => {
          if (delivered.length >= 1) return resolve();
          if (Date.now() - start > 5_000)
            return reject(new Error('Timed out waiting for exit watch'));
          setTimeout(check, 20);
        };
        check();
      });

      expect(delivered[0]!.kind).toBe('process_exit');
      expect(delivered[0]!.state).toBe('fired');
      expect(delivered[0]!.detail).toContain('3');
      expect(delivered[0]!.detail).toContain('build-ok-line');
      expect(resumedCount).toBe(1);

      // 2. Already-exited handle -> immediately fires at arm time
      const immediate = await service.register({
        kind: 'process_exit',
        target: running.handleId,
        deadlineAt: Date.now() + 60_000,
      });
      expect(immediate.state).toBe('fired');
      expect(immediate.detail).toContain('3');
    } finally {
      service.dispose();
      await registry.destroyAll();
    }
  });

  it('transitions persisted armed process_exit watches to orphaned on host restart recovery', async () => {
    const root = makeTempDir();
    const persistedArmed: WatchState = {
      watchId: 'watch-proc-restart-1',
      spec: {
        kind: 'process_exit',
        target: 'proc_cafe1234',
        deadlineAt: Date.now() + 120_000,
      },
      state: 'armed',
      lastSeenAt: Date.now() - 10_000,
      branchId: 'main',
      armedAt: Date.now() - 10_000,
    };
    const { store, history } = createMemoryWatchStore([persistedArmed]);
    const events: LogEvent[] = [];
    const logger = new StructuredLogger({
      operationSink: {
        async write(ev) {
          events.push(ev);
        },
      },
      auditSink: { async write() {} },
    });

    // Fresh in-memory registry after host restart has NO handle proc_cafe1234
    const freshRegistry = new ChildProcessRegistry({ logDir: root });
    const service = new WatchService({
      workspaceRoot: root,
      store,
      processRegistry: freshRegistry,
      deliver: async () => true,
      resume: async () => {},
      isIdle: () => true,
      eventLogger: logger,
      sessionId: 'sess-restart',
    });

    try {
      await service.start();
      const views = service.list();
      expect(views).toHaveLength(1);
      expect(views[0]!.watchId).toBe('watch-proc-restart-1');
      expect(views[0]!.state).toBe('orphaned');

      // Verify orphaned state was persisted to store & logged under host.watch
      expect(history.at(-1)?.state).toBe('orphaned');
      expect(
        events.some(
          (e) =>
            e.domain === 'host.watch' &&
            e.event === 'watch.orphaned' &&
            e.fields.watchKind === 'process_exit',
        ),
      ).toBe(true);
    } finally {
      service.dispose();
      await freshRegistry.destroyAll();
    }
  });
});
