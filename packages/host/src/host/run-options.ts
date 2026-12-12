import {
  ModelError,
  type ModelProfile,
  type ModelProvider,
  type PreparedTaskResult,
} from '@kiturone/kapibala';

/**
 * 单轮主任务绑定：一次运行专用的模型档案与 Provider，运行结束即失效。
 * 前置约束：由宿主调用方在会话准入锁内构造；profile 与 provider 必须出自同一份配置，端点一致。
 * 失败边界：Core 在追加消息前按角色绑定的同一口径校验预算与凭据，校验失败直接抛错，不回退到其它模型。
 * 设计取舍：只经内部字段传递，不进入 `ManagedHostSession.run` 的公开选项类型，也不改写会话的角色配置。
 */
export interface TurnModelBinding {
  readonly profile: ModelProfile;
  readonly provider: ModelProvider;
}

/** 运行选项里承载单轮绑定的内部字段名；调用方一律经本模块的读写函数访问，不得手写该键。 */
const TURN_MODEL_BINDING = 'turnModelBinding';

function isTurnModelBinding(value: unknown): value is TurnModelBinding {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as { profile?: { id?: unknown }; provider?: { create?: unknown } };
  return (
    typeof candidate.profile?.id === 'string' && typeof candidate.provider?.create === 'function'
  );
}

/**
 * 从运行选项读取单轮绑定。
 * 前置约束：选项形状由调用方保证；未携带时返回 undefined，走会话原有的角色解析。
 * 失败边界：字段存在但形状不合法，或与接力上下文同时出现时抛 MODEL_INVALID_REQUEST——
 *   接力走预备任务入口，不经主任务运行选项，绑定会被静默丢弃；宁可显式失败，也不静默换成会话默认模型。
 */
export function readTurnModelBinding(options: unknown): TurnModelBinding | undefined {
  if (options === undefined || options === null) return undefined;
  const record = options as {
    turnModelBinding?: unknown;
    handoff?: unknown;
    regenerate?: unknown;
  };
  const raw = record.turnModelBinding;
  if (raw === undefined) return undefined;
  if (record.handoff && !record.regenerate)
    throw new ModelError('单轮模型绑定不能与接力上下文同时使用。', {
      code: 'MODEL_INVALID_REQUEST',
      stage: 'request',
      retryable: false,
    });
  if (!isTurnModelBinding(raw))
    throw new ModelError('单轮模型绑定无效。', {
      code: 'MODEL_INVALID_REQUEST',
      stage: 'request',
      retryable: false,
    });
  return raw;
}

/** 把单轮绑定附加到传给 Core 的运行选项上；没有绑定时原样返回，不产生多余字段。 */
export function withTurnModelBinding<T extends object>(
  options: T,
  binding: TurnModelBinding | undefined,
): T {
  return binding ? { ...options, [TURN_MODEL_BINDING]: binding } : options;
}

/** 接力上下文的原始形状：与 `ManagedHostSession.run` 的公开选项保持同构，这里只声明用到的字段。 */
export interface HandoffRunOptions {
  readonly regenerate?: boolean;
  readonly handoff?: { readonly fromTitle: string; readonly context: string };
}

/**
 * 把跨代理或跨会话的接力上下文装配成任务准备器。
 * 前置约束：仅普通发送参与接力；重试沿用原轮次输入，不再注入接力上下文。
 * 设计取舍：接力正文以受控 `promptSource` 块进入请求，不在用户气泡里平铺历史原文。
 */
export function handoffPrepareFrom(
  options: HandoffRunOptions | undefined,
): (() => Promise<PreparedTaskResult>) | undefined {
  if (!options?.handoff || options.regenerate) return undefined;
  return async (): Promise<PreparedTaskResult> => ({
    content: [
      {
        type: 'text',
        text: options.handoff!.context,
        promptSource: {
          version: 1,
          server: 'kapibala-handoff',
          name: options.handoff!.fromTitle || '历史会话',
        },
      },
    ],
  });
}
