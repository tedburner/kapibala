import { contextBridge, ipcRenderer } from 'electron';
import type { DesktopAPI, Method, Notification, Output, Params } from '../shared/contracts.js';
import type {
  RemoteRelayProbeResult,
  RemoteSharingPatch,
  RemoteStatus,
} from '../shared/remote-contracts.js';
import type {
  RemoteHostList,
  RemotePhaseListener,
  RemoteWindowBinding,
  RemoteWindowMessage,
  RemoteWindowPhase,
} from '../shared/remote-window.js';
import { RpcEndpoint } from '../shared/rpc.js';
import { createV0115PreloadApi } from './v0115-api.js';
import { createV0116CollaborationPreloadApi, createV0116ReferencePreloadApi } from './v0116-api.js';
import { createV0118PreloadApi } from './v0118-api.js';

const bootstrapTheme: unknown = ipcRenderer.sendSync('kpbl:bootstrap-theme');
const initialMode = bootstrapTheme === 'dark' ? 'dark' : 'light';
let rpc: RpcEndpoint | undefined;
const listeners = new Set<(event: Notification) => void | Promise<void>>();
let initialFault: Notification | undefined;
let resolveReady!: () => void;
let rejectReady!: (error: Error) => void;
const ready = new Promise<void>((resolve, reject) => {
  resolveReady = resolve;
  rejectReady = reject;
});
void ready.catch(() => {});
// 冷启动窗口给主进程留足余量：要 spawn agent-host 子进程并完成工作区初始化才能回传握手。
// 本兜底只封顶「连接端口始终未投递也没有任何故障」的病态情形；真实失败由主进程随连接端口
// 投递 host.unavailable（见 main 的 connect()），到达后立即终止 ready 等待，不拖到这里。
// 注意：Windows CI 安装副本 smoke 的稳定失败并非启动慢，而是 8.3 短名里的 ~ 被 pathToFileURL
// 编码成 %7E、与 Chromium 帧 URL 的字面 ~ 不等，kpbl:ready 守卫静默拒绝、连接端口永不投递
// （见 main/url.ts 的 normalizeUrl）；放宽超时不是该失败的修复。
let requested = false;
let timeout: ReturnType<typeof setTimeout>;
/**
 * 常规启动由首个 onEvent 先登记消费者再握手，避免重载期间常驻宿主的通知抢在 React 前到达，
 * 被误判为无人消费的协议错误。独立调用 ready 或 RPC 的诊断页也可发起握手，同一文档只请求一次。
 */
