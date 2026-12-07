import { beforeEach, describe, expect, it, vi } from 'vitest';
import { pinnedHttpGet } from '../src/capabilities/net/pinned-http.js';
import { pinnedNodeFetch } from '../src/capabilities/tools/builtin/web-fetch.js';

vi.mock('../src/capabilities/tools/builtin/web-fetch.js', () => ({ pinnedNodeFetch: vi.fn() }));

const mockedFetch = vi.mocked(pinnedNodeFetch);

beforeEach(() => {
  mockedFetch.mockReset();
});

describe('pinned http dns rebinding defense', () => {
  it('resolves once and connects to the vetted address instead of re-resolving at request time', async () => {
    const lookup = vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]);
    mockedFetch.mockResolvedValue(new Response('payload', { status: 200 }));
    const result = await pinnedHttpGet('https://skills.example/archive.tar.gz', { lookup });

    expect(result.status).toBe(200);
    expect(result.body.toString()).toBe('payload');
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    const [target, pinnedIp] = mockedFetch.mock.calls[0]!;
    expect(target.toString()).toBe('https://skills.example/archive.tar.gz');
    expect(pinnedIp).toBe('93.184.216.34');
  });

  it('rejects a host that resolves to a private address before opening any connection', async () => {
    const lookup = vi.fn(async () => [{ address: '10.0.0.5', family: 4 }]);
    await expect(pinnedHttpGet('https://rebind.example/x', { lookup })).rejects.toMatchObject({
      code: 'PINNED_HTTP_BLOCKED',
    });
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it('rejects the whole host when any resolved record is restricted', async () => {
    const lookup = vi.fn(async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '127.0.0.1', family: 4 },
    ]);
    await expect(pinnedHttpGet('https://mixed.example/x', { lookup })).rejects.toMatchObject({
      code: 'PINNED_HTTP_BLOCKED',
    });
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it('re-resolves and re-validates every redirect hop before pinning the next connection', async () => {
    const lookup = vi.fn(async (hostname: string) =>
      hostname === 'first.example'
        ? [{ address: '93.184.216.34', family: 4 }]
        : [{ address: '169.254.169.254', family: 4 }],
    );
    mockedFetch.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: 'https://second.example/y' } }),
    );
    await expect(pinnedHttpGet('https://first.example/x', { lookup })).rejects.toMatchObject({
      code: 'PINNED_HTTP_BLOCKED',
    });
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(mockedFetch).toHaveBeenCalledTimes(1);
  });
});
