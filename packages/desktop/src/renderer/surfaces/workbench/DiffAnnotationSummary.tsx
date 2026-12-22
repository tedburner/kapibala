import {
  formatAnnotationsForComposer,
  useDiffAnnotationStore,
  useSessionStore,
} from '../../stores/index.js';
import { Button } from '../../ui/index.js';

/** 只移除已写入当前草稿的批注。超出字节预算的尾项仍留在对应文件中。 */
export function DiffAnnotationSummary({ sessionKey, isEn }: { sessionKey: string; isEn: boolean }) {
  const sessionAnnotations = useDiffAnnotationStore((s) =>
    sessionKey ? s.bySession[sessionKey] : undefined,
  );
  const clearSessionAnnotations = useDiffAnnotationStore((s) => s.clearSessionAnnotations);
  return (
    <>
      {sessionKey && sessionAnnotations && sessionAnnotations.length > 0 ? (
        <div className="flex items-center justify-between gap-2 border-t border-[var(--kpbl-border-subtle)] bg-[var(--kpbl-bg-subtle)] px-3 py-2 text-xs">
          <span>
            {isEn
              ? `${sessionAnnotations.length} review note(s) across ${new Set(sessionAnnotations.map((a) => a.filePath)).size} file(s)`
              : `已添加 ${sessionAnnotations.length} 条审阅批注（${new Set(sessionAnnotations.map((a) => a.filePath)).size} 个文件）`}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <Button size="xs" variant="ghost" onClick={() => clearSessionAnnotations(sessionKey)}>
              {isEn ? 'Clear' : '清空'}
            </Button>
            <Button
              size="xs"
              variant="solid"
              onClick={() => {
                const { text, includedIds, truncated } = formatAnnotationsForComposer(
                  sessionAnnotations,
                  24 * 1024 - 128,
                );
                if (!text) return;
                const store = useSessionStore.getState();
                const prev = store.draftsByKey[sessionKey] ?? '';
                const hint = truncated
                  ? isEn
                    ? 'Remaining notes are still in Diff.'
                    : '其余批注已保留在变更面板。'
                  : '';
                store.setDraft(sessionKey, [prev, text, hint].filter(Boolean).join('\n\n'));
                for (const id of includedIds)
                  useDiffAnnotationStore.getState().removeAnnotation(sessionKey, id);
              }}
            >
              {isEn ? 'Send to Composer' : '发送到输入框'}
            </Button>
          </span>
        </div>
      ) : null}
    </>
  );
}
