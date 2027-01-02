import type { Method, Output, Params } from '../shared/contracts.js';
import type { V0115DesktopApiExtension } from '../shared/contracts/channels-privacy.js';

type RpcCaller = <M extends Method>(method: M, params: Params<M>) => Promise<Output<M>>;

/** 构造 `window.kapibala.v0115` 预加载代理，保持 `preload/index.ts` 行数紧凑。 */
export function createV0115PreloadApi(call: RpcCaller): V0115DesktopApiExtension['v0115'] {
  return {
    sideAsk: (params) => call('collab.sideAsk', params),
    scanExternalHistory: (params) => call('collab.scanExternalHistory', params ?? {}),
    importExternalHistory: (params) => call('collab.importExternalHistory', params),
    getPrivacy: () => call('privacy.get', {}),
    savePrivacy: (params) => call('privacy.save', params),
    previewPrivacy: (params) => call('privacy.preview', params),
    sessionPrivacySummary: (params) => call('privacy.sessionSummary', params),
    listPools: () => call('pool.list', {}),
    addPoolAccount: (params) => call('pool.add', params),
    removePoolAccount: (params) => call('pool.remove', params),
    resetPoolAccount: (params) => call('pool.reset', params),
    queryBalance: (params) => call('pool.balance', params ?? {}),
    catalogStatus: () => call('catalog.status', {}),
    catalogRefresh: () => call('catalog.refresh', {}),
    catalogSuggestions: () => call('catalog.suggestions', {}),
    applyCatalogSuggestions: (params) => call('catalog.applySuggestions', params ?? {}),
    getVision: () => call('vision.get', {}),
    saveVision: (params) => call('vision.save', params),
    channelsStatus: () => call('channels.status', {}),
    saveChannel: (params) => call('channels.save', params),
    githubProbe: (params) => call('github.probe', params),
    githubIssues: (params) => call('github.issues', params),
    githubPrs: (params) => call('github.prs', params),
    githubPrDiff: (params) => call('github.prDiff', params),
    githubWrite: (params) => call('github.write', params),
  };
}
