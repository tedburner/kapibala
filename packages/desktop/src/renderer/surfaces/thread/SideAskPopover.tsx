import { useState } from 'react';
import { useI18n } from '../../i18n.js';
import { Button, ModalDialog } from '../../ui/index.js';

/** 旁路 Ask（`/btw`）弹窗 Props。 */
export interface SideAskPopoverProps {
  readonly open: boolean;
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly onClose: () => void;
}

/**
 * 桌面旁路问询浮层（`/btw`）：不中断运行中的主会话、不污染主时间线 JSONL，
 * 直接基于当前会话历史快照执行单轮无工具快速提问。
 */
export function SideAskPopover({ open, workspaceId, sessionId, onClose }: SideAskPopoverProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const [question, setQuestion] = useState('');
  const [answer, setAnswer] = useState<string | null>(null);
  const [meta, setMeta] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleAsk = async () => {
    const q = question.trim();
    if (!q) return;
    setLoading(true);
    setError(null);
    setAnswer(null);
    setMeta(null);
    try {
      const res = await window.kapibala.v0115.sideAsk({
        workspaceId,
        sessionId,
        question: q,
      });
      setAnswer(res.answer);
      setMeta(`${res.modelId} · ${res.durationMs}ms`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  return (
    <ModalDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={isEn ? 'Side Ask (/btw)' : '旁路问询 (/btw)'}
      description={
        isEn
          ? 'Single-turn toolless question sharing the current session context without interrupting or polluting the main thread.'
          : '不中断主任务、不写入主历史的单轮无工具快速提问（复用 Prompt Cache）。'
      }
    >
      <div className="kpbl-settings-stack" data-testid="side-ask-popover">
        <textarea
          className="kpbl-textarea"
          rows={3}
          value={question}
          disabled={loading}
          onChange={(e) => setQuestion(e.target.value)}
          placeholder={isEn ? 'Ask a quick side question…' : '输入旁路问题…'}
        />
        <div className="kpbl-settings-actions">
          <Button
            variant="solid"
            disabled={loading || !question.trim()}
            onClick={() => void handleAsk()}
          >
            {loading ? (isEn ? 'Asking…' : '问询中…') : isEn ? 'Ask' : '发送旁路问询'}
          </Button>
          {answer ? (
            <Button
              variant="outline"
              onClick={() => {
                void navigator.clipboard?.writeText(answer);
              }}
            >
              {isEn ? 'Copy Answer' : '复制回答'}
            </Button>
          ) : null}
        </div>
        {error ? <p className="kpbl-settings-error">{error}</p> : null}
        {answer ? (
          <div className="kpbl-privacy-preview-box">
            {meta ? <p className="kpbl-settings-hint">{meta}</p> : null}
            <pre>{answer}</pre>
          </div>
        ) : null}
      </div>
    </ModalDialog>
  );
}
