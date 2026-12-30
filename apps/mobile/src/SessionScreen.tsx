import {
  REMOTE_EVENTS,
  REMOTE_METHODS,
  TimelineDeltaEvent,
  TimelineSubscribeResult,
} from '@kiturone/kapibala-protocol/remote';
import * as Crypto from 'expo-crypto';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
import { BotsSummaryBar } from './BotsSummaryBar';
import { SwarmProgress } from './SwarmProgress';
import type { HostLink } from './link';
import {
  checkPendingOperation,
  currentSnapshot,
  prependHistory,
  replyWithReceipt,
  restoreHistory,
  summaryRefresh,
} from './session-refresh';
import { mobileReceipts } from './storage';
import {
  applyTimelineDeltaToMessages,
  catchUpTimeline,
  createRecoveryBuffer,
  timelineAction,
} from './timeline-merge';
import type {
  ApprovalView,
  MessageView,
  ModelView,
  SessionSummaryView,
  SnapshotView,
  WorkspaceView,
} from './types';
import { toMessages } from './types';

/** 普通流式正文直接合并，仅对控制事件引起的权威快照刷新做节流。 */
const REFRESH_THROTTLE_MS = 1_500;

export interface SessionScreenProps {
  readonly link: HostLink;
  readonly hostId: string;
  readonly hostName: string;
  readonly subscribe: (listener: (message: RemoteEvent) => void) => () => void;
  readonly onBack: () => void;
}

export interface RemoteEvent {
  readonly method: string;
  readonly subscriptionId: string | null;
  readonly params: unknown;
}

/**
 * 会话与消息视图。
 * 前置约束：只在连接已认证后挂载；切换会话必须先释放旧订阅。
 * 失败边界：任何调用失败都只显示一行错误，保留当前快照，不清空已读内容。
 * 设计取舍：流式正文与在途操作共用订阅代际，翻页和审批回执以最新正文为准。
 */
