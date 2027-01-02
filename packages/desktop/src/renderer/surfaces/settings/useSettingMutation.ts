import { useCallback, useRef, useState } from 'react';
import { useI18n } from '../../i18n.js';
import { withSettingsWatchdog } from './settings-helpers.js';

/**
 * 设置页通用异步变更事务入参。
 */
export interface SettingMutationOptions {
  /** 宿主断连时禁止发起写入，避免无效等待与误导性超时。 */
  readonly hostDown?: boolean;
  /** 变更成功后重新拉取配置快照的回调。 */
  readonly reload?: () => Promise<void>;
  /** 统一错误上报通道（通常接入设置顶栏或 Toast）。 */
  readonly report?: (message: string) => void;
}

const CJK_CHAR_RE = /[\u4e00-\u9fff]/;

const EN_ERROR_CODE_MESSAGES: Readonly<Record<string, string>> = {
  PROFILE_UNAVAILABLE: 'The selected model profile is no longer available.',
  TRUST_REQUIRED: 'Workspace trust is required before saving this setting.',
  FORBIDDEN: 'Permission denied for this settings operation.',
  HOST_UNAVAILABLE: 'Local host is unavailable. Reconnect and try again.',
  INVALID_PARAMS: 'Invalid settings parameters.',
};

/**
 * 将宿主返回的异常消息按当前界面语言安全本地化：
 * 英文模式下若宿主抛出中文消息，优先按稳定错误码映射，未知错误回落到英文兜底文案，
 * 避免英文界面混入中文宿主报错。
 */
export function formatSettingMutationError(
  error: unknown,
  locale: 'zh-CN' | 'en',
  fallback: string,
): string {
  const code =
    typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
      ? error.code
      : undefined;
  const rawMessage = error instanceof Error ? error.message.trim() : '';
  if (locale === 'en') {
    if (code && EN_ERROR_CODE_MESSAGES[code]) return EN_ERROR_CODE_MESSAGES[code];
    if (rawMessage && !CJK_CHAR_RE.test(rawMessage)) return rawMessage;
    return fallback;
  }
  return rawMessage || fallback;
}

/**
 * 统一封装设置页的异步保存事务：
 * - 使用同步 `useRef` 集合锁防重入：同一 `key` 在途时直接短路拒绝，多 `key` 并发互不覆盖状态；
 * - 统一套用 `withSettingsWatchdog` 防止宿主无响应时控件永久锁死；
 * - 失败时保留用户草稿，并按当前界面语言本地化上报错误。
 */
export function useSettingMutation({ hostDown = false, reload, report }: SettingMutationOptions) {
  const { locale } = useI18n();
  const inFlightRef = useRef<Set<string>>(new Set());
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(() => new Set());

  const run = useCallback(
    async <T>(
      key: string,
      task: () => Promise<T>,
      messages: { readonly timeout: string; readonly failure: string },
    ): Promise<T | undefined> => {
      if (typeof window === 'undefined' || !window.kapibala || hostDown) return undefined;
      if (inFlightRef.current.has(key)) return undefined;
      inFlightRef.current.add(key);
      setBusyKeys(new Set(inFlightRef.current));
      try {
        const result = await withSettingsWatchdog(task(), messages.timeout);
        await reload?.();
        return result;
      } catch (error) {
        report?.(formatSettingMutationError(error, locale, messages.failure));
        return undefined;
      } finally {
        inFlightRef.current.delete(key);
        setBusyKeys(new Set(inFlightRef.current));
      }
    },
    [hostDown, locale, reload, report],
  );

  return {
    busyKeys,
    isBusy: (key?: string) => (key === undefined ? busyKeys.size > 0 : busyKeys.has(key)),
    run,
  };
}
