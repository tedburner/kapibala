import { execFile } from 'node:child_process';
import { MAX_SQL_RESULT_BYTES, MAX_SQL_RESULT_ROWS } from './sql-guard.js';

/** SQL 作为数据经 stdin 传入，独立进程使同步 SQLite 聚合可被宿主硬中断。 */
const program = String.raw`
const {DatabaseSync}=require('node:sqlite');
const {file,sql,maxRows,maxBytes}=JSON.parse(require('node:fs').readFileSync(0,'utf8'));
const db=new DatabaseSync(file,{readOnly:true});
try{
 db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF');
 const rows=[];
 let bytes=2,truncated=false;
 for(const row of db.prepare(sql).iterate()){
  bytes+=Buffer.byteLength(JSON.stringify(row))+1;
  if(rows.length>=maxRows||bytes>maxBytes){truncated=true;break}
  rows.push(row);
 }
 process.stdout.write(JSON.stringify({rows,truncated}));
}finally{db.close()}
`;

/** 只转交摘要错误，避免把 SQL 原文、用户路径或子进程环境写进工具结果。 */
export function runSql(
  file: string,
  sql: string,
  signal?: AbortSignal,
): Promise<{ rows: Record<string, unknown>[]; truncated: boolean }> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      ['--max-old-space-size=64', '-e', program],
      {
        timeout: 500,
        killSignal: 'SIGKILL',
        windowsHide: true,
        signal,
        env: { ELECTRON_RUN_AS_NODE: '1', SYSTEMROOT: process.env.SYSTEMROOT },
        maxBuffer: 65536,
      },
      (error, stdout) => {
        if (error) {
          reject(
            new Error(
              signal?.aborted
                ? 'ABORTED'
                : error.killed
                  ? 'MEMORY_SQL_TIMEOUT'
                  : 'MEMORY_SQL_FAILED',
            ),
          );
          return;
        }
        try {
          resolve(JSON.parse(stdout));
        } catch {
          reject(new Error('MEMORY_SQL_FAILED'));
        }
      },
    );
    child.stdin?.on('error', () => {});
    child.stdin?.end(
      JSON.stringify({ file, sql, maxRows: MAX_SQL_RESULT_ROWS, maxBytes: MAX_SQL_RESULT_BYTES }),
    );
  });
}
