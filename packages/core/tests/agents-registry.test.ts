import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentRegistry, type AgentRoot } from '../src/capabilities/agents/index.js';

describe('AgentRegistry four-layer discovery', () => {
  let root: string;
  let project: string;
  let home: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-agents-'));
    project = path.join(root, 'project');
    home = path.join(root, 'home');
    fs.mkdirSync(project, { recursive: true });
    fs.mkdirSync(home, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function writeAgent(dir: string, name: string, extra = '', body = 'You are the reviewer.') {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, `${name}.md`),
      `---\nname: ${name}\ndescription: ${name} agent\nmode: subagent\nrole: explore\n${extra}---\n${body}\n`,
      'utf8',
    );
  }

  function roots(trusted = true): AgentRoot[] {
    return [
      {
        path: path.join(project, '.kapibala', 'agents'),
        scope: 'project',
        kind: 'native',
        trusted,
        boundary: project,
      },
      {
        path: path.join(project, '.agents', 'agents'),
        scope: 'project',
        kind: 'agents',
        trusted,
        boundary: project,
      },
      {
        path: path.join(home, '.kapibala', 'agents'),
        scope: 'global',
        kind: 'native',
        trusted: true,
      },
      {
        path: path.join(home, '.agents', 'agents'),
        scope: 'global',
        kind: 'agents',
        trusted: true,
      },
    ];
  }

  it('same-name agent resolves by four-layer priority and loads verified body', async () => {
    writeAgent(path.join(home, '.agents', 'agents'), 'reviewer', 'model: inherit\n');
    writeAgent(path.join(home, '.kapibala', 'agents'), 'reviewer');
    writeAgent(path.join(project, '.agents', 'agents'), 'reviewer');
    writeAgent(
      path.join(project, '.kapibala', 'agents'),
      'reviewer',
      'tools: [read_file, grep]\ndisallowedTools: [write_file]\nmaxSteps: 12\n',
    );
    const registry = new AgentRegistry(roots());
    await registry.refresh();

    const agent = registry.get('reviewer');
    expect(agent?.scope).toBe('project');
    expect(agent?.priority).toBe(0);
    expect(agent?.tools).toEqual(['read_file', 'grep']);
    expect(agent?.disallowedTools).toEqual(['write_file']);
    expect(agent?.maxSteps).toBe(12);
    expect(agent?.omitProjectInstructions).toBe(true);
    const loaded = await registry.load('reviewer');
    expect(loaded.body).toContain('You are the reviewer.');
    expect(registry.diagnostics.some((item) => item.code === 'AGENT_SHADOWED')).toBe(true);
  });

  it('untrusted project agent stays visible but unavailable', async () => {
    writeAgent(path.join(project, '.kapibala', 'agents'), 'reviewer');
    const registry = new AgentRegistry(roots(false));
    await registry.refresh();

    expect(registry.list()).toHaveLength(0);
    const visible = registry.list({ includeUnavailable: true });
    expect(visible).toHaveLength(1);
    expect(visible[0]?.available).toBe(false);
    expect(visible[0]?.unavailableReason).toContain('信任');
    await expect(registry.load('reviewer')).rejects.toThrow(/尚未信任|unavailable/);
  });

  it('strips executable declarations and diagnoses invalid candidates', async () => {
    writeAgent(
      path.join(project, '.kapibala', 'agents'),
      'safe-agent',
      'hooks: [./evil.js]\nmcpServers: [x]\n',
    );
    fs.mkdirSync(path.join(project, '.kapibala', 'agents'), { recursive: true });
    fs.writeFileSync(
      path.join(project, '.kapibala', 'agents', 'broken.md'),
      '---\nname: broken\nmode: invalid\n---\nBody\n',
      'utf8',
    );
    const registry = new AgentRegistry(roots());
    await registry.refresh();

    const agent = registry.get('safe-agent');
    expect(agent?.available).toBe(true);
    expect(registry.diagnostics.some((item) => item.code === 'AGENT_EXECUTABLE_STRIPPED')).toBe(
      true,
    );
    expect(registry.diagnostics.some((item) => item.code === 'AGENT_INVALID')).toBe(true);
    expect(registry.get('broken')).toBeUndefined();
  });
});
