import { useState } from 'react';
import type { SwarmAction } from '../../../shared/swarm-contracts.js';
import { Button, TextArea } from '../../ui/index.js';

/** 自动规划是一次只读模型请求，只有用户逐行指定文件后才生成可写预览。 */
export function SwarmPlanForm({
  busy,
  en,
  expected,
  send,
  label,
}: {
  busy: boolean;
  en: boolean;
  expected: string | null;
  send: (action: SwarmAction) => void;
  label: (s: string) => string;
}) {
  const l = (zh: string, english: string) => (en ? english : zh);
  const [goal, setGoal] = useState('');
  const [paths, setPaths] = useState('');
  const [template, setTemplate] = useState<'auto' | 'research' | 'review' | 'parallel'>('research');
  const files = paths
    .split(/\r?\n/)
    .map((f) => f.trim())
    .filter(Boolean);
  const write = template === 'parallel';
  const automatic = write || template === 'auto';

  return (
    <section className="kpbl-context-card">
      <h3 className="kpbl-context-card-title">{l('创建协作计划', 'Create a swarm plan')}</h3>
      <div className="kpbl-swarm-subtabs">
        {(['research', 'review', 'auto', 'parallel'] as const).map((v) => (
          <Button
            key={v}
            size="xs"
            aria-pressed={template === v}
            variant={template === v ? 'solid' : 'ghost'}
            onClick={() => setTemplate(v)}
          >
            {label(v)}
          </Button>
        ))}
      </div>
      <TextArea
        label={l('协作目标', 'Goal')}
        value={goal}
        rows={4}
        maxLength={2000}
        disabled={busy}
        onValueChange={setGoal}
        placeholder={
          template === 'review'
            ? l('例如，检查权限边界和回归风险', 'Review permissions and regressions')
            : l('例如，分析项目启动耗时', 'Investigate startup performance')
        }
      />
      {write && (
        <TextArea
          label={l(
            '可编辑文件（每行一个，相对项目根目录）',
            'Editable files (one relative path per line)',
          )}
          description={l(
            '指定 1 至 3 个已跟踪、没有本地改动的文件，每个文件一名写者。',
            'Choose 1–3 clean tracked files, one author each.',
          )}
          error={
            files.length > 3
              ? l('最多指定 3 个可编辑文件。', 'Specify at most 3 editable files.')
              : undefined
          }
          value={paths}
          onValueChange={setPaths}
          rows={3}
          maxLength={724}
          disabled={busy}
        />
      )}
      <span className="kpbl-swarm-hint">
        {automatic
          ? l(
              '规划会调用只读模型。启动前需确认分工。',
              'Planning calls a read-only model. Review before starting.',
            )
          : l(
              '两位成员分别取证，一位验证者复核。预览不调用模型。',
              'Two workers and one verifier. No model calls for preview.',
            )}
      </span>
      <div className="kpbl-swarm-row">
        <Button
          size="sm"
          variant="solid"
          disabled={busy || !goal.trim() || (write && (!files.length || files.length > 3))}
          onClick={() =>
            send(
              template === 'auto' || template === 'parallel'
                ? { kind: 'auto', goal, files: write ? files : [], expected }
                : { kind: 'plan', goal, template, expected },
            )
          }
        >
          {automatic ? l('调用模型生成计划', 'Generate with model') : l('预览分工', 'Preview plan')}
        </Button>
      </div>
    </section>
  );
}
