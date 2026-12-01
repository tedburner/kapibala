import { describe, expect, it } from 'vitest';
import { htmlToMarkdown, htmlToPlainText } from '../src/capabilities/net/html-markdown.js';
import {
  checkIpRestricted,
  isBlockedPublicHostname,
  resolveAndValidateHostIps,
  validatePublicHttpUrl,
} from '../src/capabilities/net/ip-security.js';
import { PermissionPolicy } from '../src/capabilities/security/permissions.js';
import {
  MAX_WEB_FETCH_BYTES,
  createWebFetchTool,
  webFetchTool,
} from '../src/capabilities/tools/builtin/web-fetch.js';
import { type LogEvent, StructuredLogger } from '../src/extensibility/logging/index.js';

describe('M3.2 IP & DNS SSRF security in Core (strict public mode vs loopback mode)', () => {
  it('blocks RFC1918, CGNAT, metadata, loopback, TEST-NET, benchmarking, multicast, reserved IPv4 and IPv6/mapped/NAT64/doc ranges', () => {
    const blockedPublicIps = [
      '127.0.0.1',
      '127.255.255.254',
      '10.0.0.1',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.1.1',
      '100.64.0.1',
      '100.127.255.254',
      '169.254.169.254',
      '0.0.0.0',
      '192.0.0.1',
      '192.0.2.1',
      '198.18.0.1',
      '198.19.255.254',
      '198.51.100.1',
      '203.0.113.1',
      '224.0.0.1',
      '240.0.0.1',
      '255.255.255.255',
      '::',
      '::1',
      'fc00::1',
      'fd00::1234',
      'fe80::1',
      'ff02::1',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '::ffff:10.0.0.1',
      '64:ff9b::127.0.0.1',
      '64:ff9b::8.8.8.8',
      '2001:db8::1',
      // I7: IPv4-translated SIIT (RFC 2765), 6to4 (RFC 3056), Teredo (RFC 4380), deprecated site-local (RFC 3879)
      '::ffff:0:127.0.0.1',
      '::ffff:0:93.184.216.34',
      '2002:7f00:0001::1',
      '2002:c0a8:0101::1',
      '2001:0000::1',
      '2001:0:4136:e378:8000:63bf:3fff:fdd2',
      'fec0::1',
      'feff::1',
    ];
    for (const ip of blockedPublicIps) {
      expect(checkIpRestricted(ip).restricted, `expected ${ip} to be restricted`).toBe(true);
    }

    // Genuine public IPs remain allowed
    expect(checkIpRestricted('93.184.216.34').restricted).toBe(false);
    expect(checkIpRestricted('2606:4700:4700::1111').restricted).toBe(false);
    expect(checkIpRestricted('::ffff:93.184.216.34').restricted).toBe(false);
  });

  it('blocks localhost, *.localhost, and *.local hostnames in strict public mode', async () => {
    expect(isBlockedPublicHostname('localhost')).toBe(true);
    expect(isBlockedPublicHostname('api.localhost')).toBe(true);
    expect(isBlockedPublicHostname('printer.local')).toBe(true);
    expect(isBlockedPublicHostname('printer.local.')).toBe(true);
    expect(isBlockedPublicHostname('react.dev')).toBe(false);

    expect(validatePublicHttpUrl('http://localhost:3000/test').valid).toBe(false);
    expect(validatePublicHttpUrl('https://sub.localhost/test').valid).toBe(false);
    expect(validatePublicHttpUrl('https://nas.local/api').valid).toBe(false);
    expect(validatePublicHttpUrl('ftp://example.com/file').valid).toBe(false);
    expect(validatePublicHttpUrl('https://user:secret@example.com/path').valid).toBe(false);
    expect(validatePublicHttpUrl('http://example.com/docs').valid).toBe(true);
    expect(validatePublicHttpUrl('https://example.com/docs').valid).toBe(true);

    await expect(resolveAndValidateHostIps('localhost', false)).rejects.toThrow(
      /blocked|loopback/i,
    );
  });
});

