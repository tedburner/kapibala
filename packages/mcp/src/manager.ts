/**
 * @fileoverview MCP 服务管理器与连接所有权状态编排
 *
 * 约束与边界：
 * 1. 负责单个宿主会话下的所有 MCP 服务连接生命周期管理与并发限制（默认并发 4，整体截止 15s）；
 * 2. 严格遵循 Required 门禁：声明为 required 的服务若未能达到可用就绪状态，整体启动失败并自动执行完全回滚（rollback）；
 * 3. 失败回滚与 teardown 保证所有创建的子进程与网络传输均被彻底回收，禁止遗留孤儿进程或悬挂异步任务；
 * 4. 手动重连（reconnectServer）必须沿用当前内存中已解析授权的配置，严禁在重连时重新读取磁盘或篡改配置；
 * 5. 每次重连单调递增 generation，彻底防范旧代次的迟到关闭或异步回调污染新连接状态。
 */

import type { EventLogger, LogLevel, Tool, ToolRegistry } from '@kiturone/kapibala';
import {
  type ServerStartAuthorizationResult,
  type ServerStartAuthorizer,
  type ServerStartupApprovalCache,
  ServerStartupCoordinator,
  type ServerStartupDescriptor,
} from './auth.js';
import { McpClientSession } from './client.js';
import type {
  HttpServerConfig,
  ResolveMcpConfigResult,
  ResolvedServerEntry,
  ServerConfig,
  StdioServerConfig,
} from './config.js';
import { detectCredentialAlerts, extractReferencedEnvVars } from './env.js';
import { McpPromptRegistry, discoverAndPublishPrompts } from './prompts/registry.js';
import { discoverAndPublishTools } from './tools/catalog.js';
import { type ManagedHttpTransport, createManagedHttpTransport } from './transports/http.js';
import { type ManagedStdioTransport, createManagedStdioTransport } from './transports/stdio.js';
import type {
  CapabilityCatalogState,
  McpManagerOptions,
  McpServerStatus,
  McpStartupResult,
  ServerConnectionState,
  ServerStartupOptions,
} from './types.js';

/**
 * MCP 服务配置输入类型，支持完整解析结果、Map 或普通字典。
 */
export type McpServersInput =
  | ResolveMcpConfigResult
  | Map<string, ResolvedServerEntry>
  | Map<string, ServerConfig>
  | Record<string, ServerConfig>;

/**
 * 判断是否为 Stdio 服务配置。
 */
export function isStdioConfig(config: ServerConfig): config is StdioServerConfig {
  return 'command' in config && typeof (config as StdioServerConfig).command === 'string';
}

/**
 * 判断是否为 HTTP 服务配置。
 */
export function isHttpConfig(config: ServerConfig): config is HttpServerConfig {
  return 'url' in config && typeof (config as HttpServerConfig).url === 'string';
}

/**
 * 内部受管服务项记录。
 */
interface ManagedServerEntry {
  name: string;
  config: ServerConfig;
  enabled: boolean;
  source?: 'global' | 'project';
  generation: number;
  connectionState: ServerConnectionState;
  toolsState: CapabilityCatalogState;
  promptsState: CapabilityCatalogState;
  session?: McpClientSession;
  managedTransport?: ManagedStdioTransport;
  managedHttpTransport?: ManagedHttpTransport;
  errorMessage?: string;
  /** 最近一次失败连接捕获的 stderr 尾部，避免关闭传输后丢失排障线索。 */
  lastStderrTail?: string;
}

/**
 * 统一封装 Stdio 与 HTTP 传输层的内部句柄，消除 manager 内双分支重复逻辑。
 */
interface UnifiedManagedTransport {
  readonly kind: 'stdio' | 'http';
  readonly transport: ManagedStdioTransport['transport'] | ManagedHttpTransport['transport'];
  readonly stdio?: ManagedStdioTransport;
  readonly http?: ManagedHttpTransport;
  close(cleanupTimeoutMs: number): Promise<void>;
}

/**
 * 提取规范化后的配置映射表。
 */
function extractServerConfigMap(
  input: McpServersInput,
): Map<string, { config: ServerConfig; source?: 'global' | 'project' }> {
  const result = new Map<string, { config: ServerConfig; source?: 'global' | 'project' }>();
  if ('servers' in input && input.servers instanceof Map) {
    for (const [k, v] of input.servers.entries()) {
      result.set(k, { config: v.config, source: v.source });
    }
  } else if (input instanceof Map) {
    for (const [k, v] of input.entries()) {
      result.set(k, { config: (v as any).config ?? v, source: (v as any).source });
    }
  } else {
    for (const [k, v] of Object.entries(input)) {
      result.set(k, { config: (v as any).config ?? v, source: (v as any).source });
    }
  }
  return result;
}

