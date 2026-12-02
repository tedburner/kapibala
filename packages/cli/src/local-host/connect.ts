import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sanitizeUntrustedOutput } from '@kiturone/kapibala-host/internal';
import type { JsonValue, SessionControl, WireEvent } from '@kiturone/kapibala-host/protocol';
import { CliInputCoordinator } from '../input-coordinator.js';
import { createCliTheme } from '../ui/theme.js';
import { type DaemonOptions, connectDaemon } from './daemon.js';
import { ConnectedPresentation } from './presentation.js';

/** 连接模式只接受受支持的会话/运行参数，不读取或写入新的模型配置。 */
export interface ConnectOptions extends DaemonOptions {
  workspace?: string;
  resume?: string;
  prompt?: string;
}

function object(value: unknown): Record<string, JsonValue> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid host response');
  return value as Record<string, JsonValue>;
}

function isUnsupportedCapabilityError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const data = (error as { data?: { code?: unknown } }).data;
  return data?.code === 'PROTOCOL_MISMATCH' && /capability/i.test(error.message);
}

/**
 * 面向 Wire v2 旧版守护进程的增量能力降级握手：
 * 当调用方未显式固定 `capabilities` 时，先尝试请求全部当前交互能力，
 * 若旧守护进程以 `PROTOCOL_MISMATCH (Unsupported capability)` 拒绝，再逐级回退至兼容子集，
 * 避免新客户端无法连接仍在运行的旧版同协议守护进程。
 */
async function connectWithCapabilityFallback(
  options: ConnectOptions,
  interactive: boolean,
  clientOptions: Parameters<typeof connectDaemon>[1],
): Promise<Awaited<ReturnType<typeof connectDaemon>>> {
  if (options.capabilities !== undefined) {
    return connectDaemon(options, clientOptions);
  }
  const attempts: ReadonlyArray<readonly string[]> = interactive
    ? [['retry', 'question', 'permission-rules'], ['retry'], []]
    : [['retry'], []];
  let lastError: unknown;
  for (const capabilities of attempts) {
    try {
      return await connectDaemon({ ...options, capabilities }, clientOptions);
    } catch (error) {
      lastError = error;
      if (!isUnsupportedCapabilityError(error)) {
        throw error;
      }
    }
  }
  throw lastError;
}

