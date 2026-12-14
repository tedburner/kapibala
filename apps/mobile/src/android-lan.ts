import { requireNativeModule } from 'expo';
import { randomUUID } from 'expo-crypto';
import { base64UrlDecode, base64UrlEncode } from './pairing';

interface LanTransport {
  addListener(
    name: 'frame',
    receive: (frame: { id: string; kind: string; data: string }) => void,
  ): { remove(): void };
  open(id: string, host: string, port: number): void;
  send(id: string, data: string): void;
  close(id: string): void;
}

/** 只适配已校验的 Android 局域网连接。原生模块不在 Expo Go 中提供，缺失时禁止降级为全局明文。 */
export class AndroidLanSocket {
  static readonly OPEN = 1;
  readyState = 0;
  binaryType = 'arraybuffer';
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  private readonly id = randomUUID();
  private readonly native = requireNativeModule<LanTransport>('KapibalaLan');
  private readonly subscription: { remove(): void };

  constructor(url: string) {
    const match = /^ws:\/\/([0-9.]+):(\d+)\/kapibala$/.exec(url);
    if (!match) throw new Error('HOST_UNAVAILABLE');
    this.subscription = this.native.addListener('frame', ({ id, kind, data }) => {
      if (id !== this.id || this.readyState === 3) return;
      if (kind === 'open') {
        this.readyState = 1;
        this.onopen?.();
      } else if (kind === 'message') {
        this.onmessage?.({ data: base64UrlDecode(data) });
      } else {
        this.close();
        if (kind === 'error') this.onerror?.();
        else this.onclose?.();
      }
    });
    try {
      this.native.open(this.id, match[1]!, Number(match[2]));
    } catch {
      this.subscription.remove();
      throw new Error('HOST_UNAVAILABLE');
    }
  }

  send(frame: Uint8Array): void {
    this.native.send(this.id, base64UrlEncode(frame));
  }

  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.subscription.remove();
    this.native.close(this.id);
  }
}