/**
 * MCP 客户端服务连接池与生命周期管理器。
 */
export class McpServerManager {
  readonly promptRegistry = new McpPromptRegistry();
  readonly coordinator: ServerStartupCoordinator;
  private readonly servers = new Map<string, ManagedServerEntry>();
  /** 追踪连接握手在途的临时传输句柄，确保 rollback/teardown 能即时中断并回收子进程。 */
  private readonly inFlightTransports = new Set<UnifiedManagedTransport>();
  private readonly options: McpManagerOptions;
  private readonly _startupAbortController = new AbortController();
  private _isTornDown = false;
  private _teardownPromise: Promise<void> | null = null;

  /**
   * 创建 MCP 服务管理器。
   *
   * @param options - 管理器全局启动与超时配置。
   */
  constructor(options: McpManagerOptions = {}) {
    this.options = {
      maxConcurrentStartups: 4,
      overallDeadlineMs: 15000,
      startupTimeoutMs: 10000,
      catalogTimeoutMs: 10000,
      cleanupTimeoutMs: 5000,
      ...options,
    };
    if (options.startupCoordinator) {
      this.coordinator = options.startupCoordinator;
    } else {
      this.coordinator = new ServerStartupCoordinator({
        authorizer: options.authorizer,
        cache: options.startupCache,
      });
    }
  }

  private toolRegistry?: ToolRegistry;

  private logMcp(level: LogLevel, event: string, fields: Record<string, unknown>): void {
    const logger = this.options.eventLogger;
    if (!logger) return;
    void logger
      .record({
        level,
        domain: 'host.mcp',
        event,
        sessionId: this.options.sessionId ?? 'mcp',
        fields,
      })
      .catch(() => {});
  }

  /**
   * 绑定宿主会话的 ToolRegistry，供服务发布与注销工具使用。
   */
  setToolRegistry(registry: ToolRegistry): void {
    this.toolRegistry = registry;
  }

  /**
   * 构造会话目录变更通知回调，将服务端的 list_changed 事件实时同步到宿主注册表。
   */
  private createSessionCatalogChangeHandler(serverName: string, config: ServerConfig) {
    return async (
      kind: 'tools' | 'prompts',
      session: McpClientSession,
      status: { epoch: number; state: CapabilityCatalogState },
    ) => {
      const entry = this.servers.get(serverName);
      if (!entry || entry.session !== session) return;

      const initialGen = entry.generation;
      const initialEpoch = status.epoch;

      if (kind === 'tools') {
        if (status.state === 'ready' && this.toolRegistry) {
          try {
            await discoverAndPublishTools(
              session,
              config,
              this.toolRegistry,
              this.options.catalogTimeoutMs ?? config.catalogTimeoutMs ?? 10000,
              () =>
                !this._isTornDown &&
                entry.session === session &&
                entry.generation === initialGen &&
                session.toolsCatalogEpoch === initialEpoch &&
                session.isReady(),
            );
            if (entry.session === session && entry.generation === initialGen) {
              entry.toolsState = 'ready';
            }
          } catch {
            if (entry.session === session && entry.generation === initialGen) {
              entry.toolsState = 'unavailable';
            }
          }
        } else if (status.state === 'unavailable') {
          if (entry.session === session && entry.generation === initialGen) {
            entry.toolsState = 'unavailable';
            this.toolRegistry?.unregisterSource(`mcp:${serverName}`);
          }
        } else {
          if (entry.session === session && entry.generation === initialGen) {
            entry.toolsState = status.state;
          }
        }
      } else if (kind === 'prompts') {
        if (status.state === 'ready') {
          try {
            await discoverAndPublishPrompts(
              session,
              this.promptRegistry,
              this.options.catalogTimeoutMs ?? config.catalogTimeoutMs ?? 10000,
              () =>
                !this._isTornDown &&
                entry.session === session &&
                entry.generation === initialGen &&
                session.promptsCatalogEpoch === initialEpoch &&
                session.isReady(),
            );
            if (entry.session === session && entry.generation === initialGen) {
              entry.promptsState = 'ready';
            }
          } catch {
            if (entry.session === session && entry.generation === initialGen) {
              entry.promptsState = 'unavailable';
            }
          }
        } else if (status.state === 'unavailable') {
          if (entry.session === session && entry.generation === initialGen) {
            entry.promptsState = 'unavailable';
            this.promptRegistry.removeServerPrompts(serverName);
          }
        } else {
          if (entry.session === session && entry.generation === initialGen) {
            entry.promptsState = status.state;
          }
        }
      }
    };
  }

