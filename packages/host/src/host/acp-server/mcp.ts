/**
 * @fileoverview ACP `mcpServers` 入参校验。
 *
 * 规则：
 * - 最多 16 个服务器；名称只允许字母数字与 `._-`；
 * - stdio 必须有合法 command，http 必须是 http(s) 且拒绝本机/私网主机字面量（SSRF 前置拦截）；
 * - 环境变量与请求头只做键值形状校验，绝不写入日志或错误消息。
 */

import type { AcpMcpServer } from './types.js';

/** 校验结果；`errors` 已是可安全回显的短句。 */
export interface AcpMcpValidation {
  servers: AcpMcpServer[];
  errors: string[];
}

/** 名称语法。 */
const NAME = /^[A-Za-z0-9._-]{1,64}$/;
/** 私网/本机主机名或 IP 字面量。 */
const PRIVATE_HOST =
  /^(?:localhost|127\.|0\.0\.0\.0|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|\[::1?\])/iu;

/** 判断 URL 主机是否命中私网/本机拦截。 */
function isPrivateHost(hostname: string): boolean {
  return PRIVATE_HOST.test(hostname) || hostname.endsWith('.local');
}

/**
 * 解析并校验客户端 `mcpServers`；任何非法项都进入错误列表而不是静默丢弃。
 *
 * @param input JSON-RPC params 中的原始值
 */
export function validateAcpMcpServers(input: unknown): AcpMcpValidation {
  if (input === undefined || input === null) return { servers: [], errors: [] };
  if (!Array.isArray(input)) return { servers: [], errors: ['mcpServers must be an array'] };
  if (input.length > 16) return { servers: [], errors: ['mcpServers accepts at most 16 entries'] };
  const servers: AcpMcpServer[] = [];
  const errors: string[] = [];
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') {
      errors.push('mcpServers entries must be objects');
      continue;
    }
    const record = raw as Record<string, unknown>;
    const name = typeof record.name === 'string' ? record.name.trim() : '';
    if (!NAME.test(name)) {
      errors.push('mcp server name must match [A-Za-z0-9._-]{1,64}');
      continue;
    }
    const explicitType = record.type === 'http' || record.type === 'sse' ? 'http' : 'stdio';
    if (explicitType === 'stdio') {
      const command = typeof record.command === 'string' ? record.command.trim() : '';
      if (!command || hasControlCharacters(command)) {
        errors.push(`${name}: stdio command is required and must not contain control characters`);
        continue;
      }
      const args = Array.isArray(record.args)
        ? record.args.filter((arg): arg is string => typeof arg === 'string')
        : [];
      const env = sanitizeEnv(record.env);
      servers.push({
        name,
        type: 'stdio',
        command,
        ...(args.length ? { args } : {}),
        ...(env ? { env } : {}),
      });
      continue;
    }
    const url = typeof record.url === 'string' ? record.url.trim() : '';
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      errors.push(`${name}: http server url is invalid`);
      continue;
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      errors.push(`${name}: only http(s) endpoints are supported`);
      continue;
    }
    if (isPrivateHost(parsed.hostname.toLowerCase())) {
      errors.push(`${name}: private or loopback endpoints are blocked`);
      continue;
    }
    const headers = sanitizeHeaders(record.headers);
    servers.push({ name, type: 'http', url, ...(headers ? { headers } : {}) });
  }
  return { servers, errors };
}

/** 只保留字符串键值对；键名限制为 HTTP 令牌字符。 */
function sanitizeHeaders(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const result: Record<string, string> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (/^[A-Za-z0-9-]{1,64}$/u.test(key) && typeof item === 'string' && item.length <= 4096)
      result[key] = item;
  }
  return Object.keys(result).length ? result : undefined;
}

/** 环境变量键名限制，值只做长度上限。 */
function sanitizeEnv(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const result: Record<string, string> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (
      /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u.test(key) &&
      typeof item === 'string' &&
      item.length <= 8192
    )
      result[key] = item;
  }
  return Object.keys(result).length ? result : undefined;
}

/** 判断字符串是否含 C0 控制字符或 DEL；stdin 命令必须是单行可执行串。 */
function hasControlCharacters(value: string): boolean {
  return Array.from(value).some((char) => {
    const code = char.codePointAt(0) ?? 0;
    return code < 0x20 || code === 0x7f;
  });
}
