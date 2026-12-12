import { networkInterfaces } from 'node:os';
import { isPrivateIpv4 } from '@kiturone/kapibala-protocol/remote';

/**
 * 列出可用于局域网直连的本机私网 IPv4 地址。
 * 前置约束：只返回 RFC1918 段内的非回环地址；公网地址与链路本地地址一律不参与监听。
 * 设计取舍：监听地址只取一个、展示列表可以取多个——同时绑多网卡会让「哪个地址能用」变得不可预测，
 *   而用户仍需要在界面看到所有可填写地址。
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

/** 首选监听地址：优先常见家庭/办公网段，其次任意私网地址，最后退回回环。 */
export function preferredListenHost(): string {
  const addresses = privateIpv4Addresses();
  const preferred =
    addresses.find((address) => address.startsWith('192.168.')) ??
    addresses.find((address) => address.startsWith('10.')) ??
    addresses.find((address) => /^172\.(1[6-9]|2\d|3[01])\./.test(address)) ??
    addresses[0];
  return preferred ?? '127.0.0.1';
}