  /**
   * 启动并初始化配置清单中的全部服务。
   *
   * 遵循并发调度与整体截止时间控制。
   * 若任一 required 服务未满足就绪条件，启动宣告失败，并自动调用 rollback 销毁已启动的全部资源。
   *
   * @param input - 已解析并校验的 MCP 配置集合（支持 ResolveMcpConfigResult、Map 或字典）。
   * @param overrideOptions - 单次启动覆盖选项。
   * @returns 启动结果摘要。
   * @throws 当 required 服务失败或达到总体截止时间时抛出异常。
   */
  async startupAll(
    input: McpServersInput,
    overrideOptions: McpManagerOptions = {},
  ): Promise<McpStartupResult> {
    if (this._isTornDown) {
      throw new Error('McpServerManager has been torn down and cannot be reused.');
    }

    const mergedOptions: McpManagerOptions = {
      ...this.options,
      ...overrideOptions,
    };

    const maxConcurrent = mergedOptions.maxConcurrentStartups ?? 4;
    const overallDeadlineMs = mergedOptions.overallDeadlineMs ?? 15000;

    const configMap = extractServerConfigMap(input);

    // 1. 初始化待处理条目
    const enabledServers: { name: string; config: ServerConfig }[] = [];

    for (const [name, item] of configMap.entries()) {
      const { config, source } = item;
      const isEnabled = config.enabled !== false;
      const entry: ManagedServerEntry = {
        name,
        config,
        enabled: isEnabled,
        source,
        generation: isEnabled ? 1 : 0,
        connectionState: isEnabled ? 'connecting' : 'disabled',
        toolsState: isEnabled ? 'pending' : 'unsupported',
        promptsState: isEnabled ? 'pending' : 'unsupported',
      };
      this.servers.set(name, entry);
      if (isEnabled) {
        enabledServers.push({ name, config });
      }
    }

    // 2. 并发限制与总体截止执行
    let deadlineTimer: NodeJS.Timeout | null = null;
    let timedOut = false;
    let remainingMs = overallDeadlineMs;
    let deadlineScheduledAt = Date.now();
    let approvalCount = 0;
    let rejectDeadline: (err: Error) => void = () => {};

    const batchAbortController = new AbortController();
    const abortBatch = () => batchAbortController.abort();
    if (mergedOptions.signal) {
      if (mergedOptions.signal.aborted) {
        batchAbortController.abort();
      } else {
        mergedOptions.signal.addEventListener('abort', abortBatch, { once: true });
      }
    }
    const unbindManagerAbort = () => {
      this._startupAbortController.signal.removeEventListener('abort', abortBatch);
    };
    this._startupAbortController.signal.addEventListener('abort', abortBatch, { once: true });

    const scheduleDeadline = (ms: number) => {
      if (deadlineTimer) clearTimeout(deadlineTimer);
      if (timedOut) return;
      deadlineScheduledAt = Date.now();
      remainingMs = ms;
      deadlineTimer = setTimeout(() => {
        timedOut = true;
        batchAbortController.abort();
        rejectDeadline(
          new Error(`MCP overall startup deadline exceeded after ${overallDeadlineMs}ms`),
        );
      }, ms);
    };

    const deadlinePromise = new Promise<never>((_, reject) => {
      rejectDeadline = reject;
      scheduleDeadline(overallDeadlineMs);
    });

    const pauseDeadline = () => {
      approvalCount += 1;
      if (approvalCount === 1) {
        if (deadlineTimer) {
          clearTimeout(deadlineTimer);
          deadlineTimer = null;
        }
        const elapsed = Date.now() - deadlineScheduledAt;
        remainingMs = Math.max(0, remainingMs - elapsed);
      }
    };

    const resumeDeadline = () => {
      approvalCount = Math.max(0, approvalCount - 1);
      if (approvalCount === 0 && !timedOut) {
        scheduleDeadline(remainingMs);
      }
    };

    const executionPromise = this.runWithConcurrencyLimit(
      enabledServers,
      maxConcurrent,
      async (item) => {
        if (timedOut || this._isTornDown || batchAbortController.signal.aborted) return;
        await this.startSingleServer(
          item.name,
          item.config,
          {
            ...mergedOptions,
            signal: batchAbortController.signal,
          },
          pauseDeadline,
          resumeDeadline,
        );
      },
      batchAbortController.signal,
      () => {
        batchAbortController.abort();
      },
    );

    try {
      await Promise.race([executionPromise, deadlinePromise]);
    } catch (error: unknown) {
      timedOut = true;
      batchAbortController.abort();
      // 等待在途任务观察到取消并收口，绝不泄漏后续孤儿进程
      await Promise.allSettled([executionPromise]);
      // 启动超时或异常，执行资源回滚
      await this.rollback(mergedOptions.cleanupTimeoutMs ?? 5000);
      throw error;
    } finally {
      if (deadlineTimer) clearTimeout(deadlineTimer);
      unbindManagerAbort();
      if (mergedOptions.signal) {
        mergedOptions.signal.removeEventListener('abort', abortBatch);
      }
    }

    // 3. 校验所有 required 服务是否就绪
    const readyServers: string[] = [];
    const failedServers: Record<string, string> = {};

    for (const [name, entry] of this.servers.entries()) {
      const isReady = entry.session?.isReady() ?? false;
      if (isReady) {
        readyServers.push(name);
      } else if (entry.enabled) {
        failedServers[name] =
          entry.errorMessage ??
          `Server '${name}' connection or catalog state is not ready (connection=${entry.connectionState}, tools=${entry.toolsState}, prompts=${entry.promptsState})`;
      }

      // 若为 required 服务且未就绪，整体启动宣告失败
      if (entry.config.required && !isReady) {
        const failureReason = failedServers[name];
        await this.rollback(mergedOptions.cleanupTimeoutMs ?? 5000);
        throw new Error(
          `MCP required server '${name}' failed to achieve ready status: ${failureReason}`,
        );
      }
    }

    return {
      success: true,
      readyServers,
      failedServers,
      statuses: this.getAllStatuses(),
    };
  }

