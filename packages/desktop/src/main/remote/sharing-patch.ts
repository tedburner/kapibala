import type { RemoteSharingPatch } from '../../shared/remote-contracts.js';
/**
 * 校验设置页提交的共享设置补丁。
 * 前置约束：只接受已知字段，工作区集合按上限截断拒绝超长输入。
 * 失败边界：任何字段类型不符都整体拒绝，不做「部分生效」——半份设置会让权限状态难以解释。
 */
export function parseSharingPatch(input: unknown): RemoteSharingPatch {
  if (typeof input !== 'object' || input === null) throw new Error('INVALID_REQUEST');
  const raw = input as Record<string, unknown>;
  const patch: RemoteSharingPatch = {};
  for (const key of [
    'enabled',
    'canSend',
    'canApprove',
    'allWorkspaces',
    'resetRelayRoute',
    'allowLanAlongsideTailnet',
  ] as const) {
    if (raw[key] === undefined) continue;
    if (typeof raw[key] !== 'boolean') throw new Error('INVALID_REQUEST');
    patch[key] = raw[key] as boolean;
  }
  for (const key of ['tailnetUrl', 'relayUrl', 'relayToken'] as const) {
    if (raw[key] === undefined) continue;
    if (typeof raw[key] !== 'string' || raw[key].length > 512) throw new Error('INVALID_REQUEST');
    patch[key] = raw[key].trim();
  }
  if (raw.workspaces !== undefined) {
    if (!Array.isArray(raw.workspaces) || raw.workspaces.length > 32)
      throw new Error('INVALID_REQUEST');
    patch.workspaces = raw.workspaces.map((value) => {
      if (typeof value !== 'string' || value.length === 0 || value.length > 256)
        throw new Error('INVALID_REQUEST');
      return value;
    });
  }
  return patch;
}
