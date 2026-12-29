import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CommandResult } from '@kiturone/kapibala';
import { expect, it } from 'vitest';
import { summarizeCheck } from '../src/host/swarm/verification.js';

const testPath = path.resolve('tests/example.test.ts');
const output =
  'TAP version 13\nok 1 - example\n1..1\n# tests 1\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n';
const result: CommandResult = {
  exitCode: 0,
  output,
  outputTruncated: false,
  outputFileTruncated: false,
  outputBytes: output.length,
  shell: 'bash',
};
it('沙箱拒绝和无退出码不应触发源代码返工', () => {
  expect(
    summarizeCheck({ ...result, sandboxDenied: true, exitCode: 1 }, 'node', testPath).status,
  ).toBe('blocked');
  expect(summarizeCheck({ ...result, exitCode: null }, 'node', testPath).status).toBe('incomplete');
});
it('Node 报告必须有非空、完整、无跳过的成功汇总', () => {
  expect(summarizeCheck(result, 'node', testPath).status).toBe('passed');
  for (const change of [
    { exitCode: null },
    { exitCode: 1 },
    { sandboxDenied: true },
    { outputTruncated: true },
    { output: output.repeat(2) },
    { output: output.replace('skipped 0', 'skipped 1') },
    { output: output.replace('tests 1', 'tests 0').replace('pass 1', 'pass 0') },
    { output: 'ok' },
  ]) {
    expect(summarizeCheck({ ...result, ...change }, 'node', testPath).status).not.toBe('passed');
  }
});
it('Vitest 汇总、文件归属和每条断言都要匹配', () => {
  const suite = { status: 'passed', name: testPath, assertionResults: [{ status: 'passed' }] };
  const report = {
    numTotalTests: 1,
    numPassedTests: 1,
    numPendingTests: 0,
    numFailedTests: 0,
    numTodoTests: 0,
    success: true,
    testResults: [suite],
  };
  const summary = (update: object) =>
    summarizeCheck(
      { ...result, output: JSON.stringify({ ...report, ...update }) },
      'vitest',
      testPath,
    );
  expect(summary({}).status).toBe('passed');
  for (const update of [
    { numPendingTests: 1 },
    { success: false },
    { testResults: [suite, suite] },
    { testResults: [{ ...suite, name: path.resolve('other.ts') }] },
    { testResults: [{ ...suite, assertionResults: [{ status: 'skipped' }] }] },
  ])
    expect(summary(update).status).toBe('incomplete');
});

it('真实 Node 测试运行器对空文件、仅导入、空套件与全部跳过一律拒绝放行，仅真实通过用例放行', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kapibala-node-tap-'));
  try {
    fs.mkdirSync(path.join(dir, 'sub'));
    const runReal = (rel: string, content: string) => {
      const full = path.join(dir, rel);
      fs.writeFileSync(full, content, 'utf8');
      const out = execFileSync(process.execPath, ['--test', '--test-reporter=tap', `./${rel}`], {
        cwd: dir,
        encoding: 'utf8',
      });
      return summarizeCheck(
        {
          exitCode: 0,
          output: out,
          outputTruncated: false,
          outputFileTruncated: false,
          outputBytes: Buffer.byteLength(out),
          shell: 'bash',
        },
        'node',
        full,
      );
    };

    expect(runReal('empty.test.cjs', '').status).toBe('incomplete');
    expect(runReal('sub/empty.test.cjs', '').status).toBe('incomplete');
    expect(
      runReal('sub/import-only.test.cjs', 'const assert = require("node:assert");\n').status,
    ).toBe('incomplete');
    expect(runReal('sub/no-register.test.cjs', 'const value = 1 + 1;\nvoid value;\n').status).toBe(
      'incomplete',
    );
    expect(
      runReal(
        'sub/empty-suite.test.cjs',
        'const { describe } = require("node:test");\ndescribe("empty", () => {});\n',
      ).status,
    ).toBe('incomplete');
    expect(
      runReal(
        'sub/all-skip.test.cjs',
        'const { test } = require("node:test");\ntest("skipped", { skip: true }, () => {});\n',
      ).status,
    ).toBe('incomplete');

    expect(
      runReal(
        'sub/one-pass.test.cjs',
        'const { test } = require("node:test");\ntest("adds", () => {});\n',
      ),
    ).toEqual({ status: 'passed', total: 1, passed: 1 });
    expect(
      runReal(
        'sub/suite-pass.test.cjs',
        'const { describe, it } = require("node:test");\ndescribe("math", () => { it("works", () => {}); });\n',
      ),
    ).toEqual({ status: 'passed', total: 1, passed: 1 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
