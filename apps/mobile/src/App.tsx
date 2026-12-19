import { computeBackoffMs, higherPriorityTargets } from '@kiturone/kapibala-client';
import { fromBase64Url, toBase64Url } from '@kiturone/kapibala-protocol';
import {
  deviceFingerprint,
  ed25519PublicKey,
  sha256Hex,
  shortDeviceFingerprint,
} from '@kiturone/kapibala-protocol/noise';
import { CameraView, useCameraPermissions } from 'expo-camera';
import { StatusBar } from 'expo-status-bar';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  FlatList,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { type RemoteEvent, SessionScreen } from './SessionScreen';
import { HostLink, type LinkPhase } from './link';
import { describePairingError, parsePairingLink } from './pairing';
import {
  type StoredHost,
  loadDeviceSecret,
  loadHosts,
  removeHost,
  saveHost,
  updateHostRoutes,
} from './storage';

type Screen =
  | { kind: 'hosts' }
  | { kind: 'pair'; invitation: string }
  | { kind: 'session'; host: StoredHost };

/**
 * 移动端根组件：配对、主机选择与会话入口。
 *
 * 前置约束：
 * - 只在前台维护连接；切到后台立即关闭，系统没有推送通道，界面也明确提示这一点；
 * - 设备私钥来自系统凭据存储，主机公钥来自邀请链接或配对记录。
 *
 * 失败边界：连接失败、配对被拒与授权撤销都回到主机列表并显示固定原因码；
 *   已保存的配对记录不会因为一次失败被删除，只有用户显式移除才会清掉。
 */
