import { useState } from 'react';
import type { Output } from '../../../shared/contracts.js';
import type { SwarmAction, SwarmView } from '../../../shared/swarm-contracts.js';
import { Badge, Button, TextArea } from '../../ui/index.js';

/** 只展示宿主重新校验的补丁，静态复核与实际测试分开说明。 */
export function Evidence({
  run,
  en,
  label,
  busy,
  load,
  patch,
  send,
}: {
  run: SwarmView;
  en: boolean;
  label: (key: string) => string;
  busy: boolean;
  load: () => void;
  send: (action: SwarmAction) => void;
  patch?: Output<'run.swarm'>['diff'];
}) {
  const { check, id } = run;
  const [files, setFiles] = useState('');
  const [engine, setEngine] = useState<'node' | 'vitest'>('node');
  const [repair, setRepair] = useState(false);
  const [confirm, setConfirm] = useState('');
  const l = (zh: string, english: string) => (en ? english : zh);
  const tests = files
    .split(/\r?\n/)
    .map((t) => t.trim())
    .filter(Boolean);

  const renderWriteAction = (kind: 'apply' | 'undo', digest: string) => {
    const key = kind + digest;
    return (
      <div className="kpbl-swarm-row">
        <Button
          size="sm"
          variant="danger"
          disabled={busy}
          onClick={() => {
            if (confirm !== key) {
              setConfirm(key);
              return;
            }
            setConfirm('');
            send({ kind, id, digest, confirmed: true });
          }}
        >
          {kind === 'apply'
            ? confirm === key
              ? l('确认覆盖主工作区文件', 'Confirm overwrite')
              : l('应用并保存检查点', 'Apply with checkpoint')
            : confirm === key
              ? l('确认恢复原文件', 'Confirm restore')
              : l('撤销应用', 'Undo application')}
        </Button>
        {confirm === key && (
          <Button size="sm" variant="ghost" onClick={() => setConfirm('')}>
            {l('返回', 'Back')}
          </Button>
        )}
      </div>
    );
  };

  const deliverables = run.tasks.filter((t) => Boolean(t.result)).reverse();

  return (
    <>
      <section className="kpbl-context-card">
        <div className="kpbl-context-card-header">
          <strong>{en ? 'Checks' : '验证记录'}</strong>
          <div className="kpbl-swarm-row">
            {run.application && <Badge>{label(run.application)}</Badge>}
            <Badge tone={check?.status === 'passed' ? 'success' : check ? 'warning' : 'neutral'}>
              {check ? label(check.status) : en ? 'No tests run' : '未执行测试'}
            </Badge>
          </div>
        </div>

        {check && (
          <>
            <code className="kpbl-swarm-code">{check.command}</code>
            <div className="kpbl-swarm-meta">
              <span>
                {en ? 'Passed' : '通过'} {check.passed ?? '—'}/{check.total ?? '—'}
              </span>
              <span>{check.elapsedMs ?? '—'} ms</span>
              <span>
                {en ? 'Exit' : '退出码'} {check.exitCode ?? '—'}
              </span>
            </div>
            <span className="kpbl-swarm-digest" title={check.digest}>
              {check.digest}
            </span>
            {check.cases && check.cases.length > 0 && (
              <div className="kpbl-swarm-case-list">
                {check.cases.map((c) => (
                  <div className="kpbl-swarm-case-row" key={c.file}>
                    <span className="truncate">{c.file}</span>
                    <span>
                      {label(c.status)} · {c.passed ?? '—'}/{c.total ?? '—'}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </>
        )}

        {run.checkpoint && (
          <span className="kpbl-swarm-meta">
            {l('检查点', 'Checkpoint')} {run.checkpoint}
          </span>
        )}

        {run.applicationDigest &&
          run.application !== 'reverted' &&
          renderWriteAction('undo', run.applicationDigest)}

        {run.artifacts.length > 0 && (
          <div className="kpbl-swarm-case-list">
            {run.artifacts.map((a) => (
              <span className="kpbl-swarm-meta" key={a.id}>
                @{a.member} #{a.generation} · {en ? 'Worktree' : '工作树'} {a.id}
              </span>
            ))}
          </div>
        )}

        {run.template === 'parallel' && run.status === 'ready_for_review' && !run.application && (
          <>
            <div className="kpbl-swarm-row">
              <Button
                size="sm"
                variant="outline"
                disabled={busy || check?.status === 'running'}
                onClick={load}
              >
                {en ? 'Recheck and show diff' : '核对并查看组合 Diff'}
              </Button>
            </div>
            {patch && (
              <>
                <span className="kpbl-swarm-digest" title={patch.digest}>
                  {patch.digest}
                </span>
                {patch.parts.map((part) => (
                  <details className="kpbl-swarm-patch" key={part.path} open>
                    <summary>
                      @{part.member} · {part.path}
                    </summary>
                    <pre className="kpbl-inspector-pre">{part.patch}</pre>
                  </details>
                ))}
                <TextArea
                  label={l(
                    '测试文件（每行一个，最多 12 个）',
                    'Test files (one per line, up to 12)',
                  )}
                  error={
                    tests.length > 12
                      ? l('最多指定 12 个测试文件。', 'Specify at most 12 test files.')
                      : undefined
                  }
                  rows={3}
                  value={files}
                  onValueChange={setFiles}
                  disabled={busy}
                  maxLength={2900}
                />
                <div className="kpbl-swarm-row">
                  <div className="kpbl-swarm-subtabs">
                    {(['node', 'vitest'] as const).map((v) => (
                      <Button
                        key={v}
                        size="xs"
                        disabled={busy}
                        aria-pressed={engine === v}
                        variant={engine === v ? 'solid' : 'ghost'}
                        onClick={() => setEngine(v)}
                      >
                        {v}
                      </Button>
                    ))}
                  </div>
                  <Button
                    size="xs"
                    disabled={busy}
                    aria-pressed={repair}
                    variant={repair ? 'solid' : 'outline'}
                    onClick={() => setRepair(!repair)}
                  >
                    {repair
                      ? l('已开启失败返工（最多两轮）', 'Repair enabled (two rounds)')
                      : l('开启失败返工', 'Enable repair')}
                  </Button>
                </div>
                <span className="kpbl-swarm-hint">
                  {l(
                    '测试将执行项目代码。返工会额外调用模型、创建分支并复测。',
                    'Tests run project code. Repair uses models, branches and retests.',
                  )}
                </span>
                <div className="kpbl-swarm-row">
                  <Button
                    size="sm"
                    variant="solid"
                    disabled={busy || !tests.length || tests.length > 12}
                    onClick={() =>
                      send({
                        kind: 'verify',
                        id,
                        digest: patch.digest,
                        engine,
                        files: tests,
                        repair,
                      })
                    }
                  >
                    {l('确认执行组合测试', 'Run integration tests')}
                  </Button>
                </div>
                {(!check || (check.status === 'passed' && check.digest === patch.digest)) &&
                  renderWriteAction('apply', patch.digest)}
              </>
            )}
          </>
        )}
      </section>

      {deliverables.length === 0 ? (
        <span className="kpbl-swarm-hint">
          {l('成员尚未提交成果。', 'No member deliverables submitted yet.')}
        </span>
      ) : (
        deliverables.map((t) => (
          <article key={t.id} className="kpbl-context-card">
            <div className="kpbl-context-card-header">
              <strong>@{t.member}</strong>
              <Badge tone={t.role === 'verifier' ? 'info' : 'neutral'}>
                {t.role === 'verifier' ? l('验证者', 'Verifier') : l('成员', 'Worker')}
              </Badge>
            </div>
            <div className="kpbl-swarm-body">{t.result}</div>
          </article>
        ))
      )}

      <span className="kpbl-swarm-digest" title={run.id}>
        {en ? 'Run' : '运行'} {run.id}
      </span>
    </>
  );
}