function requestConnection(): Promise<void> {
  if (!requested) {
    requested = true;
    timeout = setTimeout(() => rejectReady(new Error('Host connection timeout')), 90000);
    ipcRenderer.send('kpbl:ready');
  }
  return ready;
}
ipcRenderer.once(
  'kpbl:connected',
  (event, identity: { hostInstanceId: string; controlEpoch: number }) => {
    if (
      !event.ports[0] ||
      typeof identity.hostInstanceId !== 'string' ||
      !Number.isSafeInteger(identity.controlEpoch)
    ) {
      rejectReady(new Error('Invalid host connection'));
      return;
    }
    const port = event.ports[0];
    rpc = new RpcEndpoint(
      identity,
      (frame) => port.postMessage(frame),
      async (notification) => {
        if (notification.type === 'host.unavailable') {
          initialFault = notification;
          // 连接前的故障必须终止 ready 等待，且不能因监听者在场而豁免：ViewClient 在模块
          // 顶层就订阅事件，故障到达时监听者恒在场，旧的「仅无监听者才 reject」分支实际
          // 从未生效，挂起的 RPC（如安装副本 smoke 的 getInfo）只能干等到兜底超时。
          // ready 已解析时 reject 是空操作；连接后的故障仍照常经 RPC 错误上报。
          rejectReady(new Error(notification.error.message));
        }
        if (!listeners.size) {
          // 尚无展示消费者：故障留待 onEvent 订阅时重放，其它事件无人消费即协议错误。
          if (notification.type === 'host.unavailable') return;
          throw new Error('No presentation consumer');
        }
        for (const listener of [...listeners]) await listener(notification);
      },
      undefined,
      () => {
        port.close();
        for (const listener of [...listeners])
          void Promise.resolve(
            listener({
              type: 'host.unavailable',
              error: {
                code: 'HOST_UNAVAILABLE',
                message: '控制连接已断开，正在清理；请核对历史后重新连接。',
              },
            }),
          ).catch(() => {});
      },
    );
    port.onmessage = (message) => {
      void rpc?.peer.receive(message.data);
    };
    port.onmessageerror = () => rpc?.peer.close('INVALID_FRAME');
    window.addEventListener(
      'unload',
      () => {
        rpc?.peer.close();
        port.close();
      },
      { once: true },
    );
    port.start();
    clearTimeout(timeout);
    resolveReady();
  },
);
async function call<M extends Method>(method: M, params: Params<M>): Promise<Output<M>> {
  await requestConnection();
  if (!rpc) throw new Error('Host unavailable');
  return rpc.call(method, params);
}
async function done<M extends Method>(method: M, params: Params<M>): Promise<void> {
  await call(method, params);
}
/**
 * 主窗口内嵌远端主机的专用 `MessagePort` 客户端（沙箱 preload 须保持单文件零 chunk 拆分）。
 * 失败边界：切换主机或端口断开时立即清空在途请求，防止旧主机的迟到回复落入新主机视图。
 */
const remotePort = (() => {
  interface PendingCall {
    resolve: (result: unknown) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }
  const pending = new Map<string, PendingCall>();
  const eventListeners = new Set<(message: RemoteWindowMessage) => void>();
  const phaseListeners = new Set<RemotePhaseListener>();
  const portWaiters: Array<(delivered: MessagePort) => void> = [];
  let remoteChannel: MessagePort | undefined;
  let activeHost: string | undefined;
  let seq = 0;

  const rejectPending = (reason: string): void => {
    for (const [id, waiting] of pending) {
      pending.delete(id);
      clearTimeout(waiting.timer);
      waiting.reject(new Error(reason));
    }
  };

  const whenPort = (): Promise<MessagePort> => {
    if (remoteChannel) return Promise.resolve(remoteChannel);
    return new Promise<MessagePort>((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = portWaiters.indexOf(waiter);
        if (index >= 0) portWaiters.splice(index, 1);
        reject(new Error('SERVICE_INVALIDATED'));
      }, 15_000);
      const waiter = (delivered: MessagePort): void => {
        clearTimeout(timer);
        resolve(delivered);
      };
      portWaiters.push(waiter);
    });
  };

  const receive = (raw: unknown): void => {
    if (typeof raw !== 'object' || raw === null) return;
    const message = raw as RemoteWindowMessage;
    if (message.kind === 'reply') {
      const waiting = pending.get(message.id);
      if (!waiting) return;
      pending.delete(message.id);
      clearTimeout(waiting.timer);
      if ('error' in message) waiting.reject(new Error(message.error));
      else waiting.resolve(message.result);
      return;
    }
    if (message.kind === 'phase') {
      const phase = message as RemoteWindowPhase;
      for (const listener of phaseListeners) listener(phase.phase, phase.reason, phase.transport);
      return;
    }
    for (const listener of eventListeners) listener(message);
  };

  ipcRenderer.on('kpbl:remote.port', (event, binding: { hostId: string }) => {
    const delivered = event.ports[0];
    if (!delivered) return;
    if (!activeHost || activeHost !== binding.hostId) return delivered.close();
    remoteChannel?.close();
    rejectPending('SERVICE_INVALIDATED');
    remoteChannel = delivered;
    delivered.onmessage = (message) => {
      if (remoteChannel === delivered) receive(message.data);
    };
    delivered.start();
    for (const waiter of portWaiters.splice(0)) waiter(delivered);
  });

  return {
    async call(method: string, params: unknown): Promise<unknown> {
      const host = activeHost;
      const channel = await whenPort();
      if (!host || activeHost !== host || remoteChannel !== channel)
        throw new Error('SERVICE_INVALIDATED');
      return await new Promise<unknown>((resolve, reject) => {
        seq += 1;
        const id = `${Date.now().toString(36)}-${seq.toString(36)}`;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error('HOST_UNAVAILABLE'));
        }, 35_000);
        pending.set(id, { resolve, reject, timer });
        channel.postMessage({ kind: 'call', id, method, params });
      });
    },
    reconnect(): void {
      remoteChannel?.postMessage({ kind: 'reconnect' });
    },
    reset(hostId?: string): void {
      activeHost = hostId;
      remoteChannel?.close();
      remoteChannel = undefined;
      rejectPending('SERVICE_INVALIDATED');
    },
    onEvent(listener: (message: RemoteWindowMessage) => void): () => void {
      eventListeners.add(listener);
      return () => {
        eventListeners.delete(listener);
      };
    },
    onPhase(listener: RemotePhaseListener): () => void {
      phaseListeners.add(listener);
      return () => {
        phaseListeners.delete(listener);
      };
    },
  };
})();