  /**
   * 为已通过启动审批的条目装配传输；仅 HTTP 使用宿主提供的 OAuth 凭据桶。
   */
  private createManagedTransport(
    { config, source, name }: ManagedServerEntry,
    oauthStore?: McpManagerOptions['oauthStore'],
  ): UnifiedManagedTransport | null {
    if (isStdioConfig(config)) {
      const managed = createManagedStdioTransport(config, { source });
      return {
        kind: 'stdio',
        transport: managed.transport,
        stdio: managed,
        close: async (cleanupTimeoutMs: number) => {
          await managed.close(cleanupTimeoutMs);
        },
      };
    }
    if (isHttpConfig(config)) {
      const managed = createManagedHttpTransport(config, {
        requestTimeoutMs: config.requestTimeoutMs ?? 60000,
        source,
        ...(oauthStore ? { oauth: { serverKey: name, store: oauthStore } } : {}),
      });
      return {
        kind: 'http',
        transport: managed.transport,
        http: managed,
        close: () => managed.close(),
      };
    }
    return null;
  }

  /**
   * 安全关闭本地尚未挂接或已过期的会话与传输资源，防止泄漏僵尸子进程或套接字。
   */
  private async closeLocalResources(
    session: McpClientSession | undefined,
    transport: UnifiedManagedTransport | undefined,
    cleanupTimeoutMs: number,
  ): Promise<void> {
    if (session) {
      try {
        await session.close();
      } catch {
        /* 忽略清理异常 */
      }
    }
    if (transport) {
      try {
        await transport.close(cleanupTimeoutMs);
      } catch {
        /* 忽略清理异常 */
      }
    }
  }

