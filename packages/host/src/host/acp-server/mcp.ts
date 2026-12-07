/**
 * @fileoverview ACP `mcpServers` 入参校验。
 *
 * 规则：
 * - 最多 16 个服务器；名称只允许字母数字与 `._-`；
 * - stdio 必须有合法 command，http 必须是 http(s) 且拒绝本机/私网主机字面量（SSRF 前置拦截）；
 * - 环境变量与请求头只做键值形状校验，绝不写入日志或错误消息。
 */

import { isIP } from 'node:net';
import { checkIpRestricted } from '@kiturone/kapibala';
import type { AcpMcpServer } from './types.js';

/** 校验结果；`errors` 已是可安全回显的短句。 */
export interface AcpMcpValidation {
  servers: AcpMcpServer[];
  errors: string[];
}

/** 名称语法。 */
const NAME = /^[A-Za-z0-9._-]{1,64}$/;

/** 判断 URL 主机是否命中私网、回环、云元数据或保留网段拦截（与 Core SSRF 防线同源）。 */
function isPrivateHost(hostname: string): boolean {
  const bare = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!bare) return true;
  if (bare === 'localhost' || bare.endsWith('.localhost') || bare.endsWith('.local')) {
    return true;
  }
  if (isIP(bare) !== 0) {
    return checkIpRestricted(bare).restricted;
  }
  return false;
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
  const names = new Set<string>();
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
    if (names.has(name.toLowerCase())) {
      errors.push(`${name}: duplicate MCP server name`);
      continue;
    }
    names.add(name.toLowerCase());
    if (record.type !== undefined && record.type !== 'stdio' && record.type !== 'http') {
      errors.push(`${name}: unsupported MCP transport`);
      continue;
    }
    const explicitType = record.type === 'http' ? 'http' : 'stdio';
    if (explicitType === 'stdio') {
      const command = typeof record.command === 'string' ? record.command.trim() : '';
      if (!command || hasControlCharacters(command)) {
        errors.push(`${name}: stdio command is required and must not contain control characters`);
        continue;
      }
      const args: unknown = record.args ?? [];
      if (
        !Array.isArray(args) ||
        !args.every((arg): arg is string => typeof arg === 'string' && !arg.includes('\0'))
      ) {
        errors.push(`${name}: stdio args must be an array of strings without NUL characters`);
        continue;
      }
      const env = parseNamedFields(record.env, /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u, 8192);
      if (!env) {
        errors.push(`${name}: invalid stdio environment entries`);
        continue;
      }
      servers.push({
        name,
        type: 'stdio',
        command,
        ...(args.length ? { args } : {}),
        ...(Object.keys(env).length ? { env } : {}),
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
    if (parsed.username || parsed.password) {
      errors.push(`${name}: use HTTP headers for credentials`);
      continue;
    }
    if (isPrivateHost(parsed.hostname.toLowerCase())) {
      errors.push(`${name}: private or loopback endpoints are blocked`);
      continue;
    }
    const headers = parseNamedFields(record.headers, /^[A-Za-z0-9-]{1,64}$/u, 4096, true);
    if (!headers) {
      errors.push(`${name}: invalid HTTP header entries`);
      continue;
    }
    servers.push({ name, type: 'http', url, ...(Object.keys(headers).length ? { headers } : {}) });
  }
  return { servers, errors };
}

/** 同时识别 ACP 标准的名称／值数组和旧版对象形状；字段非法时整组拒绝，避免悄悄改变认证配置。 */
function parseNamedFields(
  value: unknown,
  validName: RegExp,
  valueLimit: number,
  headers = false,
): Record<string, string> | undefined {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object') return undefined;
  const entries = Array.isArray(value)
    ? value.map((entry) => [entry?.name, entry?.value])
    : Object.entries(value);
  const seen = new Set<string>();
  const pairs: [string, string][] = [];
  for (const [key, item] of entries) {
    if (
      typeof key !== 'string' ||
      !validName.test(key) ||
      typeof item !== 'string' ||
      item.length > valueLimit ||
      (headers ? /[\0\r\n]/u.test(item) : item.includes('\0'))
    )
      return undefined;
    const canonical = headers || process.platform === 'win32' ? key.toLowerCase() : key;
    if (seen.has(canonical)) return undefined;
    seen.add(canonical);
    pairs.push([key, item]);
  }
  return Object.fromEntries(pairs);
}

/** 判断字符串是否含 C0 控制字符或 DEL；stdin 命令必须是单行可执行串。 */
function hasControlCharacters(value: string): boolean {
  return Array.from(value).some((char) => {
    const code = char.codePointAt(0) ?? 0;
    return code < 0x20 || code === 0x7f;
  });
}