const api: DesktopAPI = {
  initialTheme: () => initialMode,
  ready: requestConnection,
  app: {
    getInfo: () => call('app.getInfo', {}),
    checkUpdate: () => call('app.checkUpdate', {}),
    downloadUpdate: () => call('app.downloadUpdate', {}),
    cancelUpdateDownload: () => done('app.cancelUpdateDownload', {}),
    requestQuit: () => done('app.requestQuit', {}),
    // 断连后 MessagePort 已关闭，重连必须走独立 IPC 通道而不能经已关闭的 rpc 端口。
    reconnect: () => ipcRenderer.invoke('kpbl:reconnect') as Promise<void>,
    reload: () => done('app.reload', {}),
    openExternal: (url) => done('app.openExternal', { url }),
    openInEditor: (params) => call('app.openInEditor', params),
    revealInFolder: (params) => done('app.revealInFolder', params),
    saveExportFile: (params) => call('app.saveExportFile', params),
  },
  preview: {
    // 预览内容不进 RPC 协议：只走主进程的短期登记表，返回独立来源地址给沙箱 iframe。
    url: (html) => ipcRenderer.invoke('kpbl:preview', html) as Promise<string>,
    // 本地图片同理：主进程按白名单扩展整读后回 data URL，渲染层不接触文件系统。
    file: (params) => ipcRenderer.invoke('kpbl:preview-file', params) as Promise<string>,
    pickElement: (targetUrl) =>
      ipcRenderer.invoke('kpbl:preview-pick-element', targetUrl) as Promise<
        import('../shared/preview-picker.js').PickedPreviewElement | null
      >,
  },
  preferences: {
    read: () => call('preferences.read', {}),
    update: (patch) =>
      done('preferences.update', typeof patch === 'string' ? { theme: patch } : patch),
  },
  workspace: {
    openDefault: () => call('workspace.openDefault', {}),
    pick: () => call('workspace.pick', {}),
    addProject: (params) => call('workspace.addProject', params),
    openRecent: (recentId) => call('workspace.openRecent', { recentId }),
    confirmTrust: (params) => call('workspace.confirmTrust', params),
    listFiles: (arg) =>
      call('workspace.listFiles', typeof arg === 'string' ? { workspaceId: arg } : arg),
    readFile: (params) => call('workspace.readFile', params),
  },
  settings: {
    read: (workspaceId) => call('settings.read', { workspaceId }),
    saveProfile: (params) => call('settings.saveProfile', params),
    saveProfiles: (params) => call('settings.saveProfiles', params),
    listModels: (params) => call('settings.listModels', params),
    setDefault: (profileId) => done('settings.setDefault', { profileId }),
    setPermissionMode: (mode) => done('settings.setPermissionMode', { mode }),
    setEnabled: (params) => done('settings.setEnabled', params),
    deleteProfile: (profileId) => done('settings.deleteProfile', { profileId }),
    testProfile: (profileId) => call('settings.testProfile', { profileId }),
    setRouting: (params) => done('settings.setRouting', params),
  },
  resources: {
    readMcp: (workspaceId) => call('resources.readMcp', { workspaceId }),
    saveMcpServer: (params) => call('resources.saveMcpServer', params),
    deleteMcpServer: (params) => call('resources.deleteMcpServer', params),
    toggleMcpServer: (params) => call('resources.toggleMcpServer', params),
    approveMcpServer: (params) => call('resources.approveMcpServer', params),
    revokeMcpServer: (params) => call('resources.revokeMcpServer', params),
    inspectMcpImport: (params) => call('resources.inspectMcpImport', params),
    importMcp: (params) => call('resources.importMcp', params),
    readSkills: (workspaceId) => call('resources.readSkills', { workspaceId }),
    setSkillsEnabled: (params) => call('resources.setSkillsEnabled', params),
    setSkillDisabled: (params) => call('resources.setSkillDisabled', params),
    inspectSkills: (workspaceId, scope) =>
      call('resources.inspectSkills', { workspaceId, ...(scope ? { scope } : {}) }),
    importSkills: (params) => call('resources.importSkills', params),
    installRemoteSkill: (params) => call('resources.installRemoteSkill', params),
    updateRemoteSkill: (params) => call('resources.updateRemoteSkill', params),
    uninstallRemoteSkill: (params) => call('resources.uninstallRemoteSkill', params),
    readPlugins: (workspaceId) => call('resources.readPlugins', { workspaceId }),
    togglePlugin: (params) => call('resources.togglePlugin', params),
    approveProjectPlugin: (params) => call('resources.approveProjectPlugin', params),
    readAgents: (workspaceId) => call('resources.readAgents', { workspaceId }),
    inspectAgent: (params) => call('resources.inspectAgent', params),
    scanAgentImports: (params) => call('resources.scanAgentImports', params),
    importAgents: (params) => call('resources.importAgents', params),
  },
  memory: {
    state: (workspaceId, sessionId) =>
      call('memory.state', {
        workspaceId,
        ...(sessionId ? { sessionId } : {}),
      }),
    write: (params) => call('memory.write', params),
    read: (params) => call('memory.read', params),
  },
  insights: {
    snapshot: (workspaceId, days, sessionId) =>
      call('insights.snapshot', {
        workspaceId,
        ...(days !== undefined ? { days } : {}),
        ...(sessionId ? { sessionId } : {}),
      }),
    rebuild: (workspaceId, sessionId) =>
      call('insights.rebuild', {
        workspaceId,
        ...(sessionId ? { sessionId } : {}),
      }),
  },
  session: {
    runtimeSubscribe: (subscriptionId) => call('session.runtimeSubscribe', { subscriptionId }),
    runtimeUnsubscribe: (subscriptionId) => done('session.runtimeUnsubscribe', { subscriptionId }),
    inspect: (params) => call('session.inspect', params),
    list: (workspaceId, page, query) =>
      call('session.list', { workspaceId, page: page ?? 1, query }),
    archived: (workspaceId, page) => call('session.archived', { workspaceId, page: page ?? 1 }),
    readArchived: (params) => call('session.readArchived', params),
    create: (arg, profileId) =>
      call(
        'session.create',
        typeof arg === 'string' ? { workspaceId: arg, ...(profileId ? { profileId } : {}) } : arg,
      ),
    open: (params) => call('session.open', params),
    close: (params) => done('session.close', params),
    archive: (params) => done('session.archive', params),
    restore: (params) => done('session.restore', params),
    delete: (params) => done('session.delete', params),
    configure: (params) => call('session.configure', params),
    rename: (params) => done('session.rename', params),
    pin: (params) => done('session.pin', params),
    evidence: (params) => call('session.evidence', params),
    contextInspect: (params) => call('session.contextInspect', params),
    branchWithSummary: (params) => call('session.branchWithSummary', params),
    answerQuestion: (params) => call('session.answerQuestion', params),
  },
  run: {
    start: (params) => call('run.start', params),
    regenerate: (params) => call('run.regenerate', params),
    cancel: (params) => call('run.cancel', params),
    status: (params) => call('run.status', params),
    swarm: (params) => call('run.swarm', params),
    command: (params) => call('run.command', params),
    commandList: () => call('run.commandList', {}),
    skillCatalog: (params) => call('run.skillCatalog', params),
  },
  approval: { reply: (params) => done('approval.reply', params) },
  reference: createV0116ReferencePreloadApi(call),
  collaboration: createV0116CollaborationPreloadApi(call),
  ...createV0118PreloadApi(call),
  projectTools: (params) => call('project.tools', params),
  bots: (params) => call('bots.workbench', params),
  checkpoint: {
    list: (params) => call('checkpoint.list', params),
    diff: (params) => call('checkpoint.diff', params),
    restore: (params) => call('checkpoint.restore', params),
  },
  worktree: {
    list: (arg) => call('worktree.list', typeof arg === 'string' ? { workspaceId: arg } : arg),
    checkout: (params) => call('worktree.checkout', params),
    create: (params) => call('worktree.create', params),
    status: (params) => call('worktree.status', params),
    diff: (params) => call('worktree.diff', params),
    previewMerge: (params) => call('worktree.previewMerge', params),
    applyMerge: (params) => call('worktree.applyMerge', params),
    remove: (params) => call('worktree.remove', params),
  },
  git: {
    status: (workspaceId, worktreeId) => call('git.status', { workspaceId, worktreeId }),
    stage: (params) => done('git.stage', params),
    unstage: (params) => done('git.unstage', params),
    discard: (params) => done('git.discard', params),
    branches: (workspaceId, worktreeId, offset) =>
      call('git.branches', { workspaceId, worktreeId, offset }),
    checkout: (params) => done('git.checkout', params),
    createBranch: (params) => done('git.createBranch', params),
    commit: (params) => call('git.commit', params),
    draftCommitMessage: (params) => call('git.draftCommitMessage', params),
  },
  v0115: createV0115PreloadApi(call),
  terminal: {
    listShells: (workspaceId) => call('terminal.listShells', { workspaceId }),
    ensure: (params) => call('terminal.ensure', params),
    create: (params) => call('terminal.create', params),
    write: (params) => done('terminal.write', params),
    resize: (params) => done('terminal.resize', params),
    clear: (params) => done('terminal.clear', params),
    close: (params) => call('terminal.close', params),
  },
  interaction: { reply: (params) => done('interaction.reply', params) },
  presentation: {
    subscribe: (params) => done('presentation.subscribe', params),
    unsubscribe: (params) => done('presentation.unsubscribe', params),
    resync: (params) => done('presentation.resync', params),
    installed: (params) => done('presentation.installed', params),
  },
  external: {
    harnesses: (workspaceId) => call('external.harnesses', workspaceId ? { workspaceId } : {}),
    saveHarness: (params) => call('external.saveHarness', params),
    resetHarness: (id) => call('external.resetHarness', { id }),
    toggleHarness: (params) => call('external.toggleHarness', params),
    deleteHarness: (id) => call('external.deleteHarness', { id }),
    testHarness: (params) => call('external.testHarness', params),
    quota: (params) => call('external.quota', params),
    list: (workspaceId) => call('external.list', { workspaceId }),
    open: (params) => call('external.open', params),
    snapshot: (params) => call('external.snapshot', params),
    subscribe: (params) => call('external.subscribe', params),
    unsubscribe: (subscriptionId) => done('external.unsubscribe', { subscriptionId }),
    prompt: (params) => call('external.prompt', params),
    setConfig: (params) => call('external.setConfig', params),
    approve: (params) => done('external.approve', params),
    cancel: (params) => done('external.cancel', params),
    close: (params) => done('external.close', params),
    archive: (params) => call('external.archive', params),
    unarchive: (params) => call('external.unarchive', params),
    archived: (workspaceId) => call('external.archived', { workspaceId }),
    delete: (params) => call('external.delete', params),
    rename: (params) => call('external.rename', params),
  },
  diagnostics: {
    queryLogs: (filter) => call('diagnostics.queryLogs', filter ?? {}),
    getLogStats: () => call('diagnostics.getLogStats', {}),
    openLogsDir: () => call('diagnostics.openLogsDir', {}),
    exportBundle: () => call('diagnostics.exportBundle', {}),
    reportClientError: (params) => done('diagnostics.reportClientError', params),
  },
  permissions: {
    list: (params) => call('permissions.list', params ?? {}),
    upsert: (params) => call('permissions.upsert', params),
    remove: (params) => call('permissions.remove', params),
    approveProject: (params) => call('permissions.approveProject', params),
  },
  hooks: {
    list: (params) => call('hooks.list', params ?? {}),
    toggle: (params) => call('hooks.toggle', params),
    approveProject: (params) => call('hooks.approveProject', params),
  },
  media: {
    stageBlob: async (params) => {
      const CHUNK_SIZE = 500_000;
      if (params.base64.length <= CHUNK_SIZE) {
        return call('media.stageBlob', params);
      }
      const uploadId = crypto.randomUUID();
      const total = Math.ceil(params.base64.length / CHUNK_SIZE);
      for (let index = 0; index < total; index++) {
        const chunk = params.base64.slice(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE);
        const res = await call('media.stageBlobChunk', {
          uploadId,
          index,
          total,
          chunk,
          ...(index === 0 && params.name ? { name: params.name } : {}),
          ...(index === 0 && params.sourcePath ? { sourcePath: params.sourcePath } : {}),
        });
        if (res.done && res.attachment) return res.attachment;
      }
      throw new Error('IMAGE_UPLOAD_INCOMPLETE');
    },
    stageWorkspaceFile: (params) => call('media.stageWorkspaceFile', params),
    readBlobDataUrl: async (params) => {
      const first = await call('media.readBlobDataUrl', { ...params, chunkIndex: 0 });
      if (first.dataUrl !== null) return first.dataUrl;
      if (!first.totalChunks || first.chunk === undefined) return null;
      const parts = [first.chunk];
      for (let i = 1; i < first.totalChunks; i++) {
        const next = await call('media.readBlobDataUrl', { ...params, chunkIndex: i });
        if (next.chunk === undefined) return null;
        parts.push(next.chunk);
      }
      return parts.join('');
    },
  },
  sandbox: {
    status: () => call('sandbox.status', {}),
  },
  automation: {
    list: () => call('automation.list', {}),
    create: (params) => call('automation.create', params),
    update: (params) => call('automation.update', params),
    delete: (params) => call('automation.delete', params),
    runNow: (params) => call('automation.runNow', params),
    history: (params) => call('automation.history', params ?? {}),
  },
  mcpOAuth: {
    status: (params) => call('mcp.oauthStatus', params),
    login: (params) => call('mcp.oauthLogin', params),
    logout: (params) => call('mcp.oauthLogout', params),
  },
  /** 远程访问：全部走固定 IPC 通道，页面不接触监听地址、端口或密钥。 */
  remote: {
    status: async () => (await ipcRenderer.invoke('kpbl:remote.status')) as RemoteStatus,
    enable: async () => (await ipcRenderer.invoke('kpbl:remote.enable')) as RemoteStatus,
    disable: async () => (await ipcRenderer.invoke('kpbl:remote.disable')) as RemoteStatus,
    invite: async () => (await ipcRenderer.invoke('kpbl:remote.invite')) as RemoteStatus,
    approvePairing: async (pairingId: string) =>
      (await ipcRenderer.invoke('kpbl:remote.approve-pairing', pairingId)) as RemoteStatus,
    denyPairing: async (pairingId: string) =>
      (await ipcRenderer.invoke('kpbl:remote.deny-pairing', pairingId)) as RemoteStatus,
    revoke: async (deviceKey: string) =>
      (await ipcRenderer.invoke('kpbl:remote.revoke', deviceKey)) as RemoteStatus,
    updateSharing: async (patch: RemoteSharingPatch) =>
      (await ipcRenderer.invoke('kpbl:remote.update-sharing', patch)) as RemoteStatus,
    probeRelay: async (url: string) =>
      (await ipcRenderer.invoke('kpbl:remote.probe-relay', url)) as RemoteRelayProbeResult,
    onStatus(listener: (status: RemoteStatus) => void) {
      const handler = (_event: unknown, status: unknown): void => {
        listener(status as RemoteStatus);
      };
      ipcRenderer.on('kpbl:remote.status', handler);
      return () => {
        ipcRenderer.removeListener('kpbl:remote.status', handler);
      };
    },
    hosts: async () => (await ipcRenderer.invoke('kpbl:remote.hosts')) as RemoteHostList,
    pairHost: async (link: string) =>
      (await ipcRenderer.invoke('kpbl:remote.pair-host', link)) as RemoteHostList,
    connectHost: async (hostId: string) =>
      (await ipcRenderer.invoke('kpbl:remote.connect-host', hostId)) as RemoteHostList,
    forgetHost: async (hostId: string) =>
      (await ipcRenderer.invoke('kpbl:remote.forget-host', hostId)) as RemoteHostList,
    openWindow: async (hostId: string) =>
      (await ipcRenderer.invoke('kpbl:remote.open-window', hostId)) as RemoteHostList,
    attachHost: async (hostId: string) => {
      remotePort.reset(hostId);
      return (await ipcRenderer.invoke('kpbl:remote.attach-host', hostId)) as RemoteWindowBinding;
    },
    detachHost: async () => {
      remotePort.reset();
      await ipcRenderer.invoke('kpbl:remote.detach-host');
    },
    callHost: (method, params) => remotePort.call(method, params),
    reconnectHost: () => remotePort.reconnect(),
    onHostEvent: (listener) => remotePort.onEvent(listener),
    onHostPhase: (listener) => remotePort.onPhase(listener),
    onHosts(listener: (list: RemoteHostList) => void) {
      const handler = (_event: unknown, list: unknown): void => {
        listener(list as RemoteHostList);
      };
      ipcRenderer.on('kpbl:remote.hosts', handler);
      return () => {
        ipcRenderer.removeListener('kpbl:remote.hosts', handler);
      };
    },
  },
  onEvent(listener) {
    if (listeners.size >= 16) throw new Error('Subscriber limit');
    listeners.add(listener);
    void requestConnection();
    if (initialFault) void Promise.resolve(listener(initialFault)).catch(() => {});
    return () => {
      listeners.delete(listener);
    };
  },
};
contextBridge.exposeInMainWorld('kapibala', api);
contextBridge.exposeInMainWorld('kapibalaDaemon', {
  prepareLocalConnect: () =>
    ipcRenderer.invoke('kpbl:daemon.prepare-local-connect') as Promise<{ readonly url: string }>,
});

contextBridge.exposeInMainWorld(
  'kpblReceipt',
  (host: string, key: string, operation?: string | null) =>
    ipcRenderer.sendSync('kpbl:remote.receipt', host, key, operation),
);
