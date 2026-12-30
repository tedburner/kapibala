import { observeRemoteBots } from '@kiturone/kapibala-client';
import type { RemoteBotSummary } from '@kiturone/kapibala-protocol/remote';
import { useEffect, useState } from 'react';
import { Text, type TextStyle, View } from 'react-native';
import type { HostLink } from './link';

/** 远端只读 Bot 状态条：协商 `bots_read` 后展示可见 Bot 的运行态、待审计数与脱敏标题。 */
export function BotsSummaryBar({ link, style }: { link: HostLink; style: TextStyle }) {
  const [bots, setBots] = useState<readonly RemoteBotSummary[]>([]);
  useEffect(() => {
    setBots([]);
    const handle = observeRemoteBots((m, p) => link.request(m, p), setBots);
    return () => handle.stop();
  }, [link]);

  if (!bots.length) return null;
  const pending = bots.reduce((sum, b) => sum + b.pendingInboxCount + b.pendingProposalCount, 0);
  const active = bots.filter((b) => b.status === 'active').length;
  const topTitle = bots.flatMap((b) => b.recentTitles)[0];
  return (
    <View>
      <Text style={style} numberOfLines={2}>
        {`助手 ${active}/${bots.length} 启用 · 待审 ${pending}`}
        {topTitle ? ` · ${topTitle}` : ''}
      </Text>
    </View>
  );
}
