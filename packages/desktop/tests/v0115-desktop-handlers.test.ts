import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EventLogger } from '@kiturone/kapibala';
import { afterEach, describe, expect, it } from 'vitest';
import { handleV0115DesktopRpc } from '../src/agent-host/handlers/channels-privacy.js';
import { V0115_PARAMS } from '../src/shared/contracts/channels-privacy.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('v0.1.15 desktop RPC handlers', () => {
  it('handles privacy, pool, catalog, vision, channels, external history scan, and github write guard', async () => {
    const homeDir = makeTempDir('kpbl-desk-v0115-');
    const workspaceDir = makeTempDir('kpbl-desk-ws-');
    const logger: EventLogger = {
      async record() {},
      async recordAudit() {},
    };
    const ctx = {
      homeDir,
      logger,
      resolveRoot: () => workspaceDir,
      getWorkspaceRoot: () => workspaceDir,
    };

    // 1. Privacy get / save / preview
    const privSave = await handleV0115DesktopRpc(
      'privacy.save',
      { config: { enabled: true, secrets: true, pii: true, customWords: ['ProjectX'] } },
      ctx,
    );
    expect(privSave.handled).toBe(true);
    const privPreview = await handleV0115DesktopRpc(
      'privacy.preview',
      {
        sampleText: 'ProjectX key sk-test-1234567890abcdef',
        config: { enabled: true, secrets: true, pii: true, customWords: ['ProjectX'] },
      },
      ctx,
    );
    const previewRes = privPreview.result as { redactedText: string; restoredText: string };
    expect(previewRes.redactedText).not.toContain('ProjectX');
    expect(previewRes.restoredText).toBe('ProjectX key sk-test-1234567890abcdef');

    // 2. Pool add / list / reset / remove (masks API key)
    const added = await handleV0115DesktopRpc(
      'pool.add',
      { providerGroup: 'deepseek', label: 'Primary', apiKey: 'sk-test-should-not-leak' },
      ctx,
    );
    const addedId = (added.result as { id: string }).id;
    const listed = await handleV0115DesktopRpc('pool.list', {}, ctx);
    expect(JSON.stringify(listed.result)).not.toContain('sk-test-should-not-leak');
    expect(
      (
        await handleV0115DesktopRpc(
          'pool.reset',
          { providerGroup: 'deepseek', accountId: addedId },
          ctx,
        )
      ).result,
    ).toEqual({
      reset: true,
    });
    expect(
      (
        await handleV0115DesktopRpc(
          'pool.remove',
          { providerGroup: 'deepseek', accountId: addedId },
          ctx,
        )
      ).result,
    ).toEqual({
      removed: true,
    });

    // 3. Catalog status (bundled fallback)
    const cat = await handleV0115DesktopRpc('catalog.status', {}, ctx);
    expect((cat.result as { source: string; modelCount: number }).source).toBe('bundled');

    // 4. Vision Bridge save disabled with empty modelId
    const vis = await handleV0115DesktopRpc(
      'vision.save',
      { config: { enabled: false, modelId: '' } },
      ctx,
    );
    expect((vis.result as { config: { enabled: boolean } }).config.enabled).toBe(false);

    // 5. Channels save & redacted status (never leaks secret)
    const ch = await handleV0115DesktopRpc(
      'channels.save',
      {
        channel: 'feishu',
        enabled: false,
        appId: 'cli_demo',
        appSecret: 'super_secret_feishu_val',
        ownerUserId: 'ou_owner',
      },
      ctx,
    );
    expect(JSON.stringify(ch.result)).not.toContain('super_secret_feishu_val');

    // 6. GitHub write without confirmation must fail closed
    await expect(
      handleV0115DesktopRpc(
        'github.write',
        {
          workspaceId: 'ws-1',
          action: 'comment_issue',
          number: 1,
          body: 'test',
          confirmedByUser: false,
        },
        ctx,
      ),
    ).rejects.toThrow(/人工确认/);

    // 7. External history scan returns clean empty list in fresh homeDir
    const scan = await handleV0115DesktopRpc('collab.scanExternalHistory', { source: 'all' }, ctx);
    expect((scan.result as { candidates: unknown[] }).candidates).toEqual([]);

    // 8. Live session privacy summary & models.dev catalog suggestions / apply
    const liveSummary = await handleV0115DesktopRpc(
      'privacy.sessionSummary',
      { sessionId: 'sess-empty-1' },
      ctx,
    );
    expect(liveSummary.result as { enabled: boolean; totalEntries: number }).toMatchObject({
      enabled: true,
      totalEntries: 0,
    });
    const sug = await handleV0115DesktopRpc('catalog.suggestions', {}, ctx);
    expect(Array.isArray((sug.result as { items: unknown[] }).items)).toBe(true);
    const applied = await handleV0115DesktopRpc('catalog.applySuggestions', {}, ctx);
    expect(typeof (applied.result as { appliedCount: number }).appliedCount).toBe('number');

    // 9. privacy.get / privacy.save 保留 customRules 且 channels.status 回显 enabledChatIds
    const privWithRules = await handleV0115DesktopRpc(
      'privacy.save',
      {
        config: {
          enabled: true,
          customRules: [{ id: 'r1', kind: 'CODE', pattern: 'PRJ-\\d{4}' }],
        },
      },
      ctx,
    );
    expect(
      (privWithRules.result as { config: { customRules?: unknown[] } }).config.customRules,
    ).toHaveLength(1);
    const privSaveWithoutRules = await handleV0115DesktopRpc(
      'privacy.save',
      { config: { enabled: true } },
      ctx,
    );
    expect(
      (privSaveWithoutRules.result as { config: { customRules?: unknown[] } }).config.customRules,
    ).toHaveLength(1);
    const chSaved = await handleV0115DesktopRpc(
      'channels.save',
      {
        channel: 'feishu',
        enabled: false,
        appId: 'cli_demo',
        enabledChatIds: ['oc_chat_1', 'oc_chat_2'],
      },
      ctx,
    );
    expect(
      (chSaved.result as { feishu: { enabledChatIds: string[] } }).feishu.enabledChatIds,
    ).toEqual(['oc_chat_1', 'oc_chat_2']);

    // 10. github.write 拒绝缺 number 或空 title
    await expect(
      handleV0115DesktopRpc(
        'github.write',
        {
          workspaceId: 'ws-1',
          action: 'comment_issue',
          number: 0,
          body: 'bad',
          confirmedByUser: true,
        },
        ctx,
      ),
    ).rejects.toThrow();
    await expect(
      handleV0115DesktopRpc(
        'github.write',
        {
          workspaceId: 'ws-1',
          action: 'create_pr',
          title: '   ',
          body: 'bad',
          confirmedByUser: true,
        },
        ctx,
      ),
    ).rejects.toThrow();

    // 11. github.write comment_issue 严格契约：不接受多余的 event 字段，缺 event 时通过校验
    expect(
      V0115_PARAMS['github.write'].safeParse({
        workspaceId: 'ws-1',
        action: 'comment_issue',
        number: 12,
        body: 'looks good',
        confirmedByUser: true,
      }).success,
    ).toBe(true);
    expect(
      V0115_PARAMS['github.write'].safeParse({
        workspaceId: 'ws-1',
        action: 'comment_issue',
        number: 12,
        event: 'comment',
        body: 'looks good',
        confirmedByUser: true,
      }).success,
    ).toBe(false);

    // 12. collab.sideAsk 活跃模型 ID 未命中配置时必须明确中止，不得静默回退到其他厂商默认模型
    await expect(
      handleV0115DesktopRpc(
        'collab.sideAsk',
        { workspaceId: 'ws-1', sessionId: 'sess-live-1', question: 'hi' },
        {
          ...ctx,
          getLiveSession: () => ({
            workspaceId: 'ws-1',
            getHistory: () => [],
            getActiveModel: () => 'DeepSeek Display Name (not an ID)',
          }),
        },
      ),
    ).rejects.toThrow(/避免上下文发往错误厂商/);

    // 13. privacy.sessionSummary 在活跃模型命中免脱敏白名单时返回 exemptModel: true
    await handleV0115DesktopRpc(
      'privacy.save',
      {
        config: {
          enabled: true,
          secrets: true,
          pii: true,
          unredactedProviders: ['deepseek-flash'],
        },
      },
      ctx,
    );
    const exemptRes = await handleV0115DesktopRpc(
      'privacy.sessionSummary',
      { sessionId: 'sess-live-2' },
      {
        ...ctx,
        getLiveSession: () => ({
          workspaceId: 'ws-1',
          getHistory: () => [],
          getActiveModel: () => 'deepseek-flash',
        }),
      },
    );
    expect(exemptRes.result as { enabled: boolean; exemptModel?: boolean }).toMatchObject({
      enabled: true,
      exemptModel: true,
    });
  });
});
