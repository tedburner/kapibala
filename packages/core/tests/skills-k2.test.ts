import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseSkillDocument } from '../src/capabilities/skills/frontmatter.js';
import { SkillRuntime } from '../src/capabilities/skills/loader.js';
import { SkillRegistry } from '../src/capabilities/skills/registry.js';
import { ToolRegistry } from '../src/capabilities/tools/registry.js';

const DOCUMENT = `---
name: release-helper
description: Helps prepare releases
when: when the user asks to prepare a release
model: planning
effort: high
context: fork
agent: release-reviewer
autoinvoke: false
---
Run the release checklist.
`;

describe('skill K2 modifiers', () => {
  it('parses model/effort/context/agent/autoinvoke declarations', () => {
    const parsed = parseSkillDocument(DOCUMENT, '/skills/release-helper/SKILL.md');
    expect(parsed.available).toBe(true);
    expect(parsed.model).toBe('planning');
    expect(parsed.effort).toBe('high');
    expect(parsed.context).toBe('fork');
    expect(parsed.agent).toBe('release-reviewer');
    expect(parsed.autoinvoke).toBe(false);
  });

  it('suggests only autoinvoked available model skills by local lexical match', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kpbl-skill-k2-'));
    try {
      await fs.mkdir(path.join(root, 'release-helper'), { recursive: true });
      await fs.writeFile(path.join(root, 'release-helper', 'SKILL.md'), DOCUMENT, 'utf8');
      await fs.mkdir(path.join(root, 'release-notes'), { recursive: true });
      await fs.writeFile(
        path.join(root, 'release-notes', 'SKILL.md'),
        '---\nname: release-notes\ndescription: Draft release notes\n---\nDraft notes.\n',
        'utf8',
      );
      const registry = new SkillRegistry({
        roots: [{ path: root, scope: 'global', trusted: true, boundary: root }],
      });
      await registry.refresh();
      const runtime = new SkillRuntime(registry, new ToolRegistry());
      // autoinvoke: false 的技能不得被建议；另一个技能可命中。
      expect(runtime.suggest('帮我准备 release notes').map((skill) => skill.name)).toEqual([
        'release-notes',
      ]);
      expect(runtime.suggest('zebra quantum')).toEqual([]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
