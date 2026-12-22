import { useEffect, useRef, useState } from 'react';
import { formatPickedElementForComposer } from '../../../shared/preview-picker.js';
import { useI18n } from '../../i18n.js';
import { useSessionStore } from '../../stores/index.js';
import { Badge, Button, MiddleTruncate } from '../../ui/index.js';

/** 外部非回环 URL 隔离引导卡片（从 `PreviewTab.tsx` 拆分以维持 ≤ 450 行防线）。 */
export function PreviewExternalUrlCard({
  reason,
  normalizedUrl,
  onOpenExternal,
}: {
  readonly reason: string;
  readonly normalizedUrl: string;
  readonly onOpenExternal: (url: string) => void;
}) {
  const { t } = useI18n();
  return (
    <div className="kpbl-preview-card">
      <Badge tone="info" icon="globe">
        {t('preview.externalIsolationBadge')}
      </Badge>
      <div className="kpbl-setting-row-title">{t('preview.externalCardTitle')}</div>
      <p className="kpbl-field-hint">{reason}</p>
      <MiddleTruncate text={normalizedUrl} mono maxChars={52} />
      <Button
        variant="solid"
        size="sm"
        leadingIcon="arrow-square-out"
        onClick={() => onOpenExternal(normalizedUrl)}
      >
        {t('preview.openExternalBtn')}
      </Button>
    </div>
  );
}

/**
 * 预览面板元素拾取（Design Mode）Hook：
 * 经受控 Main 进程 IPC 对已校验的沙箱或本机回环预览子帧执行一次性只读拾取，并将结果贴入当前会话输入框草稿。
 */
export function usePreviewElementPicker(draftScope?: string, onReport?: (message: string) => void) {
  const { locale } = useI18n();
  const [pickingElement, setPickingElement] = useState(false);
  const pickingRef = useRef(false);
  const request = useRef(0);

  const cancelPick = () => {
    const picker = typeof window !== 'undefined' ? window.kapibala?.preview.pickElement : undefined;
    request.current++;
    pickingRef.current = false;
    setPickingElement(false);
    if (picker) void picker('').catch(() => {});
  };

  useEffect(() => {
    if (!draftScope && !useSessionStore.getState().activeThread) return;
    setPickingElement(false);
    return () => {
      request.current++;
      if (pickingRef.current) {
        pickingRef.current = false;
        const picker =
          typeof window !== 'undefined' ? window.kapibala?.preview.pickElement : undefined;
        if (picker) void picker('').catch(() => {});
      }
    };
  }, [draftScope]);

  const pickElement = async (targetUrl: string | undefined) => {
    const picker = typeof window !== 'undefined' ? window.kapibala?.preview.pickElement : undefined;
    if (!picker) return;
    if (pickingRef.current) {
      cancelPick();
      return;
    }
    const scope = draftScope ?? useSessionStore.getState().activeThread?.sessionKey;
    if (!targetUrl || !scope) return;
    const id = ++request.current;
    pickingRef.current = true;
    setPickingElement(true);
    try {
      const picked = await picker(targetUrl);
      if (!picked || request.current !== id) return;
      const snippet = formatPickedElementForComposer(picked);
      const sessionStore = useSessionStore.getState();

      const prev = sessionStore.draftsByKey[scope] ?? '';
      sessionStore.setDraft(scope, prev.trim() ? `${prev.trim()}\n\n${snippet}` : snippet);
    } catch (err) {
      if (request.current === id) {
        onReport?.(
          err instanceof Error
            ? err.message
            : locale === 'en'
              ? 'Element picking failed'
              : '元素拾取失败',
        );
      }
    } finally {
      if (request.current === id) {
        pickingRef.current = false;
        setPickingElement(false);
      }
    }
  };

  const pickLabel = pickingElement
    ? locale === 'en'
      ? 'Cancel Pick'
      : '取消拾取'
    : locale === 'en'
      ? 'Pick Element'
      : '拾取元素';

  return { pickingElement, pickLabel, pickElement, cancelPick } as const;
}