export function App() {
  const [hosts, setHosts] = useState<StoredHost[]>([]);
  const [screen, setScreen] = useState<Screen>({ kind: 'hosts' });
  const [link, setLink] = useState<HostLink>();
  const [phase, setPhase] = useState<{ phase: LinkPhase; reason?: string }>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [localFingerprint, setLocalFingerprint] = useState<string>();
  const listeners = useRef(new Set<(event: RemoteEvent) => void>());
  const attempt = useRef(0);
  const foreground = useRef(AppState.currentState !== 'background');
  const resumeHost = useRef<StoredHost | undefined>(undefined);
  const [recovering, setRecovering] = useState(false);
  const [retry, setRetry] = useState(0);
  const retryCount = useRef(0);
  const connecting = useRef(false);
  const linkRef = useRef<HostLink | undefined>(undefined);

  useEffect(() => {
    void loadHosts()
      .then(setHosts)
      .catch(() => setError('HOST_STORAGE_INVALID'));
  }, []);

  const subscribe = useCallback((listener: (event: RemoteEvent) => void) => {
    listeners.current.add(listener);
    return () => {
      listeners.current.delete(listener);
    };
  }, []);

  /** 关闭当前连接；离开会话或切到后台都走这一条路径。 */
  const closeLink = useCallback((resume = false) => {
    attempt.current++;
    connecting.current = false;
    setBusy(false);
    linkRef.current?.close();
    linkRef.current = undefined;
    if (!resume) {
      setLink(undefined);
      resumeHost.current = undefined;
      retryCount.current = 0;
    }
    setRecovering(resume);
    setPhase(undefined);
  }, []);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (next) => {
      if (next === 'active') {
        foreground.current = true;
        if (resumeHost.current && !linkRef.current) setRetry((n) => n + 1);
      } else if (next === 'background') {
        foreground.current = false;
        if (linkRef.current || connecting.current) closeLink(Boolean(resumeHost.current));
      }
    });
    return () => subscription.remove();
  }, [closeLink]);

  /** 首连和切回共用断线恢复、事件转发与路由持久化；候选晋升前不修改活跃连接。 */
  const createConnection = useCallback(
    (host: StoredHost, deviceSecretKey: Uint8Array, invitationCode?: Uint8Array) => {
      let latest = host;
      const next = new HostLink({
        url: host.url,
        ...(host.routes ? { routes: host.routes } : {}),
        hostStaticKey: base64Bytes(host.hostStaticKey),
        deviceSecretKey,
        deviceName: 'Kapibala Mobile',
        ...(invitationCode ? { invitationCode } : {}),
        onPhase: (nextPhase, reason) => {
          if (linkRef.current !== next) return;
          setPhase(reason ? { phase: nextPhase, reason } : { phase: nextPhase });
          if (nextPhase === 'failed') {
            if (
              resumeHost.current &&
              [
                'TRANSPORT_CLOSED',
                'HOST_UNAVAILABLE',
                'HOST_OFFLINE',
                'HEARTBEAT_TIMEOUT',
                'NETWORK_UNREACHABLE',
                'DIAL_TIMEOUT',
                'DNS_FAILED',
              ].includes(reason ?? '')
            ) {
              closeLink(true);
              retryCount.current++;
              setRetry((n) => n + 1);
              return;
            }
            closeLink();
            setScreen({ kind: 'hosts' });
            setError(
              reason === 'PROTOCOL_VERSION_MISMATCH'
                ? '与主机协议版本不兼容，请升级两端应用后重试。'
                : (reason ?? 'HOST_UNAVAILABLE'),
            );
          }
        },
        onEvent: (method, subscriptionId, params) => {
          if (linkRef.current !== next) return;
          for (const listener of listeners.current) listener({ method, subscriptionId, params });
        },
        onRoutesUpdated: (routes) => {
          if (routes.revision <= (latest.routes?.revision ?? -1)) return;
          latest = {
            ...latest,
            routes,
            url: routes.lan?.url ?? routes.tailscale?.url ?? routes.relay?.url ?? '',
          };
          if (linkRef.current !== next) return;
          if (resumeHost.current) resumeHost.current = latest;
          if (invitationCode && !resumeHost.current) return;
          void updateHostRoutes(host.hostId, routes)
            .then(setHosts)
            .catch(() => {});
        },
      });

      return { next, getHost: () => latest };
    },
    [closeLink],
  );

  /**
   * 连接一台主机。
   * 前置约束：`host` 必须已有配对记录；首次配对走 `invitationCode` 分支。
   */
  const connect = useCallback(
    async (host: StoredHost, invitationCode?: Uint8Array) => {
      if (connecting.current || linkRef.current) return;
      connecting.current = true;
      const ticket = ++attempt.current;
      setBusy(true);
      setError(undefined);
      try {
        const deviceSecretKey = await loadDeviceSecret();
        setLocalFingerprint(
          shortDeviceFingerprint(deviceFingerprint(ed25519PublicKey(deviceSecretKey))),
        );
        if (ticket !== attempt.current) return;
        const { next, getHost } = createConnection(host, deviceSecretKey, invitationCode);
        linkRef.current = next;
        await next.connect();
        if (linkRef.current !== next) return;
        if (next.state.phase === 'connected') {
          const connected = { ...getHost(), lastSeenAt: Date.now() };
          // 首次配对必须持久化；重连仅更新时间，写入失败不打断已认证的连接。
          const updated = invitationCode
            ? await saveHost(connected)
            : await saveHost(connected).catch(() => undefined);
          if (ticket !== attempt.current || linkRef.current !== next) return;
          if (updated) setHosts(updated);
          const latest = getHost();
          resumeHost.current = latest;
          // 首次安全存储写入期间仍可能收到撤销快照。此后回调会直接排队，低修订不会覆盖新记录。
          if (invitationCode && latest.routes && latest.routes !== connected.routes) {
            const refreshed = await updateHostRoutes(host.hostId, latest.routes);
            if (ticket !== attempt.current || linkRef.current !== next) return;
            setHosts(refreshed);
          }
          setLink(next);
          retryCount.current = 0;
          setRecovering(false);
          setScreen({ kind: 'session', host: connected });
        } else {
          setError(next.state.reason ?? 'HOST_UNAVAILABLE');
        }
      } catch (err) {
        if (ticket !== attempt.current) return;
        closeLink();
        setError(messageOf(err));
      } finally {
        if (ticket === attempt.current) {
          connecting.current = false;
          setBusy(false);
        }
      }
    },
    [closeLink, createConnection],
  );

  // 后台不持有套接字。只有已认证的主机可恢复，使用共享客户端带抖动退避。
  useEffect(() => {
    if (!recovering || !foreground.current || !resumeHost.current || !retry) return;
    const delay = retryCount.current ? computeBackoffMs('remote', retryCount.current - 1) : 0;
    const timer = setTimeout(() => {
      if (foreground.current && resumeHost.current) void connect(resumeHost.current);
    }, delay);
    return () => clearTimeout(timer);
  }, [recovering, retry, connect]);

  // 前台已连低优先级线路（Relay / Tailscale）时，每 120s 探测更高优先级线路并执行 Make-before-Break 切回。
  useEffect(() => {
    if (!link || !resumeHost.current?.routes) return;
    const activeRoute = link.activeRoute;
    if (!activeRoute || activeRoute === 'lan') return;
    let disposed = false;
    let probing = false;
    let candidate: HostLink | undefined;
    const probe = async () => {
      const host = resumeHost.current;
      if (
        disposed ||
        probing ||
        !foreground.current ||
        !host?.routes ||
        linkRef.current !== link ||
        !link.canSwitchRoute ||
        !higherPriorityTargets(activeRoute, host.routes).length
      )
        return;
      probing = true;
      try {
        const deviceSecretKey = await loadDeviceSecret();
        if (disposed || linkRef.current !== link) return;
        const { next, getHost } = createConnection(host, deviceSecretKey);
        candidate = next;
        await next.connect(activeRoute);
        if (disposed || linkRef.current !== link || !(await link.prepareHandoff(next))) return;
        // 探测期间原线路可能有新请求、被替换，或收到路由撤销；此时保留原连接。
        if (
          disposed ||
          !foreground.current ||
          linkRef.current !== link ||
          !link.canSwitchRoute ||
          next.state.phase !== 'connected' ||
          resumeHost.current !== host
        )
          return;
        const latest = getHost();
        linkRef.current = next;
        candidate = undefined;
        resumeHost.current = latest;
        if (latest.routes && latest !== host)
          void updateHostRoutes(host.hostId, latest.routes)
            .then(setHosts)
            .catch(() => {});
        setLink(next);
        link.close();
      } catch {
        // 探测失败不影响现有连接。
      } finally {
        candidate?.close();
        candidate = undefined;
        probing = false;
      }
    };
    const timer = setInterval(() => void probe(), 120_000);
    return () => {
      disposed = true;
      clearInterval(timer);
      candidate?.close();
    };
  }, [link, createConnection]);

  /** 首次配对：解析邀请链接，配对成功后立即写入本地记录。 */
  const pair = useCallback(
    async (invitation: string) => {
      if (connecting.current || linkRef.current) return;
      try {
        const target = parsePairingLink(invitation);
        const now = Date.now();
        const host: StoredHost = {
          hostId: sha256Hex(target.hostStaticKey),
          name: target.name,
          url: target.url,
          routes: {
            revision: 0,
            ...(target.routes.lan ? { lan: { url: target.routes.lan, updatedAt: now } } : {}),
            ...(target.routes.tailscale
              ? { tailscale: { url: target.routes.tailscale, updatedAt: now } }
              : {}),
            ...(target.routes.relay
              ? {
                  relay: {
                    url: target.routes.relay.url,
                    routeId: target.routes.relay.routeId,
                    updatedAt: now,
                  },
                }
              : {}),
          },
          hostStaticKey: base64Url(target.hostStaticKey),
          pairedAt: now,
          lastSeenAt: null,
        };
        await connect(host, target.invitationCode);
      } catch (err) {
        const code = messageOf(err);
        setError(describePairingError(code) ?? code);
      }
    },
    [connect],
  );

  if (screen.kind === 'session' && link)
    return (
      <View style={{ flex: 1 }}>
        <SessionScreen
          link={link}
          hostId={screen.host.hostId}
          hostName={screen.host.name}
          subscribe={subscribe}
          onBack={() => {
            closeLink();
            setScreen({ kind: 'hosts' });
          }}
        />
        {recovering && (
          <View
            style={[
              StyleSheet.absoluteFill,
              { backgroundColor: '#fff', alignItems: 'center', justifyContent: 'center', gap: 20 },
            ]}
          >
            <ActivityIndicator />
            <Text>正在重新连接主机…</Text>
            <Pressable
              onPress={() => {
                closeLink();
                setScreen({ kind: 'hosts' });
              }}
            >
              <Text>返回主机列表</Text>
            </Pressable>
          </View>
        )}
      </View>
    );

  if (screen.kind === 'pair')
    return (
      <PairScreen
        initial={screen.invitation}
        busy={busy}
        error={error}
        phase={phase}
        deviceFingerprint={localFingerprint}
        onCancel={() => {
          closeLink();
          setScreen({ kind: 'hosts' });
          setError(undefined);
        }}
        onSubmit={(value) => void pair(value)}
      />
    );

  return (
    <View style={styles.root}>
      <StatusBar style="light" />
      <Text style={styles.title}>Kapibala 远程</Text>
      <Text style={styles.hint}>
        需要前台在线；系统没有推送通道，切到后台或锁屏后连接会断开。审批只能在倒计时内于本页处理。
      </Text>
      {error ? <Text style={styles.error}>{error}</Text> : null}
      {hosts.length === 0 ? (
        <Text style={styles.empty}>还没有配对过主机。使用桌面端「远程访问」里的邀请链接开始。</Text>
      ) : (
        <FlatList
          data={hosts}
          keyExtractor={(item) => item.hostId}
          contentContainerStyle={styles.list}
          renderItem={({ item }) => (
            <View style={styles.hostRow}>
              <Pressable style={styles.hostMain} onPress={() => void connect(item)} disabled={busy}>
                <Text style={styles.hostName}>{item.name}</Text>
                <Text style={styles.hostMeta}>{item.url}</Text>
                <Text style={styles.hostMeta}>
                  {item.lastSeenAt
                    ? `最近连接 ${new Date(item.lastSeenAt).toLocaleString()}`
                    : '尚未连接成功过'}
                </Text>
              </Pressable>
              <Pressable
                disabled={busy}
                onPress={() =>
                  void removeHost(item.hostId)
                    .then(setHosts)
                    .catch(() => setError('HOST_STORAGE_INVALID'))
                }
                hitSlop={10}
                style={styles.remove}
              >
                <Text style={styles.removeText}>移除</Text>
              </Pressable>
            </View>
          )}
        />
      )}
      <Pressable
        disabled={busy}
        style={styles.primary}
        onPress={() => setScreen({ kind: 'pair', invitation: '' })}
      >
        <Text style={styles.primaryText}>{busy ? '连接中…' : '扫描或粘贴邀请链接'}</Text>
      </Pressable>
      {busy ? <ActivityIndicator color="#8b8b8b" style={styles.spinner} /> : null}
    </View>
  );
}

