import { type SessionMode, isSessionMode } from '@kiturone/kapibala';
/** 只在加载时用一次，避免把会话级记忆写回全局默认。 */
export async function readPersistedSessionRecords(store: {
  loadState(): Promise<{ records: readonly { type: string; payload: Record<string, unknown> }[] }>;
}): Promise<{
  readonly persistedMode?: SessionMode;
  readonly turnRecords: readonly { interactionId: string; modelId: string; modelRole?: string }[];
}> {
  const state = await store.loadState();
  let persistedMode: SessionMode | undefined;
  for (let index = state.records.length - 1; index >= 0; index--) {
    const record = state.records[index];
    if (record.type === 'mode_state' && isSessionMode(record.payload.mode)) {
      persistedMode = record.payload.mode;
      break;
    }
  }
  const turnRecords: { interactionId: string; modelId: string; modelRole?: string }[] = [];
  for (const record of state.records) {
    if (record.type !== 'run_started') continue;
    const interactionId = String(record.payload.interactionId ?? record.payload.runId ?? '').trim();
    const modelId = typeof record.payload.modelId === 'string' ? record.payload.modelId.trim() : '';
    const modelRole =
      typeof record.payload.modelRole === 'string' ? record.payload.modelRole : undefined;
    if (interactionId && modelId) {
      turnRecords.push({ interactionId, modelId, ...(modelRole ? { modelRole } : {}) });
    }
  }
  return { ...(persistedMode ? { persistedMode } : {}), turnRecords };
}