  /**
   * 为指定服务项建立并验证新代次连接（供启动与手动重连复用）。
   *
   * 前置约束与并发边界：
   * - 每次 `await` 之后均复核 `!this._isTornDown && entry.generation === expectedGen`；
   * - 若已过期或连接握手失败，主动关闭本次创建的本地 `session` 与 `managedTransport`，
   *   绝不覆盖新代次的 `entry.session` / `entry.managedTransport`；
   * - Tools 与 Prompts 目录发现并行执行，并携带代次有效性断言防止陈旧目录覆写。
   */
  private async connectEntry(
    entry: ManagedServerEntry,
    expectedGen: number,
    options: McpManagerOptions,
    hooks: {
      pauseDeadline?: () => void;
      resumeDeadline?: () => void;
      throwOnRequiredFailure?: boolean;
    } = {},
  ): Promise<void> {
    const { name, config } = entry;
    const cleanupTimeoutMs = options.cleanupTimeoutMs ?? this.options.cleanupTimeoutMs ?? 5000;
    const isStale = () => this._isTornDown || entry.generation !== expectedGen;

    if (isStale() || options.signal?.aborted) {
      if (!isStale()) entry.connectionState = 'disconnected';
      return;
    }

    let localTransport: UnifiedManagedTransport | undefined;
    let localSession: McpClientSession | undefined;

    try {
      // 提取配置中引用的环境变量并进行前置存在性与敏感凭据告警校验
      let referencedVars: string[] = [];
      if (isStdioConfig(config) && config.env) {
        referencedVars = extractReferencedEnvVars(config.env);
      } else if (isHttpConfig(config) && config.headers) {
        referencedVars = extractReferencedEnvVars(config.headers);
      }

      const missingVars = referencedVars.filter(
        (v) => process.env[v] === undefined || process.env[v] === '',
      );
      if (missingVars.length > 0) {
        entry.connectionState = 'failed';
        entry.errorMessage = `Missing required environment variables referenced in configuration: ${missingVars.join(', ')}`;
        if (hooks.throwOnRequiredFailure && config.required) {
          throw new Error(`Required MCP Server '${name}' failed: ${entry.errorMessage}`);
        }
        return;
      }

      const alertResult = detectCredentialAlerts(referencedVars, entry.source ?? 'global');
      const credentialAlertVars = alertResult.hasAlert ? alertResult.sensitiveVars : undefined;

      const descriptor: ServerStartupDescriptor = {
        serverName: name,
        source: entry.source ?? 'global',
        type: isStdioConfig(config) ? 'stdio' : 'http',
        target: isStdioConfig(config) ? config.command : (config as HttpServerConfig).url,
        args: isStdioConfig(config) ? config.args : undefined,
        cwd: isStdioConfig(config) ? config.cwd : undefined,
        envVarNames: referencedVars.length > 0 ? referencedVars : undefined,
        credentialAlertVars,
        required: config.required,
      };

      hooks.pauseDeadline?.();
      let auth: ServerStartAuthorizationResult;
      try {
        auth = await this.coordinator.authorize(descriptor, { signal: options.signal });
      } finally {
        hooks.resumeDeadline?.();
      }

      // 授权返回后复核代次、销毁与取消状态，防止迟到审批启动孤儿资源
      if (isStale() || options.signal?.aborted) {
        if (!isStale()) entry.connectionState = 'disconnected';
        return;
      }

      if (!auth.permitted) {
        entry.connectionState = 'blocked';
        entry.errorMessage = auth.reason ?? 'Startup unauthorized';
        this.logMcp('warn', 'mcp.connect_blocked', {
          mcpServer: name,
          transport: descriptor.type,
          status: 'blocked',
        });
        if (hooks.throwOnRequiredFailure && config.required) {
          throw new Error(`Required MCP Server '${name}' was blocked: ${entry.errorMessage}`);
        }
        return;
      }

      const createdTransport = this.createManagedTransport(entry, options.oauthStore);
      if (!createdTransport) {
        entry.connectionState = 'failed';
        entry.toolsState = 'unavailable';
        entry.promptsState = 'unavailable';
        entry.errorMessage = `Unknown or unsupported transport configuration for server '${name}'`;
        return;
      }
      localTransport = createdTransport;
      this.inFlightTransports.add(localTransport);

      if (isStale() || options.signal?.aborted) {
        await this.closeLocalResources(undefined, localTransport, cleanupTimeoutMs);
        if (!isStale()) entry.connectionState = 'disconnected';
        return;
      }

      localSession = new McpClientSession(name, config, localTransport.transport, expectedGen, {
        startupTimeoutMs: options.startupTimeoutMs ?? config.startupTimeoutMs,
        catalogTimeoutMs: options.catalogTimeoutMs ?? config.catalogTimeoutMs,
        signal: options.signal,
        onCatalogChanged: this.createSessionCatalogChangeHandler(name, config),
      });

      const connected = await localSession.connect();

      // 握手返回后再次复核代次与销毁状态：若已过期绝不污染 entry，立即回收本次本地资源
      if (isStale() || options.signal?.aborted) {
        await this.closeLocalResources(localSession, localTransport, cleanupTimeoutMs);
        if (!isStale()) entry.connectionState = 'disconnected';
        return;
      }

      const status = localSession.getStatus();
      entry.connectionState = status.connectionState;
      entry.toolsState = status.toolsState;
      entry.promptsState = status.promptsState;
      entry.errorMessage = status.errorMessage;
      entry.lastStderrTail = localTransport.stdio?.stderrBuffer.getText() || undefined;

      this.logMcp(connected ? 'info' : 'warn', connected ? 'mcp.connected' : 'mcp.connect_failed', {
        mcpServer: name,
        transport: localTransport.kind,
        status: status.connectionState,
      });

      if (!connected) {
        await this.closeLocalResources(localSession, localTransport, cleanupTimeoutMs);
        return;
      }

      // 连接成功且代次仍然匹配，正式移交所有权给 entry
      entry.session = localSession;
      entry.managedTransport = localTransport.stdio;
      entry.managedHttpTransport = localTransport.http;
      const committedSession = localSession;
      const catalogTimeoutMs = options.catalogTimeoutMs ?? config.catalogTimeoutMs ?? 10000;
      const verifyStillCurrent = () =>
        !this._isTornDown &&
        entry.generation === expectedGen &&
        entry.session === committedSession &&
        committedSession.isReady();

      const discoveryTasks: Promise<unknown>[] = [];
      if (entry.toolsState === 'ready' && this.toolRegistry) {
        discoveryTasks.push(
          discoverAndPublishTools(
            committedSession,
            config,
            this.toolRegistry,
            catalogTimeoutMs,
            verifyStillCurrent,
          ).catch(() => {
            /* Tools 发布失败由 discoverAndPublishTools 处理 */
          }),
        );
      }
      if (entry.promptsState === 'ready') {
        discoveryTasks.push(
          discoverAndPublishPrompts(
            committedSession,
            this.promptRegistry,
            catalogTimeoutMs,
            verifyStillCurrent,
          ).catch(() => {
            /* Prompts 加载失败不破坏已就绪的 Tools */
          }),
        );
      }
      if (discoveryTasks.length > 0) {
        await Promise.all(discoveryTasks);
      }
    } catch (err: unknown) {
      if (!isStale()) {
        entry.connectionState = 'failed';
        entry.toolsState = 'unavailable';
        entry.promptsState = 'unavailable';
        entry.errorMessage = (err as Error).message;
        entry.lastStderrTail =
          localTransport?.stdio?.stderrBuffer.getText() || entry.lastStderrTail;
        this.logMcp('error', 'mcp.transport_failed', {
          mcpServer: name,
          status: 'failed',
        });
      }

      // 释放本次未提交的本地资源；若已提交且代次未变更，同步回收并清空引用
      const committed = entry.session === localSession && localSession !== undefined;
      if (committed) {
        entry.session = undefined;
        entry.managedTransport = undefined;
        entry.managedHttpTransport = undefined;
      }
      await this.closeLocalResources(localSession, localTransport, cleanupTimeoutMs);

      if (hooks.throwOnRequiredFailure && config.required) {
        throw err;
      }
    } finally {
      if (localTransport) {
        this.inFlightTransports.delete(localTransport);
      }
    }
  }

