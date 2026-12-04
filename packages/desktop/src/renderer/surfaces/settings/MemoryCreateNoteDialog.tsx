import { Button, ModalDialog, TextArea, TextField } from '../../ui/index.js';

/** 创建主题笔记对话框；表单草稿由页面持有，宿主同名冲突时保留以便改名重试。 */
export function MemoryCreateNoteDialog({
  open,
  name,
  content,
  busy,
  error,
  onOpenChange,
  onNameChange,
  onContentChange,
  onCreate,
}: {
  readonly open: boolean;
  readonly name: string;
  readonly content: string;
  readonly busy: boolean;
  readonly error: string;
  readonly onOpenChange: (open: boolean) => void;
  readonly onNameChange: (name: string) => void;
  readonly onContentChange: (content: string) => void;
  readonly onCreate: () => void;
}) {
  return (
    <ModalDialog
      open={open}
      onOpenChange={onOpenChange}
      title="新建主题笔记"
      description="使用字母、数字、点、下划线或短横线命名，默认追加 .md。"
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button variant="solid" disabled={busy || !name.trim()} onClick={onCreate}>
            创建笔记
          </Button>
        </>
      }
    >
      <div className="kpbl-settings-stack">
        <TextField
          label="文件名"
          placeholder="例如 deployment-notes.md"
          mono
          value={name}
          disabled={busy}
          onValueChange={onNameChange}
        />
        <TextArea
          label="正文"
          rows={10}
          mono
          value={content}
          disabled={busy}
          onValueChange={onContentChange}
        />
        {error ? (
          <p className="kpbl-field-error" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </ModalDialog>
  );
}
