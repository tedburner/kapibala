import { useEffect, useRef, useState } from 'react';
import type { DesktopAPI } from '../../../shared/contracts.js';
import type { TranslationKey } from '../../../shared/i18n/index.js';
import type { RemoteHostList, RemoteHostSummary } from '../../../shared/remote-window.js';
import { useI18n } from '../../i18n.js';
import { withSettingsWatchdog } from './settings-helpers.js';

type RemoteBridge = DesktopAPI['remote'];

/**
 * 取出 preload 注入的远程桥接面。
 * 前置约束：旧版壳层可能没有远程桥接；这种情况返回 `undefined`，页面降级为只读提示。
 */
function resolveBridge(): RemoteBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window.kapibala as DesktopAPI | undefined)?.remote;
}

/** 阶段文案：与连接阶段一一对应，未知阶段按未连接处理。 */
export function phaseLabelKey(host: RemoteHostSummary): TranslationKey {
  if (host.phase === 'connected') return 'remote.hostsConnected';
  if (host.phase === 'connecting') return 'remote.hostsConnecting';
  if (host.phase === 'pairing') return 'remote.hostsPairing';
  if (host.phase === 'failed') return 'remote.hostsFailed';
  return 'remote.hostsIdle';
}

/** 阶段圆点：只有已连接是成功态，失败是危险态，等待确认是警告态。 */
export function phaseStatus(host: RemoteHostSummary): 'success' | 'danger' | 'warning' | 'offline' {
  if (host.phase === 'connected') return 'success';
  if (host.phase === 'failed') return 'danger';
  if (host.phase === 'pairing') return 'warning';
  return 'offline';
}

/**
 * 把 IPC 失败翻成页面文案。
 * 前置约束：Electron 会在拒绝信息里包裹一层「Error invoking remote method …」，
 *   因此按固定码做子串匹配，而不是比较整段消息。
 */
function translatePairingError(
  message: string,
  t: (key: TranslationKey, params?: Readonly<Record<string, string | number>>) => string,
): string {
  if (message.includes('PAIRING_LINK_UNSUPPORTED_HOST')) return t('remote.hostsLinkUnsupported');
  if (message.includes('PAIRING_LINK_INVALID')) return t('remote.hostsLinkInvalid');
  if (message.includes('PAIRING_BUSY')) return t('remote.hostsPairing');
  if (message.includes('REMOTE_HOST_LIMIT')) return t('remote.hostsLimit');
  return message;
}

/**
 * 设置页和侧栏按需订阅同一份主进程快照。配对请求返回时可能还在等对端确认，
 * 只有主进程已保存且连接成功的主机才允许清空原链接，失败时保留输入供重试。
 */
export function useRemoteHosts(active = true) {
  const { t } = useI18n();
  const [list, setList] = useState<RemoteHostList>({ hosts: [] });
  const [link, setLink] = useState('');
  const [loading, setLoading] = useState(true);
  const revision = useRef(0);
  const [pairing, setPairing] = useState<{ hostId: string; input?: string }>();
  const candidate = list.hosts.find((item) => item.provisional && item.phase !== 'failed');
  const target = candidate ?? list.hosts.find((item) => item.hostId === pairing?.hostId);
  const pairingBusy = Boolean(candidate);
  useEffect(() => {
    if (!pairing?.input || target?.hostId !== pairing.hostId) return;
    if (target.phase === 'connected' && !target.provisional) {
      setLink((current) => (current === pairing.input ? '' : current));
    }
    if (target.phase === 'connected' || target.phase === 'failed') {
      setPairing({ hostId: pairing.hostId });
    }
  }, [target, pairing]);
  const [error, setError] = useState('');
  const [pending, setPending] = useState<string>();

  useEffect(() => {
    if (!active) return;
    const bridge = resolveBridge();
    if (!bridge) {
      setError(t('remote.bridgeMissing'));
      setLoading(false);
      return;
    }
    // 首次读取可能晚于配对推送返回，旧列表不得覆盖已经确认的连接。
    const version = ++revision.current;
    const unsubscribe = bridge.onHosts((next) => {
      revision.current++;
      setList(next);
      setLoading(false);
    });
    void withSettingsWatchdog(bridge.hosts(), t('remote.timeout')).then(
      (next) => {
        if (version !== revision.current) return;
        setList(next);
        setLoading(false);
      },
      () => {
        if (version !== revision.current) return;
        setError(t('remote.hostsLoadFailed'));
        setLoading(false);
      },
    );
    return () => {
      revision.current++;
      unsubscribe();
    };
  }, [active, t]);

  /** 所有写操作串行执行；成功后用主进程返回的整份列表替换本地状态。 */
  async function run(key: string, task: (bridge: RemoteBridge) => Promise<RemoteHostList>) {
    const bridge = resolveBridge();
    if (!bridge || pending) return false;
    if (key === 'pair') setPairing(undefined);
    setPending(key);
    setError('');
    try {
      const result = await withSettingsWatchdog(task(bridge), t('remote.timeout'));
      // 移除主机时可能先收到关窗推送，最终结果还包含配对记录的删除。
      revision.current++;
      setList(result);
      setLoading(false);
      const candidate = result.hosts.find((host) => host.provisional);
      if (key === 'pair' && candidate) setPairing({ hostId: candidate.hostId, input: link });
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : t('remote.unknownError');
      setError(translatePairingError(message, t));
      return false;
    } finally {
      setPending(undefined);
    }
  }

  function pair(): void {
    const value = link.trim();
    if (!value || pairingBusy) return;
    void run('pair', (bridge) => bridge.pairHost(value));
  }

  return { list, link, setLink, target, pairingBusy, loading, pending, error, setError, run, pair };
}
