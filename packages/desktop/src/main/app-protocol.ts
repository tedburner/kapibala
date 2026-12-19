import fs from 'node:fs';
import path from 'node:path';
import { type Session, protocol } from 'electron';
import { APP_ORIGIN, APP_SCHEME } from '../shared/daemon-protocol.js';
import { PREVIEW_SCHEME } from '../shared/preview.js';

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

const installedSessions = new WeakSet<Session>();

/**
 * 在 `app.whenReady()` 前一次性声明应用协议（`kapibala-app://`）与预览协议（`kpbl-preview://`）特权。
 * Electron 规定 `registerSchemesAsPrivileged` 整个进程仅允许调用一次，合并注册避免后者覆盖前者。
 */
export function registerAppProtocolScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: APP_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true,
      },
    },
    {
      scheme: PREVIEW_SCHEME,
      privileges: {
        standard: true,
        secure: true,
      },
    },
  ]);
}

function createRendererHandler(rendererDir: string): (request: Request) => Promise<Response> {
  const root = path.resolve(rendererDir);
  const rootPrefix = root + path.sep;
  return async (request: Request): Promise<Response> => {
    let parsed: URL;
    try {
      parsed = new URL(request.url);
    } catch {
      return new Response('', { status: 400 });
    }
    if (parsed.protocol !== `${APP_SCHEME}:` || parsed.host !== 'renderer') {
      return new Response('', { status: 403 });
    }
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(parsed.pathname);
    } catch {
      return new Response('', { status: 400 });
    }
    const rawPath = decodedPath.replace(/^\/+/, '') || 'index.html';
    const resolved = path.resolve(root, rawPath);
    // 严格防目录穿越：目标文件必须位于打包渲染产物目录内
    if (resolved !== root && !resolved.startsWith(rootPrefix)) {
      return new Response('', { status: 403 });
    }
    let body: Buffer;
    try {
      const stat = await fs.promises.stat(resolved);
      if (!stat.isFile()) return new Response('', { status: 404 });
      body = await fs.promises.readFile(resolved);
    } catch {
      return new Response('', { status: 404 });
    }
    const ext = path.extname(resolved).toLowerCase();
    const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
    return new Response(new Uint8Array(body), {
      status: 200,
      headers: {
        'content-type': contentType,
        'access-control-allow-origin': APP_ORIGIN,
        'x-content-type-options': 'nosniff',
        'cache-control': ext === '.html' ? 'no-store' : 'public, max-age=31536000, immutable',
      },
    });
  };
}

/** 在默认协议与指定 Session 上幂等安装 `kapibala-app://` 静态资产处理器。 */
export function installAppProtocol(rendererDir: string, targetSession?: Session): void {
  const handler = createRendererHandler(rendererDir);
  if (targetSession) {
    if (installedSessions.has(targetSession)) return;
    installedSessions.add(targetSession);
    if (!targetSession.protocol.isProtocolHandled(APP_SCHEME)) {
      targetSession.protocol.handle(APP_SCHEME, handler);
    }
    return;
  }
  if (!protocol.isProtocolHandled(APP_SCHEME)) {
    protocol.handle(APP_SCHEME, handler);
  }
}

/** 构造打包态应用入口 URL（`kapibala-app://renderer/index.html?...`）。 */
export function appEntryUrl(query?: Readonly<Record<string, string>>): string {
  const url = new URL(`${APP_ORIGIN}/index.html`);
  for (const [k, v] of Object.entries(query ?? {})) {
    url.searchParams.set(k, v);
  }
  return url.href;
}
