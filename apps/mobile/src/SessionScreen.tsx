import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import type { HostLink } from './link';
import type {
  ApprovalView,
  MessageView,
  ModelView,
  SessionSummaryView,
  SnapshotView,
  WorkspaceView,
} from './types';
import { toMessages } from './types';

/** 增量到达后的重新附着节流；移动端只取权威快照，不自己合并宿主增量。 */
const REFRESH_THROTTLE_MS = 1_500;

export interface SessionScreenProps {
  readonly link: HostLink;
  readonly hostName: string;
  readonly subscribe: (listener: (message: RemoteEvent) => void) => () => void;
  readonly onBack: () => void;
}

export interface RemoteEvent {
  readonly method: string;
  readonly subscriptionId: string | null;
  readonly params: unknown;
}

/** 生成一次发送的幂等键；重复提交由主机按 operationId 去重。 */
function operationId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * 会话与消息视图。
 * 前置约束：只在连接已认证后挂载；切换会话必须先释放旧订阅。
 * 失败边界：任何调用失败都只显示一行错误，保留当前快照，不清空已读内容。
 * 设计取舍：移动端不引入宿主展示归约器，改为按节流重新附着取权威快照——
 *   少一份合并实现，代价是流式更新粒度较粗，但不会出现与主机不一致的中间状态。
 */
