import { networkInterfaces } from 'node:os';
import { isPrivateIpv4 } from '@kiturone/kapibala-protocol/remote';

/**
 * 列出可用于局域网直连的本机私网 IPv4 地址。
 * 前置约束：只返回 RFC1918 段内的非回环地址；公网地址与链路本地地址一律不参与监听。
 * 开启监听和签发邀请时分别刷新网卡，已绑定的地址仍在本机才允许继续签发。
 */
export function privateIpv4Addresses(): string[] {
  const found: string[] = [];
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      if (isPrivateIpv4(entry.address) && !found.includes(entry.address)) found.push(entry.address);
    }
  }
  return found;
}

/** 局域网模式只绑定可用于邀请的私网地址；没有可用网卡时保持共享关闭。 */
export function preferredListenHost(): string {
  const addresses = privateIpv4Addresses();
  const preferred =
    addresses.find((address) => address.startsWith('192.168.')) ??
    addresses.find((address) => address.startsWith('10.')) ??
    addresses.find((address) => /^172\.(1[6-9]|2\d|3[01])\./.test(address)) ??
    addresses[0];
  if (!preferred) throw new Error('REMOTE_LAN_UNAVAILABLE');
  return preferred;
}
