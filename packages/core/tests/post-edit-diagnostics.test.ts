import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { editFileTool, writeFileTool } from '../src/capabilities/tools/builtin/fs.js';
import { multiEditTool } from '../src/capabilities/tools/builtin/multi-edit.js';
import type { FileMutationEvent } from '../src/capabilities/tools/index.js';

const tempDirs: string[] = [];

function tempWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-post-edit-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

describe('PostEditDiagnosticsHook', () => {
  it('在 write_file / edit_file / multi_edit 写盘成功后回调绝对路径、完整内容与 SHA-256', async () => {
    const root = tempWorkspace();
    const events: FileMutationEvent[] = [];
    const ctx = {
      rootDir: root,
      onFilesMutated: (event: FileMutationEvent) => {
        events.push(event);
      },
    };

    await writeFileTool.execute({ path: 'src/a.ts', content: 'const a = 1;\n' }, ctx);
    expect(events).toHaveLength(1);
    expect(path.isAbsolute(events[0]!.path)).toBe(true);
    expect(events[0]!.content).toBe('const a = 1;\n');
    expect(events[0]!.contentSha256).toBe(
      createHash('sha256').update('const a = 1;\n', 'utf8').digest('hex'),
    );

    await editFileTool.execute(
      { path: 'src/a.ts', targetContent: 'const a = 1;', replacementContent: 'const a = 2;' },
      ctx,
    );
    expect(events).toHaveLength(2);
    expect(events[1]!.content).toBe('const a = 2;\n');

    await multiEditTool.execute(
      {
        path: 'src/a.ts',
        edits: [{ old_string: 'const a = 2;', new_string: 'const a = 3;' }],
      },
      ctx,
    );
    expect(events).toHaveLength(3);
    expect(events[2]!.content).toBe('const a = 3;\n');
    expect(events[2]!.contentSha256).toBe(
      createHash('sha256').update('const a = 3;\n', 'utf8').digest('hex'),
    );
  });

  it('回调抛错或异步拒绝都不改变写盘结果', async () => {
    const root = tempWorkspace();
    const throwing = {
      rootDir: root,
      onFilesMutated: () => {
        throw new Error('diagnostics failed');
      },
    };
    await expect(
      writeFileTool.execute({ path: 'throw.ts', content: 'ok\n' }, throwing),
    ).resolves.toMatchObject({ content: expect.stringContaining('Successfully wrote') });
    expect(fs.readFileSync(path.join(root, 'throw.ts'), 'utf8')).toBe('ok\n');

    const rejecting = {
      rootDir: root,
      onFilesMutated: async () => {
        throw new Error('async diagnostics failed');
      },
    };
    await expect(
      writeFileTool.execute({ path: 'reject.ts', content: 'ok\n' }, rejecting),
    ).resolves.toBeTruthy();
    expect(fs.readFileSync(path.join(root, 'reject.ts'), 'utf8')).toBe('ok\n');
  });
});
