import { RELAY_CONTRACT_VERSION } from '@kiturone/kapibala-protocol/relay';
import { RouteLimiterRegistry } from './core/limit.js';
import {
  RELAY_KIND_HEADER,
  deriveRouteKey,
  deriveSourceKey,
  parseRelayPath,
} from './core/route.js';
import { errorResponse, jsonResponse } from './core/wire.js';
import { Tunnel } from './tunnel.js';

/**
 * Durable Object 类必须从 Worker 入口导出，Wrangler 才能按 `wrangler.jsonc`
 * 的 `class_name` 绑定到 `TUNNEL`。
 */
export { Tunnel };

/** 每个 Worker 实例一份的接入限流表；容量与窗口见 `core/limit.ts`。 */
const limiter = new RouteLimiterRegistry();

/**
 * 聚合计数：只累计被拒绝的次数，日志里不出现路由标识、来源地址或密钥。
 *
 * 设计取舍：不做逐请求日志，避免日志本身成为放大面；运维需要明细时用 Cloudflare 的
 * 指标面板，而不是 console。
 */
const rejections = { rateLimited: 0, sourceTableFull: 0 };

export default {
  /**
   * Relay 的全部对外入口。
   *
   * 前置约束：路由只接受 `/healthz`、`/v1/host/<routeId>` 与 `/v1/connect/<routeId>`；
   * 后两者必须是 WebSocket 升级请求，且先过来源限流再转发给 Durable Object。
   *
   * 失败边界：非法路径与其他方法统一返回 404，不区分「格式不对」与「路由不存在」，
   * 避免用状态码帮助探测；所有响应体都不含路由原文或环境细节。
   */
  async fetch(request: Request, env: RelayEnv): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/healthz') {
      if (request.method !== 'GET') return errorResponse(405, 'METHOD_NOT_ALLOWED');
      // 只回报存活与协议版本，供部署自检和客户端能力协商。
      return jsonResponse({ status: 'ok', version: RELAY_CONTRACT_VERSION });
    }

    const route = parseRelayPath(url.pathname);
    if (!route || request.method !== 'GET') return errorResponse(404, 'NOT_FOUND');
    if ((request.headers.get('upgrade') ?? '').toLowerCase() !== 'websocket') {
      return errorResponse(426, 'UPGRADE_REQUIRED');
    }

    const routeKey = await deriveRouteKey(route.routeId);
    const sourceKey = await deriveSourceKey(request.headers.get('cf-connecting-ip') ?? '');
    const decision = limiter.check(routeKey, sourceKey, Date.now());
    if (!decision.allowed) {
      if (decision.reason === 'RATE_LIMITED') rejections.rateLimited += 1;
      else rejections.sourceTableFull += 1;
      logRejection(decision.reason);
      return new Response(JSON.stringify({ error: decision.reason }), {
        status: 429,
        headers: {
          'content-type': 'application/json',
          'cache-control': 'no-store',
          'retry-after': String(decision.retryAfterSeconds),
        },
      });
    }

    const stub = env.TUNNEL.get(env.TUNNEL.idFromName(routeKey));
    // 只把连接用途传给 Durable Object：路由原文不再往下传，实例本身已由摘要定位。
    const headers = new Headers(request.headers);
    headers.set(RELAY_KIND_HEADER, route.kind);
    return await stub.fetch(new Request(request, { headers }));
  },
};

function logRejection(reason: string): void {
  const count = reason === 'RATE_LIMITED' ? rejections.rateLimited : rejections.sourceTableFull;
  console.log(JSON.stringify({ evt: 'relay.limit', code: reason, count }));
}