  /**
   * 启动单个服务（仅供内部并发调度调用）。
   */
  private async startSingleServer(
    name: string,
    _config: ServerConfig,
    options: McpManagerOptions,
    pauseDeadline?: () => void,
    resumeDeadline?: () => void,
  ): Promise<void> {
    const entry = this.servers.get(name);
    if (!entry) return;
    await this.connectEntry(entry, entry.generation, options, {
      pauseDeadline,
      resumeDeadline,
      throwOnRequiredFailure: true,
    });
  }

  /**
   * 手动重新连接指定服务。
   *
   * 约束：
   * 1. 绝不重新读取磁盘配置（"重连不重载配置"），严格沿用当前内存中的已授权配置；
   * 2. generation 单调递增，旧代次的迟到回调与退出事件自动失效；
   * 3. 优雅清理旧连接后再建立新连接，且每次异步边界均校验代次与销毁状态。
   *
   * @param serverName - 目标服务名称。
   * @param options - 单次重连启动配置。
   * @throws 当服务未注册或当前管理器已销毁时抛出异常。
   */
  async reconnectServer(serverName: string, options: ServerStartupOptions = {}): Promise<void> {
    if (this._isTornDown) {
      throw new Error('McpServerManager has been torn down.');
    }

    const entry = this.servers.get(serverName);
    if (!entry) {
      throw new Error(`MCP server '${serverName}' is not registered in current session.`);
    }

    if (!entry.enabled) {
      throw new Error(`MCP server '${serverName}' is disabled.`);
    }

    // 1. 递增代次
    entry.generation += 1;
    const currentGeneration = entry.generation;
    entry.connectionState = 'connecting';
    entry.errorMessage = undefined;

    // 2. 清理旧连接资源
    const oldSession = entry.session;
    const oldTransport = entry.managedTransport;
    const oldHttpTransport = entry.managedHttpTransport;
    entry.session = undefined;
    entry.managedTransport = undefined;
    entry.managedHttpTransport = undefined;

    const cleanupTimeoutMs = options.cleanupTimeoutMs ?? this.options.cleanupTimeoutMs ?? 5000;
    if (oldSession) {
      try {
        await oldSession.close();
      } catch {
        /* 忽略旧会话关闭异常 */
      }
    }
    if (oldTransport) {
      try {
        await oldTransport.close(cleanupTimeoutMs);
      } catch {
        /* 忽略旧传输关闭异常 */
      }
    }
    if (oldHttpTransport) {
      try {
        await oldHttpTransport.close();
      } catch {
        /* 忽略旧 HTTP 传输关闭异常 */
      }
    }

    // 清理旧连接后复核代次与销毁状态，防止并发重连/销毁后继续建立过期连接
    if (this._isTornDown || entry.generation !== currentGeneration) {
      return;
    }

    this.promptRegistry.removeServerPrompts(serverName);
    this.toolRegistry?.unregisterSource(`mcp:${serverName}`);

    // 3. 建立新连接
    await this.connectEntry(entry, currentGeneration, {
      ...this.options,
      ...options,
    });
  }

