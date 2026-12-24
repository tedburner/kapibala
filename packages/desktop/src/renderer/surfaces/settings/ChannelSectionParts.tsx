import type { Output } from '../../../shared/contracts.js';
import { Badge, type BadgeTone, Button, TextField } from '../../ui/index.js';

type ChannelsStatus = Output<'channels.status'>;
export type ChannelSnapshot = ChannelsStatus['feishu'] | ChannelsStatus['slack'];

/** 根据通道配置与长连接状态推导展示徽标与语义色。 */
export function resolveChannelBadge(
  ch: ChannelSnapshot | undefined,
  isEn: boolean,
): { readonly label: string; readonly tone: BadgeTone } {
  if (!ch || !ch.configured) return { label: isEn ? 'Not Configured' : '未配置', tone: 'neutral' };
  if (!ch.enabled) return { label: isEn ? 'Disabled' : '已停用', tone: 'neutral' };
  if (ch.connected) return { label: isEn ? 'Connected' : '已连接', tone: 'success' };
  if (ch.lastError) return { label: isEn ? 'Error' : '连接失败', tone: 'danger' };
  return { label: isEn ? 'Connecting' : '连接中', tone: 'warning' };
}

/** 将逗号/换行分隔的群或频道 ID 文本规整为非空字符串数组。 */
export function parseChannelIdList(raw: string): string[] {
  return raw
    .split(/[,，\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** 通道分区标题栏右侧连接状态徽标与手动刷新按钮。 */
export function ChannelStatusActions({
  badge,
  disabled,
  label,
  onRefresh,
}: {
  readonly badge: { readonly label: string; readonly tone: BadgeTone };
  readonly disabled: boolean;
  readonly label: string;
  readonly onRefresh: () => void;
}) {
  return (
    <div className="kpbl-pool-row-actions">
      <Badge tone={badge.tone}>{badge.label}</Badge>
      <Button size="sm" variant="ghost" disabled={disabled} onClick={onRefresh}>
        {label}
      </Button>
    </div>
  );
}

/** 飞书与 Slack 共用的机器人 ID、所有者 ID、群/频道白名单与默认工作区字段组。 */
export function ChannelCommonFields({
  isEn,
  hostDown,
  botLabel,
  botPlaceholder,
  ownerLabel,
  ownerPlaceholder,
  chatsLabel,
  chatsPlaceholder,
  botId,
  owner,
  chats,
  workspace,
  onBotId,
  onOwner,
  onChats,
  onWorkspace,
  onPickWorkspace,
}: {
  readonly isEn: boolean;
  readonly hostDown: boolean;
  readonly botLabel: string;
  readonly botPlaceholder: string;
  readonly ownerLabel: string;
  readonly ownerPlaceholder: string;
  readonly chatsLabel: string;
  readonly chatsPlaceholder: string;
  readonly botId: string;
  readonly owner: string;
  readonly chats: string;
  readonly workspace: string;
  readonly onBotId: (v: string) => void;
  readonly onOwner: (v: string) => void;
  readonly onChats: (v: string) => void;
  readonly onWorkspace: (v: string) => void;
  readonly onPickWorkspace: () => void;
}) {
  return (
    <>
      <TextField
        label={botLabel}
        mono
        value={botId}
        disabled={hostDown}
        onValueChange={onBotId}
        placeholder={botPlaceholder}
      />
      <TextField
        label={ownerLabel}
        mono
        value={owner}
        disabled={hostDown}
        onValueChange={onOwner}
        placeholder={ownerPlaceholder}
      />
      <TextField
        label={chatsLabel}
        mono
        value={chats}
        disabled={hostDown}
        onValueChange={onChats}
        description={isEn ? 'Comma-separated list.' : '多个 ID 用逗号分隔。'}
        placeholder={chatsPlaceholder}
      />
      <TextField
        label={isEn ? 'Default Workspace Root' : '默认工作区路径（可选）'}
        mono
        value={workspace}
        disabled={hostDown}
        onValueChange={onWorkspace}
        placeholder="/path/to/workspace"
        trailingAddon={
          <Button size="sm" variant="ghost" disabled={hostDown} onClick={onPickWorkspace}>
            {isEn ? 'Browse' : '选择目录'}
          </Button>
        }
      />
    </>
  );
}
