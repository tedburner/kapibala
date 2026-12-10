import os from 'node:os';
import type { PresentationState } from '@kiturone/kapibala-host/view-model';
import { describe, expect, it } from 'vitest';
import { TerminalService } from '../src/agent-host/terminal-service.js';
import { isAllowedRemoteImageUrl } from '../src/main/url.js';
import { projectNativeThread } from '../src/renderer/adapters/unified-thread.js';

describe('isAllowedRemoteImageUrl (SSRF 阻断回归)', () => {
  it('阻断本机回环、云元数据、RFC1918 内网与本地 IPv6 地址', () => {
    const blocked = [
      'http://localhost/img.png',
      'https://sub.localhost/img.png',
      'http://127.0.0.1/img.png',
      'http://127.0.0.2:8080/a.jpg',
      'http://0.0.0.0/a.png',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.1/internal.png',
      'http://172.16.0.5/internal.png',
      'http://172.31.255.254/internal.png',
      'http://192.168.1.1/router.png',
      'http://[::1]/img.png',
      'http://[::]/img.png',
      'http://[fe80::1]/img.png',
      'http://[fc00::1]/img.png',
      'http://[fd12:3456::1]/img.png',
      'http://[::ffff:127.0.0.1]/img.png',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:image/png;base64,AAAA',
    ];
    for (const url of blocked) {
      expect(isAllowedRemoteImageUrl(url), `expected blocked: ${url}`).toBe(false);
    }
  });

  it('放行公网 HTTP(S) 远程图片地址', () => {
    const allowed = [
      'https://example.com/img.png',
      'http://cdn.example.org/assets/logo.webp',
      'https://93.184.216.34/pic.jpg',
      'https://[2606:2800:220:1:248:1893:25c8:1946]/pic.png',
    ];
    for (const url of allowed) {
      expect(isAllowedRemoteImageUrl(url), `expected allowed: ${url}`).toBe(true);
    }
  });
});

describe('TerminalService 安全错误脱敏回归', () => {
  it('PTY 原生模块加载失败时不向渲染层泄漏宿主绝对路径', async () => {
    const service = new TerminalService({
      ptyLoader: async () => {
        throw new Error('dlopen(/Users/secret/app/node_modules/node-pty/build/Release/pty.node)');
      },
      shellDetector: () => [
        { id: 'zsh', label: 'zsh', executable: '/bin/zsh', args: ['-l'], isDefault: true },
      ],
    });
    const snap = await service.create({
      workspaceId: 'ws-1',
      sessionKey: 'native:ws-1:conv-1',
      cwd: os.tmpdir(),
    });
    expect(snap.unavailableReason).toBeDefined();
    expect(snap.unavailableReason).not.toContain('/Users/secret');
    expect(snap.unavailableReason).not.toContain('dlopen');
    expect(snap.terminals[0]?.unavailableReason).not.toContain('/Users/secret');
    await service.dispose();
  });

  it('PTY spawn 失败时不向渲染层泄漏底层路径与原始异常消息', async () => {
    const service = new TerminalService({
      ptyLoader: async () => ({
        spawn: () => {
          throw new Error('posix_spawnp failed for /opt/private/bin/zsh');
        },
      }),
      shellDetector: () => [
        { id: 'zsh', label: 'zsh', executable: '/bin/zsh', args: ['-l'], isDefault: true },
      ],
    });
    const snap = await service.create({
      workspaceId: 'ws-1',
      sessionKey: 'native:ws-1:conv-2',
      cwd: os.tmpdir(),
    });
    expect(snap.unavailableReason).toBeDefined();
    expect(snap.unavailableReason).not.toContain('/opt/private');
    expect(snap.unavailableReason).not.toContain('posix_spawnp');
    expect(snap.terminals[0]?.unavailableReason).not.toContain('/opt/private');
    await service.dispose();
  });
});

describe('unified-thread 历史轮次引用稳定性回归', () => {
  function makePresentation(streamingText: string, streamingRev: number): PresentationState {
    return {
      identity: {
        conversationId: 'conv-stable',
        branchId: 'main',
        viewEpoch: 1,
      },
      sequence: streamingRev,
      order: ['u1', 'a1', 'u2', 'a2'],
      messages: [
        {
          id: 'u1',
          role: 'user',
          state: 'completed',
          persisted: true,
          blocks: [
            { id: 'u1-b1', kind: 'text', text: '第一轮问题', state: 'completed', revision: 1 },
          ],
        },
        {
          id: 'a1',
          role: 'assistant',
          state: 'completed',
          persisted: true,
          blocks: [
            { id: 'a1-b1', kind: 'text', text: '第一轮回答', state: 'completed', revision: 1 },
          ],
        },
        {
          id: 'u2',
          role: 'user',
          state: 'completed',
          persisted: true,
          blocks: [
            { id: 'u2-b1', kind: 'text', text: '第二轮问题', state: 'completed', revision: 1 },
          ],
        },
      ],
      pendingMessages: [
        {
          id: 'a2',
          role: 'assistant',
          state: 'streaming',
          persisted: false,
          blocks: [
            {
              id: 'a2-b1',
              kind: 'text',
              text: streamingText,
              state: 'streaming',
              revision: streamingRev,
            },
          ],
        },
      ],
      expanded: {},
      operation: { id: 'op-1', phase: 'running' },
      todos: { items: [], revision: 0 },
      notices: [],
    };
  }

  it('流式 token 增量更新时，已完成的历史 UnifiedTurn 保持严格引用不变', () => {
    const first = projectNativeThread({
      workspaceId: 'ws-1',
      workspaceName: 'Demo',
      conversationId: 'conv-stable',
      presentation: makePresentation('Hello', 2),
    });
    const second = projectNativeThread({
      workspaceId: 'ws-1',
      workspaceName: 'Demo',
      conversationId: 'conv-stable',
      presentation: makePresentation('Hello world!', 3),
    });

    expect(first.turns).toHaveLength(2);
    expect(second.turns).toHaveLength(2);
    expect(second.turns[0]).toBe(first.turns[0]);
    expect(second.turns[1]).not.toBe(first.turns[1]);
    expect(second.turns[1]?.proseBlocks[0]?.text).toBe('Hello world!');
  });
});
