/**
 * @fileoverview 内嵌 CDP 浏览器面板 React Hook（负责 IPC 订阅、原生视图几何同步与弹层防遮挡）。
 *
 * 设计约束：
 * - 当设置页、命令面板或确认弹窗激活时，立即下发 `visible: false` 隐藏原生 `WebContentsView`；
 * - 卸载时自动隐藏原生视图，避免切换标签页后原生层残留覆盖。
 */

import { type RefObject, useCallback, useEffect, useState } from 'react';
import type {
  BrowserBounds,
  BrowserDiagnosticsSnapshot,
  BrowserStateSnapshot,
  BrowserViewportPreset,
} from '../../../../shared/cdp-browser.js';
import { useConfirmStore, useShellStore } from '../../../stores/index.js';

const INITIAL_STATE: BrowserStateSnapshot = {
  open: false,
  url: '',
  title: '',
  loading: false,
  canGoBack: false,
  canGoForward: false,
  viewport: 'responsive',
  errorCount: 0,
  warningCount: 0,
  networkErrorCount: 0,
};

const EMPTY_DIAGNOSTICS: BrowserDiagnosticsSnapshot = {
  console: [],
  network: [],
};

/** 驱动内嵌 CDP 浏览器状态、诊断流与原生 `WebContentsView` 几何同步。 */
export function useBrowserPanel(
  anchorRef: RefObject<HTMLDivElement | null>,
  active: boolean,
  sessionKey?: string,
) {
  const [state, setState] = useState<BrowserStateSnapshot>(INITIAL_STATE);
  const [diagnostics, setDiagnostics] = useState<BrowserDiagnosticsSnapshot>(EMPTY_DIAGNOSTICS);
  const [picking, setPicking] = useState(false);

  const activeSurface = useShellStore((s) => s.activeSurface);
  const commandPaletteOpen = useShellStore((s) => s.commandPaletteOpen);
  const confirmOpen = useConfirmStore((s) => s.pending.length > 0);
  const [windowFocused, setWindowFocused] = useState(
    () => typeof document === 'undefined' || document.visibilityState === 'visible',
  );

  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const onVisibility = () => setWindowFocused(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  const viewVisible =
    active && activeSurface === 'workspace' && !commandPaletteOpen && !confirmOpen && windowFocused;

  const measureBounds = useCallback((): BrowserBounds => {
    const el = anchorRef.current;
    if (!el || !viewVisible) {
      return { x: 0, y: 0, width: 0, height: 0, visible: false };
    }
    const rect = el.getBoundingClientRect();
    return {
      x: Math.max(0, Math.round(rect.left)),
      y: Math.max(0, Math.round(rect.top)),
      width: Math.max(0, Math.round(rect.width)),
      height: Math.max(0, Math.round(rect.height)),
      visible: rect.width >= 10 && rect.height >= 10,
    };
  }, [anchorRef, viewVisible]);

  useEffect(() => {
    const api = typeof window !== 'undefined' ? window.kapibala?.browser : undefined;
    if (!api) return;
    const offState = api.onStateChanged((next) => setState(next));
    const offDiag = api.onDiagnosticsChanged((next) => setDiagnostics(next));
    return () => {
      void api.close().catch(() => {});
      offState();
      offDiag();
    };
  }, []);

  useEffect(() => {
    const api = typeof window !== 'undefined' ? window.kapibala?.browser : undefined;
    if (!api || !state.open) return;
    const sync = () => {
      void api.setBounds(measureBounds()).catch(() => {});
    };
    sync();
    const el = anchorRef.current;
    const ro = el && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(sync) : null;
    if (el && ro) ro.observe(el);
    const io =
      el && typeof IntersectionObserver !== 'undefined' ? new IntersectionObserver(sync) : null;
    if (io && el) io.observe(el);
    window.addEventListener('resize', sync);
    return () => {
      io?.disconnect();
      ro?.disconnect();
      window.removeEventListener('resize', sync);
      void api.setBounds({ x: 0, y: 0, width: 0, height: 0, visible: false }).catch(() => {});
    };
  }, [anchorRef, measureBounds, state.open]);

  const openUrl = useCallback(
    async (url: string) => {
      const api = window.kapibala?.browser;
      if (!api) return;
      const next = await api.open({ url, sessionKey, bounds: measureBounds() });
      setState(next);
    },
    [measureBounds, sessionKey],
  );

  const navigate = useCallback(async (url: string) => {
    const api = window.kapibala?.browser;
    if (!api) return;
    const next = await api.navigate({ url });
    setState(next);
  }, []);

  const reload = useCallback(async () => {
    const api = window.kapibala?.browser;
    if (!api) return;
    setState(await api.reload());
  }, []);

  const goBack = useCallback(async () => {
    const api = window.kapibala?.browser;
    if (!api) return;
    setState(await api.goBack());
  }, []);

  const goForward = useCallback(async () => {
    const api = window.kapibala?.browser;
    if (!api) return;
    setState(await api.goForward());
  }, []);

  const setViewport = useCallback(async (viewport: BrowserViewportPreset) => {
    const api = window.kapibala?.browser;
    if (!api) return;
    setState(await api.setViewport(viewport));
  }, []);

  const captureScreenshot = useCallback(async () => {
    const api = window.kapibala?.browser;
    if (!api) return null;
    return api.captureScreenshot();
  }, []);

  const pickElement = useCallback(async () => {
    const api = window.kapibala?.browser;
    if (!api) return null;
    if (picking) {
      await api.cancelPickElement();
      setPicking(false);
      return null;
    }
    setPicking(true);
    try {
      return await api.pickElement();
    } finally {
      setPicking(false);
    }
  }, [picking]);

  const clearDiagnostics = useCallback(async () => {
    const api = window.kapibala?.browser;
    if (!api) return;
    await api.clearDiagnostics();
  }, []);

  const close = useCallback(async () => {
    const api = window.kapibala?.browser;
    if (!api) return;
    await api.close();
    setState(INITIAL_STATE);
  }, []);

  return {
    state,
    diagnostics,
    picking,
    viewVisible,
    openUrl,
    navigate,
    reload,
    goBack,
    goForward,
    setViewport,
    captureScreenshot,
    pickElement,
    clearDiagnostics,
    close,
  };
}
