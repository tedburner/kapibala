import { CLI_VERSION } from './version.js';

const argv = process.argv.slice(2);
if (argv.length === 1 && (argv[0] === '--version' || argv[0] === '-v')) {
  console.log(`kpbl v${CLI_VERSION}`);
  process.exit(0);
}

void (async () => {
  try {
    const { main } = await import('./index.js');
    await main(argv);
  } catch (err) {
    const label = process.stderr.isTTY ? '\x1b[31mFatal Error:\x1b[0m' : 'Fatal Error:';
    let message = err instanceof Error ? err.message : String(err);
    try {
      const { sanitizeModelErrorMessage } = await import('@kiturone/kapibala');
      message = sanitizeModelErrorMessage(message);
    } catch {
      /* 启动期导入失败时保留原始错误消息，避免二次异常掩盖根因。 */
    }
    console.error(label, message);
    process.exit(1);
  }
})();
