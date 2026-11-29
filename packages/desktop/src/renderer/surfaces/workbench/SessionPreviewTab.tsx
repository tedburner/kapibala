import type { ViewArtifact } from '@kiturone/kapibala-host/view-model';
import { useEffect } from 'react';
import { PreviewTab, type PreviewTabProps } from './PreviewTab.js';

function readString(payload: Readonly<Record<string, unknown>> | undefined, key: string) {
  const value = payload?.[key];
  return typeof value === 'string' && value ? value : undefined;
}

/** 将会话保存的统一预览目标接到面板；目标切换时清理上一个文件的异步读取和缩放状态。 */
export function SessionPreviewTab({
  sessionKey,
  props,
  payload,
  onSelectFile,
}: {
  sessionKey: string;
  props?: PreviewTabProps;
  payload?: Readonly<Record<string, unknown>>;
  onSelectFile: (path: string) => void;
}) {
  const filePath =
    readString(payload, 'filePath') ?? (!payload ? props?.files?.[0]?.path : undefined);
  const file = props?.files?.find((item) => item.path === filePath);
  const url = props?.initialUrl ?? readString(payload, 'url');
  // 快捷键也可能打开无载荷的预览标签；记住首个显示的文件，随后新增产物只更新选择器。
  useEffect(() => {
    if (!payload && filePath && !url) onSelectFile(filePath);
  }, [filePath, onSelectFile, payload, url]);
  return (
    <PreviewTab
      key={JSON.stringify([sessionKey, filePath, file?.callId, readString(payload, 'callId'), url])}
      {...props}
      html={props?.html ?? readString(payload, 'html')}
      htmlLabel={props?.htmlLabel ?? readString(payload, 'label')}
      artifact={
        file?.artifact ?? props?.artifact ?? (payload?.artifact as ViewArtifact | undefined)
      }
      filePath={filePath}
      initialUrl={url}
      onSelectFile={onSelectFile}
    />
  );
}