/** 配对页：优先相机扫码，也允许手动粘贴；两种入口产出同一条邀请链接。 */
function PairScreen({
  initial,
  busy,
  error,
  phase,
  deviceFingerprint: localFingerprint,
  onCancel,
  onSubmit,
}: {
  readonly initial: string;
  readonly busy: boolean;
  readonly error?: string;
  readonly phase?: { phase: LinkPhase; reason?: string };
  readonly deviceFingerprint?: string;
  readonly onCancel: () => void;
  readonly onSubmit: (value: string) => void;
}) {
  const [value, setValue] = useState(initial);
  const scanned = useRef(false);
  const [scanning, setScanning] = useState(false);
  const [permission, requestPermission] = useCameraPermissions();

  return (
    <View style={styles.root}>
      <StatusBar style="light" />
      <View style={styles.header}>
        <Pressable onPress={onCancel} hitSlop={12}>
          <Text style={styles.action}>返回</Text>
        </Pressable>
        <Text style={styles.title}>配对主机</Text>
        <View style={styles.actionSpacer} />
      </View>
      {scanning && permission?.granted ? (
        <View style={styles.scanner}>
          <CameraView
            style={StyleSheet.absoluteFill}
            barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
            onBarcodeScanned={({ data }) => {
              if (scanned.current || busy) return;
              scanned.current = true;
              setScanning(false);
              setValue(data);
              onSubmit(data);
            }}
          />
        </View>
      ) : (
        <TextInput
          style={styles.linkInput}
          value={value}
          onChangeText={setValue}
          placeholder="kapibala://pair?..."
          placeholderTextColor="#6f6f6f"
          autoCapitalize="none"
          autoCorrect={false}
          multiline
        />
      )}
      {error ? <Text style={styles.error}>{error}</Text> : null}
      {phase?.phase === 'pairing' ? (
        <View>
          <Text style={styles.hint}>等待对方电脑确认配对，最长 120 秒。</Text>
          {localFingerprint ? (
            <Text style={styles.hint}>本机设备指纹：{localFingerprint}</Text>
          ) : null}
        </View>
      ) : null}
      <View style={styles.row}>
        <Pressable
          style={styles.secondary}
          disabled={busy}
          onPress={async () => {
            if (permission?.granted || (await requestPermission()).granted) {
              scanned.current = false;
              setScanning(true);
            }
          }}
        >
          <Text style={styles.secondaryText}>扫码</Text>
        </Pressable>
        <Pressable style={styles.primary} disabled={busy} onPress={() => onSubmit(value)}>
          <Text style={styles.primaryText}>{busy ? '配对中…' : '开始配对'}</Text>
        </Pressable>
      </View>
    </View>
  );
}

