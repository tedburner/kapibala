import { deviceFingerprint, formatFingerprintDigest } from '@kiturone/kapibala-protocol/noise';
import type { RemoteRelayState, RemoteStatus } from '../../shared/remote-contracts.js';
import { preferredListenHost, privateIpv4Addresses } from './addresses.js';
import { type PairedDevice, type SharingSettings, workspaceScope } from './grants.js';
import type { RemoteIdentity } from './identity.js';
import { buildPairingLink } from './pairing-link.js';
import type { Invitation, PendingPairing } from './pairing.js';
import type { WebSocketServerHandle } from './websocket.js';

const DEFAULT_PORT = 47831;

/** 状态投影只接受密钥存在标记，禁止把私有凭据传入邀请与渲染器。 */
export interface RemoteStatusProjectionInput {
  readonly server?: WebSocketServerHandle;
  readonly lanServer?: WebSocketServerHandle;
  readonly listenPort: number;
  readonly hostName: string;
  readonly identity?: RemoteIdentity;
  readonly sharing: SharingSettings;
  readonly devices: readonly PairedDevice[];
  readonly hasRelayToken: boolean;
  readonly hasActiveRelay: boolean;
  readonly invitation?: Invitation;
  readonly waiting?: PendingPairing;
  readonly connections: number;
  readonly relayState: RemoteRelayState;
  readonly relayError?: string;
}

/**
 * 组装渲染层消费的远程访问只读状态快照（含邀请链接与脱敏指纹摘要）。
 * 前置约束：严禁把任何私钥或 Relay 令牌明文放入返回结构；仅输出布尔存在标记与脱敏摘要。
 */
export function projectRemoteStatus(input: RemoteStatusProjectionInput): RemoteStatus {
  const sharing = {
    ...input.sharing,
    hasRelayToken: input.hasRelayToken,
  };
  const addresses: string[] = [];
  if (input.server) {
    if (sharing.tailnetUrl) {
      addresses.push(sharing.tailnetUrl);
      if (input.lanServer) addresses.unshift(`${input.lanServer.host}:${input.lanServer.port}`);
    } else if (input.server.host !== '127.0.0.1') {
      addresses.push(`${input.server.host}:${input.server.port}`);
    }
    if (input.hasActiveRelay && sharing.relayUrl) addresses.push(sharing.relayUrl);
  }
  return {
    enabled: !!input.server && sharing.enabled,
    port: input.server?.port ?? input.listenPort ?? DEFAULT_PORT,
    addresses,
    fingerprint: input.identity ? deviceFingerprint(input.identity.staticPublicKey) : '',
    sharing,
    devices: input.devices.map((device) => ({
      deviceKey: device.deviceKey,
      deviceName: device.deviceName,
      ...workspaceScope(sharing, device),
      canSend: sharing.canSend && device.canSend,
      canApprove: sharing.canApprove && device.canApprove,
      pairedAt: device.pairedAt,
      lastSeenAt: device.lastSeenAt ?? null,
    })),
    invitation:
      input.invitation && input.server && input.identity
        ? {
            code: Buffer.from(input.invitation.code).toString('base64url'),
            expiresAt: input.invitation.expiresAt,
            uri: buildInvitationUri(
              input.lanServer ?? input.server,
              input.identity,
              input.hostName,
              sharing,
              input.hasActiveRelay,
              input.invitation,
            ),
          }
        : null,
    pairing: input.waiting
      ? {
          pairingId: input.waiting.pairingId,
          deviceName: input.waiting.deviceName,
          fingerprint: formatFingerprintDigest(input.waiting.deviceKey),
          expiresAt: input.waiting.expiresAt,
        }
      : null,
    connections: input.connections,
    relayState: input.relayState,
    ...(input.relayError ? { relayError: input.relayError } : {}),
  };
}

function buildInvitationUri(
  server: WebSocketServerHandle,
  identity: RemoteIdentity,
  hostName: string,
  sharing: SharingSettings,
  hasActiveRelay: boolean,
  invitation: Invitation,
): string {
  const hasLan =
    (!sharing.tailnetUrl || sharing.allowLanAlongsideTailnet) &&
    privateIpv4Addresses().includes(server.host);
  return buildPairingLink({
    ...(hasLan ? { host: server.host, port: server.port } : {}),
    ...(sharing.tailnetUrl ? { tailnetUrl: sharing.tailnetUrl } : {}),
    ...(hasActiveRelay ? { relayUrl: sharing.relayUrl, relayRouteId: sharing.relayRouteId } : {}),
    code: invitation.code,
    hostStaticKey: identity.staticPublicKey,
    fingerprint: deviceFingerprint(identity.staticPublicKey),
    name: hostName,
  });
}

/** 解析监听网卡地址：Tailscale 或纯 Relay 回退回环，局域网场景优先私网地址。 */
export function resolveServiceListenHost(
  tailnetUrl: string | undefined,
  hasActiveRelay: boolean,
): string {
  if (tailnetUrl) return '127.0.0.1';
  try {
    return preferredListenHost();
  } catch (error) {
    if (hasActiveRelay) return '127.0.0.1';
    throw error;
  }
}
