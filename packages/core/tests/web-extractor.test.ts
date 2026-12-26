import { describe, expect, it } from 'vitest';
import { extractWebContent, redactFetchedContent } from '../src/capabilities/net/web-extractor.js';
import { createWebFetchTool } from '../src/capabilities/tools/builtin/web-fetch.js';

interface OfflineWebFixture {
  readonly name: string;
  readonly url: string;
  readonly html: string;
  readonly mustInclude: readonly string[];
  readonly mustExclude: readonly string[];
}

const OFFLINE_WEB_FIXTURES: readonly OfflineWebFixture[] = [
  {
    name: 'technical blog article with nav noise, relative links, code block and metadata',
    url: 'https://blog.example.org/posts/batched-writes',
    html: `<!doctype html>
<html lang="en">
  <head>
    <title>Why We Batched Our Writes</title>
    <meta name="author" content="Lin Chen" />
    <meta property="og:site_name" content="Engineering Notes" />
    <meta property="article:published_time" content="2026-05-04T08:00:00Z" />
  </head>
  <body>
    <header>
      <nav aria-label="Primary">
        <a href="/home">Home</a>
        <a href="/pricing">Pricing</a>
        <a href="/careers">Careers</a>
        <a href="/login">Sign In</a>
      </nav>
    </header>
    <main>
      <article>
        <h1>Why We Batched Our Writes</h1>
        <p>By Lin Chen · May 4, 2026</p>
        <p>Every synchronous write call used to flush the journal independently, which created severe tail latency under bursty workloads. After grouping pending frames into 16 ms windows, p99 latency dropped from 140 ms to 18 ms without sacrificing durability guarantees.</p>
        <p>Read the <a href="/docs/storage-engine">storage engine design</a> for the full recovery protocol and checkpoint format.</p>
        <pre><code class="language-ts">export function flushBatch(items: readonly string[]): number {
  return items.length;
}</code></pre>
        <table>
          <thead><tr><th>Mode</th><th>p99 Latency</th></tr></thead>
          <tbody>
            <tr><td>Single Flush</td><td>140 ms</td></tr>
            <tr><td>Batched 16 ms</td><td>18 ms</td></tr>
          </tbody>
        </table>
      </article>
      <aside>
        <h2>Related Articles</h2>
        <a href="/posts/unrelated-promo">Subscribe to our weekly newsletter now</a>
      </aside>
    </main>
    <footer>Copyright 2026 Example Corp. Cookie preferences.</footer>
  </body>
</html>`,
    mustInclude: [
      'title: "Why We Batched Our Writes"',
      'source: "https://blog.example.org/posts/batched-writes"',
      'https://blog.example.org/docs/storage-engine',
      'p99 latency dropped from 140 ms to 18 ms',
      'flushBatch',
      'Batched 16 ms',
    ],
    mustExclude: ['Subscribe to our weekly newsletter now', 'Cookie preferences'],
  },
  {
    name: 'technical documentation page with sidebar navigation and API reference',
    url: 'https://docs.example.org/reference/sandboxing',
    html: `<!doctype html>
<html lang="en">
  <head>
    <title>Sandbox Policy Reference</title>
    <meta name="description" content="Configure filesystem and network sandboxing rules." />
  </head>
  <body>
    <nav class="sidebar">
      <a href="/getting-started">Getting Started</a>
      <a href="/changelog">Changelog</a>
      <a href="/community">Community Forum</a>
    </nav>
    <main>
      <article>
        <h1>Sandbox Policy Reference</h1>
        <p>Sandbox policies restrict filesystem writes and outbound network access for every tool execution. Policies are evaluated before child processes spawn so denied actions never touch host resources.</p>
        <h2>Configuration Fields</h2>
        <ul>
          <li><code>readOnlyRoots</code>: Directories permitted for read-only inspection.</li>
          <li><code>writableRoots</code>: Explicit workspace directories permitted for edits.</li>
        </ul>
        <p>See <a href="../guides/permissions">permission rules</a> for glob matching precedence.</p>
      </article>
    </main>
    <footer>Edit this page on GitHub · Privacy Policy</footer>
  </body>
</html>`,
    mustInclude: [
      'Sandbox Policy Reference',
      'readOnlyRoots',
      'writableRoots',
      'https://docs.example.org/guides/permissions',
    ],
    mustExclude: ['Community Forum', 'Privacy Policy'],
  },
  {
    name: 'repository README style page with toolbar chrome and markdown body',
    url: 'https://git.example.org/acme/kapibala',
    html: `<!doctype html>
<html lang="en">
  <head>
    <title>acme/kapibala: Production Agent Harness</title>
  </head>
  <body>
    <header>
      <nav>
        <a href="/explore">Explore</a>
        <a href="/marketplace">Marketplace</a>
      </nav>
    </header>
    <main>
      <article class="markdown-body">
        <h1>Kapibala Agent Harness</h1>
        <p>Kapibala provides a headless TypeScript core runtime, session persistence, and deterministic security gates for coding agents across CLI and desktop hosts.</p>
        <h2>Quick Start</h2>
        <pre><code class="language-bash">pnpm install
pnpm verify</code></pre>
        <p>Review the <a href="/acme/kapibala/blob/main/docs/testing.md">testing guide</a> before submitting pull requests.</p>
      </article>
    </main>
  </body>
</html>`,
    mustInclude: [
      'Kapibala Agent Harness',
      'pnpm verify',
      'https://git.example.org/acme/kapibala/blob/main/docs/testing.md',
    ],
    mustExclude: ['Marketplace'],
  },
  {
    name: 'product pricing page with aria-hidden responsive duplicates and structured table',
    url: 'https://product.example.org/pricing',
    html: `<!doctype html>
<html lang="en">
  <head>
    <title>Cloud Plans and Pricing</title>
  </head>
  <body>
    <header><nav><a href="/login">Log in</a><a href="/signup">Start free</a></nav></header>
    <main>
      <article>
        <h1>Cloud Plans and Pricing</h1>
        <p>Choose a workspace tier that matches your engineering team size, audit retention policy, and concurrency needs. Every plan includes encrypted session sync and role-based access control.</p>
        <div hidden>Hidden mobile banner duplicate pricing label</div>
        <button type="button">Toggle billing cycle</button>
        <table>
          <thead>
            <tr><th>Plan</th><th>Monthly Price</th><th>Audit Retention</th></tr>
          </thead>
          <tbody>
            <tr aria-hidden="true"><td>Team</td><td></td><td></td></tr>
            <tr><td>Team</td><td>$29</td><td>90 days</td></tr>
            <tr><td>Enterprise</td><td>$99</td><td>365 days</td></tr>
          </tbody>
        </table>
      </article>
    </main>
  </body>
</html>`,
    mustInclude: ['Cloud Plans and Pricing', 'Team', '$29', 'Enterprise', '365 days'],
    mustExclude: ['Hidden mobile banner duplicate pricing label', 'Toggle billing cycle'],
  },
];

