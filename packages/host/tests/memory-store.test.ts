import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ProjectMemoryStore } from '../src/host/memory/store.js';

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-memory-'));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function createStore(): ProjectMemoryStore {
  const workspace = path.join(root, 'project');
  fs.mkdirSync(workspace, { recursive: true });
  return new ProjectMemoryStore({
    homeDirectory: root,
    workspaceRoot: workspace,
    projectRootMode: 'exact',
  });
}

describe('project memory store', () => {
  it('writes, reads and lists topic notes under the project memory root', async () => {
    const store = createStore();
    await store.write('MEMORY.md', '# Memory\n- use pnpm\n');
    await store.write('decisions.md', '# Decisions\n- ESM only\n');
    const state = await store.readIndex();
    expect(state.exists).toBe(true);
    expect(state.content).toBe('# Memory\n- use pnpm\n');
    expect(state.files.map((file) => file.path)).toEqual(['MEMORY.md', 'decisions.md']);
    const note = await store.read('decisions.md');
    expect(note?.content).toBe('# Decisions\n- ESM only\n');
    expect(await store.read('missing.md')).toBeUndefined();
  });

  it('creates a topic without replacing a file created by another store instance', async () => {
    const first = createStore();
    const second = createStore();
    await first.write('decisions.md', '# Original\n', { createOnly: true });
    await expect(
      second.write('decisions.md', '# Conflicting draft\n', { createOnly: true }),
    ).rejects.toThrow('MEMORY_ALREADY_EXISTS');
    expect((await first.read('decisions.md'))?.content).toBe('# Original\n');
    expect(fs.readdirSync(first.root)).toEqual(['decisions.md']);
    await second.write('decisions.md', '# Explicit edit\n');
    expect((await first.read('decisions.md'))?.content).toBe('# Explicit edit\n');
  });

  it('truncates the injected index to 200 lines and 25 KB', async () => {
    const store = createStore();
    await store.write(
      'MEMORY.md',
      `${Array.from({ length: 260 }, (_, i) => `line-${i}`).join('\n')}\n`,
    );
    const injection = store.readInjectionSync();
    expect(injection).toBeDefined();
    const lines = injection!.split('\n');
    expect(lines.length).toBeLessThanOrEqual(203);
    expect(injection).toContain('truncated to 200 lines');
    const big = Array.from({ length: 120 }, () => 'x'.repeat(300)).join('\n');
    await store.write('MEMORY.md', big);
    expect(Buffer.byteLength(store.readInjectionSync()!, 'utf8')).toBeLessThan(26_000);
  });

  it('rejects path traversal and obvious credentials', async () => {
    const store = createStore();
    await expect(store.write('../escape.md', 'x')).rejects.toThrow();
    await expect(store.write('nested/inner.md', 'x')).rejects.toThrow();
    await expect(store.write('MEMORY.md', 'api_key = sk-abcdefgh12345678')).rejects.toThrow(
      /credential|凭证/u,
    );
    expect(fs.existsSync(path.join(store.root, '..', 'escape.md'))).toBe(false);
  });

  it('removes notes and reports missing deletions', async () => {
    const store = createStore();
    await store.write('MEMORY.md', '# Memory\n');
    expect(await store.remove('MEMORY.md')).toBe(true);
    expect(await store.remove('MEMORY.md')).toBe(false);
    expect((await store.readIndex()).exists).toBe(false);
  });
});