describe('M3.2 zero-dep HTML -> Markdown / Text state machine', () => {
  it('strips script/style/svg/noscript/comments and converts headings, lists, code, links, blockquotes, tables, and entities', () => {
    const html = `
      <!doctype html>
      <html>
        <head>
          <title>Ignored</title>
          <style>body { color: red; }</style>
          <script>window.evil = "steal()";</script>
        </head>
        <body>
          <!-- hidden comment -->
          <h1>Kapibala &amp; Friends</h1>
          <p>Read the <a href="https://example.com/guide">official guide</a> &lt;now&gt;.</p>
          <blockquote>Important&#160;note &quot;here&quot;</blockquote>
          <ul>
            <li>First item</li>
            <li>Second item</li>
          </ul>
          <pre><code>const x = 1 &lt; 2;\nconsole.log(x);</code></pre>
          <table>
            <tr><th>Name</th><th>Role</th></tr>
            <tr><td>Kpbl</td><td>Agent</td></tr>
          </table>
          <svg><text>vector noise</text></svg>
          <noscript>enable js</noscript>
        </body>
      </html>
    `;

    const md = htmlToMarkdown(html);
    expect(md).not.toContain('window.evil');
    expect(md).not.toContain('color: red');
    expect(md).not.toContain('hidden comment');
    expect(md).not.toContain('vector noise');
    expect(md).not.toContain('enable js');
    expect(md).toContain('# Kapibala & Friends');
    expect(md).toContain('[official guide](https://example.com/guide) <now>.');
    expect(md).toContain('> Important note "here"');
    expect(md).toContain('- First item');
    expect(md).toContain('- Second item');
    expect(md).toContain('```\nconst x = 1 < 2;\nconsole.log(x);\n```');
    expect(md).toContain('| Name | Role |');
    expect(md).toContain('| Kpbl | Agent |');

    const txt = htmlToPlainText(html);
    expect(txt).toContain('Kapibala & Friends');
    expect(txt).not.toContain('window.evil');
  });

  it('M7: handles omitted table closing tags, nested ignored tags, and quoted > inside attributes', () => {
    const html = `
      <a title="a > b" href="https://example.com/docs">Guide</a>
      <svg><svg><text>deep svg</text></svg><text>outer svg</text></svg>
      <template><template>hidden inner</template>hidden outer</template>
      <table>
        <tr><th>Name<th>Role
        <tr><td>Kpbl<td>Agent
      </table>
      <p>Tail</p>
    `;
    const md = htmlToMarkdown(html);
    expect(md).toContain('[Guide](https://example.com/docs)');
    expect(md).not.toContain('a > b');
    expect(md).not.toContain('deep svg');
    expect(md).not.toContain('outer svg');
    expect(md).not.toContain('hidden inner');
    expect(md).not.toContain('hidden outer');
    expect(md).toContain('| Name | Role |');
    expect(md).toContain('| Kpbl | Agent |');
    expect(md).toContain('Tail');
  });
});