export function SessionScreen({ link, hostId, hostName, subscribe, onBack }: SessionScreenProps) {
  const pending = mobileReceipts(hostId);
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
  const [page, setPage] = useState(1);
  const [pages, setPages] = useState(1);
  const generation = useRef(0);
  const sending = useRef(false);
  const replying = useRef<string | undefined>(undefined);
  const checking = useRef<string | undefined>(undefined);
  const [refreshState, setRefreshState] = useState<'ready' | 'refreshing' | 'stale'>('ready');
  const draftRevision = useRef(0);
  const pendingDraft = useRef<{ id: string; revision: number } | undefined>(undefined);

  const paging = useRef<string | undefined>(undefined);
  const listTicket = useRef(0);
  const restoredLink = useRef(link);
  const selectedConversation = useRef<string | undefined>(undefined);
  const workspaceRef = useRef<string | undefined>(undefined);
  const snapshotRef = useRef<SnapshotView | undefined>(undefined);
  const timeline = useRef<TimelineSubscribeResult | undefined>(undefined);
  const catching = useRef<ReturnType<typeof createRecoveryBuffer> | undefined>(undefined);
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const lastRefresh = useRef(0);

  const applySnapshot = useCallback((next: SnapshotView) => {
    snapshotRef.current = next;
    setSnapshot(next);
    setRunning(false);
  }, []);

  const detach = useCallback(
    async (refresh = false) => {
      generation.current++;
      if (refreshTimer.current) clearTimeout(refreshTimer.current);
      refreshTimer.current = undefined;
      setRefreshState(refresh ? 'refreshing' : 'ready');
      checking.current = undefined;
      replying.current = undefined;
      setBusy(false);
      if (!refresh) {
        selectedConversation.current = undefined;
        pendingDraft.current = undefined;
        setDraft('');
        setModelId('');
        setRunning(false);
      }

      const current = snapshotRef.current;
      const timelineSubId = timeline.current?.subscriptionId;
      timeline.current = undefined;
      catching.current = undefined;
      snapshotRef.current = undefined;
      if (!refresh) setSnapshot(undefined);
      if (timelineSubId)
        await link
          .request(REMOTE_METHODS.timelineUnsubscribe, { subscriptionId: timelineSubId })
          .catch(() => {});
      if (current)
        await link
          .request('session.detach', { subscriptionId: current.subscriptionId })
          .catch(() => {});
    },
    [link],
  );

  /** 暂存 resume 回执前抢到的实时帧，最后一次性发布。失效订阅禁止覆盖新快照。 */
  const synchronize = useCallback(
    async (cursor: TimelineSubscribeResult, initial: boolean | 'snapshot') => {
      const start = snapshotRef.current;
      if (!start) return false;
      const buffer = createRecoveryBuffer(cursor.subscriptionId);
      catching.current = buffer;
      timeline.current = cursor;
      try {
        const result = await catchUpTimeline(
          cursor,
          start.messages,
          (method, params) => {
            if (buffer.overflow) throw new Error('OUTPUT_CONGESTED');
            if (catching.current !== buffer) throw new Error('SUBSCRIPTION_UNKNOWN');
            return link.request(method, params);
          },
          initial,
        );
        const latest = currentSnapshot(start, snapshotRef.current);
        if (!latest || catching.current !== buffer) return false;
        if (buffer.overflow) throw new Error('OUTPUT_CONGESTED');
        for (const frame of buffer.frames) {
          const action = timelineAction(result.cursor, frame);
          if (action === 'ignore') continue;
          if (action === 'reset') throw new Error('HISTORY_STALE');
          result.messages = applyTimelineDeltaToMessages(result.messages, frame.items);
          result.cursor.headSeq = frame.seq;
          if (
            frame.items.some((i) =>
              ['turn_settled', 'approval_changed', 'question_changed'].includes(i.kind),
            )
          )
            result.controlChanged = true;
        }
        timeline.current = result.cursor;
        if (result.messages === start.messages) return result.controlChanged;
        const updated = {
          ...latest,
          messages:
            latest === start ? result.messages : prependHistory(latest.messages, result.messages),
        };
        snapshotRef.current = updated;
        setSnapshot(updated);
        return result.controlChanged;
      } finally {
        if (catching.current === buffer) catching.current = undefined;
      }
    },
    [link],
  );

  const openSession = useCallback(
    async (conversationId: string, refresh = false, resetHistory = false) => {
      const previous = refresh && !resetHistory ? snapshotRef.current : undefined;
      const workspace = workspaceRef.current;
      if (!workspace) return;
      const released = detach(refresh);
      selectedConversation.current = conversationId;
      const ticket = generation.current;
      if (!refresh) {
        setBusy(true);
        setError(undefined);
      }
      try {
        await released;
        if (ticket !== generation.current) return;
        const raw = (await link.attachSession(workspace, conversationId)) as {
          timeline?: TimelineSubscribeResult;
          sessionEpoch: number;
          subscriptionId: string;
          conversationId: string;
          title?: string;
          messages?: unknown;
          pendingMessages?: unknown;
          order?: readonly string[];
          operation?: { phase: string };
          approvals?: ApprovalView[];
          historyCursor?: string;
          truncated?: boolean;
        };
        if (ticket !== generation.current) {
          await link
            .request('session.detach', { subscriptionId: raw.subscriptionId })
            .catch(() => {});
          return;
        }
        applySnapshot(
          restoreHistory(previous, {
            sessionEpoch: raw.sessionEpoch,
            subscriptionId: raw.subscriptionId,
            conversationId: raw.conversationId,
            ...(raw.title ? { title: raw.title } : {}),
            messages: toMessages(raw.messages, raw.pendingMessages, raw.order),
            approvals: raw.approvals ?? [],
            ...(raw.historyCursor ? { historyCursor: raw.historyCursor } : {}),
            truncated: raw.truncated ?? false,
          }),
        );
        // 旧宿主分两步附着，首屏与时间线之间的缺口由完整基线弥合。
        const subscribed = raw.timeline
          ? Promise.resolve(raw.timeline)
          : link.request(REMOTE_METHODS.timelineSubscribe, {
              sessionId: raw.conversationId,
              workspaceId: workspace,
              mode: 'readonly',
            });
        void subscribed
          .then(async (res) => {
            const parsed = TimelineSubscribeResult.safeParse(res);
            if (!parsed.success) return;
            if (ticket !== generation.current || parsed.data.sessionId !== raw.conversationId) {
              void link
                .request(REMOTE_METHODS.timelineUnsubscribe, {
                  subscriptionId: parsed.data.subscriptionId,
                })
                .catch(() => {});
              return;
            }
            try {
              if (
                (await synchronize(parsed.data, raw.timeline ? 'snapshot' : true)) &&
                ticket === generation.current
              )
                void openSession(raw.conversationId, true);
            } catch {
              if (ticket !== generation.current) return;
              timeline.current = undefined;
              void link
                .request(REMOTE_METHODS.timelineUnsubscribe, {
                  subscriptionId: parsed.data.subscriptionId,
                })
                .catch(() => {});
              if (!resetHistory) void openSession(raw.conversationId, true, true);
            }
          })
          .catch(() => {});
        setRunning(Boolean(raw.operation && raw.operation.phase !== 'idle'));
        // 回执仅用于核对发送结果，权限收窄不能撤下已合法取得的只读快照。
        const key = JSON.stringify([hostId, workspace, conversationId]);
        const op = pending.get(key);
        if (op) {
          checking.current = raw.subscriptionId;
          try {
            const result = await checkPendingOperation(
              pending,
              key,
              op,
              () => ticket === generation.current,
              () =>
                link.request('operation.get', {
                  subscriptionId: raw.subscriptionId,
                  operationId: op,
                }),
            );
            if (!result || ticket !== generation.current) return;
            if (result === 'accepted') {
              if (
                pendingDraft.current?.id === op &&
                pendingDraft.current.revision === draftRevision.current
              ) {
                setDraft('');
                setModelId('');
              }
            } else setError('上次发送结果未知，请核对会话后再发送。');
          } catch (err) {
            if (ticket !== generation.current) return;
            setError(messageOf(err));
          } finally {
            if (checking.current === raw.subscriptionId) checking.current = undefined;
          }
        }
      } catch (err) {
        if (ticket !== generation.current) return;
        const code = messageOf(err);
        const transient =
          refresh &&
          !resetHistory &&
          ['HOST_UNAVAILABLE', 'TRANSPORT_CLOSED', 'RATE_LIMITED', 'SUBSCRIPTION_UNKNOWN'].includes(
            code,
          );
        if (!transient) setSnapshot(undefined);
        setRefreshState(transient ? 'stale' : 'ready');
        setRunning(false);
        setError(code);
      } finally {
        if (ticket === generation.current) {
          if (snapshotRef.current) setRefreshState('ready');
          setBusy(false);
        }
      }
    },
    [applySnapshot, detach, link, hostId, synchronize, pending],
  );

  /** 仅刷新当前工作区的模型目录，清理已失效的模型选择，保留草稿供用户确认后重发。 */
  const refreshModels = useCallback(
    async (id: string) => {
      try {
        const catalog = (await link.request('model.list', { workspaceId: id })) as {
          models: ModelView[];
          revision: string;
        };
        if (workspaceRef.current !== id) return;
        setModels(catalog.models);
        setModelRevision(catalog.revision);
        setModelId((current) =>
          current && !catalog.models.some((item) => item.id === current) ? '' : current,
        );
      } catch {
        // 刷新失败保留原错误提示，等待用户重试。
      }
    },
    [link],
  );

  const loadWorkspace = useCallback(
    async (id: string, requestedPage = 1) => {
      const listing = ++listTicket.current;
      const released = detach();
      const ticket = generation.current;
      setSessions([]);
      setModels([]);
      setModelRevision('');
      setPage(requestedPage);
      setPages(1);
      workspaceRef.current = id;
      setWorkspaceId(id);
      setBusy(true);
      setError(undefined);
      try {
        await released;
        if (ticket !== generation.current) return;
        const [catalog, list] = await Promise.all([
          link.request('model.list', { workspaceId: id }) as Promise<{
            models: ModelView[];
            revision: string;
          }>,
          link.request('session.list', { workspaceId: id, page: requestedPage }) as Promise<{
            items: SessionSummaryView[];
            page: number;
            pages: number;
          }>,
        ]);
        if (ticket !== generation.current) return;
        if (listing === listTicket.current) {
          setPage(list.page);
          setPages(list.pages);
          setSessions(list.items);
        }
        setModels(catalog.models);
        setModelRevision(catalog.revision);
      } catch (err) {
        if (ticket === generation.current) setError(messageOf(err));
      } finally {
        if (ticket === generation.current) setBusy(false);
      }
    },
    [link, detach],
  );

  useEffect(() => {
    let active = true;
    let revision = 0;
    // 首次授权可能晚于连接。即使当前目录为空也订阅列表变化，保留仍可访问的会话。
    const readDirectory = async () => {
      const ticket = ++revision;
      try {
        const result = (await link.request('workspace.list', {})) as {
          workspaces: WorkspaceView[];
        };
        if (!active || ticket !== revision) return;
        setWorkspaces(result.workspaces);
        const changed = restoredLink.current !== link;
        restoredLink.current = link;
        const current = workspaceRef.current;
        if (current && result.workspaces.some((item) => item.id === current)) {
          if (changed) {
            const conversation = selectedConversation.current;
            if (conversation) {
              await openSession(conversation, true, true);
              if (active) await refreshModels(current);
            } else await loadWorkspace(current);
          }
          return;
        }
        const first = result.workspaces[0];
        if (first) await loadWorkspace(first.id);
        else if (workspaceRef.current) {
          listTicket.current++;
          workspaceRef.current = undefined;
          setWorkspaceId(undefined);
          setModels([]);
          setSessions([]);
          await detach();
        }
      } catch (err) {
        if (active && ticket === revision) setError(messageOf(err));
      }
    };
    const refresh = summaryRefresh(readDirectory);
    const off = subscribe((event) => {
      if (event.method === 'workspace.listChanged' && event.subscriptionId === null)
        refresh.schedule();
    });
    void readDirectory();
    return () => {
      active = false;
      refresh.dispose();
      off();
      generation.current++;
      if (refreshTimer.current) clearTimeout(refreshTimer.current);
    };
  }, [link, loadWorkspace, subscribe, detach, openSession, refreshModels]);

  /** 摘要是连接级事件。首页未附着时也要更新审批数，后台刷新不触碰草稿和活动订阅。 */
  useEffect(() => {
    if (!workspaceId) return;
    let active = true;
    const refresh = summaryRefresh(async () => {
      if (workspaceId !== workspaceRef.current) return;
      const ticket = ++listTicket.current;
      try {
        const result = (await link.request('session.list', { workspaceId, page })) as {
          items: SessionSummaryView[];
          page: number;
          pages: number;
        };
        if (!active || ticket !== listTicket.current) return;
        setSessions(result.items);
        setPage(result.page);
        setPages(result.pages);
      } catch {
        // 后台刷新失败保留当前页，后续摘要会重试。
      }
    });
    const off = subscribe((event) => {
      if (
        event.method === 'workspace.summaryChanged' &&
        (event.params as { workspaceId?: string } | null)?.workspaceId === workspaceId
      )
        refresh.schedule();
    });
    return () => {
      active = false;
      refresh.dispose();
      off();
    };
  }, [link, workspaceId, page, subscribe]);

  /** 优先消费 `timeline.delta` 增量直接合并消息流；仅在审批变化、换代、背压重同步或终态时轻刷权威快照。 */
  useEffect(() => {
    return subscribe((event) => {
      if (event.method === 'model.changed') {
        if (workspaceRef.current) void refreshModels(workspaceRef.current);
        return;
      }
      if (event.method === 'workspace.summaryChanged' || event.method === 'workspace.listChanged')
        return;
      const current = snapshotRef.current;
      if (!current) return;

      const cursor = timeline.current;
      if (event.method === REMOTE_EVENTS.timelineDelta) {
        if (!cursor || event.subscriptionId !== cursor.subscriptionId) return;
        const parsed = TimelineDeltaEvent.safeParse(event.params);
        const buffer = catching.current;
        if (buffer?.id === cursor.subscriptionId) {
          buffer.push(parsed.success ? parsed.data : undefined);
          return;
        }
        if (!parsed.success || timelineAction(cursor, parsed.data) === 'reset') {
          void openSession(current.conversationId, true, true);
          return;
        }
        if (parsed.data.seq <= cursor.headSeq) return;
        timeline.current = { ...cursor, headSeq: parsed.data.seq };
        const merged = applyTimelineDeltaToMessages(current.messages, parsed.data.items);
        if (merged !== current.messages) {
          const updated: SnapshotView = { ...current, messages: merged };
          snapshotRef.current = updated;
          setSnapshot(updated);
        }
        const needsControlRefresh = parsed.data.items.some(
          (item) =>
            item.kind === 'approval_changed' ||
            item.kind === 'question_changed' ||
            item.kind === 'turn_settled',
        );
        if (!needsControlRefresh) return;
      }

      if (
        event.method === REMOTE_EVENTS.timelineInvalidated ||
        event.method === REMOTE_EVENTS.timelineResyncRequired
      ) {
        if (!cursor || event.subscriptionId !== cursor.subscriptionId) return;
        if (event.method === REMOTE_EVENTS.timelineInvalidated)
          void openSession(current.conversationId, true, true);
        else if (catching.current) catching.current.push();
        else
          void synchronize(cursor, false)
            .catch(() => true)
            .then((refresh) => {
              if (refresh && timeline.current?.subscriptionId === cursor.subscriptionId)
                void openSession(current.conversationId, true, true);
            });
        return;
      }

      if (
        event.subscriptionId &&
        event.subscriptionId !== current.subscriptionId &&
        event.subscriptionId !== cursor?.subscriptionId
      )
        return;
      if (event.method === 'run.changed') {
        const receipt = (event.params as { receipt?: { phase?: string } } | null)?.receipt;
        if (receipt?.phase) setRunning(receipt.phase !== 'idle');
      }
      // 当已建立增量 Timeline 订阅时，普通流式 `session.event` 不再触发每 1.5s 全量 detach+attach。
      if (event.method === 'session.event' && cursor) return;
      if (event.method === 'service.invalidated' || event.method === 'session.invalidated') {
        if (event.method === 'session.invalidated') {
          void openSession(current.conversationId, true, true);
          return;
        }
        void detach();
        setError('SERVICE_INVALIDATED');
        return;
      }
      const wait = Math.max(0, REFRESH_THROTTLE_MS - (Date.now() - lastRefresh.current));
      if (refreshTimer.current) return;
      const refresh = () => {
        if (
          sending.current ||
          replying.current ||
          checking.current ||
          paging.current === current.subscriptionId
        ) {
          refreshTimer.current = setTimeout(refresh, 250);
          return;
        }
        refreshTimer.current = undefined;
        lastRefresh.current = Date.now();
        if (snapshotRef.current?.subscriptionId === current.subscriptionId)
          void openSession(current.conversationId, true);
      };
      refreshTimer.current = setTimeout(refresh, wait);
    });
  }, [openSession, subscribe, detach, refreshModels, synchronize]);

  // 审批倒计时只在存在待审批时运行。
  useEffect(() => {
    if (!snapshot?.approvals.length) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [snapshot?.approvals.length]);

  /** 游标只在当前订阅内翻页，失效时从主机重取首屏，不把旧分支历史拼进新分支。 */
  async function loadEarlier(): Promise<void> {
    const current = snapshotRef.current;
    if (
      !current?.historyCursor ||
      blocked ||
      replying.current ||
      sending.current ||
      paging.current === current.subscriptionId
    )
      return;
    const id = current.subscriptionId;
    paging.current = id;
    setBusy(true);
    setError(undefined);
    try {
      const result = (await link.request('session.history', {
        subscriptionId: id,
        cursor: current.historyCursor,
      })) as {
        messages: unknown;
        nextCursor?: string;
      };
      const latest = currentSnapshot(current, snapshotRef.current);
      if (!latest) return;
      const updated = {
        ...latest,
        expanded: true,
        messages: prependHistory(toMessages(result.messages), latest.messages),
        historyCursor: result.nextCursor,
        truncated: Boolean(result.nextCursor),
      };
      snapshotRef.current = updated;
      setSnapshot(updated);
    } catch (err) {
      if (!currentSnapshot(current, snapshotRef.current)) return;
      if (messageOf(err) === 'HISTORY_STALE') await openSession(current.conversationId, true, true);
      else setError(messageOf(err));
    } finally {
      if (paging.current === id) paging.current = undefined;
      if (snapshotRef.current?.subscriptionId === id) setBusy(false);
    }
  }

  const blocked = busy || refreshState !== 'ready';
  const canSend = Boolean(snapshot) && !blocked && draft.trim().length > 0;

  async function send(): Promise<void> {
    const current = snapshotRef.current;
    const workspace = workspaceRef.current;
    if (!current || !workspace || !canSend || sending.current || replying.current || paging.current)
      return;
    const key = JSON.stringify([hostId, workspace, current.conversationId]);
    const id = Crypto.randomUUID();
    try {
      if (pending.has(key)) {
        await openSession(current.conversationId, true);
        return;
      }
      // 旧标识只用于查询，用户新提交的正文或模型必须有独立回执。
      pendingDraft.current = { id, revision: draftRevision.current };
      pending.set(key, id);
    } catch {
      setError('无法保存发送回执，请检查安全存储后重试。');
      return;
    }
    sending.current = true;
    setBusy(true);
    setError(undefined);
    try {
      await link.request('message.send', {
        subscriptionId: current.subscriptionId,
        operationId: id,
        text: draft.trim(),
        ...(modelId && modelRevision ? { modelId, modelRevision } : {}),
      });
      if (pending.get(key) === id) pending.delete(key);
      if (!currentSnapshot(current, snapshotRef.current)) return;
      if (
        pendingDraft.current?.id === id &&
        pendingDraft.current.revision === draftRevision.current
      ) {
        setDraft('');
        setModelId('');
      }
      setRunning(true);
    } catch (err) {
      const code = messageOf(err);
      if (
        code !== 'REMOTE_STORAGE_UNAVAILABLE' &&
        pending.get(key) === id &&
        ![
          'HOST_UNAVAILABLE',
          'SERVICE_INVALIDATED',
          'TRANSPORT_CLOSED',
          'CLIENT_CLOSED',
          'HEARTBEAT_TIMEOUT',
          'REQUEST_TIMEOUT',
        ].includes(code)
      )
        pending.delete(key);
      if (code === 'CATALOG_STALE' || code === 'MODEL_UNAVAILABLE') {
        void refreshModels(workspace);
      }
      if (currentSnapshot(current, snapshotRef.current)) setError(code);
    } finally {
      sending.current = false;
      if (currentSnapshot(current, snapshotRef.current)) setBusy(false);
    }
  }

  async function reply(approval: ApprovalView, choice: 'allow_once' | 'deny_once'): Promise<void> {
    const current = snapshotRef.current;
    if (
      !current ||
      blocked ||
      replying.current ||
      sending.current ||
      paging.current ||
      approval.expiresAt <= Date.now()
    )
      return;
    replying.current = current.subscriptionId;
    setBusy(true);
    try {
      const key = JSON.stringify([
        hostId,
        workspaceRef.current,
        current.conversationId,
        approval.runId,
        approval.approvalId,
      ]);
      await replyWithReceipt(
        pending,
        key,
        {
          subscriptionId: current.subscriptionId,
          approvalId: approval.approvalId,
          runId: approval.runId,
          choice,
        },
        () => Crypto.randomUUID(),
        (method, params) => link.request(method, params),
      );
      const latest = currentSnapshot(current, snapshotRef.current);
      if (!latest) return;
      const updated = {
        ...latest,
        approvals: latest.approvals.filter((item) => item.approvalId !== approval.approvalId),
      };
      snapshotRef.current = updated;
      setSnapshot(updated);
    } catch (err) {
      if (currentSnapshot(current, snapshotRef.current)) setError(messageOf(err));
    } finally {
      if (replying.current === current.subscriptionId) {
        replying.current = undefined;
        setBusy(false);
      }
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
          <SwarmProgress
            key={snapshot.subscriptionId}
            link={link}
            id={snapshot.subscriptionId}
            style={styles.swarmProgress}
          />
          <BotsSummaryBar link={link} style={styles.swarmProgress} />
          {refreshState === 'stale' ? (
            <Pressable
              onPress={() => {
                setError(undefined);
                void openSession(snapshot.conversationId, true);
              }}
            >
              <Text style={styles.headerAction}>刷新失败，点此重新加载</Text>
            </Pressable>
          ) : null}
          <FlatList
            data={snapshot.messages}
            maintainVisibleContentPosition={{ minIndexForVisible: 0 }}
            ListHeaderComponent={
              snapshot.historyCursor ? (
                <Pressable
                  disabled={blocked}
                  onPress={() => void loadEarlier()}
                  style={styles.threadHeader}
                >
                  <Text style={styles.headerAction}>加载更早的消息</Text>
                </Pressable>
              ) : null
            }
            keyExtractor={(item) => item.id}
            contentContainerStyle={styles.threadList}
            renderItem={({ item }) => <MessageBubble message={item} />}
          />
          {snapshot.approvals.map((approval) => (
            <ApprovalCard
              busy={blocked}
              key={approval.approvalId}
              approval={approval}
              now={now}
              onReply={reply}
            />
          ))}
        </View>
      ) : (
        <FlatList
          data={sessions}
          ListFooterComponent={
            workspaceId && pages > 1 ? (
              <View style={styles.threadHeader}>
                <Pressable
                  disabled={busy || page <= 1}
                  onPress={() => void loadWorkspace(workspaceId, page - 1)}
                >
                  <Text style={styles.headerAction}>上一页</Text>
                </Pressable>
                <Text style={styles.sessionMeta}>
                  {page} / {pages}
                </Text>
                <Pressable
                  disabled={busy || page >= pages}
                  onPress={() => void loadWorkspace(workspaceId, page + 1)}
                >
                  <Text style={styles.headerAction}>下一页</Text>
                </Pressable>
              </View>
            ) : null
          }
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
            disabled={blocked || !snapshot}
            onPress={() => {
              draftRevision.current++;
              setModelId(model.id);
            }}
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
          onChangeText={(value) => {
            draftRevision.current++;
            setDraft(value);
          }}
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

const MessageBubble = memo(function MessageBubble({
  message,
}: {
  readonly message: MessageView;
}) {
  const mine = message.role === 'user';
  return (
    <View style={[styles.bubble, mine ? styles.bubbleMine : styles.bubbleHost]}>
      <Text style={styles.bubbleRole}>{mine ? '你' : '主机'}</Text>
      {message.blocks.map((block) =>
        block.kind === 'tool' ? (
          <Text key={block.id} style={styles.toolLine}>
            {block.toolVerb ?? '工具'} · {block.toolName ?? ''}
          </Text>
        ) : (
          <Text key={block.id} style={styles.bubbleText}>
            {block.text}
          </Text>
        ),
      )}
    </View>
  );
});

function ApprovalCard({
  busy,
  approval,
  now,
  onReply,
}: {
  readonly busy: boolean;
  readonly approval: ApprovalView;
  readonly now: number;
  readonly onReply: (approval: ApprovalView, choice: 'allow_once' | 'deny_once') => void;
}) {
  const remaining = Math.max(0, Math.ceil((approval.expiresAt - now) / 1_000));
  return (
    <View style={styles.approval}>
      <Text style={styles.approvalTitle}>待审批 · {approval.toolName}</Text>
      <Text style={styles.approvalBody}>{approval.description}</Text>
      {remaining === 0 ? (
        <Text style={styles.headerHint}>审批已过期</Text>
      ) : approval.remoteSettleable ? (
        <View style={styles.approvalActions}>
          <Pressable
            disabled={busy}
            style={styles.allow}
            onPress={() => onReply(approval, 'allow_once')}
          >
            <Text style={styles.sendText}>允许一次</Text>
          </Pressable>
          <Pressable
            disabled={busy}
            style={styles.deny}
            onPress={() => onReply(approval, 'deny_once')}
          >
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
  swarmProgress: { paddingHorizontal: 16, paddingBottom: 6, color: '#9aa7b8', fontSize: 12 },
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
