import type {
  ViewImageAttachment,
  ViewRetryStatus,
  ViewTodoState,
} from '@kiturone/kapibala-host/view-model';
import { useEffect, useMemo, useState } from 'react';
import type { WorkspaceSpace } from '../stores/workspace-store-types.js';
import {
  type ComposerMediaBridge,
  LiveStatusStrip,
  OmniComposer,
  type PickerHarnessOption,
  type PickerModelOption,
  type PickerProviderOption,
  type ReferenceMessageHit,
  type ReferenceSessionCandidate,
  type SelectedExternalHarness,
} from '../surfaces/composer/index.js';
import type { RemoteWindowBridge } from './bridge.js';

export interface RemoteComposerDockProps {
  readonly bridge: RemoteWindowBridge | undefined;
  readonly activeSessionKey: string | null;
  readonly workspaceId: string | null;
  readonly spaces: readonly WorkspaceSpace[];
  readonly hasOpenSession: boolean;
  readonly activeSessionKind: 'native' | 'external';
  readonly running: boolean;
  readonly disabled: boolean;
  readonly externalReadonly: boolean;
  readonly readonlyLabel: string;
  readonly models: readonly PickerModelOption[];
  readonly providers: readonly PickerProviderOption[];
  readonly harnesses: readonly PickerHarnessOption[];
  readonly selectedModel?: PickerModelOption;
  readonly selectedHarness?: SelectedExternalHarness;
  readonly permissionMode: 'Approval' | 'Plan';
  readonly todos?: ViewTodoState;
  readonly retryStatus?: ViewRetryStatus;
  readonly worktreeBranch?: string;
  readonly onSelectModel: (profileId: string) => void;
  readonly onSelectHarness: (choice: SelectedExternalHarness) => void;
  readonly onSelectWorkspace: (space: WorkspaceSpace) => void;
  readonly onChangePermissionMode: (mode: 'Approval' | 'Plan') => void;
  readonly onSend: (text: string, attachments?: readonly ViewImageAttachment[]) => Promise<boolean>;
  readonly onCancel: () => void;
}

/**
 * 远程底部输入坞：直接复用本机 `LiveStatusStrip` 与 `OmniComposer`，
 * 并把图片暂存、`@` 文件/会话引用与外部代理额度查询统一经远程桥接转发到主机。
 */
export function RemoteComposerDock({
  bridge,
  activeSessionKey,
  workspaceId,
  spaces,
  hasOpenSession,
  activeSessionKind,
  running,
  disabled,
  externalReadonly,
  readonlyLabel,
  models,
  providers,
  harnesses,
  selectedModel,
  selectedHarness,
  permissionMode,
  todos,
  retryStatus,
  worktreeBranch,
  onSelectModel,
  onSelectHarness,
  onSelectWorkspace,
  onChangePermissionMode,
  onSend,
  onCancel,
}: RemoteComposerDockProps) {
  const [files, setFiles] = useState<readonly string[]>([]);

  useEffect(() => {
    if (!bridge || !workspaceId) {
      setFiles([]);
      return;
    }
    let cancelled = false;
    void (bridge.call('workspace.listFiles', { workspaceId }) as Promise<{ files?: string[] }>)
      .then((res) => {
        if (!cancelled) setFiles(Array.isArray(res?.files) ? res.files : []);
      })
      .catch(() => {
        if (!cancelled) setFiles([]);
      });
    return () => {
      cancelled = true;
    };
  }, [bridge, workspaceId]);

  const mediaBridge = useMemo<ComposerMediaBridge | undefined>(() => {
    if (!bridge) return undefined;
    return {
      stageBlob: (params) =>
        bridge.call('media.stageBlob', {
          base64: params.base64,
          ...(params.name ? { name: params.name } : {}),
        }) as Promise<ViewImageAttachment>,
      stageWorkspaceFile: (params) =>
        bridge.call('media.stageWorkspaceFile', {
          workspaceId: params.workspaceId,
          relativePath: params.relativePath,
        }) as Promise<ViewImageAttachment>,
    };
  }, [bridge]);

  return (
    <div className="kpbl-composer-dock">
      <div aria-hidden="true" className="kpbl-composer-fade-mask" />
      <div className="kpbl-composer-stack">
        <LiveStatusStrip
          sessionKey={activeSessionKey}
          todos={todos}
          retryStatus={retryStatus}
          worktreeBranch={worktreeBranch}
        />
        <OmniComposer
          sessionKey={activeSessionKey}
          workspaceId={workspaceId}
          spaces={spaces}
          isOpenedSession={hasOpenSession}
          isRunning={running}
          busy={disabled}
          mediaBridge={mediaBridge}
          models={models}
          providers={providers}
          harnesses={harnesses}
          selectedModel={selectedHarness ? undefined : selectedModel}
          selectedHarness={selectedHarness}
          permissionMode={permissionMode}
          canSwitchPermissionMode={hasOpenSession && activeSessionKind === 'native'}
          onSelectPermissionMode={(mode) => {
            if (mode === 'Approval' || mode === 'Plan') onChangePermissionMode(mode);
          }}
          files={files}
          onLoadReferenceCandidates={async (wsId) => {
            const res = (await bridge?.call('reference.candidates', {
              workspaceId: wsId,
            })) as { items?: ReferenceSessionCandidate[] } | undefined;
            return Array.isArray(res?.items) ? res.items : [];
          }}
          onSearchReferences={async (wsId, query) => {
            const res = (await bridge?.call('reference.search', {
              workspaceId: wsId,
              query,
            })) as { hits?: ReferenceMessageHit[] } | undefined;
            return Array.isArray(res?.hits) ? res.hits : [];
          }}
          queryQuota={
            bridge
              ? (harnessId) => bridge.call('external.quota', { harnessId }) as Promise<never>
              : undefined
          }
          readonlyArchiveActionLabel={externalReadonly ? readonlyLabel : undefined}
          onSelectModel={onSelectModel}
          onSelectHarness={onSelectHarness}
          onSelectWorkspace={onSelectWorkspace}
          onSend={(payload) => onSend(payload.text, payload.attachments)}
          onCancel={onCancel}
        />
      </div>
    </div>
  );
}
