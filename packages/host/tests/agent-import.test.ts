import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  convertCodexToml,
  importAgents,
  scanImportableAgents,
} from '../src/host/resource/agent-import.js';

describe('agent cross-ecosystem import', () => {
  let root: string;
  let home: string;
  let project: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'kpbl-agent-import-'));
    home = path.join(root, 'home');
    project = path.join(root, 'project');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(project, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('scans claude-code markdown and codex toml, then imports into .kapibala/agents', async () => {
    const claudeDir = path.join(project, '.claude', 'agents');
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(
      path.join(claudeDir, 'reviewer.md'),
      '---\nname: reviewer\ndescription: Reviews code\nmode: subagent\nrole: explore\ntools: [read_file]\nhooks: [./evil.js]\n---\nReview carefully.\n',
      'utf8',
    );
    const codexDir = path.join(home, '.codex', 'agents');
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(
      path.join(codexDir, 'planner.toml'),
      'name = "planner"\ndescription = "Plans work"\nmodel = "planning"\ntools = ["read_file", "grep"]\ndeveloper_instructions = """Plan the task."""\n',
      'utf8',
    );

    const scan = await scanImportableAgents({
      homeDir: home,
      projectRoot: project,
      projectTrusted: true,
      scope: 'global',
    });
    const names = scan.candidates.map((candidate) => candidate.name).sort();
    expect(names).toEqual(['planner', 'reviewer']);
    const reviewer = scan.candidates.find((candidate) => candidate.name === 'reviewer')!;
    expect(reviewer.strippedFields).toContain('hooks');

    const result = await importAgents({
      homeDir: home,
      projectRoot: project,
      projectTrusted: true,
      scope: 'global',
      items: scan.candidates.map((candidate) => ({
        harness: candidate.harness,
        name: candidate.name,
        expectedSourceRef: candidate.sourceRef,
      })),
    });
    expect(result.imported).toBe(2);
    const reviewerDir = path.join(home, '.kapibala', 'agents', 'reviewer');
    expect(fs.readFileSync(path.join(reviewerDir, 'AGENT.md'), 'utf8')).not.toContain('hooks');
    const provenance = JSON.parse(
      fs.readFileSync(path.join(reviewerDir, '.imported-from.json'), 'utf8'),
    );
    expect(provenance.harness).toBe('claude-code');
    expect(provenance.strippedFields).toContain('hooks');
    expect(fs.existsSync(path.join(home, '.kapibala', 'agents', 'planner', 'AGENT.md'))).toBe(true);
  });

  it('converts codex toml without executing or carrying unknown structures', () => {
    const converted = convertCodexToml(
      `name = "reviewer"\ndescription = "Review"\ndeveloper_instructions = """line one\nline two"""\n`,
      'reviewer',
    );
    expect(converted.content).toContain('name: reviewer');
    expect(converted.content).toContain('line one\nline two');
  });
});
