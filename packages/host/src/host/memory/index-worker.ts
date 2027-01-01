import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
const program = `
const {workerData:d,parentPort}=require('node:worker_threads');
import(d.entry).then(({SqliteMemoryIndex})=>{
const index=new SqliteMemoryIndex(d.source);
const start=Date.now();
let value;
try{value=index[d.method](...d.args)}
finally{index.close()}
parentPort.postMessage({value,duration:Date.now()-start});
});
`;

/** 线程内独占连接，事务锁跨线程和进程生效。主进程只接收结果，取消时终止扫描并回滚未提交写入。 */
export function runIndexWorker(
  source: object,
  method: string,
  args: unknown[],
  signal?: AbortSignal,
): Promise<{ value: unknown; duration: number }> {
  signal?.throwIfAborted();
  const entry = pathToFileURL(
    createRequire(import.meta.url).resolve('@kiturone/kapibala-host/host'),
  ).href;
  return new Promise((resolve, reject) => {
    const worker = new Worker(program, { eval: true, workerData: { source, method, args, entry } });
    const cancel = () => {
      void worker.terminate();
      reject(new Error('ABORTED'));
    };
    signal?.addEventListener('abort', cancel, { once: true });
    worker.once('message', resolve);
    worker.once('error', () => reject(new Error('MEMORY_SYNC_FAILED')));
    worker.once('exit', () => {
      signal?.removeEventListener('abort', cancel);
      reject(new Error('MEMORY_SYNC_EXITED'));
    });
  });
}
