/**
 * 注册密钥与访问令牌共用的字节比较。
 *
 * 前置约束：两侧都按 UTF-8 解释，比较的是完整字符串；调用方必须先确认 Worker 侧
 * 配置了非空密钥，否则任何提交都应被拒绝（空密钥意味着部署方没有完成配置）。
 *
 * 失败边界：按较长输入遍历，长度差异纳入结果，避免遇到首个不匹配字节就退出。
 *
 * 设计取舍：不依赖 `node:crypto.timingSafeEqual`，Worker 运行时没有该模块，
 * 也不引入额外依赖，用纯 JS 实现即可满足这个量级的密钥比较。
 */
export function constantTimeEqual(left: string, right: string): boolean {
  const encoder = new TextEncoder();
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  const length = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let index = 0; index < length; index += 1) {
    diff |= (a[index] ?? 0) ^ (b[index] ?? 0);
  }
  return diff === 0;
}

/**
 * 在分配隧道之前校验访问端。主机仍在首帧注册，两个角色误用同一密钥时一并拒绝，
 * 避免所有持有访问令牌的设备都能注册主机。仅接受单个 Bearer 凭据。
 */
export function checkRelayAccess(
  kind: 'host' | 'client',
  env: RelayEnv,
  authorization: string | null,
): 'allowed' | 'unconfigured' | 'unauthorized' {
  const registration = env.RELAY_TOKEN;
  const access = env.RELAY_ACCESS_TOKEN;
  if (
    !registration?.trim() ||
    registration.length > 512 ||
    (access && constantTimeEqual(registration, access))
  ) {
    return 'unconfigured';
  }
  if (kind === 'host') return 'allowed';
  if (
    !access ||
    access.length < 32 ||
    access.length > 512 ||
    !/^[A-Za-z0-9._~+/-]+={0,2}$/.test(access)
  ) {
    return 'unconfigured';
  }
  const scheme = 'Bearer ';
  if (
    !authorization ||
    authorization.length > scheme.length + 512 ||
    !/^Bearer /i.test(authorization)
  ) {
    return 'unauthorized';
  }
  return constantTimeEqual(authorization.slice(scheme.length), access) ? 'allowed' : 'unauthorized';
}
