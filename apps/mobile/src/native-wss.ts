import { NormalizedTransportError, type TransportErrorCode } from '@kiturone/kapibala-client';
import { fromBase64, toBase64 } from '@kiturone/kapibala-protocol';
import { requireOptionalNativeModule } from 'expo';
import { randomUUID } from 'expo-crypto';

interface NativeWssModule {
  addListener(
    name: 'event',
    listener: (payload: { id: string; kind: string; data: string; errorCode: string }) => void,
  ): { remove(): void };
  open(id: string, url: string, timeoutMs: number): void;
  sendText(id: string, text: string): void;
  sendBinary(id: string, base64Payload: string): void;
  close(id: string): void;
}

const VALID_NATIVE_CODES: ReadonlySet<string> = new Set([
  'network_unreachable',
  'dns_failed',
  'dial_timeout',
  'tls_error',
  'transport_closed',
  'wss_handshake_unknown',
]);

function normalizeNativeErrorCode(code: string): TransportErrorCode {
  return VALID_NATIVE_CODES.has(code) ? (code as TransportErrorCode) : 'wss_handshake_unknown';
}

/** 面向 Tailscale 直连与 Relay 隧道的统一 WSS 套接字接口。 */
export interface MobileWssSocket {
  sendText(text: string): void;
  sendBinary(bytes: Uint8Array): void;
  close(): void;
  onText(listener: (text: string) => void): () => void;
  onBinary(listener: (bytes: Uint8Array) => void): () => void;
  onClose(listener: (code: TransportErrorCode) => void): () => void;
}

/**
 * 打开一条经过原生 `KapibalaWss` 模块的 WSS 连接；
 * 当运行环境缺少原生模块时回退至内置 `WebSocket`，并将未知握手错误严格归类为 `wss_handshake_unknown`
 * 以触发安全熔断（绝不通过解析错误文案放宽 TLS 校验）。
 */
export function openMobileWssSocket(url: string, timeoutMs: number): Promise<MobileWssSocket> {
  if (!url.startsWith('wss://')) {
    return Promise.reject(new NormalizedTransportError('wss_handshake_unknown'));
  }

  const native = requireOptionalNativeModule<NativeWssModule>('KapibalaWss');
  if (native) {
    return openViaNativeModule(native, url, timeoutMs);
  }
  return openViaFallbackWebSocket(url, timeoutMs);
}

function openViaNativeModule(
  native: NativeWssModule,
  url: string,
  timeoutMs: number,
): Promise<MobileWssSocket> {
  const id = randomUUID();
  const textListeners = new Set<(text: string) => void>();
  const binaryListeners = new Set<(bytes: Uint8Array) => void>();
  const closeListeners = new Set<(code: TransportErrorCode) => void>();

  return new Promise<MobileWssSocket>((resolve, reject) => {
    let opened = false;
    let closed = false;

    const timer = setTimeout(() => {
      if (opened || closed) return;
      cleanup();
      try {
        native.close(id);
      } catch {
        // 原生模块已卸载时仍须结算拨号，关闭异常不能逃逸计时器回调。
      }
      reject(new NormalizedTransportError('dial_timeout'));
    }, timeoutMs);
    const MAX_EARLY_FRAMES = 64;
    const earlyText: string[] = [];
    const earlyBinary: Uint8Array[] = [];
    let closedCode: TransportErrorCode | null = null;
    const cleanup = () => {
      clearTimeout(timer);
      if (closed) return;
      closed = true;
      sub.remove();
      earlyText.length = 0;
      earlyBinary.length = 0;
      textListeners.clear();
      binaryListeners.clear();
      closeListeners.clear();
    };

    const socket: MobileWssSocket = {
      sendText(text) {
        if (!closed) {
          try {
            native.sendText(id, text);
          } catch {
            // 原生句柄在跨线程关闭窗口失效时由 close/error 事件收敛。
          }
        }
      },
      sendBinary(bytes) {
        if (!closed) {
          try {
            native.sendBinary(id, toBase64(bytes));
          } catch {
            // 原生句柄在跨线程关闭窗口失效时由 close/error 事件收敛。
          }
        }
      },
      close() {
        if (closed) return;
        cleanup();
        try {
          native.close(id);
        } catch {
          // 忽略原生关闭异常
        }
      },
      onText(listener) {
        textListeners.add(listener);
        if (earlyText.length > 0) {
          const pending = earlyText.splice(0, earlyText.length);
          for (const msg of pending) listener(msg);
        }
        return () => textListeners.delete(listener);
      },
      onBinary(listener) {
        binaryListeners.add(listener);
        if (earlyBinary.length > 0) {
          const pending = earlyBinary.splice(0, earlyBinary.length);
          for (const frame of pending) listener(frame);
        }
        return () => binaryListeners.delete(listener);
      },
      onClose(listener) {
        if (closed && closedCode) {
          const code = closedCode;
          queueMicrotask(() => listener(code));
          return () => {};
        }
        closeListeners.add(listener);
        return () => closeListeners.delete(listener);
      },
    };

    const sub = native.addListener('event', (ev) => {
      if (ev.id !== id || closed) return;
      if (ev.kind === 'open' && !opened) {
        opened = true;
        clearTimeout(timer);
        resolve(socket);
        return;
      }
      if (ev.kind === 'text') {
        if (textListeners.size === 0) {
          if (earlyText.length >= MAX_EARLY_FRAMES) {
            closedCode = 'transport_closed';
            cleanup();
            try {
              native.close(id);
            } catch {
              // 忽略原生关闭异常
            }
            return;
          }
          earlyText.push(ev.data);
          return;
        }
        for (const l of [...textListeners]) l(ev.data);
        return;
      }
      if (ev.kind === 'binary') {
        let bytes: Uint8Array;
        try {
          bytes = fromBase64(ev.data);
        } catch {
          closedCode = 'transport_closed';
          cleanup();
          try {
            native.close(id);
          } catch {
            // 忽略原生关闭异常
          }
          return;
        }
        if (binaryListeners.size === 0) {
          if (earlyBinary.length >= MAX_EARLY_FRAMES) {
            closedCode = 'transport_closed';
            cleanup();
            try {
              native.close(id);
            } catch {
              // 忽略原生关闭异常
            }
            return;
          }
          earlyBinary.push(bytes);
          return;
        }
        for (const l of [...binaryListeners]) l(bytes);
        return;
      }
      if (ev.kind === 'error' || ev.kind === 'close') {
        const code = normalizeNativeErrorCode(ev.errorCode);
        closedCode = code;
        cleanup();
        if (!opened) {
          reject(new NormalizedTransportError(code));
        } else {
          for (const l of [...closeListeners]) l(code);
        }
      }
    });

    try {
      native.open(id, url, timeoutMs);
    } catch {
      cleanup();
      reject(new NormalizedTransportError('wss_handshake_unknown'));
    }
  });
}