describe('webxtract offline fixture regression & fallback boundary', () => {
  it.each(OFFLINE_WEB_FIXTURES)(
    'extracts clean main content for fixture: $name',
    async ({ url, html, mustInclude, mustExclude }) => {
      const result = await extractWebContent(html, {
        format: 'markdown',
        url,
      });

      expect(result.engine).toBe('webxtract');
      for (const expected of mustInclude) {
        expect(result.content).toContain(expected);
      }
      for (const noise of mustExclude) {
        expect(result.content).not.toContain(noise);
      }
    },
  );

  it('extracts plain text without YAML frontmatter when format is "text"', async () => {
    const fixture = OFFLINE_WEB_FIXTURES[0]!;
    const result = await extractWebContent(fixture.html, {
      format: 'text',
      url: fixture.url,
    });

    expect(result.engine).toBe('webxtract');
    expect(result.content.startsWith('---')).toBe(false);
    expect(result.content).toContain('p99 latency dropped from 140 ms to 18 ms');
    expect(result.content).not.toContain('Subscribe to our weekly newsletter now');
  });

  it('uses deterministic full-page state machine when mode is "full"', async () => {
    const fixture = OFFLINE_WEB_FIXTURES[0]!;
    const result = await extractWebContent(fixture.html, {
      format: 'markdown',
      url: fixture.url,
      mode: 'full',
    });

    expect(result.engine).toBe('fallback');
    expect(result.fallbackReason).toBe('full_mode');
    expect(result.content).toContain('Why We Batched Our Writes');
    expect(result.content).toContain('Subscribe to our weekly newsletter now');
  });

  it('falls back cleanly when webxtract throws an error', async () => {
    const result = await extractWebContent('<h1>Fallback Title</h1><p>Visible content body.</p>', {
      format: 'markdown',
      url: 'https://example.org/broken',
      extractorImpl: async () => {
        throw new Error('simulated extractor crash');
      },
    });

    expect(result.engine).toBe('fallback');
    expect(result.fallbackReason).toBe('extractor_error');
    expect(result.content).toContain('# Fallback Title');
    expect(result.content).toContain('Visible content body.');
  });

  it('falls back when webxtract returns only YAML frontmatter with an empty body', async () => {
    const result = await extractWebContent(
      '<html><body><h1>Directory Index</h1><p>Alpha Beta Gamma</p></body></html>',
      {
        format: 'markdown',
        url: 'https://example.org/index',
        extractorImpl: async () => ({
          isArticle: false,
          title: 'Directory Index',
          markdown: '---\ntitle: "Directory Index"\nsource: "https://example.org/index"\n---\n',
        }),
      },
    );

    expect(result.engine).toBe('fallback');
    expect(result.fallbackReason).toBe('empty_content');
    expect(result.content).toContain('# Directory Index');
    expect(result.content).toContain('Alpha Beta Gamma');
  });

  it('falls back when webxtract over-prunes a short non-article fragment', async () => {
    const html =
      '<ul><li><a href="/a">Service Alpha Health OK</a></li><li><a href="/b">Service Beta Health OK</a></li></ul>';
    const result = await extractWebContent(html, {
      format: 'markdown',
      url: 'https://status.example.org/',
      extractorImpl: async () => ({
        isArticle: false,
        title: 'Status',
        markdown: 'Status',
      }),
    });

    expect(result.engine).toBe('fallback');
    expect(result.fallbackReason).toBe('empty_content');
    expect(result.content).toContain('Service Alpha Health OK');
    expect(result.content).toContain('Service Beta Health OK');
  });

  it('integrates with web_fetch tool (auto extraction, full mode, secret redaction, and input validation)', async () => {
    const fixture = OFFLINE_WEB_FIXTURES[0]!;
    const htmlWithToken = fixture.html.replace(
      'Batched 16 ms',
      'Batched 16 ms (leaked ghp_abcdefghijklmnopqrstuvwxyz1234)',
    );
    const tool = createWebFetchTool({
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: async () =>
        new Response(htmlWithToken, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
    });

    expect(
      tool.validateInput?.({
        url: fixture.url,
        extract_mode: 'invalid' as 'auto',
      }),
    ).toEqual({
      valid: false,
      message: 'extract_mode must be "auto" or "full"',
    });

    const autoOutput = await tool.execute(
      { url: fixture.url, format: 'markdown' },
      { rootDir: '/workspace', sessionId: 'sess-extract' },
    );
    expect(autoOutput).toContain('title: "Why We Batched Our Writes"');
    expect(autoOutput).toContain('https://blog.example.org/docs/storage-engine');
    expect(autoOutput).toContain('[REDACTED]');
    expect(autoOutput).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz1234');
    expect(autoOutput).not.toContain('Subscribe to our weekly newsletter now');

    const fullOutput = await tool.execute(
      { url: fixture.url, format: 'markdown', extract_mode: 'full' },
      { rootDir: '/workspace', sessionId: 'sess-extract' },
    );
    expect(fullOutput).toContain('Subscribe to our weekly newsletter now');
  });

  it('redacts Bearer tokens containing underscores after webxtract markdown escaping', async () => {
    const html = [
      '<html><head><title>Auth</title></head><body><article>',
      '<h1>Auth Troubleshooting</h1>',
      '<p>Short prefix: Authorization: Bearer tok_abc_1234567890 in the request log.</p>',
      '<p>Long prefix: Authorization: Bearer abcdefgh_secret_999999 should never leak.</p>',
      '<p>Additional paragraph text so webxtract recognizes this page as a complete article body without falling back.</p>',
      '</article></body></html>',
    ].join('');
    const result = await extractWebContent(html, {
      format: 'markdown',
      url: 'https://docs.example.org/auth',
    });
    expect(result.engine).toBe('webxtract');
    const redacted = redactFetchedContent(result.content);
    expect(redacted).not.toContain('tok_abc_1234567890');
    expect(redacted).not.toContain('tok\\_abc');
    expect(redacted).not.toContain('secret_999999');
    expect(redacted).not.toContain('secret\\_999999');
    expect(redacted).toContain('[REDACTED]');
  });
});
