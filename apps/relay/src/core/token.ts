/**
 * 主机注册密钥的字节比较，供隧道校验首帧 `register` 使用。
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
 * 在分配隧道之前确认部署方已完成主机密钥配置。
 *
 * 前置约束：访问端不需要任何共享令牌（扫码即用、零配置），所以这里只检查主机注册密钥
 * `RELAY_TOKEN` 是否存在且长度合法；访问端能否使用某条路由，最终由端点 Noise 握手与
 * 主机的设备授权决定，Relay 不承担第二层准入。
 *
 * 失败边界：密钥缺失、全空白或超过 512 字符一律返回 `unconfigured`，Worker 以 503 关闭
 * 全部升级入口——包含空密钥的主机注册和访问端接入，避免半配置的部署对外开放。
 *
 * 设计取舍：不引入全局访问令牌，是因为它会变成必须分发到每台手机（或写进二维码）的
 * 共享密钥，既不满足零配置，也让泄露后的轮换波及全部访问端；高熵 `routeId` 与来源限流
 * 已足以抑制盲扫，真正的授权仍在端点之间完成。
 */
export function checkRelayAccess(env: RelayEnv): 'allowed' | 'unconfigured' {
  const registration = env.RELAY_TOKEN;
  if (!registration?.trim() || registration.length > 512) return 'unconfigured';
  return 'allowed';
}
