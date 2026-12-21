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
  'host_offline',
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
  return new Promise<MobileWssSocket>((resolve, reject) => {
    let opened = false;
    let closed = false;
    let reason: TransportErrorCode | undefined;
    let release: (() => void) | undefined;
    let write: (data: string | Uint8Array) => void;
    const listeners = new Set<(code: TransportErrorCode) => void>();
    const timer = setTimeout(() => finish('dial_timeout'), timeoutMs);
    const text = frames<string>();
    const binary = frames<Uint8Array>();

    /** 在订阅回调安装前限制每种帧的积压。溢出必须关闭连接，不能静默丢弃有序帧。 */
    function frames<T>() {
      const early: T[] = [];
      const sinks = new Set<(value: T) => void>();
      return {
        subscribe(fn: (value: T) => void) {
          if (closed) return () => {};
          sinks.add(fn);
          for (const value of early.splice(0)) if (!closed) fn(value);
          return () => sinks.delete(fn);
        },
        receive(value: T) {
          if (closed) return;
          if (sinks.size) for (const fn of [...sinks]) fn(value);
          else if (early.length < 64) early.push(value);
          else finish('transport_closed');
        },
        clear() {
          sinks.clear();
          early.length = 0;
        },
      };
    }

    /** 先标记终态再调用底层关闭，避免同步回调重入。主动关闭不通知拨号方重连。 */
    function finish(code?: TransportErrorCode) {
      if (closed) return;
      closed = true;
      reason = code;
      clearTimeout(timer);
      text.clear();
      binary.clear();
      try {
        release?.();
      } catch {
        /* 原生模块可能已卸载，仍要结算拨号。 */
      }
      const callbacks = [...listeners];
      listeners.clear();
      if (!code) return;
      if (!opened) reject(new NormalizedTransportError(code));
      else for (const fn of callbacks) fn(code);
    }
    function send(data: string | Uint8Array) {
      if (closed) return;
      try {
        write(data);
      } catch {
        finish('transport_closed');
      }
    }
    function ready() {
      if (closed || opened) return;
      opened = true;
      clearTimeout(timer);
      resolve({
        sendText: send,
        sendBinary: send,
        close: () => finish(),
        onText: text.subscribe,
        onBinary: binary.subscribe,
        onClose(fn) {
          const code = reason;
          if (code) queueMicrotask(() => fn(code));
          if (!closed) listeners.add(fn);
          return () => listeners.delete(fn);
        },
      });
    }
    try {
      if (native) {
        const id = randomUUID();
        const sub = native.addListener('event', (ev) => {
          if (closed || ev.id !== id) return;
          if (ev.kind === 'open') ready();
          else if (ev.kind === 'text') text.receive(ev.data);
          else if (ev.kind === 'binary') {
            let bytes: Uint8Array;
            try {
              bytes = fromBase64(ev.data);
            } catch {
              finish('transport_closed');
              return;
            }
            binary.receive(bytes);
          } else if (ev.kind === 'error' || ev.kind === 'close')
            finish(normalizeNativeErrorCode(ev.errorCode));
        });
        release = () => {
          try {
            sub.remove();
          } finally {
            native.close(id);
          }
        };
        write = (data) =>
          typeof data === 'string'
            ? native.sendText(id, data)
            : native.sendBinary(id, toBase64(data));
        native.open(id, url, timeoutMs);
      } else {
        const ws = new WebSocket(url);
        ws.binaryType = 'arraybuffer';
        release = () => ws.close();
        write = (data) => {
          if (ws.readyState === WebSocket.OPEN) ws.send(data);
        };
        ws.onopen = ready;
        ws.onmessage = ({ data }) => {
          if (typeof data === 'string') text.receive(data);
          else if (data instanceof ArrayBuffer) binary.receive(new Uint8Array(data));
        };
        // 回退实现没有可验证的 TLS 错误分类，握手失败须保守熔断。
        ws.onerror = ws.onclose = () =>
          finish(opened ? 'transport_closed' : 'wss_handshake_unknown');
      }
    } catch {
      finish('wss_handshake_unknown');
    }
  });
}
