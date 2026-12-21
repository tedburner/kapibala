import type { HostRoutesSnapshot } from '@kiturone/kapibala-protocol/remote';
import {
  REMOTE_ROUTE_PRIORITY,
  type RouteKind,
  type RouteTarget,
  type TransportErrorCode,
} from './types.js';

/** 各线路默认拨号超时（毫秒）：LAN 1.5s、Tailscale 3s、Relay 10s、本机 2s。 */
export const ROUTE_DIAL_TIMEOUT_MS: Readonly<Record<RouteKind, number>> = Object.freeze({
  local: 2_000,
  lan: 1_500,
  tailscale: 3_000,
  relay: 10_000,
});

/** 故障处置分类：决定继续尝试下一线路、安全熔断还是撤权清缓存。 */
export type FailureAction = 'fallback_next' | 'security_abort' | 'revoked_abort';

const FALLBACK_CODES: ReadonlySet<TransportErrorCode> = new Set([
  'network_unreachable',
  'dns_failed',
  'dial_timeout',
  'host_offline',
  'transport_closed',
]);

const REVOKED_CODES: ReadonlySet<TransportErrorCode> = new Set([
  'device_revoked',
  'sharing_disabled',
]);

/**
 * 基于白名单故障码做确定性熔断分类。
 *
 * 前置约束：只接受平台层规范化后的白名单错误码，绝不解析自由文本错误消息。
 * 失败边界：未知或安全相关错误（TLS 异常、公钥不匹配、Noise 认证失败、协议不兼容、
 *   WSS 握手原因不明）一律返回 `security_abort`，停止自动切换与重试。
 */
export function classifyTransportFailure(code: TransportErrorCode): FailureAction {
  if (REVOKED_CODES.has(code)) return 'revoked_abort';
  if (FALLBACK_CODES.has(code)) return 'fallback_next';
  return 'security_abort';
}

/** 将主机路由快照展开为按 `LAN > Tailscale > Relay` 排序的候选列表。 */
export function orderedRemoteTargets(routes: HostRoutesSnapshot): RouteTarget[] {
  const targets: RouteTarget[] = [];
  for (const kind of REMOTE_ROUTE_PRIORITY) {
    if (kind === 'lan' && routes.lan) {
      targets.push({ kind: 'lan', url: routes.lan.url });
    } else if (kind === 'tailscale' && routes.tailscale) {
      targets.push({ kind: 'tailscale', url: routes.tailscale.url });
    } else if (kind === 'relay' && routes.relay) {
      targets.push({
        kind: 'relay',
        url: routes.relay.url,
        routeId: routes.relay.routeId,
      });
    }
  }
  return targets;
}

/**
 * 根据当前活跃线路计算更高优先级的切回探测目标：
 * - 活跃为 Tailscale 时仅探测 LAN；
 * - 活跃为 Relay 时依次探测 LAN 和 Tailscale；
 * - 活跃为 LAN 或本机时不探测。
 */
export function higherPriorityTargets(
  active: RouteKind,
  routes: HostRoutesSnapshot,
): RouteTarget[] {
  if (active === 'local' || active === 'lan') return [];
  const all = orderedRemoteTargets(routes);
  const activeRank = REMOTE_ROUTE_PRIORITY.indexOf(active);
  if (activeRank <= 0) return [];
  return all.filter((target) => {
    if (target.kind === 'local') return false;
    return REMOTE_ROUTE_PRIORITY.indexOf(target.kind) < activeRank;
  });
}

/**
 * 计算指数退避延迟（含 ±20% 抖动）：
 * - 本机模式：200ms 起步，上限 5,000ms；
 * - 远程模式：1,000ms 起步，上限 30,000ms。
 */
export function computeBackoffMs(
  mode: 'local' | 'remote',
  attempt: number,
  random: () => number = Math.random,
): number {
  const base = mode === 'local' ? 200 : 1_000;
  const max = mode === 'local' ? 5_000 : 30_000;
  const raw = Math.min(max, base * 2 ** Math.max(0, attempt));
  const jitter = 0.8 + random() * 0.4;
  return Math.round(raw * jitter);
}
