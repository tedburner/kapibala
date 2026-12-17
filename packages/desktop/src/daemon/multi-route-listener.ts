import {
  type HostRoutesSnapshot,
  formatPairingLinkV2,
  isPrivateIpv4,
  isRelayRouteId,
  isRelayUrl,
  isTailnetUrl,
} from '@kiturone/kapibala-protocol/remote';

/** 主机三线路显式启用配置；旧配置未启用 LAN 时绝不自动开放 LAN。 */
export interface MultiRouteEnableConfig {
  readonly lan?: { readonly enabled: boolean; readonly bindIp?: string; readonly port?: number };
  readonly tailscale?: { readonly enabled: boolean; readonly publicUrl?: string };
  readonly relay?: { readonly enabled: boolean; readonly url?: string; readonly routeId?: string };
}

/**
 * 多线路共存与路由快照协调器。
 *
 * 前置约束：
 * - 仅恢复用户明确启用的线路；LAN、Tailscale（独立回环端口转发，不复用 `/local`）与 Relay 互相隔离；
 * - 单条线路失败或网卡消失时只撤销该线路并递增 `revision`，保留其余已授权线路；
 * - 签发 `v=2` 邀请链接严禁携带 Relay 注册令牌。
 */
export class MultiRouteCoordinator {
  private revision: number;
  private lan?: { readonly url: string; readonly updatedAt: number };
  private tailscale?: { readonly url: string; readonly updatedAt: number };
  private relay?: { readonly url: string; readonly routeId: string; readonly updatedAt: number };
  private readonly listeners = new Set<(snapshot: HostRoutesSnapshot) => void>();

  constructor(initialRevision = 0) {
    this.revision = initialRevision;
  }

  /** 当前完整路由快照；缺失项表示对应线路未启用或已撤销。 */
  snapshot(): HostRoutesSnapshot {
    return {
      revision: this.revision,
      ...(this.lan ? { lan: this.lan } : {}),
      ...(this.tailscale ? { tailscale: this.tailscale } : {}),
      ...(this.relay ? { relay: this.relay } : {}),
    };
  }

  /** 订阅路由快照变更（供向已认证远程连接广播 `routes.updated`）。 */
  subscribe(listener: (snapshot: HostRoutesSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** 按用户显式启用的配置应用多线路状态，忽略未启用或地址非法的单条线路而不影响其余线路。 */
  applyConfig(config: MultiRouteEnableConfig, now = Date.now()): HostRoutesSnapshot {
    let nextLan: { readonly url: string; readonly updatedAt: number } | undefined;
    if (
      config.lan?.enabled &&
      config.lan.bindIp &&
      isPrivateIpv4(config.lan.bindIp) &&
      config.lan.port &&
      config.lan.port > 0 &&
      config.lan.port <= 65535
    ) {
      nextLan = { url: `ws://${config.lan.bindIp}:${config.lan.port}/kapibala`, updatedAt: now };
    }

    let nextTailscale: { readonly url: string; readonly updatedAt: number } | undefined;
    if (
      config.tailscale?.enabled &&
      config.tailscale.publicUrl &&
      isTailnetUrl(config.tailscale.publicUrl)
    ) {
      nextTailscale = { url: config.tailscale.publicUrl, updatedAt: now };
    }

    let nextRelay:
      | { readonly url: string; readonly routeId: string; readonly updatedAt: number }
      | undefined;
    if (
      config.relay?.enabled &&
      config.relay.url &&
      config.relay.routeId &&
      isRelayUrl(config.relay.url) &&
      isRelayRouteId(config.relay.routeId)
    ) {
      nextRelay = { url: config.relay.url, routeId: config.relay.routeId, updatedAt: now };
    }

    const changed =
      this.lan?.url !== nextLan?.url ||
      this.tailscale?.url !== nextTailscale?.url ||
      this.relay?.url !== nextRelay?.url ||
      this.relay?.routeId !== nextRelay?.routeId;

    this.lan = nextLan;
    this.tailscale = nextTailscale;
    this.relay = nextRelay;

    if (changed) {
      this.revision += 1;
      const snap = this.snapshot();
      for (const listener of [...this.listeners]) listener(snap);
      return snap;
    }
    return this.snapshot();
  }

  /** 网卡消失或单线路故障时撤销指定线路并发布新 revision。 */
  revokeRoute(kind: 'lan' | 'tailscale' | 'relay'): HostRoutesSnapshot {
    let changed = false;
    if (kind === 'lan' && this.lan) {
      this.lan = undefined;
      changed = true;
    } else if (kind === 'tailscale' && this.tailscale) {
      this.tailscale = undefined;
      changed = true;
    } else if (kind === 'relay' && this.relay) {
      this.relay = undefined;
      changed = true;
    }
    if (changed) {
      this.revision += 1;
      const snap = this.snapshot();
      for (const listener of [...this.listeners]) listener(snap);
      return snap;
    }
    return this.snapshot();
  }

  /** 基于当前活跃线路签发 `v=2` 三线路邀请链接（不含任何 Relay 注册密钥）。 */
  issuePairingLink(input: {
    readonly keyBase64Url: string;
    readonly codeBase64Url: string;
    readonly name?: string;
    readonly fingerprint?: string;
  }): string {
    return formatPairingLinkV2({
      routes: {
        ...(this.lan ? { lan: this.lan.url } : {}),
        ...(this.tailscale ? { tailscale: this.tailscale.url } : {}),
        ...(this.relay ? { relay: { url: this.relay.url, routeId: this.relay.routeId } } : {}),
      },
      keyBase64Url: input.keyBase64Url,
      codeBase64Url: input.codeBase64Url,
      ...(input.name ? { name: input.name } : {}),
      ...(input.fingerprint ? { fingerprint: input.fingerprint } : {}),
    });
  }
}
