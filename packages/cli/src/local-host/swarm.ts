import { createHash } from 'node:crypto';
import { swarmPlan } from '@kiturone/kapibala';
import type { SwarmRecord, SwarmService } from '@kiturone/kapibala-host/internal';
import type { JsonValue, WireRequest } from '@kiturone/kapibala-host/protocol';
import type { RegisteredSession } from './registry.js';

type Request = Extract<WireRequest, { method: `swarm/${string}` }>;
type Result = ReturnType<typeof view>;
const receipts = new WeakMap<SwarmService, Map<string, { key: string; result: Result }>>();
/** 只在请求已通过严格线协议校验后使用。 */
export function isSwarmRequest(request: WireRequest): request is Request {
  return request.method.startsWith('swarm/');
}
/** 只读观察方法仅需订阅会话，不抢占控制租约，断连不会取消运行中的蜂群任务。 */
export function isSwarmRead(request: Request): boolean {
  return ['swarm/get', 'swarm/watch', 'swarm/posts', 'swarm/list', 'swarm/artifacts'].includes(
    request.method,
  );
}
function view(run: SwarmRecord | undefined, redact: (v: string) => string) {
  return {
    runId: run?.id ?? '',
    revision: run?.revision ?? 0,
    lastSeq: run?.state.posts.length ?? 0,
    status: run?.state.reason === 'AWAITING_APPROVAL' ? 'preview' : (run?.state.status ?? 'empty'),
    reason: run?.state.reason ?? '',
    goal: redact(run?.state.plan.goal ?? ''),
    tokens: run?.tokens ?? 0,
    tasks:
      run?.state.tasks.map(({ id, member, phase, generation, dependsOn, brief }) => ({
        id,
        member,
        phase,
        generation,
        dependsOn,
        brief: redact(brief).slice(0, 2000),
      })) ?? [],
  };
}

/** 长轮询先监听再读当前游标。每次返回完整快照，缺序或重连时无需重放任何副作用。 */
function watch(service: SwarmService, revision: number) {
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      off();
      resolve();
    };
    const timer = setTimeout(finish, 4000);
    timer.unref();
    const off = service.subscribe(finish);
    if ((service.snapshot()?.revision ?? 0) !== revision) finish();
  });
}

/** 只在控制权及项目可信性有效时读取。等待结束后再次解析控制代际与会话分支。 */
export async function swarmRequest(
  request: Request,
  resolve: () => RegisteredSession,
): Promise<JsonValue> {
  const entry = resolve();
  const service = entry.resources.swarm?.();
  if (!service) throw new Error('PROTOCOL_MISMATCH');
  const params = request.params;
  const redact = (s: string) => (entry.resources.redact?.(s) ?? s).slice(0, 16000);
  if (request.method === 'swarm/watch') {
    await watch(service, request.params.revision);
    if (resolve().resources.swarm?.() !== service) throw new Error('STALE_CONTROL');
  }
  const current = service.snapshot();
  if (request.method === 'swarm/get' || request.method === 'swarm/watch')
    return view(current, redact);
  if (request.method === 'swarm/list') {
    return {
      items: service.history
        .list(request.params.offset)
        .map((r) => ({ runId: r.id, goal: redact(r.state.plan.goal), status: r.state.status })),
    };
  }
  if (request.method === 'swarm/posts' || request.method === 'swarm/artifacts') {
    const { runId } = request.params;
    const run = current?.id === runId ? current : service.history.read(runId);
    if (!run) throw new Error('RUN_NOT_FOUND');
    if (request.method === 'swarm/artifacts')
      return {
        items: (run.artifacts ?? []).slice(0, 128).map(({ member, generation, digest }) => ({
          member,
          generation,
          digest,
        })),
      };
    const { after, limit } = request.params;
    const items = [];
    let size = 0;
    for (const post of run.state.posts.slice(after, after + limit)) {
      const item = { ...post, text: redact(post.text) };
      size += Buffer.byteLength(JSON.stringify(item));
      if (size > 750000) break;
      items.push(item);
    }
    return { items, more: after + items.length < run.state.posts.length };
  }
  if (!('operationId' in params)) throw new Error('INVALID_REQUEST');
  const { sessionId, streamEpoch, controlEpoch, operationId, ...body } = params;
  const key = createHash('sha256')
    .update(JSON.stringify([request.method, Object.entries(body).sort()]))
    .digest('hex');
  const cache = receipts.get(service) ?? new Map();
  const previous = cache.get(operationId);
  if (previous) {
    if (previous.key !== key) throw new Error('INVALID_REQUEST');
    return previous.result;
  }
  if (params.revision !== (current?.revision ?? 0)) throw new Error('STALE_CONTROL');
  if (request.method !== 'swarm/cancel' && (entry.active || entry.resources.isBusy?.()))
    throw new Error('SESSION_BUSY');
  if (request.method === 'swarm/plan') {
    const { template, goal } = request.params;
    service.plan(swarmPlan(goal, template), undefined, undefined, {
      expected: current?.id ?? null,
      tokens: 0,
    });
  } else {
    const id = request.params.runId;
    if (!current || current.id !== id) throw new Error('RUN_NOT_FOUND');
    if (
      ['swarm/start', 'swarm/resume', 'swarm/retry', 'swarm/post'].includes(request.method) &&
      !entry.resources.canRunSwarm?.()
    )
      throw new Error('INVALID_REQUEST');
    switch (request.method) {
      case 'swarm/start':
        service.start(id);
        break;
      case 'swarm/post':
        service.post(id, request.params.member, request.params.text);
        break;
      case 'swarm/retry':
        service.control(id, 'retry', request.params.member);
        break;
      case 'swarm/pause':
        service.control(id, 'pause');
        break;
      case 'swarm/resume':
        service.control(id, 'resume');
        break;
      case 'swarm/cancel':
        service.control(id, 'stop');
        break;
    }
  }
  const result = view(service.snapshot(), redact);
  if (cache.size >= 128) cache.delete(cache.keys().next().value);
  cache.set(operationId, { key, result });
  receipts.set(service, cache);
  return result;
}
