/**
 * 注册密钥的常量时间比较。
 *
 * 前置约束：两侧都按 UTF-8 解释，比较的是完整字符串；调用方必须先确认 Worker 侧
 * 配置了非空密钥，否则任何提交都应被拒绝（空密钥意味着部署方没有完成配置）。
 *
 * 失败边界：长度不同直接返回 false，只泄露长度——注册密钥由部署方生成且长度固定，
 * 该信息不构成可利用缺口；长度相同时逐字节异或累加，比较耗时与首个差异位置无关。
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
