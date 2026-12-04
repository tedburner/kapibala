import path from 'node:path';
import { KapibalaError } from '../../errors/index.js';
import { ROLE_PRESETS, type SubagentRole } from '../security/subagent-policy.js';
import {
  AGENT_LIMITS,
  type AgentDeclaration,
  type AgentDiagnostic,
  type AgentEffort,
  type AgentMode,
  type AgentScope,
} from './types.js';

/** 代理名称语法；与技能保持一致，不接受路径、命名空间或连续连字符。 */
export function isAgentName(value: string): boolean {
  return value.length <= AGENT_LIMITS.nameLength && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value);
}

/** 代理文件格式错误；扫描层捕获后转成诊断，不阻断其他代理发现。 */
export function agentFailure(message: string): KapibalaError {
  return new KapibalaError(`Invalid agent definition: ${message}`, {
    code: 'AGENT_INVALID',
    safeMessage: `无效的代理定义：${message}`,
    retryPolicy: 'never',
  });
}

function fail(message: string): never {
  throw agentFailure(message);
}

/** 去掉引号外注释；引号的成对状态只在值或列表项起始进入，避免值中孤立撇号破坏解析。 */
function stripComment(value: string): string {
  let quote = '';
  let previous = '';
  for (let i = 0; i < value.length; i++) {
    const char = value[i]!;
    if (quote === '"' && char === '\\') {
      i++;
      continue;
    }
    if (quote) {
      if (char === quote) quote = '';
      continue;
    }
    if (char === '"' || char === "'") {
      if (previous === '' || previous === '[' || previous === ',') quote = char;
    } else if (char === '#' && (previous === '' || /\s/.test(value[i - 1]!))) {
      return value.slice(0, i).trimEnd();
    }
    if (!/\s/.test(char)) previous = char;
  }
  return value.trimEnd();
}

/** 解析标量或内联字符串数组；拒绝 YAML 别名、标签与对象结构。 */
function parseScalar(raw: string): unknown {
  const value = stripComment(raw.trim());
  if (!value) return '';
  if (value.startsWith('"')) {
    try {
      return JSON.parse(value);
    } catch {
      fail('双引号字符串格式错误');
    }
  }
  if (value.startsWith("'")) {
    if (!/^'(?:[^']|'')*'$/.test(value)) fail('单引号字符串格式错误');
    return value.slice(1, -1).replace(/''/g, "'");
  }
  if (value.startsWith('[')) {
    if (!value.endsWith(']')) fail('数组缺少右括号');
    const inner = value.slice(1, -1).trim();
    if (!inner) return [];
    const parts: string[] = [];
    let quote = '';
    let start = 0;
    for (let i = 0; i < inner.length; i++) {
      const char = inner[i];
      if (quote === '"' && char === '\\') {
        i++;
        continue;
      }
      if (quote) {
        if (char === quote) quote = '';
      } else if (char === '"' || char === "'") quote = char;
      else if (char === ',') {
        parts.push(inner.slice(start, i));
        start = i + 1;
      }
    }
    if (quote) fail('数组引号未闭合');
    parts.push(inner.slice(start));
    return parts.map((part) => parseScalar(part));
  }
  if (/^[!&*{}]|^<<:/.test(value)) fail('不支持 YAML 结构语法');
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value === 'null' || value === '~') return null;
  if (/^-?\d+$/.test(value)) return Number(value);
  return value;
}