  /**
   * 在当前会话中禁用指定 MCP 服务。
   *
   * 约束：
   * 1. 纯会话级内存状态变更，严禁写回磁盘配置文件；
   * 2. 递增 generation 并优雅回收底层连接与子进程树；
   * 3. 及时从 ToolRegistry 和 PromptRegistry 注销该服务的所有工具与提示词。
   *
   * @param serverName - 目标服务名。
   */
  async disableServer(serverName: string): Promise<void> {
    if (this._isTornDown) throw new Error('McpServerManager has been torn down.');
    const entry = this.servers.get(serverName);
    if (!entry) throw new Error(`MCP server '${serverName}' is not registered in current session.`);
    if (!entry.enabled) return;

    entry.enabled = false;
    entry.generation += 1;
    entry.connectionState = 'disabled';
    entry.toolsState = 'unsupported';
    entry.promptsState = 'unsupported';

    const oldSession = entry.session;
    const oldTransport = entry.managedTransport;
    const oldHttp = entry.managedHttpTransport;
    entry.session = undefined;
    entry.managedTransport = undefined;
    entry.managedHttpTransport = undefined;

    if (oldSession) {
      try {
        await oldSession.close();
      } catch {
        /* 忽略关闭错误 */
      }
    }
    if (oldTransport) {
      try {
        await oldTransport.close(this.options.cleanupTimeoutMs ?? 5000);
      } catch {
        /* 忽略清理错误 */
      }
    }
    if (oldHttp) {
      try {
        await oldHttp.close();
      } catch {
        /* 忽略清理错误 */
      }
    }

    this.promptRegistry.removeServerPrompts(serverName);
    this.toolRegistry?.unregisterSource(`mcp:${serverName}`);
    this.logMcp('info', 'mcp.disconnected', {
      mcpServer: serverName,
      status: 'disabled',
    });
  }

  /**
   * 在当前会话中启用指定 MCP 服务。
   *
   * 约束：
   * 1. 纯会话级内存状态变更，严禁写回磁盘配置文件；
   * 2. 重新触发连接与目录协商；
   * 3. 若当前已处于 ready 状态则幂等直接返回。
   *
   * @param serverName - 目标服务名。
   */
  async enableServer(serverName: string): Promise<void> {
    if (this._isTornDown) throw new Error('McpServerManager has been torn down.');
    const entry = this.servers.get(serverName);
    if (!entry) throw new Error(`MCP server '${serverName}' is not registered in current session.`);
    if (entry.enabled && entry.connectionState === 'ready') return;

    entry.enabled = true;
    await this.reconnectServer(serverName);
  }

  /**
   * 获取指定服务在当前会话中成功注册并暴露的所有工具。
   *
   * @param serverName - 目标服务名。
   */
  getServerTools(serverName: string): Tool[] {
    if (!this.toolRegistry) return [];
    const source = `mcp:${serverName}`;
    return this.toolRegistry.list().filter((t) => this.toolRegistry!.sourceOf(t.name) === source);
  }

  /**
   * 获取指定服务在当前会话中的活动客户端会话句柄。
   *
   * @param serverName - 目标服务名。
   * @returns 活动 McpClientSession，未建立或已销毁返回 undefined。
   */
  getServerSession(serverName: string): McpClientSession | undefined {
    return this.servers.get(serverName)?.session;
  }

  /**
   * 启动失败时的全量资源回滚。
   *
   * 回收所有已创建的客户端会话与底层子进程树，保证无孤儿进程遗留。
   *
   * @param cleanupTimeoutMs - 回收超时时间（毫秒）。
   */
  private async rollback(cleanupTimeoutMs: number): Promise<void> {
    const promises: Promise<any>[] = [];

    for (const entry of this.servers.values()) {
      if (entry.session) {
        promises.push(entry.session.close());
      }
      if (entry.managedTransport) {
        promises.push(entry.managedTransport.close(cleanupTimeoutMs));
      }
      if (entry.managedHttpTransport) {
        promises.push(entry.managedHttpTransport.close());
      }
      if (!entry.enabled) {
        entry.connectionState = 'disabled';
      } else {
        entry.connectionState = 'failed';
      }
    }

    for (const transport of this.inFlightTransports) {
      promises.push(transport.close(cleanupTimeoutMs));
    }
    this.inFlightTransports.clear();

    await Promise.allSettled(promises);
  }

