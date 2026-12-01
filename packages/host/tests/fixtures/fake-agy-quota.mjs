// 假 CLI 拒绝模型提示、登录或来自项目目录的调用，额度结果使用官方 TSV 格式。
import { basename } from 'node:path';

const args = process.argv.slice(2);
if (args[0] === 'acp') {
  await import('./fake-acp-agent.mjs');
} else if (
  args.includes('-p') &&
  args[args.indexOf('-p') + 1] === '/usage' &&
  args.includes('--settings={"disableSlashCommands":false}') &&
  basename(process.cwd()) === 'probe-cwd'
) {
  console.error('ignored banner');
  console.log('Gemini Models\tFive Hour Limit Remaining\t47%\t2026-12-01T11:50:37Z');
} else {
  process.exitCode = 1;
}