describe('M3.2 web_fetch tool execution, SSRF audit, redirects, limits & permissions', () => {
  function createAuditCollector() {
    const audits: LogEvent[] = [];
    const operations: LogEvent[] = [];
    const logger = new StructuredLogger({
      operationSink: {
        async write(ev) {
          operations.push(ev);
        },
      },
      auditSink: {
        async write(ev) {
          audits.push(ev);
        },
      },
    });
    return { logger, audits, operations };
  }

  it('evaluates web_fetch as network risk (ask in Plan/Approval/Auto, allow in FullAccess, respects deny rules)', () => {
    const policy = new PermissionPolicy();
    const caps = webFetchTool.metadata?.permissions ?? [];
    expect(caps).toEqual(['net:outbound']);
    expect(webFetchTool.metadata?.readOnlyHint).toBe(true);

    for (const mode of ['Plan', 'Approval', 'Auto'] as const) {
      expect(
        policy.decide({ mode, toolName: 'web_fetch', capabilities: caps }).decision,
        mode,
      ).toBe('ask');
    }
    expect(
      policy.decide({ mode: 'FullAccess', toolName: 'web_fetch', capabilities: caps }).decision,
    ).toBe('allow');
    expect(
      policy.decide({
        mode: 'FullAccess',
        toolName: 'web_fetch',
        capabilities: caps,
        rules: [{ action: 'deny', tool: 'web_fetch' }],
      }).decision,
    ).toBe('deny');
  });

  it('blocks SSRF targets on initial lookup and emits core.net audit event without leaking query secrets', async () => {
    const { logger, audits } = createAuditCollector();
    let fetchCalled = false;
    const tool = createWebFetchTool({
      lookup: async () => [{ address: '169.254.169.254', family: 4 }],
      fetchImpl: async () => {
        fetchCalled = true;
        return new Response('nope');
      },
    });

    await expect(
      tool.execute(
        { url: 'https://metadata.evil.example/latest?token=sk-supersecret123456' },
        {
          rootDir: '/workspace',
          sessionId: 'sess-ssrf',
          eventLogger: logger,
        },
      ),
    ).rejects.toThrow(/blocked|SSRF|restricted/i);

    expect(fetchCalled).toBe(false);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.channel).toBe('audit');
    expect(audits[0]?.domain).toBe('core.net');
    expect(audits[0]?.event).toBe('net.ssrf_blocked');
    expect(audits[0]?.fields.redirectCount).toBe(0);
    expect(typeof audits[0]?.fields.hostDigest).toBe('string');
    expect(JSON.stringify(audits[0])).not.toContain('sk-supersecret123456');
  });

  it('re-validates every redirect hop and blocks public -> 302 -> 127.0.0.1 with audit event', async () => {
    const { logger, audits } = createAuditCollector();
    const visited: string[] = [];
    const tool = createWebFetchTool({
      lookup: async (hostname) => {
        if (hostname === 'docs.example.com') {
          return [{ address: '93.184.216.34', family: 4 }];
        }
        return [{ address: '127.0.0.1', family: 4 }];
      },
      fetchImpl: async (url) => {
        visited.push(String(url));
        return new Response(null, {
          status: 302,
          headers: { Location: 'http://127.0.0.1:8080/admin' },
        });
      },
    });

    await expect(
      tool.execute(
        { url: 'https://docs.example.com/start' },
        {
          rootDir: '/workspace',
          sessionId: 'sess-redirect',
          eventLogger: logger,
        },
      ),
    ).rejects.toThrow(/blocked|loopback|SSRF/i);

    expect(visited).toEqual(['https://docs.example.com/start']);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.event).toBe('net.ssrf_blocked');
    expect(audits[0]?.fields.redirectCount).toBe(1);
  });

  it('enforces 5 MiB streaming body cap, rejects binary Content-Type, and redacts secrets in Markdown output', async () => {
    const tool = createWebFetchTool({
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.endsWith('/binary.png')) {
          return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
            status: 200,
            headers: { 'content-type': 'image/png' },
          });
        }
        if (u.endsWith('/huge')) {
          const chunk = new Uint8Array(1024 * 1024).fill(65); // 1 MiB
          let sent = 0;
          const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
              if (sent >= 6) {
                controller.close();
                return;
              }
              sent += 1;
              controller.enqueue(chunk);
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { 'content-type': 'text/plain; charset=utf-8' },
          });
        }
        const syntheticSecret = ['sk', 'x'.repeat(32)].join('-');
        return new Response(`<h1>Hello</h1><p>Leaked token: ${syntheticSecret}</p>`, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      },
    });

    await expect(
      tool.execute({ url: 'https://docs.example.com/binary.png' }, { rootDir: '/workspace' }),
    ).rejects.toThrow(/Content-Type|binary/i);

    await expect(
      tool.execute({ url: 'https://docs.example.com/huge' }, { rootDir: '/workspace' }),
    ).rejects.toThrow(new RegExp(`${MAX_WEB_FETCH_BYTES}|5 MiB|exceeds`, 'i'));

    const okMarkdown = await tool.execute(
      { url: 'https://docs.example.com/page', format: 'markdown' },
      { rootDir: '/workspace' },
    );
    expect(okMarkdown).toContain('# Hello');
    expect(okMarkdown).not.toContain(['sk', 'x'.repeat(32)].join('-'));
    expect(okMarkdown).toContain('[REDACTED]');
  });

  it('C3: aborts cleanly when server sends headers immediately and stalls mid-body', async () => {
    let streamCancelled = false;
    const tool = createWebFetchTool({
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: async () => {
        const stalledStream = new ReadableStream<Uint8Array>({
          start() {
            // 故意发送完响应头后永不推送任何数据块也永不关闭
          },
          cancel() {
            streamCancelled = true;
          },
        });
        return new Response(stalledStream, {
          status: 200,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        });
      },
    });

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 80);
    const started = Date.now();
    try {
      await expect(
        tool.execute(
          { url: 'https://docs.example.com/stall', timeout_seconds: 5 },
          { rootDir: '/workspace', signal: ac.signal },
        ),
      ).rejects.toMatchObject({ name: 'AbortError' });
    } finally {
      clearTimeout(timer);
    }
    expect(Date.now() - started).toBeLessThan(2000);
    expect(streamCancelled).toBe(true);
  });

  it('M1: rejects HTTPS->HTTP downgrade, stops on cross-origin redirect without auto-following, and follows same-origin redirects', async () => {
    const visited: string[] = [];
    const tool = createWebFetchTool({
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: async (url) => {
        const u = String(url);
        visited.push(u);
        if (u === 'https://docs.example.com/downgrade') {
          return new Response(null, {
            status: 302,
            headers: { Location: 'http://docs.example.com/plain' },
          });
        }
        if (u === 'https://docs.example.com/cross') {
          return new Response(null, {
            status: 301,
            headers: { Location: 'https://other.example.org/landing' },
          });
        }
        if (u === 'https://docs.example.com/old') {
          return new Response(null, {
            status: 302,
            headers: { Location: '/new' },
          });
        }
        return new Response('<h1>Same Origin Target</h1>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      },
    });

    await expect(
      tool.execute({ url: 'https://docs.example.com/downgrade' }, { rootDir: '/workspace' }),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });

    visited.length = 0;
    const crossNotice = await tool.execute(
      { url: 'https://docs.example.com/cross' },
      { rootDir: '/workspace' },
    );
    expect(visited).toEqual(['https://docs.example.com/cross']);
    expect(crossNotice).toContain('https://other.example.org/landing');
    expect(crossNotice).toMatch(/different origin|cross-origin/i);

    visited.length = 0;
    const sameOriginBody = await tool.execute(
      { url: 'https://docs.example.com/old' },
      { rootDir: '/workspace' },
    );
    expect(visited).toEqual(['https://docs.example.com/old', 'https://docs.example.com/new']);
    expect(sameOriginBody).toContain('# Same Origin Target');
  });
});