function base64Url(bytes: Uint8Array): string {
  return toBase64Url(bytes);
}

function base64Bytes(value: string): Uint8Array {
  try {
    return fromBase64Url(value);
  } catch {
    throw new Error('HOST_STORAGE_INVALID');
  }
}

function messageOf(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  return /^[A-Z][A-Z0-9_]{0,63}$/.test(message) ? message : 'REMOTE_FAILED';
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#121212', padding: 16 },
  title: { color: '#f2f2f2', fontSize: 20, fontWeight: '700', marginBottom: 8 },
  hint: { color: '#8b8b8b', fontSize: 12, lineHeight: 18, marginBottom: 12 },
  error: { color: '#ffb4b4', fontSize: 13, marginVertical: 8 },
  empty: { color: '#8b8b8b', fontSize: 13, marginVertical: 24 },
  list: { gap: 10, paddingBottom: 16 },
  hostRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    padding: 12,
    borderRadius: 12,
    backgroundColor: '#1b1b1b',
  },
  hostMain: { flex: 1, gap: 4 },
  hostName: { color: '#f2f2f2', fontSize: 16, fontWeight: '600' },
  hostMeta: { color: '#8b8b8b', fontSize: 12 },
  remove: { paddingHorizontal: 8, paddingVertical: 6 },
  removeText: { color: '#ff9d9d', fontSize: 13 },
  primary: {
    paddingHorizontal: 18,
    paddingVertical: 12,
    borderRadius: 12,
    backgroundColor: '#2f4d7a',
  },
  primaryText: { color: '#ffffff', fontSize: 15, fontWeight: '600' },
  secondary: {
    paddingHorizontal: 18,
    paddingVertical: 12,
    borderRadius: 12,
    backgroundColor: '#232323',
  },
  secondaryText: { color: '#dcdcdc', fontSize: 15 },
  row: { flexDirection: 'row', gap: 10, marginTop: 16 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 12,
  },
  action: { color: '#7fb2ff', fontSize: 14 },
  actionSpacer: { width: 28 },
  scanner: { height: 280, borderRadius: 12, overflow: 'hidden', marginBottom: 12 },
  linkInput: {
    minHeight: 96,
    padding: 12,
    borderRadius: 12,
    backgroundColor: '#1e1e1e',
    color: '#f2f2f2',
    textAlignVertical: 'top',
  },
  spinner: { marginTop: 12 },
});