/** 有限文本连接宿主；使用一个输入协调器，审批与聊天不争抢 stdin。 */
export async function runConnectedClient(options: ConnectOptions): Promise<void> {
  const root = fs.realpathSync.native(path.resolve(options.workspace ?? process.cwd()));
  const input = new CliInputCoordinator();
  let runId: string | undefined;
  let startingRun = false;
  let printedPartialText = false;
  /** 非 TTY 输出下按当前模型步缓冲正文；收到 `stream_reset` 时直接作废，仅在步骤闭合或运行结算后写入 stdout。 */
  let bufferedStepText = '';
  const flushBufferedStepText = () => {
    if (!bufferedStepText) return;
    process.stdout.write(bufferedStepText);
    bufferedStepText = '';
  };
  let control: SessionControl | undefined;
  let presentation: ConnectedPresentation | undefined;
  let wantCancel = false;
  let eof = false;
  let failed = false;
  const outcomes = new Map<string, string>();
  const activeQuestions = new Map<string, AbortController>();
  const abortAllQuestions = () => {
    for (const ctrl of activeQuestions.values()) ctrl.abort();
    activeQuestions.clear();
  };
  let settle: (() => void) | undefined;
  const showIdlePrompt = () => {
    if (!eof && runId === undefined && !startingRun && !input.isBusy()) {
      input.prompt('kpbl> ');
    }
  };
  const cancel = () => {
    abortAllQuestions();
    if (runId === undefined && !startingRun) return;
    wantCancel = true;
    if (runId && control) void client.call('run/cancel', { ...control, runId }).catch(() => {});
  };
  const client = await connectWithCapabilityFallback(options, input.interactive, {
    approval: async (request, signal) => {
      if (!input.interactive) return 'cancel';
      try {
        const choice = await input.approve(
          {
            toolName: request.toolName,
            capabilities: [],
            input: {},
            rootDir: root,
            sessionAllowed: request.sessionAllowed,
            formattedTarget: request.target,
            ...(request.projectRuleAllowed !== undefined
              ? { projectRuleAllowed: request.projectRuleAllowed }
              : {}),
            ...(request.riskClass ? { riskClass: request.riskClass } : {}),
            ...(request.suggestedRule ? { suggestedRule: request.suggestedRule } : {}),
            ...(request.impact ? { impact: request.impact } : {}),
            ...(request.batchItems ? { batchItems: request.batchItems } : {}),
            ...(request.subagentOrigin ? { subagentOrigin: request.subagentOrigin } : {}),
          },
          signal,
        );
        if (choice === 'cancel' && !signal.aborted && runId !== undefined) {
          cancel();
        }
        showIdlePrompt();
        return choice;
      } catch {
        if (runId !== undefined) cancel();
        return 'cancel';
      }
    },
  });
  const interrupt = input.onInterrupt(() => {
    if (runId !== undefined || startingRun) cancel();
    else input.close();
  });
  void input.whenClosed.then(() => {
    eof = true;
    if (runId !== undefined || startingRun) cancel();
  });
  // attach 响应返回前先缓存事件；展示状态建立并恢复历史后再按序应用，避免正文抢在历史前打印。
  const pendingEvents: WireEvent[] = [];
  const consume = (event: WireEvent) => {
    if (!presentation) {
      pendingEvents.push(event);
      return;
    }
    presentation.consume(event);
    const isTTY = Boolean(process.stdout.isTTY);
    const ui = createCliTheme({ isTTY });
    if (event.type === 'run_started') {
      flushBufferedStepText();
      printedPartialText = false;
    } else if (event.type === 'text_delta') {
      const safe = sanitizeUntrustedOutput(event.payload.text);
      if (safe) {
        if (isTTY) {
          printedPartialText = true;
          process.stdout.write(safe);
        } else {
          bufferedStepText += safe;
        }
      }
    } else if (event.type === 'tool_start') {
      flushBufferedStepText();
      printedPartialText = false;
    } else if (event.type === 'stream_reset') {
      bufferedStepText = '';
      if (printedPartialText) {
        printedPartialText = false;
        if (isTTY) {
          process.stdout.write(`\n${ui.subtle('[流中断，已重置当前未完成片段并准备重试]')}\n`);
        }
      }
    } else if (event.type === 'retry_scheduled') {
      const seconds = Math.max(1, Math.round(event.payload.delayMs / 1_000));
      const notice = `⟳ 模型请求暂时受限，将在 ${seconds}s 后自动重试 (${event.payload.attempt}/${event.payload.maxRetries})…`;
      if (isTTY) {
        process.stdout.write(`\n${ui.warning(notice)}\n`);
      } else {
        process.stderr.write(`${notice}\n`);
      }
    } else if (event.type === 'question_requested' && input.interactive) {
      flushBufferedStepText();
      printedPartialText = false;
      const requestId = event.payload.requestId;
      activeQuestions.get(requestId)?.abort();
      const questionController = new AbortController();
      activeQuestions.set(requestId, questionController);
      void (async () => {
        try {
          const resolution = await input.askStructuredQuestion(
            event.payload,
            questionController.signal,
          );
          if (!questionController.signal.aborted && control) {
            await client.answerQuestion({
              ...control,
              requestId,
              resolution,
            });
          }
        } catch {
          if (!questionController.signal.aborted && control) {
            void client
              .answerQuestion({
                ...control,
                requestId,
                resolution: { status: 'skipped', answers: {} },
              })
              .catch(() => {});
          }
        } finally {
          if (activeQuestions.get(requestId) === questionController) {
            activeQuestions.delete(requestId);
          }
          showIdlePrompt();
        }
      })();
    } else if (event.type === 'question_resolved') {
      const existing = activeQuestions.get(event.payload.requestId);
      if (existing) {
        activeQuestions.delete(event.payload.requestId);
        existing.abort();
      }
    }
    if (event.type === 'run_settled' && event.runId) {
      abortAllQuestions();
      flushBufferedStepText();
      printedPartialText = false;
      outcomes.set(event.runId, event.payload.outcome);
      settle?.();
    }
  };
  const unsubscribe = client.subscribe(consume);
  try {
    const opened = object(
      await client.call(
        options.resume ? 'session/open' : 'session/create',
        options.resume
          ? { workspaceRoot: root, conversationId: options.resume }
          : { workspaceRoot: root },
      ),
    );
    if (typeof opened.sessionId !== 'string') throw new Error('Invalid session response');
    const attached = object(
      await client.call('session/attach', { sessionId: opened.sessionId, mode: 'control' }),
    );
    if (typeof attached.streamEpoch !== 'string' || typeof attached.controlEpoch !== 'string')
      throw new Error('Invalid control response');
    control = {
      sessionId: opened.sessionId,
      streamEpoch: attached.streamEpoch,
      controlEpoch: attached.controlEpoch,
    };
    if (typeof attached.serverInstanceId !== 'string') throw new Error('Invalid host identity');
    presentation = new ConnectedPresentation(
      control.sessionId,
      attached.serverInstanceId,
      control.streamEpoch,
    );
    if (Array.isArray(attached.history)) presentation.restore(attached.history);
    // 与建立展示状态同一同步段内排空，期间不会有新事件插入历史恢复之前。
    for (const event of pendingEvents.splice(0)) consume(event);
    const execute = async (text: string) => {
      startingRun = true;
      printedPartialText = false;
      try {
        const result = object(
          await client.call('run/start', {
            ...control!,
            clientOperationId: randomUUID(),
            input: text,
          }),
        );
        if (typeof result.runId !== 'string') throw new Error('Invalid run response');
        runId = result.runId;
        startingRun = false;
        if (wantCancel) cancel();
        await Promise.race([
          new Promise<void>((resolve) => {
            if (outcomes.has(runId!)) resolve();
            else settle = resolve;
          }),
          client.whenClosed.then(() => {
            throw new Error('Local host connection closed');
          }),
        ]);
        const canonical = object(
          await client.call('session/snapshot', { sessionId: control!.sessionId }),
        );
        if (Array.isArray(canonical.history)) presentation?.restore(canonical.history);
        process.stdout.write('\n');
        const outcome = outcomes.get(runId);
        outcomes.delete(runId);
        if (outcome === 'failed') process.exitCode = 1;
      } finally {
        startingRun = false;
        settle = undefined;
        runId = undefined;
        wantCancel = false;
      }
    };
    if (options.prompt !== undefined) {
      await execute(options.prompt);
      return;
    }
    if (!input.interactive) throw new Error('非 TTY 连接模式需要 --prompt；审批默认拒绝。');
    process.stdout.write(
      '已连接本地宿主。支持 /status、/history、/close、/exit；Ctrl+C 取消运行。\n',
    );
    while (!eof) {
      const rawLine = await input.readChatLine('kpbl> ');
      if (rawLine === null) break;
      const text = rawLine.trim();
      if (!text) continue;
      if (text === '/exit') break;
      if (text === '/close') {
        await client.call('session/close', control);
        process.stdout.write('已关闭当前会话，配额已释放。\n');
        break;
      }
      if (text === '/status') {
        const status = object(
          await client.call('session/snapshot', { sessionId: control.sessionId }),
        );
        const running = typeof status.runId === 'string' ? status.runId : '空闲';
        process.stdout.write(
          `会话: ${control.sessionId}\n运行: ${running}\n已打开会话: ${String(status.openSessions)}/${String(status.maxOpenSessions)}\n`,
        );
        continue;
      }
      if (text === '/history') {
        process.stdout.write(
          `${JSON.stringify(await client.call('session/list', { workspaceRoot: root }))}\n`,
        );
        continue;
      }
      if (text.startsWith('/')) {
        process.stdout.write('连接模式暂不支持此命令，请使用直接 CLI。\n');
        continue;
      }
      await execute(text);
    }
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    abortAllQuestions();
    interrupt();
    unsubscribe();
    input.close();
    // 一次性运行退出即回收句柄；交互模式保留会话供重连，由 /close 显式释放。
    if (options.prompt !== undefined && control) {
      try {
        await client.call('session/close', control);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        process.stderr.write(`关闭会话失败：${sanitizeUntrustedOutput(message)}\n`);
        if (!failed) process.exitCode = 1;
      }
    }
    await client.close();
  }
}
