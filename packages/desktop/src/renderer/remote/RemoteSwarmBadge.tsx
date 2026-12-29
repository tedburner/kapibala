import { observeRemoteSwarm, remoteSwarmLabel } from '@kiturone/kapibala-client';
import { useEffect, useState } from 'react';
import { useI18n } from '../i18n.js';
import { Badge } from '../ui/index.js';
import type { RemoteWindowBridge } from './bridge.js';
/** 只读投影，不复用本机蜂群的写控制器。 */
export function RemoteSwarmBadge({ bridge, id }: { bridge: RemoteWindowBridge; id: string }) {
  const [label, setLabel] = useState('');
  const en = useI18n().locale === 'en';
  useEffect(
    () =>
      observeRemoteSwarm(
        (m, p) => bridge.call(m, p),
        id,
        (r) => setLabel(r ? remoteSwarmLabel(r, en) : ''),
      ),
    [bridge, id, en],
  );
  return label ? <Badge tone="info">{label}</Badge> : null;
}
