import { useEffect, useState } from 'react';
import type { DesktopAPI } from '../../shared/contracts.js';
import { useI18n } from '../i18n.js';
import { swarmLabel } from '../surfaces/workbench/swarm-labels.js';
import { Icon } from '../ui/index.js';

const changes = new EventTarget();
/** 仅通知当前窗口重新读取，事件中不携带会话内容或跨分支状态。 */
export function refreshSwarmDelivery() {
  changes.dispatchEvent(new Event('change'));
}

/** 订阅当前窗口的蜂群状态变更广播，用于跨面板（输入坞/看板 → 工作台）即时刷新。 */
export function subscribeSwarmChange(listener: () => void): () => void {
  changes.addEventListener('change', listener);
  return () => changes.removeEventListener('change', listener);
}

/** 会话切换由 key 重新挂载。只在执行中补读，避免把临时结论持久化为模型对话或在空闲时不断轮询。 */
export function SwarmDelivery({
  api,
  workspaceId,
  sessionId,
  branchId,
  open,
}: {
  api: DesktopAPI;
  workspaceId: string;
  sessionId: string;
  branchId: string;
  open: () => void;
}) {
  const en = useI18n().locale === 'en';
  const [summary, setSummary] = useState('');
  useEffect(() => {
    let serial = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      clearTimeout(timer);
      const ticket = ++serial;
      if (document.hidden) return;
      try {
        const { run } = await api.run.swarm({
          workspaceId,
          sessionId,
          branchId,
          action: { kind: 'get' },
        });
        if (ticket !== serial) return;
        const label = (key: string) => swarmLabel(key, en);
        if (run?.status === 'ready_for_review' && !run.cardId) {
          const report = run.tasks.find((t) => t.role === 'verifier')?.result;
          setSummary(
            [
              en ? 'Swarm' : '蜂群',
              label(run.status),
              run.check && label(run.check.status),
              run.application && label(run.application),
              report?.slice(0, 240),
            ]
              .filter(Boolean)
              .join(' · '),
          );
        } else setSummary('');
        if (
          run &&
          (run.status === 'running' || run.status === 'pausing' || run.check?.status === 'running')
        )
          timer = setTimeout(read, 3000);
      } catch {
        if (ticket === serial) setSummary('');
      }
    };
    changes.addEventListener('change', read);
    document.addEventListener('visibilitychange', read);
    void read();
    return () => {
      serial++;
      clearTimeout(timer);
      changes.removeEventListener('change', read);
      document.removeEventListener('visibilitychange', read);
    };
  }, [api, workspaceId, sessionId, branchId, en]);

  return summary ? (
    <button type="button" className="kpbl-swarm-delivery" title={summary} onClick={open}>
      <Icon name="git-branch" size={13} />
      <span className="kpbl-swarm-delivery-text">{summary}</span>
      <Icon name="caret-right" size={13} />
    </button>
  ) : null;
}