export function SessionScreen({ link, hostName, subscribe, onBack }: SessionScreenProps) {
  const [workspaces, setWorkspaces] = useState<WorkspaceView[]>([]);
  const [workspaceId, setWorkspaceId] = useState<string>();
  const [models, setModels] = useState<ModelView[]>([]);
  const [modelRevision, setModelRevision] = useState('');
  const [modelId, setModelId] = useState('');
  const [sessions, setSessions] = useState<SessionSummaryView[]>([]);
  const [snapshot, setSnapshot] = useState<SnapshotView>();
  const [running, setRunning] = useState(false);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [now, setNow] = useState(Date.now());
  const workspaceRef = useRef<string>();
  const snapshotRef = useRef<SnapshotView>();
  const refreshTimer = useRef<ReturnType<typeof setTimeout>>();
  const lastRefresh = useRef(0);

  const applySnapshot = useCallback((next: SnapshotView) => {
    snapshotRef.current = next;
    setSnapshot(next);
    setRunning(false);
  }, []);

  const detach = useCallback(async () => {
    const current = snapshotRef.current;
    snapshotRef.current = undefined;
    setSnapshot(undefined);
    if (current)
      await link
        .request('session.detach', { subscriptionId: current.subscriptionId })
        .catch(() => {});
  }, [link]);

  const openSession = useCallback(
    async (conversationId: string) => {
      const workspace = workspaceRef.current;
      if (!workspace) return;
      setBusy(true);
      setError(undefined);
      try {
        await detach();
        const raw = (await link.request('session.attach', {
          workspaceId: workspace,
          conversationId,
        })) as {
          subscriptionId: string;
          conversationId: string;
          title?: string;
          messages?: unknown;
          approvals?: ApprovalView[];
          historyCursor?: string;
          truncated?: boolean;
        };
        applySnapshot({
          subscriptionId: raw.subscriptionId,
          conversationId: raw.conversationId,
          ...(raw.title ? { title: raw.title } : {}),
          messages: toMessages(raw.messages),
          approvals: raw.approvals ?? [],
          ...(raw.historyCursor ? { historyCursor: raw.historyCursor } : {}),
          truncated: raw.truncated ?? false,
        });
      } catch (err) {
        setError(messageOf(err));
      } finally {
        setBusy(false);
      }
    },
    [applySnapshot, detach, link],
  );

  const loadWorkspace = useCallback(
    async (id: string) => {
      workspaceRef.current = id;
      setWorkspaceId(id);
      setBusy(true);
      setError(undefined);
      try {
        const [catalog, list] = await Promise.all([
          link.request('model.list', { workspaceId: id }) as Promise<{
            models: ModelView[];
            revision: string;
          }>,
          link.request('session.list', { workspaceId: id, page: 1 }) as Promise<{
            items: SessionSummaryView[];
          }>,
        ]);
        setModels(catalog.models);
        setModelRevision(catalog.revision);
        setSessions(list.items);
      } catch (err) {
        setError(messageOf(err));
      } finally {
        setBusy(false);
      }
    },
    [link],
  );

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const result = (await link.request('workspace.list', {})) as {
          workspaces: WorkspaceView[];
        };
        if (!active) return;
        setWorkspaces(result.workspaces);
        const first = result.workspaces[0];
        if (first) await loadWorkspace(first.id);
      } catch (err) {
        if (active) setError(messageOf(err));
      }
    })();
    return () => {
      active = false;
      if (refreshTimer.current) clearTimeout(refreshTimer.current);
    };
  }, [link, loadWorkspace]);

  /** 事件只用来触发「重新取快照」；不在此处解释宿主增量。 */
  useEffect(() => {
    return subscribe((event) => {
      const current = snapshotRef.current;
      if (!current) return;
      if (event.subscriptionId && event.subscriptionId !== current.subscriptionId) return;
      if (event.method === 'run.changed') {
        const receipt = (event.params as { receipt?: { phase?: string } }).receipt;
        setRunning(receipt?.phase !== 'idle');
      }
      if (event.method === 'service.invalidated' || event.method === 'session.invalidated') {
        setError('SERVICE_INVALIDATED');
        return;
      }
      const wait = Math.max(0, REFRESH_THROTTLE_MS - (Date.now() - lastRefresh.current));
      if (refreshTimer.current) return;
      refreshTimer.current = setTimeout(() => {
        refreshTimer.current = undefined;
        lastRefresh.current = Date.now();
        if (snapshotRef.current) void openSession(snapshotRef.current.conversationId);
      }, wait);
    });
  }, [openSession, subscribe]);

  // 审批倒计时只在存在待审批时运行。
  useEffect(() => {
    if (!snapshot?.approvals.length) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [snapshot?.approvals.length]);

  const canSend = Boolean(snapshot) && !busy && draft.trim().length > 0;

  async function send(): Promise<void> {
    const current = snapshotRef.current;
    const workspace = workspaceRef.current;
    if (!current || !workspace || !canSend) return;
    setBusy(true);
    setError(undefined);
    try {
      await link.request('message.send', {
        subscriptionId: current.subscriptionId,
        operationId: operationId(),
        text: draft.trim(),
        ...(modelId && modelRevision ? { modelId, modelRevision } : {}),
      });
      setDraft('');
      setRunning(true);
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  }

  async function reply(approval: ApprovalView, choice: 'allow_once' | 'deny_once'): Promise<void> {
    const current = snapshotRef.current;
    if (!current) return;
    try {
      await link.request('approval.reply', {
        subscriptionId: current.subscriptionId,
        approvalId: approval.approvalId,
        runId: approval.runId,
        choice,
      });
      setSnapshot({
        ...current,
        approvals: current.approvals.filter((item) => item.approvalId !== approval.approvalId),
      });
    } catch (err) {
      setError(messageOf(err));
    }
  }

  const workspaceChoices = useMemo(
    () => workspaces.map((workspace) => ({ ...workspace, active: workspace.id === workspaceId })),
    [workspaceId, workspaces],
  );

  return (
    <View style={styles.root}>
      <View style={styles.header}>
        <Pressable onPress={onBack} hitSlop={12}>
          <Text style={styles.headerAction}>返回</Text>
        </Pressable>
        <Text style={styles.headerTitle} numberOfLines={1}>
          {hostName}
        </Text>
        {running ? <Text style={styles.running}>运行中</Text> : <Text style={styles.headerHint} />}
      </View>

      <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.chips}>
        {workspaceChoices.map((workspace) => (
          <Pressable
            key={workspace.id}
            onPress={() => void loadWorkspace(workspace.id)}
            style={[styles.chip, workspace.active && styles.chipActive]}
          >
            <Text style={[styles.chipText, workspace.active && styles.chipTextActive]}>
              {workspace.name}
            </Text>
          </Pressable>
        ))}
      </ScrollView>

      {error ? (
        <Pressable onPress={() => setError(undefined)} style={styles.banner}>
          <Text style={styles.bannerText}>{error}</Text>
        </Pressable>
      ) : null}

      {snapshot ? (
        <View style={styles.thread}>
          <View style={styles.threadHeader}>
            <Text style={styles.threadTitle} numberOfLines={1}>
              {snapshot.title ?? snapshot.conversationId}
            </Text>
            <Pressable onPress={() => void detach()} hitSlop={12}>
              <Text style={styles.headerAction}>关闭会话</Text>
            </Pressable>
          </View>
          <FlatList
            data={[...snapshot.messages]}
            keyExtractor={(item) => item.id}
            contentContainerStyle={styles.threadList}
            renderItem={({ item }) => <MessageBubble message={item} />}
          />
          {snapshot.approvals.map((approval) => (
            <ApprovalCard key={approval.approvalId} approval={approval} now={now} onReply={reply} />
          ))}
        </View>
      ) : (
        <FlatList
          data={sessions}
          keyExtractor={(item) => item.conversationId}
          contentContainerStyle={styles.threadList}
          ListEmptyComponent={
            busy ? (
              <ActivityIndicator color="#8b8b8b" />
            ) : (
              <Text style={styles.empty}>没有可访问的会话</Text>
            )
          }
          renderItem={({ item }) => (
            <Pressable
              onPress={() => void openSession(item.conversationId)}
              style={styles.sessionRow}
            >
              <Text style={styles.sessionTitle} numberOfLines={1}>
                {item.title}
              </Text>
              {item.running ? <Text style={styles.sessionMeta}>运行中</Text> : null}
              {item.approvalCount > 0 ? (
                <Text style={styles.sessionMeta}>{item.approvalCount} 待审批</Text>
              ) : null}
            </Pressable>
          )}
        />
      )}

      <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.chips}>
        {[{ id: '', name: '跟随会话' }, ...models].map((model) => (
          <Pressable
            key={model.id || 'default'}
            onPress={() => setModelId(model.id)}
            style={[styles.chip, modelId === model.id && styles.chipActive]}
          >
            <Text style={[styles.chipText, modelId === model.id && styles.chipTextActive]}>
              {model.name}
            </Text>
          </Pressable>
        ))}
      </ScrollView>

      <View style={styles.composer}>
        <TextInput
          style={styles.input}
          value={draft}
          onChangeText={setDraft}
          placeholder={snapshot ? '输入内容，发送到主机…' : '先选择会话'}
          placeholderTextColor="#6f6f6f"
          editable={Boolean(snapshot) && !busy}
          multiline
        />
        <Pressable
          onPress={() => void send()}
          disabled={!canSend}
          style={[styles.send, !canSend && styles.sendDisabled]}
        >
          <Text style={styles.sendText}>{busy ? '…' : '发送'}</Text>
        </Pressable>
      </View>
    </View>
  );
}

