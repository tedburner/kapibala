import { REMOTE_LIMITS } from '@kiturone/kapibala-protocol/remote';
import { describe, expect, it } from 'vitest';
import { PairingCoordinator } from '../src/main/remote/pairing.js';

function random(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(32));
}

/** 固定时钟：让邀请与待确认的超时可以被精确推进，不依赖真实时间。 */
function clock(start = 1_000): { now: () => number; advance: (ms: number) => void } {
  let current = start;
  return {
    now: () => current,
    advance: (ms) => {
      current += ms;
    },
  };
}

describe('PairingCoordinator', () => {
  it('签发单张邀请，重复签发会作废上一张', () => {
    const time = clock();
    const pairing = new PairingCoordinator(time.now, () => 'pair-1');
    const first = pairing.issue();
    const second = pairing.issue();
    expect(pairing.current()?.code).toEqual(second.code);
    expect(first.code).not.toEqual(second.code);
    expect(pairing.current()?.expiresAt).toBe(time.now() + REMOTE_LIMITS.invitationTtlMs);
  });

  it('正确邀请码进入待确认并立即消费邀请', () => {
    const time = clock();
    const pairing = new PairingCoordinator(time.now, () => 'pair-1');
    const invitation = pairing.issue();
    const decision = pairing.decide({
      deviceKey: 'a'.repeat(64),
      deviceName: 'Phone',
      invitationCode: invitation.code,
      known: false,
    });
    expect(decision).toEqual({ kind: 'pending_confirmation', pairingId: 'pair-1' });
    expect(pairing.current()).toBeUndefined();
    expect(pairing.waiting()?.deviceName).toBe('Phone');
  });

  it('错误邀请码与已消费邀请码返回同一原因码', () => {
    const time = clock();
    const pairing = new PairingCoordinator(time.now, () => 'pair-1');
    const invitation = pairing.issue();
    const wrong = random();
    expect(
      pairing.decide({
        deviceKey: 'b'.repeat(64),
        deviceName: 'X',
        invitationCode: wrong,
        known: false,
      }),
    ).toEqual({ kind: 'rejected', reasonCode: 'INVITATION_INVALID' });
    pairing.decide({
      deviceKey: 'c'.repeat(64),
      deviceName: 'Y',
      invitationCode: invitation.code,
      known: false,
    });
    // 邀请已在进入待确认时作废，同一张邀请不能换来第二次配对。
    expect(
      pairing.decide({
        deviceKey: 'd'.repeat(64),
        deviceName: 'Z',
        invitationCode: invitation.code,
        known: false,
      }),
    ).toEqual({ kind: 'rejected', reasonCode: 'INVITATION_INVALID' });
  });

  it('已有授权设备不需要邀请码', () => {
    const pairing = new PairingCoordinator();
    expect(
      pairing.decide({
        deviceKey: 'e'.repeat(64),
        deviceName: 'Known',
        invitationCode: new Uint8Array(32),
        known: true,
      }),
    ).toEqual({ kind: 'known_device' });
  });

  it('待确认槽位被占用时拒绝第二台设备', () => {
    const time = clock();
    const pairing = new PairingCoordinator(time.now, () => 'pair-1');
    const invitation = pairing.issue();
    pairing.decide({
      deviceKey: 'f'.repeat(64),
      deviceName: 'First',
      invitationCode: invitation.code,
      known: false,
    });
    const second = pairing.issue();
    expect(
      pairing.decide({
        deviceKey: 'g'.repeat(64),
        deviceName: 'Second',
        invitationCode: second.code,
        known: false,
      }),
    ).toEqual({ kind: 'rejected', reasonCode: 'PAIRING_BUSY' });
  });

  it('临近过期进入待确认不延长原邀请期限', () => {
    const time = clock();
    const pairing = new PairingCoordinator(time.now, () => 'late');
    const invitation = pairing.issue();
    time.advance(REMOTE_LIMITS.invitationTtlMs - 1);
    pairing.decide({
      deviceKey: 'a'.repeat(64),
      deviceName: 'phone',
      invitationCode: invitation.code,
      known: false,
    });
    expect(pairing.waiting()?.expiresAt).toBe(invitation.expiresAt);
    time.advance(1);
    expect(pairing.settle('late')).toBeUndefined();
  });

  it('邀请与待确认都按各自时限过期，settle 释放槽位', () => {
    const time = clock();
    const pairing = new PairingCoordinator(time.now, () => 'pair-1');
    pairing.issue();
    time.advance(REMOTE_LIMITS.invitationTtlMs + 1);
    expect(pairing.current()).toBeUndefined();

    const invitation = pairing.issue();
    pairing.decide({
      deviceKey: 'h'.repeat(64),
      deviceName: 'Late',
      invitationCode: invitation.code,
      known: false,
    });
    time.advance(REMOTE_LIMITS.pairingConfirmMs + 1);
    expect(pairing.waiting()).toBeUndefined();
    expect(pairing.settle('pair-1')).toBeUndefined();
  });

  it('settle 只接受当前待确认标识，取出后槽位为空', () => {
    const time = clock();
    const pairing = new PairingCoordinator(time.now, () => 'pair-1');
    const invitation = pairing.issue();
    pairing.decide({
      deviceKey: 'i'.repeat(64),
      deviceName: 'Device',
      invitationCode: invitation.code,
      known: false,
    });
    expect(pairing.settle('other')).toBeUndefined();
    expect(pairing.settle('pair-1')?.deviceKey).toBe('i'.repeat(64));
    expect(pairing.settle('pair-1')).toBeUndefined();
  });

  it('cancel 撤销未使用的邀请', () => {
    const pairing = new PairingCoordinator();
    pairing.issue();
    pairing.cancel();
    expect(pairing.current()).toBeUndefined();
  });
});
