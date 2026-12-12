/**
 * 休眠唤醒后的连接清点。
 *
 * 前置约束：只读 `deserializeAttachment()`，不修改连接状态；调用方据此决定谁保留、
 * 谁关闭，再补齐槽位占用。入参必须是 `getWebSockets()` 的当前快照。
 *
 * 失败边界：attachment 读不出、解析失败、期限已过或带在途标记的连接都进 `discard`，
 * 由调用方关闭；绝不尝试猜测它们的阶段——猜测会让陈旧连接占住槽位。
 *
 * 设计取舍：主机连接按注册代际降序排列，只保留最高代际的那条；同一路由出现多条
 * 主机连接只可能是唤醒前的竞态，直接放弃旧的让新连接重注册，比迁移更可预测。
 */
import { type RelayClientAttachment, decodeAttachment } from './attachment.js';

/** 可保留的主机连接及其注册代际与期限。 */
export interface RestoredHost {
  readonly socket: RelaySocket;
  readonly generation: number;
  readonly deadline: number;
}

/** 可恢复的访问端子连接。 */
export interface RestoredChild {
  readonly socket: RelaySocket;
  readonly attachment: RelayClientAttachment;
}

/** 需要关闭的连接及关闭码，由调用方统一执行。 */
export interface DiscardedSocket {
  readonly socket: RelaySocket;
  readonly code: number;
  readonly label: string;
}

export interface RestorePlan {
  /** 按注册代际降序排列；`[0]` 是应保留的主机，其余关闭。 */
  readonly hosts: readonly RestoredHost[];
  readonly children: readonly RestoredChild[];
  readonly discard: readonly DiscardedSocket[];
}

/**
 * 清点现存连接。
 *
 * 前置约束：`now` 与期限使用同一时钟（epoch 毫秒）。
 * 失败边界：不对同一 socket 的任何状态做写操作；调用方关闭 `discard` 后必须重新
 * 安排 alarm，否则超期连接不会被再次清理。
 */
export function planRestore(
  sockets: readonly RelaySocket[],
  now: number,
  closeCodes: { readonly policy: number; readonly stateLost: number },
): RestorePlan {
  const hosts: RestoredHost[] = [];
  const children: RestoredChild[] = [];
  const discard: DiscardedSocket[] = [];
  for (const socket of sockets) {
    const attachment = decodeAttachment(socket.deserializeAttachment());
    if (!attachment) {
      discard.push({ socket, code: closeCodes.stateLost, label: 'STATE_LOST' });
      continue;
    }
    if (attachment.r === 'host') {
      hosts.push({ socket, generation: attachment.g, deadline: attachment.e });
      continue;
    }
    if (attachment.f === 1) {
      // 唤醒后无法恢复逐帧欠账，直接关掉让端点重新附着。
      discard.push({ socket, code: closeCodes.policy, label: 'RESUME_REQUIRED' });
      continue;
    }
    if (attachment.p !== 'authorized' && attachment.e > 0 && attachment.e <= now) {
      discard.push({ socket, code: closeCodes.policy, label: 'TIMEOUT' });
      continue;
    }
    children.push({ socket, attachment });
  }
  hosts.sort((left, right) => right.generation - left.generation);
  for (const host of hosts.slice(1)) {
    discard.push({ socket: host.socket, code: closeCodes.stateLost, label: 'STALE_HOST' });
  }
  return { hosts, children, discard };
}
