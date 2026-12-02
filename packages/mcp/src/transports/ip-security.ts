/**
 * @fileoverview MCP HTTP 传输安全网关与 IP/DNS 校验重导出层
 *
 * 唯一真源已下沉至 `@kiturone/kapibala`（`packages/core/src/capabilities/net/ip-security.ts`），
 * 此处保留完整命名重导出以兼容 `@kiturone/kapibala-mcp` 既有公共 API 与传输层调用方。
 */

export {
  type DnsLookupFunction,
  type IpCheckResult,
  type ValidateEndpointOptions,
  checkIPv4Restricted,
  checkIPv6Restricted,
  checkIpRestricted,
  expandIPv6,
  ipv4ToUint32,
  isBlockedPublicHostname,
  isLoopbackHost,
  resolveAndValidateHostIps,
  validateEndpointUrl,
  validatePublicHttpUrl,
} from '@kiturone/kapibala';
