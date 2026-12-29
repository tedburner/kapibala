import { resolveSessionProject } from '@kiturone/kapibala';
import {
  BoardScheduler,
  BoardsStore,
  type HostObservabilityHub,
  LspDiagnosticsStore,
  SqliteMemoryIndex,
  redactCommonSecrets,
} from '@kiturone/kapibala-host/host';
import type { JsonValue } from '@kiturone/kapibala-host/protocol';
import type { RegisteredSession } from './registry.js';
/** 每项查询单独协商，不能从会话控制权推断能力。 */
export const projectCaps = {
  'boards/list': 'boards',
  'lsp/diagnosticsGet': 'lsp_query',
  'memory/indexStats': 'sqlite_memory_index',
  'memory/indexRebuild': 'sqlite_memory_index',
} as const;
/** 仅限已确认控制权的可信工作区。LSP 取执行根，账本与会话索引取项目根。 */
export async function projectSummary(
  method: 'boards/list' | 'lsp/diagnosticsGet' | 'memory/indexStats' | 'memory/indexRebuild',
  entry: RegisteredSession,
  homeDirectory: string,
  logger: HostObservabilityHub,
): Promise<JsonValue> {
  const root = entry.projectRoot;
  const redact = (s: string) =>
    (entry.resources.redact?.(s) ?? redactCommonSecrets(s)).slice(0, 512);
  if (method === 'boards/list') {
    const projectKey = resolveSessionProject(root, 'exact').projectKey;
    const scheduler = new BoardScheduler({ store: new BoardsStore({ homeDirectory, projectKey }) });
    return {
      items: scheduler
        .listBoards()
        .slice(0, 100)
        .map(({ board, counts }) => ({
          id: board.id,
          name: redact(board.name),
          availableWipSlots: counts.availableWipSlots,
        })),
    };
  }
  if (method === 'lsp/diagnosticsGet') {
    const view = LspDiagnosticsStore.forRoot(entry.workspaceRoot).snapshot();
    return {
      errorCount: view.errorCount,
      warningCount: view.warningCount,
      items: view.files
        .flatMap((f) =>
          f.diagnostics.map((d) => ({
            file: redact(f.relativePath),
            line: d.line,
            column: d.character,
            message: redact(d.message),
          })),
        )
        .slice(0, 200),
    };
  }
  const index = new SqliteMemoryIndex({
    workspaceRoot: root,
    homeDirectory,
    eventLogger: logger.forDomain('host.memory.index'),
  });
  try {
    const { sessionCount, turnCount, noteCount } = await index.background(
      method === 'memory/indexStats' ? 'sync' : 'rebuild',
      [],
    );
    return { sessionCount, turnCount, noteCount };
  } finally {
    index.close();
  }
}
