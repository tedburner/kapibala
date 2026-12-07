import { describe, expect, it } from 'vitest';
import {
  type MemoryFileInfo,
  type MemoryFileStore,
  createMemoryTools,
  normalizeMemoryPath,
} from '../src/capabilities/tools/builtin/memory.js';

/** 内存实现；写入内容按文件名保存，便于断言工具语义而非宿主磁盘行为。 */
function createStore(): MemoryFileStore {
  const files = new Map<string, string>();
  return {
    indexPath: 'MEMORY.md',
    maxIndexLines: 200,
    maxIndexBytes: 25_000,
    async read(path = 'MEMORY.md') {
      const content = files.get(path);
      if (content === undefined) return undefined;
      return {
        content,
        truncated: false,
        bytes: Buffer.byteLength(content),
        lines: content.split('\n').length,
      };
    },
    async list(): Promise<readonly MemoryFileInfo[]> {
      return [...files.entries()].map(([path, content]) => ({
        path,
        bytes: Buffer.byteLength(content),
        lines: content.split('\n').length,
      }));
    },
    async write(path, content) {
      files.set(path, content);
      return { bytes: Buffer.byteLength(content), lines: content.split('\n').length };
    },
    async remove(path) {
      return files.delete(path);
    },
  };
}

describe('memory tools', () => {
  it('reads the index with the topic file list and writes notes', async () => {
    const store = createStore();
    await store.write('MEMORY.md', '# Memory\n');
    const [read, write] = createMemoryTools(store);
    const readResult = await read.execute({}, { rootDir: '/tmp' });
    expect(readResult.path).toBe('MEMORY.md');
    expect(readResult.content).toBe('# Memory\n');
    const written = await write.execute(
      { path: 'decisions.md', content: '# Decisions\n' },
      { rootDir: '/tmp' },
    );
    expect(written).toMatchObject({ path: 'decisions.md', bytes: 12, deleted: false });
    const listed = await read.execute({ path: 'decisions.md' }, { rootDir: '/tmp' });
    expect(listed.content).toBe('# Decisions\n');
    expect(listed.files.map((file) => file.path)).toEqual(['MEMORY.md', 'decisions.md']);
  });

  it('blocks obvious credentials and unsafe paths before touching the store', async () => {
    const [read, write] = createMemoryTools(createStore());
    expect(() => normalizeMemoryPath('../evil.md', 'MEMORY.md')).toThrow();
    expect(() => normalizeMemoryPath('/abs.md', 'MEMORY.md')).toThrow();
    expect(() => normalizeMemoryPath('nested/a.md', 'MEMORY.md')).toThrow();
    expect(
      write.validateInput?.({ content: 'token: ghp_abcdefghijklmnopqrstuvwxyz' }),
    ).toMatchObject({ valid: false });
    await expect(
      write.execute({ content: 'key sk-abcdefgh12345678' }, { rootDir: '/tmp' }),
    ).rejects.toThrow(/凭证|credential/u);
    await expect(read.execute({ path: 'missing.md' }, { rootDir: '/tmp' })).rejects.toThrow(
      /not found|不存在/u,
    );
  });

  it('deletes notes and reports missing deletions', async () => {
    const store = createStore();
    await store.write('MEMORY.md', '# Memory\n');
    const [, write] = createMemoryTools(store);
    expect(await write.execute({ delete: true }, { rootDir: '/tmp' })).toMatchObject({
      deleted: true,
      path: 'MEMORY.md',
    });
    await expect(write.execute({ delete: true }, { rootDir: '/tmp' })).rejects.toThrow(
      /not found|不存在/u,
    );
  });
});
