import { expect, it } from 'vitest';
import { handleGitWorkbenchRpc } from '../src/agent-host/git-handlers.js';

it.each(['git.checkout', 'git.createBranch'] as const)(
  '%s 拒绝显式工作树及重新作为工作区打开的托管目录',
  async (method) => {
    for (const worktreeId of ['managed', undefined]) {
      await expect(
        handleGitWorkbenchRpc(
          method,
          { workspaceId: 'ws', worktreeId, branch: 'other' },
          {
            resolveRoot: () => '/fixture/managed',
            isManaged: (root) => !worktreeId && root === '/fixture/managed',
            get logger(): never {
              throw new Error('不应进入 Git 写操作');
            },
          },
        ),
      ).rejects.toThrow('WORKTREE_BRANCH_MISMATCH');
    }
  },
);
