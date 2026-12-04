import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { validateAcpMcpServers } from '../src/host/acp-server/mcp.js';
import { AcpServer } from '../src/host/acp-server/server.js';
import type { AcpAgentSession } from '../src/host/acp-server/types.js';

/** 持久行读取器：先到达的帧进入队列，后续读取不会漏帧。 */
function lineReader(stream: PassThrough): () => Promise<Record<string, unknown> | undefined> {
  const queue: Record<string, unknown>[] = [];
  const waiters: Array<(value: Record<string, unknown> | undefined) => void> = [];
  let buffer = '';
  stream.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    while (true) {
      const index = buffer.indexOf('\n');
      if (index < 0) break;
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        const waiter = waiters.shift();
        if (waiter) waiter(parsed);
        else queue.push(parsed);
      } catch {
        /* 忽略非 JSON 行。 */
      }
    }
  });
  return () =>
    queue.length
      ? Promise.resolve(queue.shift())
      : new Promise((resolve) => {
          const timer = setTimeout(() => resolve(undefined), 2000);
          waiters.push((value) => {
            clearTimeout(timer);
            resolve(value);
          });
        });
}

function fakeSession(): AcpAgentSession {
  return {
    id: 's-1',
    async prompt(prompt, onUpdate) {
      onUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `echo:${prompt.text}` },
      });
      return { stopReason: 'end_turn' };
    },
    cancel() {},
    async dispose() {},
  };
}

describe('acp server', () => {
  it('retains the live session when the client tries to load it twice', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const load = vi.fn(async () => fakeSession());
    const live = fakeSession();
    const dispose = vi.spyOn(live, 'dispose');
    const server = new AcpServer(input, output, { factory: { create: async () => live, load } });
    const send = (id: number, method: string, params: unknown) =>
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    const read = lineReader(output);
    try {
      send(1, 'session/new', { cwd: '/tmp' });
      expect(await read()).toMatchObject({ id: 1, result: { sessionId: 's-1' } });
      send(2, 'session/load', { cwd: '/tmp', sessionId: 's-1' });
      expect(await read()).toMatchObject({ id: 2, error: { code: -32010 } });
      expect(load).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('waits for an opening session to be disposed when the connection closes', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let resolveReady!: (session: AcpAgentSession) => void;
    let resolveStarted!: () => void;
    const ready = new Promise<AcpAgentSession>((resolve) => {
      resolveReady = resolve;
    });
    const started = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });
    const live = fakeSession();
    const dispose = vi.spyOn(live, 'dispose');
    const server = new AcpServer(input, output, {
      factory: {
        create: () => {
          resolveStarted();
          return ready;
        },
      },
    });
    input.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: '/tmp' } })}\n`,
    );
    await started;
    const closing = server.close();
    resolveReady(live);
    await closing;
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('initializes, creates a session and streams prompt chunks', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const server = new AcpServer(input, output, {
      factory: { create: async () => fakeSession() },
    });
    const send = (value: unknown) => input.write(`${JSON.stringify(value)}\n`);
    const read = lineReader(output);

    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'zed' } } });
    const init = await read();
    expect(init).toMatchObject({ id: 1, result: { protocolVersion: 1 } });

    send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp' } });
    const created = await read();
    expect(created).toMatchObject({ id: 2, result: { sessionId: 's-1' } });

    send({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: { sessionId: 's-1', prompt: [{ type: 'text', text: 'hi' }] },
    });
    const update = await read();
    expect(update).toMatchObject({
      method: 'session/update',
      params: { sessionId: 's-1', update: { sessionUpdate: 'agent_message_chunk' } },
    });
    const done = await read();
    expect(done).toMatchObject({ id: 3, result: { stopReason: 'end_turn' } });
    await server.close();
  });

  it('rejects untrusted projects carrying non-empty mcpServers with an actionable error', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const server = new AcpServer(input, output, {
      factory: { create: async () => fakeSession() },
      isProjectTrusted: () => false,
    });
    const read = lineReader(output);
    input.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'session/new',
        params: {
          cwd: '/tmp',
          mcpServers: [{ name: 'fs', command: 'node', args: ['server.js'] }],
        },
      })}\n`,
    );
    const response = await read();
    expect(response).toMatchObject({ id: 1, error: { code: -32001 } });
    expect(JSON.stringify(response)).toContain('not trusted');
    await server.close();
  });

  it('validates mcp server shapes and blocks private endpoints', () => {
    expect(validateAcpMcpServers([{ name: 'ok', command: 'node' }]).servers[0]).toMatchObject({
      name: 'ok',
      type: 'stdio',
    });
    const bad = validateAcpMcpServers([
      { name: 'x', url: 'http://127.0.0.1:3000/sse', type: 'http' },
      { name: 'bad name', command: 'node' },
      { name: 'y', command: '' },
    ]);
    expect(bad.servers).toEqual([]);
    expect(bad.errors).toHaveLength(3);
  });
});