  /**
   * 优雅销毁管理器并释放全部连接与进程树。
   *
   * 保证幂等执行，重复调用安全。
   *
   * @param cleanupTimeoutMs - 回收超时时间（毫秒），默认 5000ms。
   */
  async teardown(cleanupTimeoutMs = 5000): Promise<void> {
    if (this._teardownPromise) return this._teardownPromise;

    this._teardownPromise = (async () => {
      this._isTornDown = true;
      this._startupAbortController.abort();
      const cleanupPromises: Promise<any>[] = [];

      for (const entry of this.servers.values()) {
        const hadActiveSession = Boolean(entry.session);
        if (!entry.enabled) {
          entry.connectionState = 'disabled';
        } else {
          const wasFailed = entry.connectionState === 'failed';
          entry.connectionState = wasFailed ? 'failed' : 'disconnected';
        }
        if (hadActiveSession) {
          this.logMcp('info', 'mcp.disconnected', {
            mcpServer: entry.name,
            status: entry.connectionState,
          });
        }
        if (entry.session) {
          cleanupPromises.push(entry.session.close());
        }
        if (entry.managedTransport) {
          cleanupPromises.push(entry.managedTransport.close(cleanupTimeoutMs));
        }
        if (entry.managedHttpTransport) {
          cleanupPromises.push(entry.managedHttpTransport.close());
        }
      }

      for (const transport of this.inFlightTransports) {
        cleanupPromises.push(transport.close(cleanupTimeoutMs));
      }
      this.inFlightTransports.clear();

      await Promise.allSettled(cleanupPromises);
    })();

    return this._teardownPromise;
  }

  /**
   * 获取指定服务的状态快照。
   *
   * @param serverName - 服务名称。
   */
  getStatus(serverName: string): McpServerStatus | undefined {
    const entry = this.servers.get(serverName);
    if (!entry) return undefined;

    const baseStatus = entry.session?.getStatus();
    const pid = entry.managedTransport?.getPid() ?? null;
    const stderrTail =
      entry.managedTransport?.stderrBuffer.getText() || entry.lastStderrTail || undefined;

    return {
      name: entry.name,
      connectionState: baseStatus?.connectionState ?? entry.connectionState,
      toolsState: baseStatus?.toolsState ?? entry.toolsState,
      promptsState: baseStatus?.promptsState ?? entry.promptsState,
      generation: entry.generation,
      toolsCatalogEpoch: baseStatus?.toolsCatalogEpoch ?? 1,
      promptsCatalogEpoch: baseStatus?.promptsCatalogEpoch ?? 1,
      protocolVersion: baseStatus?.protocolVersion,
      serverInfo: baseStatus?.serverInfo,
      errorMessage: baseStatus?.errorMessage ?? entry.errorMessage,
      stderrTail,
      pid,
    };
  }

  /**
   * 获取所有注册服务的状态快照列表。
   */
  getAllStatuses(): McpServerStatus[] {
    return Array.from(this.servers.keys()).map((name) => this.getStatus(name)!);
  }

  /**
   * 获取指定服务的活动客户端会话实例。
   *
   * @param serverName - 服务名称。
   */
  getActiveSession(serverName: string): McpClientSession | undefined {
    return this.servers.get(serverName)?.session;
  }

  /**
   * 是否已被销毁。
   */
  get isTornDown(): boolean {
    return this._isTornDown;
  }

  /**
   * 受控并发限制执行器。
   */
  private async runWithConcurrencyLimit<T>(
    items: T[],
    concurrency: number,
    fn: (item: T) => Promise<void>,
    signal?: AbortSignal,
    onError?: (err: unknown) => void,
  ): Promise<void> {
    const queue = [...items];
    let firstError: unknown = null;

    const workers = Array.from({ length: Math.min(items.length, concurrency) }, async () => {
      while (queue.length > 0) {
        if (signal?.aborted || firstError) break;
        const item = queue.shift();
        if (!item) break;
        try {
          await fn(item);
        } catch (err) {
          if (!firstError) {
            firstError = err;
            onError?.(err);
          }
          break;
        }
      }
    });

    await Promise.allSettled(workers);
    if (firstError) {
      throw firstError;
    }
  }
}
