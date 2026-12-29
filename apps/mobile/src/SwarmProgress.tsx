import { observeRemoteSwarm, remoteSwarmLabel } from '@kiturone/kapibala-client';
import { useEffect, useState } from 'react';
import { Text, type TextStyle } from 'react-native';
import type { HostLink } from './link';

/** 订阅随当前会话及连接替换，远端仅显示无正文的进度摘要。 */
export function SwarmProgress({
  link,
  id,
  style,
}: { link: HostLink; id: string; style: TextStyle }) {
  const [label, setLabel] = useState('');
  useEffect(() => {
    setLabel('');
    return observeRemoteSwarm(
      (m, p) => link.request(m, p),
      id,
      (r) => setLabel(r ? remoteSwarmLabel(r) : ''),
    );
  }, [link, id]);
  return label ? <Text style={style}>{label}</Text> : null;
}