function MessageBubble({ message }: { readonly message: MessageView }) {
  const mine = message.role === 'user';
  return (
    <View style={[styles.bubble, mine ? styles.bubbleMine : styles.bubbleHost]}>
      <Text style={styles.bubbleRole}>{mine ? '你' : '主机'}</Text>
      {message.blocks.map((block) =>
        block.kind === 'tool' ? (
          <Text key={block.id} style={styles.toolLine}>
            工具 · {block.toolName ?? ''}
          </Text>
        ) : (
          <Text key={block.id} style={styles.bubbleText}>
            {block.text}
          </Text>
        ),
      )}
    </View>
  );
}

function ApprovalCard({
  approval,
  now,
  onReply,
}: {
  readonly approval: ApprovalView;
  readonly now: number;
  readonly onReply: (approval: ApprovalView, choice: 'allow_once' | 'deny_once') => void;
}) {
  const remaining = Math.max(0, Math.ceil((approval.expiresAt - now) / 1_000));
  return (
    <View style={styles.approval}>
      <Text style={styles.approvalTitle}>待审批 · {approval.toolName}</Text>
      <Text style={styles.approvalBody}>{approval.description}</Text>
      {approval.remoteSettleable && remaining > 0 ? (
        <View style={styles.approvalActions}>
          <Pressable style={styles.allow} onPress={() => onReply(approval, 'allow_once')}>
            <Text style={styles.sendText}>允许一次</Text>
          </Pressable>
          <Pressable style={styles.deny} onPress={() => onReply(approval, 'deny_once')}>
            <Text style={styles.headerAction}>拒绝</Text>
          </Pressable>
        </View>
      ) : (
        <Text style={styles.headerHint}>只能在主机本机处理（{remaining} 秒后过期）</Text>
      )}
    </View>
  );
}