function openViaFallbackWebSocket(url: string, timeoutMs: number): Promise<MobileWssSocket> {
  const textListeners = new Set<(text: string) => void>();
  const binaryListeners = new Set<(bytes: Uint8Array) => void>();
  const closeListeners = new Set<(code: TransportErrorCode) => void>();

  return new Promise<MobileWssSocket>((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    let opened = false;
    let closed = false;

    const timer = setTimeout(() => {
      if (!opened && !closed) {
        closed = true;
        ws.close();
        reject(new NormalizedTransportError('dial_timeout'));
      }
    }, timeoutMs);

    const earlyText: string[] = [];
    const earlyBinary: Uint8Array[] = [];
    let closedCode: TransportErrorCode | null = null;

    const socket: MobileWssSocket = {
      sendText(text) {
        if (!closed && ws.readyState === WebSocket.OPEN) ws.send(text);
      },
      sendBinary(bytes) {
        if (!closed && ws.readyState === WebSocket.OPEN) ws.send(bytes);
      },
      close() {
        if (closed) return;
        closed = true;
        clearTimeout(timer);
        ws.close();
      },
      onText(listener) {
        textListeners.add(listener);
        if (earlyText.length > 0) {
          const pending = earlyText.splice(0, earlyText.length);
          for (const msg of pending) listener(msg);
        }
        return () => textListeners.delete(listener);
      },
      onBinary(listener) {
        binaryListeners.add(listener);
        if (earlyBinary.length > 0) {
          const pending = earlyBinary.splice(0, earlyBinary.length);
          for (const frame of pending) listener(frame);
        }
        return () => binaryListeners.delete(listener);
      },
      onClose(listener) {
        if (closed && closedCode) {
          const code = closedCode;
          queueMicrotask(() => listener(code));
          return () => {};
        }
        closeListeners.add(listener);
        return () => closeListeners.delete(listener);
      },
    };

    ws.onopen = () => {
      if (closed) return;
      opened = true;
      clearTimeout(timer);
      resolve(socket);
    };
    ws.onmessage = (ev) => {
      if (closed) return;
      if (typeof ev.data === 'string') {
        if (textListeners.size === 0) {
          earlyText.push(ev.data);
          return;
        }
        for (const l of [...textListeners]) l(ev.data);
      } else if (ev.data instanceof ArrayBuffer) {
        const bytes = new Uint8Array(ev.data);
        if (binaryListeners.size === 0) {
          earlyBinary.push(bytes);
          return;
        }
        for (const l of [...binaryListeners]) l(bytes);
      }
    };
    ws.onerror = () => {
      clearTimeout(timer);
      if (!opened && !closed) {
        closed = true;
        // 缺少原生结构化错误分类时保守熔断
        reject(new NormalizedTransportError('wss_handshake_unknown'));
      }
    };
    ws.onclose = () => {
      clearTimeout(timer);
      if (!opened && !closed) {
        closed = true;
        reject(new NormalizedTransportError('wss_handshake_unknown'));
        return;
      }
      if (!closed) {
        closed = true;
        closedCode = 'transport_closed';
        for (const l of [...closeListeners]) l('transport_closed');
      }
    };
  });
}
