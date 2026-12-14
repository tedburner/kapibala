/** 展示前统一遮盖本机路径；工具参数和产物由各投影直接丢弃，不依赖正文匹配。 */
export function remoteText(value: string): string {
  return value.replace(
    /(?:file:\/\/\/|(?<![\w])[a-zA-Z]:[\\/]|\\\\|(?<![\w:/])\/(?!\/))[^\s"'<>，。；）)]+/gu,
    '[REDACTED]',
  );
}

/** 按 UTF-8 边界截断到字节上限；不切断多字节字符，超出时附带截断标记。 */
export function clampText(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const buffer = Buffer.from(text, 'utf8');
  const marker =
    maxBytes >= Buffer.byteLength('\n…（内容过长，已截断）')
      ? '\n…（内容过长，已截断）'
      : maxBytes >= 3
        ? '…'
        : '';
  let end = Math.max(0, maxBytes - Buffer.byteLength(marker));
  // 只回退落在字符内部的续字节（10xxxxxx）；若边界正好落在字符起点，直接按位截断即可。
  // 多退一个字节会让最后一个字符残缺，解码出替换符，历史里就会出现「半个汉字」。
  while (end > 0 && (buffer[end]! & 0b1100_0000) === 0b1000_0000) end--;
  return `${buffer.subarray(0, end).toString('utf8')}${marker}`;
}