/** 固定错误码原样展示，其余异常统一收敛，避免把底层措辞暴露给用户。 */
function messageOf(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  return /^[A-Z][A-Z0-9_]{0,63}$/.test(message) ? message : 'REMOTE_FAILED';
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#121212' },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#2a2a2a',
  },
  headerAction: { color: '#7fb2ff', fontSize: 14 },
  headerTitle: { flex: 1, color: '#f2f2f2', fontSize: 16, fontWeight: '600' },
  headerHint: { color: '#8b8b8b', fontSize: 12 },
  running: { color: '#e6b450', fontSize: 12 },
  chips: { flexGrow: 0, paddingHorizontal: 12, paddingVertical: 8 },
  chip: {
    marginRight: 8,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
    backgroundColor: '#1e1e1e',
  },
  chipActive: { backgroundColor: '#2f4d7a' },
  chipText: { color: '#b9b9b9', fontSize: 13 },
  chipTextActive: { color: '#ffffff' },
  banner: {
    marginHorizontal: 16,
    marginBottom: 8,
    padding: 10,
    borderRadius: 10,
    backgroundColor: '#3a1f1f',
  },
  bannerText: { color: '#ffb4b4', fontSize: 13 },
  thread: { flex: 1 },
  threadHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 16,
    paddingBottom: 6,
  },
  threadTitle: { flex: 1, color: '#dcdcdc', fontSize: 14, fontWeight: '600' },
  threadList: { paddingHorizontal: 16, paddingBottom: 12, gap: 10 },
  empty: { color: '#8b8b8b', textAlign: 'center', marginTop: 32 },
  sessionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#242424',
  },
  sessionTitle: { flex: 1, color: '#e6e6e6', fontSize: 15 },
  sessionMeta: { color: '#8b8b8b', fontSize: 12 },
  bubble: { borderRadius: 12, padding: 12, gap: 6 },
  bubbleMine: { backgroundColor: '#1f2a3a' },
  bubbleHost: { backgroundColor: '#1b1b1b' },
  bubbleRole: { color: '#8b8b8b', fontSize: 11 },
  bubbleText: { color: '#eaeaea', fontSize: 14, lineHeight: 20 },
  toolLine: { color: '#9aa7b8', fontSize: 12 },
  approval: {
    marginHorizontal: 16,
    marginBottom: 8,
    padding: 12,
    borderRadius: 12,
    gap: 6,
    backgroundColor: '#2e2718',
  },
  approvalTitle: { color: '#e6b450', fontSize: 13, fontWeight: '600' },
  approvalBody: { color: '#e8e2d4', fontSize: 13 },
  approvalActions: { flexDirection: 'row', gap: 10, marginTop: 4 },
  allow: { paddingHorizontal: 14, paddingVertical: 8, borderRadius: 8, backgroundColor: '#2f4d7a' },
  deny: { paddingHorizontal: 14, paddingVertical: 8, borderRadius: 8, backgroundColor: '#262626' },
  composer: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 8,
    padding: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: '#2a2a2a',
  },
  input: {
    flex: 1,
    maxHeight: 120,
    minHeight: 40,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 10,
    backgroundColor: '#1e1e1e',
    color: '#f2f2f2',
  },
  send: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: 10,
    backgroundColor: '#2f4d7a',
  },
  sendDisabled: { opacity: 0.4 },
  sendText: { color: '#ffffff', fontSize: 14, fontWeight: '600' },
});