function stringField(values: Record<string, unknown>, key: string): string | undefined {
  const value = values[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') fail(`${key} 必须是字符串`);
  return value;
}

function stringList(values: Record<string, unknown>, key: string): string[] | undefined {
  const value = values[key];
  if (value === undefined) return undefined;
  if (typeof value === 'string') return value.split(/\s+/).filter(Boolean);
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string'))
    fail(`${key} 必须是字符串或字符串数组`);
  return [...value];
}

/** 从 `<name>.md` 或 `<name>/AGENT.md` 推导缺省名称。 */
export function agentFileName(filePath: string): string {
  const basename = path.basename(filePath);
  return basename === 'AGENT.md'
    ? path.basename(path.dirname(filePath))
    : basename.replace(/\.md$/i, '');
}

/**
 * 解析声明式代理 Markdown；格式错误抛出 `AGENT_INVALID`，
 * 可剥离的执行字段只记诊断，正文中的动态 Shell 标记直接判为不可用。
 */
export function parseAgentDocument(
  content: string,
  filePath: string,
  scope: AgentScope,
): {
  declaration: AgentDeclaration;
  body: string;
  diagnostics: AgentDiagnostic[];
  available: boolean;
  unavailableReason?: string;
} {
  if (Buffer.byteLength(content, 'utf8') > AGENT_LIMITS.fileBytes) fail('文件超过 128 KiB');
  const raw = content.replace(/^\uFEFF/, '');
  const opening = /^---[ \t]*\r?\n/.exec(raw);
  if (!opening) fail('缺少起始分隔符');
  const rest = raw.slice(opening[0].length);
  const closing = /^---[ \t]*(?:\r?\n|$)/m.exec(rest);
  if (!closing) fail('缺少结束分隔符');
  const header = rest.slice(0, closing.index);
  if (Buffer.byteLength(header, 'utf8') > AGENT_LIMITS.frontmatterBytes)
    fail('Frontmatter 超过 16 KiB');
  const body = rest
    .slice(closing.index + closing[0].length)
    .replace(/\r\n/g, '\n')
    .trim();
  if (!body) fail('正文不能为空');

  const values: Record<string, unknown> = Object.create(null);
  const lines = header.replace(/\r\n/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    const match = /^([a-zA-Z0-9_-]+):(?:[ \t]*(.*))?$/.exec(line);
    if (!match) fail('Frontmatter 顶层映射格式错误');
    const key = match[1]!;
    if (Object.hasOwn(values, key)) fail(`重复字段 ${key}`);
    const inline = stripComment(match[2] ?? '').trim();
    if (!inline && /^ +- \S/.test(lines[i + 1] ?? '')) {
      const list: unknown[] = [];
      while (i + 1 < lines.length && /^ +- /.test(lines[i + 1]!)) {
        list.push(parseScalar(lines[++i]!.trimStart().slice(2)));
      }
      values[key] = list;
    } else {
      values[key] = parseScalar(inline);
    }
  }

  const diagnostics: AgentDiagnostic[] = [];
  const warn = (code: string, message: string) =>
    diagnostics.push({ code, level: 'warn', path: filePath, message });

  const directoryName = agentFileName(filePath);
  const name = values.name === undefined ? directoryName : values.name;
  if (typeof name !== 'string' || !isAgentName(name)) fail('name 不符合安全命名语法');
  if (values.name === undefined) warn('AGENT_NAME_FALLBACK', '名称缺省，使用文件名');
  else if (name !== directoryName) warn('AGENT_NAME_MISMATCH', '名称与文件名不同');

  const description = values.description;
  if (typeof description !== 'string' || !description.trim()) fail('description 必须是非空字符串');
  if (Array.from(description).length > AGENT_LIMITS.descriptionChars)
    warn('AGENT_DESCRIPTION_LONG', '描述超过规范长度，设置页将缩短展示');

  const modeValue = stringField(values, 'mode') ?? 'subagent';
  if (!['subagent', 'primary', 'all'].includes(modeValue))
    fail('mode 必须是 subagent / primary / all');

  const roleValue = stringField(values, 'role') ?? 'explore';
  if (!Object.hasOwn(ROLE_PRESETS, roleValue)) fail(`未知角色 ${roleValue}`);

  const effortValue = stringField(values, 'effort');
  if (effortValue !== undefined && !['low', 'medium', 'high', 'inherit'].includes(effortValue))
    fail('effort 必须是 low / medium / high / inherit');

  const isolationValue = stringField(values, 'isolation') ?? 'inherit';
  if (!['inherit', 'worktree'].includes(isolationValue))
    fail('isolation 必须是 inherit / worktree');

  const model = stringField(values, 'model');
  if (model !== undefined && !model.trim()) fail('model 不能为空');
  const tools = stringList(values, 'tools');
  const disallowedTools = stringList(values, 'disallowedTools');
  const skills = stringList(values, 'skills');

  let maxSteps: number | undefined;
  if (values.maxSteps !== undefined) {
    if (
      typeof values.maxSteps !== 'number' ||
      !Number.isSafeInteger(values.maxSteps) ||
      values.maxSteps < 1
    )
      fail('maxSteps 必须是正整数');
    if (values.maxSteps > AGENT_LIMITS.maxSteps)
      warn('AGENT_MAX_STEPS_CLAMPED', `maxSteps 超过 ${AGENT_LIMITS.maxSteps}，运行时将收紧`);
    maxSteps = Math.min(values.maxSteps, AGENT_LIMITS.maxSteps);
  }

  if (
    values.omitProjectInstructions !== undefined &&
    typeof values.omitProjectInstructions !== 'boolean'
  )
    fail('omitProjectInstructions 必须是布尔值');
  const readOnlyRole = ['explore', 'planner', 'advisor'].includes(roleValue);
  const omitProjectInstructions =
    (values.omitProjectInstructions as boolean | undefined) ?? readOnlyRole;

  // 内联可执行扩展一律剥离，绝不加载插件式代码；未知字段只提示不阻断。
  const stripped = ['hooks', 'mcpServers', 'permissionMode', 'shell'].filter(
    (key) => values[key] !== undefined,
  );
  if (stripped.length)
    warn('AGENT_EXECUTABLE_STRIPPED', `已剥离可执行声明：${stripped.join(', ')}`);
  const known = new Set([
    'name',
    'description',
    'mode',
    'role',
    'tools',
    'disallowedTools',
    'model',
    'effort',
    'skills',
    'isolation',
    'maxSteps',
    'omitProjectInstructions',
    ...stripped,
  ]);
  for (const key of Object.keys(values)) {
    if (!known.has(key)) warn('AGENT_UNKNOWN_FIELD', `未解释元数据字段：${key}`);
  }

  const dynamicShell = /!\x60[^\x60]+\x60|^\s*\x60{3}!/m.test(body);
  const unavailableReason = dynamicShell ? '不支持正文中的动态 Shell 执行' : undefined;
  if (unavailableReason) warn('AGENT_UNSUPPORTED', unavailableReason);

  const declaration: AgentDeclaration = {
    name,
    description: description.trim(),
    mode: modeValue as AgentMode,
    role: roleValue as SubagentRole,
    ...(tools ? { tools } : {}),
    ...(disallowedTools ? { disallowedTools } : {}),
    ...(model ? { model } : {}),
    ...(effortValue ? { effort: effortValue as AgentEffort } : {}),
    ...(skills ? { skills } : {}),
    ...(isolationValue !== 'inherit'
      ? { isolation: isolationValue as 'inherit' | 'worktree' }
      : {}),
    ...(maxSteps ? { maxSteps } : {}),
    omitProjectInstructions,
  };
  return {
    declaration,
    body,
    diagnostics,
    available: !unavailableReason,
    ...(unavailableReason ? { unavailableReason } : {}),
  };
}
